// What the WhatsApp worker forwards to the box, decided without a socket: how a
// Baileys message becomes the protocol's inbound message, which messages are
// forwarded in full, as a short preview, as a bare marker or not at all, when a
// message is too old, what an attachment's file is called, and what a closed
// connection means. Both the worker and the adapter apply these rules, so a
// worker that misbehaves cannot pass more through than they allow.
//
// Every field of a Baileys message is untrusted: it is read with type checks
// and length limits, never assumed. This module does not import Baileys; the
// shapes below are the parts of a Baileys message it reads.
import { MAX_INBOUND_TEXT, MAX_MEDIA_BYTES, type CloseReason, type InboundMessage } from "./protocol";

/** Characters of a message from a chat that is not an owner's passed on while a pairing is open (a code is six digits, maybe spaced). */
export const PREVIEW_CHARS = 64;
/**
 * How much older than the connection a message may be and still be forwarded.
 * What WhatsApp queued while the device was offline is delivered right after
 * the connection opens; Baileys 7.0.2 upserts it with type "append" (a live
 * message is "notify"), and the worker reads both. A message sent a few
 * minutes before the PC woke still counts; one older than this is not turned
 * into a prompt hours late: it is counted, and an owner is told how many were
 * missed (see the worker's "missed" message).
 */
export const STALE_MS = 10 * 60_000;
export const OVERSIZED_TEXT = "[A file over 20 MB was sent and not downloaded.]";
export const NOT_DOWNLOADED_TEXT = "[A file was sent but could not be downloaded.]";
/** WhatsApp's restart-required close (after a pairing) is reconnected in the worker at most this often. */
export const RESTART_LIMIT = 3;
export const RESTART_WINDOW_MS = 60_000;

const MAX_NAME_CHARS = 80;
const MAX_CONTACTS = 20;
const MAX_CONTACT_NAME = 100;

/** The parts of a Baileys `WAMessage` read here. */
export interface WaMessageLike {
  key?: { remoteJid?: string | null; remoteJidAlt?: string | null; id?: string | null; fromMe?: boolean | null } | null;
  message?: unknown;
  messageTimestamp?: unknown;
}

export type MediaKind = "image" | "document" | "voice";

/** An attachment the worker may download: only for a message forwarded in full. */
export interface MediaPlan {
  kind: MediaKind;
  mime: string;
  /** A safe file name (see safeFileName). */
  name: string;
  /** The size the message declares, or null when it declares none. Never trusted alone: the download is limited too. */
  declaredBytes: number | null;
  durationMs?: number;
}

export interface Converted {
  message: InboundMessage;
  media?: MediaPlan;
}

export type Mode = "dedicated" | "self";

export interface FilterContext {
  mode: Mode;
  isOwner(chat: string): boolean;
  /** The account's own chat ids (phone-number id and linked id), as `open` reports them. */
  ownIds: readonly string[];
  /** Until when a pairing is open, or null. */
  pairingUntil: number | null;
  now: number;
  /** Ids of messages this device sent, so their echo in the self-chat is not read as a prompt. */
  sentIds?: ReadonlySet<string>;
}

/** full: everything, media included. preview: the first 64 characters. marker: chat and id only, so the box can count it. drop: nothing. */
export type Verdict = "full" | "preview" | "marker" | "drop";

// ---- chats ------------------------------------------------------------------

/** A one-to-one chat: a phone-number id or a linked id. Groups, broadcasts, status, newsletters and anything else are not. */
export function isDirectChat(chat: string): boolean {
  const at = chat.indexOf("@");
  if (at <= 0 || at !== chat.lastIndexOf("@")) return false;
  const server = chat.slice(at + 1);
  return (server === "s.whatsapp.net" || server === "lid") && /^[0-9]{1,40}$/.test(chat.slice(0, at));
}

/** A user's chat id without the device or agent part: "1555:12@s.whatsapp.net" becomes "1555@s.whatsapp.net". Null when it is not a user's id. */
export function normalizeUserJid(jid: unknown): string | null {
  if (typeof jid !== "string" || jid.length > 200) return null;
  const at = jid.indexOf("@");
  if (at <= 0) return null;
  const server = jid.slice(at + 1) === "c.us" ? "s.whatsapp.net" : jid.slice(at + 1);
  const user = jid.slice(0, at).split(":")[0].split("_")[0];
  const normalized = `${user}@${server}`;
  return isDirectChat(normalized) ? normalized : null;
}

/** The account's own chat ids, in both forms, from Baileys' `sock.user`. */
export function ownChatIds(user: { id?: unknown; lid?: unknown } | null | undefined): string[] {
  const ids = [normalizeUserJid(user?.id), normalizeUserJid(user?.lid)].filter((id): id is string => id !== null);
  return [...new Set(ids)];
}

/** The digits before the "@" (or ":") of a chat id. */
export function digitsOf(chat: string): string {
  return chat.split(/[:@]/, 1)[0].replace(/\D/g, "").slice(0, 40);
}

// ---- a Baileys message to the protocol's message -------------------------------

/**
 * The protocol's message for a Baileys message, and the attachment it carries,
 * or null for anything that is not a new message from a one-to-one chat in a
 * kind supported here (text, image, sticker, voice note, audio, video,
 * document, location, contact). Reactions, edits, deletions, polls and other
 * protocol messages are null.
 */
export function toInbound(raw: WaMessageLike, ownNumber: string, nowMs: number): Converted | null {
  const chat = raw.key?.remoteJid;
  const id = raw.key?.id;
  if (typeof chat !== "string" || !isDirectChat(chat) || typeof id !== "string" || id.length === 0 || id.length > 200) return null;
  const content = unwrap(raw.message);
  if (content === null) return null;
  const fromMe = raw.key?.fromMe === true;
  const base = { chat, sender: fromMe ? digitsOf(ownNumber) : digitsOf(chat), fromMe, id, timestampMs: timestampOf(raw.messageTimestamp, nowMs) };
  const body = bodyOf(content);
  if (body === null) return null;
  const message: InboundMessage = { ...base, text: capText(body.text) };
  // Baileys 7 gives the chat's other id form in remoteJidAlt, but for a message this account sent from another device
  // that field holds the sender's (this account's) other id, not the chat's: it is read only for messages from others.
  const alt = fromMe ? null : normalizeUserJid(raw.key?.remoteJidAlt);
  if (alt !== null && alt !== chat) message.chatAlt = alt;
  const quoted = quotedIdOf(content);
  if (quoted !== undefined) message.quotedId = quoted;
  if (body.media === undefined) return { message };
  if (body.media.declaredBytes !== null && body.media.declaredBytes > MAX_MEDIA_BYTES) return { message: withNote(message, OVERSIZED_TEXT) };
  return { message, media: body.media };
}

type Content = Record<string, unknown>;

/** Ephemeral, view-once and document-with-caption wrappers hold the real message. An edit's wrapper is not unwrapped: an edit is not a new message. */
function unwrap(message: unknown): Content | null {
  let content = record(message);
  for (let depth = 0; content !== null && depth < 5; depth += 1) {
    const inner =
      record(content.ephemeralMessage) ?? record(content.viewOnceMessage) ?? record(content.viewOnceMessageV2) ?? record(content.viewOnceMessageV2Extension) ?? record(content.documentWithCaptionMessage);
    if (inner === null) break;
    content = record(inner.message);
  }
  return content;
}

const NOT_NEW = ["protocolMessage", "reactionMessage", "encReactionMessage", "editedMessage", "pollUpdateMessage", "keepInChatMessage", "pinInChatMessage"];

function bodyOf(content: Content): { text: string; media?: MediaPlan } | null {
  if (NOT_NEW.some((key) => content[key] != null)) return null;
  const conversation = text(content.conversation);
  if (conversation) return { text: conversation };
  const extended = record(content.extendedTextMessage);
  if (extended && text(extended.text)) return { text: text(extended.text) };

  const image = record(content.imageMessage);
  if (image) return media(image, "image", "image", "image/jpeg");
  const sticker = record(content.stickerMessage);
  if (sticker) return media(sticker, "image", "sticker", "image/webp");
  const audio = record(content.audioMessage);
  if (audio) return audio.ptt === true ? media(audio, "voice", "voice", "audio/ogg") : media(audio, "document", "audio", "audio/mpeg");
  const video = record(content.videoMessage);
  if (video) return media(video, "document", "video", "video/mp4");
  const document = record(content.documentMessage);
  if (document) return media(document, "document", "document", "application/octet-stream");

  const location = record(content.locationMessage) ?? record(content.liveLocationMessage);
  if (location) {
    const lat = finite(location.degreesLatitude);
    const lng = finite(location.degreesLongitude);
    return lat !== null && lng !== null ? { text: `[Location: ${lat}, ${lng}]` } : null;
  }
  const contact = record(content.contactMessage);
  if (contact) return { text: contactLine(contact) };
  const contacts = record(content.contactsArrayMessage);
  if (contacts && Array.isArray(contacts.contacts)) {
    const lines = contacts.contacts.slice(0, MAX_CONTACTS).map((entry) => record(entry)).filter((entry): entry is Content => entry !== null).map(contactLine);
    return lines.length > 0 ? { text: lines.join("\n") } : null;
  }
  return null;
}

function media(content: Content, kind: MediaKind, base: string, fallbackMime: string): { text: string; media: MediaPlan } {
  const mime = cleanMime(content.mimetype) ?? fallbackMime;
  const original = typeof content.fileName === "string" ? content.fileName : undefined;
  const plan: MediaPlan = { kind, mime, name: safeFileName(original, mime, base), declaredBytes: declaredSize(content.fileLength) };
  const seconds = finite(content.seconds);
  if (kind === "voice" && seconds !== null && seconds > 0) plan.durationMs = Math.round(seconds * 1_000);
  return { text: text(content.caption), media: plan };
}

function contactLine(contact: Content): string {
  const name = oneLine(text(contact.displayName)).slice(0, MAX_CONTACT_NAME) || "Unnamed";
  const vcard = text(contact.vcard);
  const number = /waid=(\d{4,20})/.exec(vcard)?.[1] ?? /^TEL[^:\n]*:([+\d][\d\s()+-]{3,30})$/m.exec(vcard)?.[1]?.replace(/[^\d+]/g, "");
  return number ? `[Contact: ${name}, ${number}]` : `[Contact: ${name}]`;
}

function quotedIdOf(content: Content): string | undefined {
  for (const value of Object.values(content)) {
    const stanzaId = record(record(value)?.contextInfo)?.stanzaId;
    if (typeof stanzaId === "string" && stanzaId.length > 0 && stanzaId.length <= 200) return stanzaId;
  }
  return undefined;
}

/** A declared size: null when none is declared; a value that is not a safe whole number (negative, huge, garbled) counts as too large. */
function declaredSize(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  return wholeNumber(value) ?? Number.POSITIVE_INFINITY;
}

function timestampOf(stamp: unknown, nowMs: number): number {
  const seconds = wholeNumber(stamp);
  return seconds === null ? nowMs : seconds * 1_000;
}

// ---- what is forwarded ----------------------------------------------------------

/**
 * The owner's chat id (as recorded in the owners list) that a message belongs
 * to, or null. Dedicated mode: the chat itself, or its other id form
 * (`chatAlt`) when the owner was recorded under that one. Message-yourself
 * mode: the self-chat under either of the account's ids is one chat, so if any
 * of those ids is an owner's, every one of them is that owner's.
 */
export function ownerOf(message: Pick<InboundMessage, "chat" | "chatAlt" | "fromMe">, ctx: Pick<FilterContext, "mode" | "isOwner" | "ownIds">): string | null {
  if (ctx.mode === "self") {
    if (!ctx.ownIds.includes(message.chat)) return null;
    if (ctx.isOwner(message.chat)) return message.chat;
    return ctx.ownIds.find((id) => ctx.isOwner(id)) ?? null;
  }
  if (ctx.isOwner(message.chat)) return message.chat;
  if (!message.fromMe && message.chatAlt !== undefined && isDirectChat(message.chatAlt) && ctx.isOwner(message.chatAlt)) return message.chatAlt;
  return null;
}

/**
 * What crosses from the worker to the box. Dedicated mode: a one-to-one
 * message not sent by this account, in full from an owner's chat; from any
 * other chat, a bare marker (so it is counted), or its first 64 characters
 * while a pairing is open. Message-yourself mode: only the self-chat, by the
 * same owner and pairing rule, minus this device's own sends; every other chat
 * is dropped.
 */
export function classify(message: Pick<InboundMessage, "chat" | "chatAlt" | "fromMe" | "id">, ctx: FilterContext): Verdict {
  if (!isDirectChat(message.chat)) return "drop";
  if (ctx.mode === "self") {
    if (!ctx.ownIds.includes(message.chat)) return "drop";
    if (message.fromMe && ctx.sentIds?.has(message.id)) return "drop";
  } else if (message.fromMe) {
    return "drop";
  }
  if (ownerOf(message, ctx) !== null) return "full";
  return ctx.pairingUntil !== null && ctx.now < ctx.pairingUntil ? "preview" : "marker";
}

/**
 * The message as the verdict allows it: a preview and a marker carry no media,
 * no quoted id and no other id form. With `ownerChat`, a full message is
 * passed on under the owner's recorded id and without `chatAlt` (what the
 * router sees). Null for "drop".
 */
export function shape(message: InboundMessage, verdict: Verdict, ownerChat?: string): InboundMessage | null {
  const bare = { chat: message.chat, sender: message.sender, fromMe: message.fromMe, id: message.id, timestampMs: message.timestampMs };
  switch (verdict) {
    case "full": {
      if (ownerChat === undefined) return message;
      const { chatAlt: _alt, ...rest } = message;
      return { ...rest, chat: ownerChat };
    }
    case "preview":
      return { ...bare, text: firstChars(message.text, PREVIEW_CHARS) };
    case "marker":
      return { ...bare, text: "" };
    case "drop":
      return null;
  }
}

/** Sent more than STALE_MS before the connection opened: offline backlog, not forwarded. */
export function isStale(timestampMs: number, connectedAt: number): boolean {
  return timestampMs < connectedAt - STALE_MS;
}

/** A message to forward (with what to download, only when forwarded in full), or a stale one to count for a chat. */
export type Plan = (Converted & { missed?: undefined }) | { missed: string };

/**
 * Everything the worker decides about a message before any download. A stale
 * message is never forwarded: from an owner's chat (or, in message-yourself
 * mode, the self-chat) it is counted under that chat; any other is dropped.
 */
export function planInbound(raw: WaMessageLike, ctx: FilterContext & { ownNumber: string; connectedAt: number }): Plan | null {
  const converted = toInbound(raw, ctx.ownNumber, ctx.now);
  if (converted === null) return null;
  const verdict = classify(converted.message, ctx);
  if (verdict === "drop") return null;
  if (isStale(converted.message.timestampMs, ctx.connectedAt)) {
    if (verdict === "full") return { missed: ownerOf(converted.message, ctx) ?? converted.message.chat };
    return ctx.mode === "self" ? { missed: converted.message.chat } : null;
  }
  const message = shape(converted.message, verdict);
  if (message === null) return null;
  return verdict === "full" && converted.media ? { message, media: converted.media } : { message };
}

/** Above this, the note says "many messages" rather than a number. */
export const MISSED_COUNT_SHOWN = 999;

/** The words an owner is sent about messages that arrived too late to act on. */
export function missedText(count: number): string {
  if (count === 1) return "I was offline when you sent 1 message, so I didn't act on it. Send it again if you still need to.";
  const how = Number.isSafeInteger(count) && count > 1 && count <= MISSED_COUNT_SHOWN ? String(count) : "many";
  return `I was offline when you sent ${how} messages, so I didn't act on them. Send them again if you still need to.`;
}

/** What Baileys is asked to send, as plain data (the worker passes it to sendMessage). */
export type OutboundContent =
  | { text: string; linkPreview: null }
  | { image: { url: string }; mimetype: string; caption?: string; jpegThumbnail: "" }
  | { document: { url: string }; mimetype: string; fileName: string; caption?: string };

/**
 * The content for a send. Text goes with link previews off (`linkPreview:
 * null`: Baileys 7.0.2 fetches one only when the field is undefined). A file
 * must be a local absolute path (Baileys would fetch an http(s) URL or decode a
 * data: value); it goes as an image for image/*, else a document, with an empty
 * thumbnail so no image library is loaded. Text sent with a file becomes its
 * caption; a file with both text and a caption is refused. Throws when there is
 * nothing to send or the request is refused.
 */
export function outboundContent(request: { text?: string; file?: { path: string; name: string; mime: string; caption?: string } }): OutboundContent {
  const file = request.file;
  if (file === undefined) {
    if (!request.text) throw new Error("Nothing to send.");
    return { text: request.text, linkPreview: null };
  }
  if (!isLocalPath(file.path)) throw new Error("Only a file on this PC can be sent.");
  if (request.text && file.caption) throw new Error("A file can't be sent with both text and a caption.");
  const caption = file.caption || request.text || undefined;
  const withCaption = caption ? { caption } : {};
  if (file.mime.startsWith("image/")) return { image: { url: file.path }, mimetype: file.mime, jpegThumbnail: "", ...withCaption };
  return { document: { url: file.path }, mimetype: file.mime, fileName: file.name, ...withCaption };
}

/**
 * An absolute path on this machine's own disks: a Windows drive path or a
 * POSIX one. Never a URL, and never a network path: anything starting with two
 * separators (`\\host\share`, `//host/share`, `\\?\UNC\host\share`, and the
 * other `\\?\` and `\\.\` forms) is refused, since opening it on Windows
 * connects to the host over SMB and can hand it the user's credentials.
 */
export function isLocalPath(path: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) || /^data:/i.test(path)) return false;
  if (/^[\\/]{2}/.test(path)) return false;
  return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("/");
}

/** The message's text with a note after it, within the text limit. */
export function withNote(message: InboundMessage, note: string): InboundMessage {
  const room = MAX_INBOUND_TEXT - note.length - 2;
  return { ...message, text: message.text ? `${message.text.slice(0, room)}\n\n${note}` : note };
}

// ---- file names -----------------------------------------------------------------

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "audio/wav": "wav",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "video/quicktime": "mov",
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/json": "json",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/msword": "doc",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

/**
 * A file name safe on every platform, built from an untrusted original name:
 * no path separators, no "..", no control or reserved characters, no leading
 * or trailing dots or spaces, not a Windows device name, at most 80 characters
 * before the extension. The extension comes from the mime type when it is a
 * known one, else from the sender's name (letters and digits only), else "bin".
 */
export function safeFileName(original: string | undefined, mime: string | undefined, fallbackBase: string): string {
  const leaf = (original ?? "").split(/[/\\]/).pop() ?? "";
  const dot = leaf.lastIndexOf(".");
  const originalExt = dot > 0 ? leaf.slice(dot + 1).toLowerCase() : "";
  const stem = dot > 0 ? leaf.slice(0, dot) : leaf;
  const ext = EXTENSIONS[cleanMime(mime) ?? ""] ?? (/^[a-z0-9]{1,8}$/.test(originalExt) ? originalExt : "bin");
  let base = Array.from(stem.normalize("NFC").replace(/[^\p{L}\p{N} ._()-]/gu, "_"))
    .slice(0, MAX_NAME_CHARS)
    .join("")
    .replace(/\.{2,}/g, ".")
    .replace(/^[. ]+|[. ]+$/g, "");
  if (base.length === 0) base = fallbackBase;
  if (RESERVED.test(base.split(".")[0])) base = `_${base}`;
  return `${base}.${ext}`;
}

/** A mime type without parameters, lower case, or null when it is not one. */
export function cleanMime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const mime = value.split(";")[0].trim().toLowerCase();
  return mime.length <= 100 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime) ? mime : null;
}

// ---- connections ----------------------------------------------------------------

/**
 * What a Baileys close code means (DisconnectReason in Baileys 7):
 * 401 loggedOut: WhatsApp removed the device. 405: a client version it no longer
 * accepts. 440 connectionReplaced: the session is open elsewhere. 403 forbidden
 * and 411 multideviceMismatch: WhatsApp refuses this device; retrying cannot fix
 * it. 515 restartRequired: reconnect at once (it follows a successful pairing).
 * Everything else is a loss, retried with back-off; that includes 500
 * badSession, which Baileys also gives any stream error whose reason it does not
 * know, so it is often passing: if the session really is dead, WhatsApp answers
 * the next connection with 401.
 */
export function closeReasonFor(status: number | undefined): CloseReason | "restart" {
  switch (status) {
    case 401:
      return "logged-out";
    case 405:
      return "outdated";
    case 440:
      return "replaced";
    case 403:
    case 411:
      return "refused";
    case 515:
      return "restart";
    default:
      return "lost";
  }
}

/** Fixed words for a close; no text from the library or the network. */
export function closeDetail(reason: CloseReason, status: number | undefined): string {
  switch (reason) {
    case "logged-out":
      return "WhatsApp logged this device out.";
    case "outdated":
      return "WhatsApp refused this version of the app.";
    case "replaced":
      return "The session was opened elsewhere.";
    case "refused":
      return `WhatsApp refused this device (code ${status ?? "none"}).`;
    case "lost":
      return status === undefined ? "The connection to WhatsApp was lost." : `The connection to WhatsApp was lost (code ${status}).`;
  }
}

/** Whether another restart-required reconnect is allowed, given the times of the earlier ones. */
export function mayRestart(earlier: readonly number[], now: number): boolean {
  return earlier.filter((at) => now - at < RESTART_WINDOW_MS).length < RESTART_LIMIT;
}

// ---- small readers --------------------------------------------------------------

function record(value: unknown): Content | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Content) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A non-negative whole number from a number, a numeric string or a protobuf Long. */
function wholeNumber(value: unknown): number | null {
  let number: unknown = value;
  if (typeof value === "string" && /^\d{1,16}$/.test(value)) number = Number(value);
  else if (record(value) && typeof (value as { toNumber?: unknown }).toNumber === "function") {
    try {
      number = (value as { toNumber(): unknown }).toNumber();
    } catch {
      return null;
    }
  }
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function capText(value: string): string {
  return value.length > MAX_INBOUND_TEXT ? value.slice(0, MAX_INBOUND_TEXT) : value;
}

/** The first `count` characters, never splitting a surrogate pair. */
export function firstChars(value: string, count: number): string {
  return Array.from(value).slice(0, count).join("");
}
