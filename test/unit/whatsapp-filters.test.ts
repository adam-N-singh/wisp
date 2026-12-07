// The WhatsApp worker's decisions that need no socket: converting a Baileys
// message, what is forwarded, staleness, file names, close reasons, and the
// download path. Inputs are plain objects shaped like Baileys messages; Baileys
// itself is never imported here.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, test } from "node:test";
import {
  classify,
  closeReasonFor,
  firstChars,
  isLocalPath,
  isStale,
  mayRestart,
  missedText,
  NOT_DOWNLOADED_TEXT,
  OVERSIZED_TEXT,
  outboundContent,
  ownChatIds,
  ownerOf,
  planInbound,
  safeFileName,
  shape,
  STALE_MS,
  toInbound,
  type FilterContext,
  type WaMessageLike,
} from "../../src/box/channels/whatsapp-linked/filters";
import { MediaTooLargeError, processInbound, readsUpsert, saveMedia, type Download, type InboundContext } from "../../src/box/channels/whatsapp-linked/inbound";
import { MAX_INBOUND_TEXT, MAX_MEDIA_BYTES, type InboundMessage } from "../../src/box/channels/whatsapp-linked/protocol";

const OWNER = "15550001@s.whatsapp.net";
const OWNER_LID = "123456789012345@lid";
const STRANGER = "15559999@s.whatsapp.net";
const SELF = "15551234@s.whatsapp.net";
const SELF_LID = "987654321098765@lid";
const NOW = 1_800_000_000_000;

let attachments: string;
beforeEach(() => {
  attachments = mkdtempSync(join(tmpdir(), "wisp-wa-filters-"));
});
afterEach(() => {
  rmSync(attachments, { recursive: true, force: true });
});

function wa(message: unknown, over: { chat?: string; alt?: string; id?: string; fromMe?: boolean; seconds?: unknown } = {}): WaMessageLike {
  return {
    key: { remoteJid: over.chat ?? OWNER, id: over.id ?? "ID1", fromMe: over.fromMe ?? false, ...(over.alt !== undefined ? { remoteJidAlt: over.alt } : {}) },
    message,
    messageTimestamp: "seconds" in over ? over.seconds : NOW / 1_000,
  };
}

const long = (value: number) => ({ low: value, high: 0, unsigned: true, toNumber: () => value });

function ctx(over: Partial<FilterContext> = {}): FilterContext {
  return { mode: "dedicated", isOwner: (chat) => chat === OWNER || chat === OWNER_LID, ownIds: [SELF, SELF_LID], pairingUntil: null, now: NOW, ...over };
}

function inboundCtx(over: Partial<InboundContext> = {}): InboundContext {
  return { ...ctx(), ownNumber: "15551234", connectedAt: NOW, attachmentsDir: attachments, ...over };
}

/** A plan that forwards a message (null when the message is dropped; fails on a stale count). */
function planned(raw: WaMessageLike, context: InboundContext = inboundCtx()) {
  const plan = planInbound(raw, context);
  if (plan === null) return null;
  assert.equal(plan.missed, undefined, "expected a message, not a count");
  if (plan.missed !== undefined) return null;
  return plan;
}

/** The message processInbound forwards (null when dropped; fails on a stale count). */
async function processed(raw: WaMessageLike, context: InboundContext, download: Download, timeoutMs?: number): Promise<InboundMessage | null> {
  const handled = await processInbound(raw, context, download, timeoutMs);
  if (handled === null) return null;
  assert.ok("message" in handled, "expected a message, not a count");
  return handled.message;
}

function convert(message: unknown, over: Parameters<typeof wa>[1] = {}) {
  return toInbound(wa(message, over), "15551234", NOW);
}

// ---- toInbound ----

test("toInbound: plain and extended text, with the quoted message's id", () => {
  assert.deepEqual(convert({ conversation: "hello" }), {
    message: { chat: OWNER, sender: "15550001", fromMe: false, id: "ID1", timestampMs: NOW, text: "hello" },
  });
  const quoted = convert({ extendedTextMessage: { text: "yes", contextInfo: { stanzaId: "Q1", participant: OWNER } } });
  assert.equal(quoted?.message.text, "yes");
  assert.equal(quoted?.message.quotedId, "Q1");
  // A fromMe message is sent by this account: its sender is the account's number.
  assert.equal(convert({ conversation: "x" }, { fromMe: true })?.message.sender, "15551234");
  // A protobuf Long timestamp, and none at all.
  assert.equal(convert({ conversation: "x" }, { seconds: long(1_700_000_000) })?.message.timestampMs, 1_700_000_000_000);
  assert.equal(convert({ conversation: "x" }, { seconds: undefined })?.message.timestampMs, NOW);
});

test("toInbound: wrappers for disappearing and view-once messages are opened; an edit's is not", () => {
  assert.equal(convert({ ephemeralMessage: { message: { conversation: "gone soon" } } })?.message.text, "gone soon");
  const once = convert({ viewOnceMessageV2: { message: { imageMessage: { mimetype: "image/png", caption: "look", fileLength: 10 } } } });
  assert.equal(once?.media?.kind, "image");
  assert.equal(once?.message.text, "look");
  assert.equal(convert({ editedMessage: { message: { conversation: "changed" } } }), null);
});

test("toInbound: media kinds, names, sizes and a voice note's duration", () => {
  const image = convert({ imageMessage: { mimetype: "image/jpeg", caption: "a cat", fileLength: long(1_234), contextInfo: { stanzaId: "Q2" } } });
  assert.deepEqual(image?.media, { kind: "image", mime: "image/jpeg", name: "image.jpg", declaredBytes: 1_234 });
  assert.equal(image?.message.text, "a cat");
  assert.equal(image?.message.quotedId, "Q2");
  assert.equal(image?.message.media, undefined, "media is attached only after a download");

  const voice = convert({ audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true, seconds: 7, fileLength: 9_000 } });
  assert.deepEqual(voice?.media, { kind: "voice", mime: "audio/ogg", name: "voice.ogg", declaredBytes: 9_000, durationMs: 7_000 });
  assert.equal(voice?.message.text, "");

  assert.equal(convert({ audioMessage: { mimetype: "audio/mpeg", seconds: 100 } })?.media?.kind, "document");
  assert.equal(convert({ audioMessage: { mimetype: "audio/mpeg", seconds: 100 } })?.media?.durationMs, undefined);
  assert.deepEqual(convert({ videoMessage: { mimetype: "video/mp4", caption: "clip" } })?.media, { kind: "document", mime: "video/mp4", name: "video.mp4", declaredBytes: null });
  assert.equal(convert({ stickerMessage: { mimetype: "image/webp" } })?.media?.kind, "image");

  const document = convert({ documentWithCaptionMessage: { message: { documentMessage: { mimetype: "application/pdf", fileName: "..\\..\\Windows\\report.exe", caption: "the report", fileLength: "2048" } } } });
  assert.deepEqual(document?.media, { kind: "document", mime: "application/pdf", name: "report.pdf", declaredBytes: 2_048 });
  assert.equal(document?.message.text, "the report");
  // A mime type that is not one is replaced by the kind's default.
  assert.equal(convert({ documentMessage: { mimetype: "not a mime/../x", fileName: "notes.md" } })?.media?.mime, "application/octet-stream");
});

test("toInbound: a file over 20 MB is not planned for download and says so in the text", () => {
  const big = convert({ documentMessage: { mimetype: "application/zip", fileName: "big.zip", fileLength: MAX_MEDIA_BYTES + 1, caption: "backup" } });
  assert.equal(big?.media, undefined);
  assert.equal(big?.message.text, `backup\n\n${OVERSIZED_TEXT}`);
  assert.equal(convert({ imageMessage: { fileLength: long(MAX_MEDIA_BYTES + 1) } })?.message.text, OVERSIZED_TEXT);
  assert.equal(convert({ imageMessage: { fileLength: MAX_MEDIA_BYTES } })?.media?.declaredBytes, MAX_MEDIA_BYTES);
});

test("toInbound: locations and contacts become lines of text", () => {
  assert.equal(convert({ locationMessage: { degreesLatitude: 51.5007, degreesLongitude: -0.1246, name: "x" } })?.message.text, "[Location: 51.5007, -0.1246]");
  assert.equal(convert({ liveLocationMessage: { degreesLatitude: 1, degreesLongitude: 2 } })?.message.text, "[Location: 1, 2]");
  assert.equal(convert({ locationMessage: { degreesLatitude: "1", degreesLongitude: 2 } }), null);
  const vcard = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada\r\nTEL;type=CELL;waid=447700900123:+44 7700 900123\r\nEND:VCARD";
  assert.equal(convert({ contactMessage: { displayName: "Ada\nLovelace", vcard } })?.message.text, "[Contact: Ada Lovelace, 447700900123]");
  assert.equal(convert({ contactMessage: { displayName: "Bob", vcard: "BEGIN:VCARD\nTEL:+1 (555) 010-0000\nEND:VCARD" } })?.message.text, "[Contact: Bob, +15550100000]");
  assert.equal(convert({ contactMessage: { displayName: "Nobody" } })?.message.text, "[Contact: Nobody]");
  assert.equal(
    convert({ contactsArrayMessage: { contacts: [{ displayName: "A", vcard: "waid=111111" }, { displayName: "B" }] } })?.message.text,
    "[Contact: A, 111111]\n[Contact: B]",
  );
});

test("toInbound: anything that is not a new message from a one-to-one chat is null", () => {
  for (const message of [
    { protocolMessage: { type: 0, key: { id: "X" } } },
    { protocolMessage: { type: 14, editedMessage: { conversation: "edited" } } },
    { reactionMessage: { text: "👍", key: { id: "X" } } },
    { pollUpdateMessage: {} },
    { conversation: "" },
    { senderKeyDistributionMessage: {} },
    {},
    null,
    "text",
  ]) {
    assert.equal(convert(message), null, JSON.stringify(message));
  }
  for (const chat of ["120363000000000000@g.us", "status@broadcast", "1234@broadcast", "1203630000@newsletter", "15550001:2@s.whatsapp.net", "@s.whatsapp.net", "abc@lid"]) {
    assert.equal(convert({ conversation: "hi" }, { chat }), null, chat);
  }
  assert.equal(toInbound({ key: { remoteJid: OWNER, id: null }, message: { conversation: "hi" } }, "", NOW), null);
  assert.equal(toInbound({ key: { remoteJid: OWNER, id: "x".repeat(201) }, message: { conversation: "hi" } }, "", NOW), null);
});

test("toInbound: text is capped at WhatsApp's own limit", () => {
  assert.equal(convert({ conversation: "a".repeat(MAX_INBOUND_TEXT + 10) })?.message.text.length, MAX_INBOUND_TEXT);
});

// ---- what is forwarded ----

const message = (chat: string, over: Partial<InboundMessage> = {}): InboundMessage => ({ chat, sender: "1", fromMe: false, id: "M1", timestampMs: NOW, text: "t", ...over });

test("classify: dedicated mode forwards owners in full, counts strangers, previews during a pairing, drops its own and groups", () => {
  const cases: Array<[string, InboundMessage, Partial<FilterContext>, string]> = [
    ["owner", message(OWNER), {}, "full"],
    ["owner by linked id", message(OWNER_LID), {}, "full"],
    ["own message", message(OWNER, { fromMe: true }), {}, "drop"],
    ["stranger", message(STRANGER), {}, "marker"],
    ["stranger while pairing", message(STRANGER), { pairingUntil: NOW + 1 }, "preview"],
    ["stranger after the pairing closed", message(STRANGER), { pairingUntil: NOW }, "marker"],
    ["group", message("1203630000@g.us"), { isOwner: () => true }, "drop"],
    ["status", message("status@broadcast"), { isOwner: () => true }, "drop"],
  ];
  for (const [name, input, over, verdict] of cases) assert.equal(classify(input, ctx(over)), verdict, name);
});

test("classify: message-yourself mode reads only the self-chat, in either id form, and skips its own sends", () => {
  const self = ctx({ mode: "self", isOwner: (chat) => chat === SELF || chat === SELF_LID, sentIds: new Set(["SENT1"]) });
  assert.equal(classify(message(OWNER), self), "drop", "another chat, even an owner's");
  assert.equal(classify(message(STRANGER), { ...self, pairingUntil: NOW + 1 }), "drop", "another chat while pairing");
  assert.equal(classify(message(SELF, { fromMe: true }), self), "full");
  assert.equal(classify(message(SELF_LID, { fromMe: true }), self), "full");
  assert.equal(classify(message(SELF, { fromMe: true, id: "SENT1" }), self), "drop");
  assert.equal(classify(message(SELF, { fromMe: true }), { ...self, isOwner: () => false }), "marker");
  assert.equal(classify(message(SELF, { fromMe: true }), { ...self, isOwner: () => false, pairingUntil: NOW + 1 }), "preview");
  assert.equal(classify(message(SELF), { ...self, ownIds: [] }), "drop", "before the account's ids are known");
});

test("shape: a preview is the first 64 characters and a marker is bare; neither carries media or a quoted id", () => {
  const full = message(STRANGER, {
    text: "😀".repeat(70),
    quotedId: "Q",
    media: { kind: "image", path: "/x/y/z.jpg", name: "z.jpg", mime: "image/jpeg", bytes: 1 },
  });
  assert.deepEqual(shape(full, "preview"), { chat: STRANGER, sender: "1", fromMe: false, id: "M1", timestampMs: NOW, text: "😀".repeat(64) });
  assert.deepEqual(shape(full, "marker"), { chat: STRANGER, sender: "1", fromMe: false, id: "M1", timestampMs: NOW, text: "" });
  assert.equal(shape(full, "full"), full);
  assert.equal(shape(full, "drop"), null);
  assert.equal(firstChars("ab😀cd", 3), "ab😀");
});

test("staleness: a message up to ten minutes older than the connection is kept, an older one is dropped", () => {
  assert.equal(isStale(NOW - STALE_MS, NOW), false);
  assert.equal(isStale(NOW - STALE_MS - 1, NOW), true);
  assert.equal(isStale(NOW + 5_000, NOW), false);
  // A stale message from an owner is counted for its chat, never forwarded; from a stranger it is dropped.
  assert.deepEqual(planInbound(wa({ conversation: "old" }, { seconds: (NOW - 3_600_000) / 1_000 }), inboundCtx()), { missed: OWNER });
  assert.equal(planInbound(wa({ conversation: "old" }, { chat: STRANGER, seconds: (NOW - 3_600_000) / 1_000 }), inboundCtx()), null);
  assert.equal(planned(wa({ conversation: "recent" }, { seconds: (NOW - 300_000) / 1_000 }))?.message.text, "recent");
});

test("planInbound: a download is planned only for a message forwarded in full", () => {
  const image = { imageMessage: { mimetype: "image/png", caption: "secret caption", fileLength: 5, contextInfo: { stanzaId: "Q" } } };
  assert.equal(planned(wa(image))?.media?.kind, "image");
  const counted = planInbound(wa(image, { chat: STRANGER }), inboundCtx());
  assert.deepEqual(counted, { message: { chat: STRANGER, sender: "15559999", fromMe: false, id: "ID1", timestampMs: NOW, text: "" } });
  const previewed = planInbound(wa(image, { chat: STRANGER }), inboundCtx({ pairingUntil: NOW + 60_000 }));
  assert.deepEqual(previewed, { message: { chat: STRANGER, sender: "15559999", fromMe: false, id: "ID1", timestampMs: NOW, text: "secret caption" } });
});

// ---- the download path ----

function bytes(count: number, chunk = 64 * 1024): Readable {
  const block = Buffer.alloc(chunk, 7);
  return Readable.from(
    (function* () {
      for (let sent = 0; sent < count; sent += chunk) yield sent + chunk <= count ? block : block.subarray(0, count - sent);
    })(),
  );
}

function allFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

test("an image from a chat that is not an owner's is never downloaded and leaves no file under the attachments folder", async () => {
  // processInbound is the worker's whole handling of a message; the download function is the only way it can fetch bytes.
  const image = wa({ imageMessage: { mimetype: "image/jpeg", caption: "hi", fileLength: 100 } }, { chat: STRANGER });
  const calls: string[] = [];
  const download = async () => {
    calls.push("download");
    return bytes(100);
  };
  const counted = await processed(image, inboundCtx(), download);
  const previewed = await processed(image, inboundCtx({ pairingUntil: NOW + 60_000 }), download);
  const selfMode = await processed(wa({ imageMessage: { mimetype: "image/jpeg" } }, { chat: OWNER }), inboundCtx({ mode: "self" }), download);
  assert.equal(counted?.text, "");
  assert.equal(counted?.media, undefined);
  assert.equal(previewed?.text, "hi");
  assert.equal(previewed?.media, undefined);
  assert.equal(selfMode, null);
  assert.deepEqual(calls, []);
  assert.deepEqual(readdirSync(attachments), []);
});

test("an owner's image is saved under <attachments>/<uuid>/<safe name>", async () => {
  const result = await processed(wa({ imageMessage: { mimetype: "image/png", caption: "plot", fileLength: 3_000 } }), inboundCtx(), async () => bytes(3_000));
  assert.ok(result?.media);
  assert.equal(result.text, "plot");
  assert.equal(result.media.kind, "image");
  assert.equal(result.media.name, "image.png");
  assert.equal(result.media.bytes, 3_000);
  assert.ok(result.media.path.startsWith(attachments + sep));
  const [folder, name] = result.media.path.slice(attachments.length + 1).split(sep);
  assert.match(folder, /^[0-9a-f-]{36}$/);
  assert.equal(name, "image.png");
  assert.equal(readFileSync(result.media.path).length, 3_000);
  const voice = await processed(wa({ audioMessage: { ptt: true, seconds: 3, mimetype: "audio/ogg" } }), inboundCtx(), async () => bytes(10));
  assert.equal(voice?.media?.durationMs, 3_000);
});

test("a download that passes 20 MB despite a small declared size is cut off and its partial file deleted", async () => {
  const result = await processed(wa({ documentMessage: { mimetype: "application/pdf", fileLength: 10 } }), inboundCtx(), async () => bytes(MAX_MEDIA_BYTES + 1, 1024 * 1024));
  assert.equal(result?.media, undefined);
  assert.equal(result?.text, OVERSIZED_TEXT);
  assert.deepEqual(allFiles(attachments), []);
  assert.deepEqual(readdirSync(attachments), []);
});

test("a failed or missing download says so and leaves nothing behind", async () => {
  const failing = new Readable({
    read() {
      this.push(Buffer.alloc(10));
      this.destroy(new Error("network"));
    },
  });
  const broken = await processed(wa({ imageMessage: { caption: "x" } }), inboundCtx(), async () => failing);
  assert.equal(broken?.text, `x\n\n${NOT_DOWNLOADED_TEXT}`);
  const refused = await processed(wa({ imageMessage: {} }), inboundCtx(), async () => {
    throw new Error("expired");
  });
  assert.equal(refused?.text, NOT_DOWNLOADED_TEXT);
  const noFolder = await processed(wa({ imageMessage: {} }), inboundCtx({ attachmentsDir: null }), async () => bytes(1));
  assert.equal(noFolder?.text, NOT_DOWNLOADED_TEXT);
  const hung = await processed(wa({ imageMessage: {} }), inboundCtx(), async () => new Readable({ read() {} }), 50);
  assert.equal(hung?.text, NOT_DOWNLOADED_TEXT);
  assert.deepEqual(readdirSync(attachments), []);
});

test("saveMedia: the limit is on the bytes received", async () => {
  await assert.rejects(saveMedia(bytes(11, 4), attachments, "a.bin", 10), MediaTooLargeError);
  assert.deepEqual(readdirSync(attachments), []);
  const saved = await saveMedia(bytes(10, 4), attachments, "a.bin", 10);
  assert.equal(saved.bytes, 10);
  assert.ok(existsSync(saved.path));
});

// ---- file names ----

test("safeFileName: no separators, dots, control or reserved characters, device names or runaway lengths", () => {
  const cases: Array<[string | undefined, string | undefined, string]> = [
    ["report.pdf", "application/pdf", "report.pdf"],
    ["../../etc/passwd", "text/plain", "passwd.txt"],
    ["..\\..\\boot.ini", undefined, "boot.ini"],
    ["..", "image/png", "image.png"],
    ["...hidden", "image/png", "image.png"],
    ["..hidden.pdf", "image/png", "hidden.png"],
    ["trailing. . .", "image/png", "trailing.png"],
    ["a\u0000b\u001fc\u007f.pdf", "application/pdf", "a_b_c_.pdf"],
    ['what<>:"|?*.pdf', "application/pdf", "what_______.pdf"],
    ["CON", "text/plain", "_CON.txt"],
    ["con.tar", "application/zip", "_con.zip"],
    ["lpt1", undefined, "_lpt1.bin"],
    ["COM¹.txt", undefined, "_COM¹.txt"],
    ["notes.DOCX", "application/x-unknown", "notes.docx"],
    ["run.e x e", undefined, "run.bin"],
    ["plain", undefined, "plain.bin"],
    [undefined, "audio/ogg; codecs=opus", "image.ogg"],
    ["Résumé (final).pdf", "application/pdf", "Résumé (final).pdf"],
  ];
  for (const [original, mime, expected] of cases) assert.equal(safeFileName(original, mime, "image"), expected, String(original));
  const longName = safeFileName(`${"x".repeat(500)}.pdf`, "application/pdf", "document");
  assert.equal(longName, `${"x".repeat(80)}.pdf`);
});

// ---- connections ----

test("closeReasonFor maps every Baileys close code", () => {
  const table: Array<[number | undefined, string]> = [
    [401, "logged-out"],
    [405, "outdated"],
    [440, "replaced"],
    [403, "refused"],
    [411, "refused"],
    [515, "restart"],
    [500, "lost"],
    [408, "lost"],
    [428, "lost"],
    [503, "lost"],
    [undefined, "lost"],
  ];
  for (const [status, reason] of table) assert.equal(closeReasonFor(status), reason, String(status));
});

test("mayRestart: three restart-required reconnects a minute, then no more", () => {
  assert.equal(mayRestart([], NOW), true);
  assert.equal(mayRestart([NOW - 10, NOW - 5], NOW), true);
  assert.equal(mayRestart([NOW - 30, NOW - 20, NOW - 10], NOW), false);
  assert.equal(mayRestart([NOW - 60_000, NOW - 20, NOW - 10], NOW), true);
});

test("ownChatIds: the account's own ids without their device part", () => {
  assert.deepEqual(ownChatIds({ id: "15551234:12@s.whatsapp.net", lid: "987654321098765:12@lid" }), [SELF, SELF_LID]);
  assert.deepEqual(ownChatIds({ id: "15551234@c.us" }), [SELF]);
  assert.deepEqual(ownChatIds({ id: "nonsense" }), []);
  assert.deepEqual(ownChatIds(undefined), []);
});

// ---- the other id form ----

const onlyPhone = (chat: string) => chat === OWNER;
const onlyLid = (chat: string) => chat === OWNER_LID;

test("toInbound: the other id form is kept for a message this account did not send, without its device part", () => {
  assert.equal(toInbound(wa({ conversation: "x" }, { chat: OWNER_LID, alt: "15550001:3@s.whatsapp.net" }), "", NOW)?.message.chatAlt, OWNER);
  assert.equal(toInbound(wa({ conversation: "x" }, { chat: OWNER, alt: OWNER_LID }), "", NOW)?.message.chatAlt, OWNER_LID);
  // Baileys gives a message sent from another of this account's devices the sender's (own) other form: not the chat's.
  assert.equal(toInbound(wa({ conversation: "x" }, { chat: OWNER_LID, alt: OWNER, fromMe: true }), "", NOW)?.message.chatAlt, undefined);
  for (const alt of ["120363000000000000@g.us", "status@broadcast", "abc@lid", OWNER_LID]) {
    assert.equal(toInbound(wa({ conversation: "x" }, { chat: OWNER_LID, alt }), "", NOW)?.message.chatAlt, undefined, alt);
  }
});

test("ownerOf: the owner's recorded id, from either form in dedicated mode and from any own id in message-yourself mode", () => {
  const phone = ctx({ isOwner: onlyPhone });
  const lid = ctx({ isOwner: onlyLid });
  assert.equal(ownerOf({ chat: OWNER_LID, chatAlt: OWNER, fromMe: false }, phone), OWNER);
  assert.equal(ownerOf({ chat: OWNER, chatAlt: OWNER_LID, fromMe: false }, lid), OWNER_LID);
  assert.equal(ownerOf({ chat: OWNER, fromMe: false }, phone), OWNER);
  assert.equal(ownerOf({ chat: OWNER_LID, fromMe: false }, phone), null, "no other form given");
  assert.equal(ownerOf({ chat: STRANGER, chatAlt: OWNER, fromMe: true }, phone), null, "never from a message this account sent");
  assert.equal(ownerOf({ chat: STRANGER, chatAlt: "120363000000000000@g.us", fromMe: false }, ctx({ isOwner: () => true })), STRANGER);
  assert.equal(ownerOf({ chat: "19990001@s.whatsapp.net", chatAlt: "120363000000000000@g.us", fromMe: false }, ctx({ isOwner: (chat) => chat.endsWith("@g.us") })), null);

  const self = (isOwner: (chat: string) => boolean) => ctx({ mode: "self", isOwner });
  assert.equal(ownerOf({ chat: SELF_LID, fromMe: true }, self((chat) => chat === SELF)), SELF);
  assert.equal(ownerOf({ chat: SELF, fromMe: true }, self((chat) => chat === SELF_LID)), SELF_LID);
  assert.equal(ownerOf({ chat: SELF, fromMe: true, chatAlt: OWNER }, self(onlyPhone)), null, "chatAlt is not consulted in message-yourself mode");
  assert.equal(ownerOf({ chat: OWNER, fromMe: false }, self(onlyPhone)), null, "another chat, even an owner's");
});

test("planInbound: an owner's message under the other id form is forwarded in full, with its download planned", () => {
  const image = { imageMessage: { mimetype: "image/png", caption: "plot", fileLength: 5 } };
  const plan = planned(wa(image, { chat: OWNER_LID, alt: OWNER }), inboundCtx({ isOwner: onlyPhone }));
  assert.equal(plan?.media?.kind, "image");
  assert.equal(plan?.message.text, "plot");
  assert.equal(plan?.message.chatAlt, OWNER, "the box renames it to the recorded id");
  // A stranger's counted marker carries no other form.
  assert.equal(planned(wa(image, { chat: STRANGER, alt: "19990001@lid" }), inboundCtx({ isOwner: onlyPhone }))?.message.chatAlt, undefined);
});

// ---- the offline backlog ----

test("the worker reads live and backlog upserts alike, and nothing else", () => {
  assert.equal(readsUpsert("notify"), true);
  assert.equal(readsUpsert("append"), true);
  for (const type of ["prepend", "last", undefined, null, ""]) assert.equal(readsUpsert(type), false, String(type));
});

test("a backlog delivered as append: fresh messages are forwarded by the usual rules, stale ones from owners are counted per chat", async () => {
  // What the worker does with one `messages.upsert` of type "append", minus the socket.
  const connectedAt = NOW;
  const hourAgo = (NOW - 3_600_000) / 1_000;
  const batch = [
    wa({ conversation: "fresh from owner" }, { id: "A1", seconds: (NOW - 60_000) / 1_000 }),
    wa({ conversation: "fresh from stranger" }, { chat: STRANGER, id: "A2", seconds: (NOW - 60_000) / 1_000 }),
    wa({ conversation: "old 1" }, { id: "A3", seconds: hourAgo }),
    wa({ conversation: "old 2" }, { chat: OWNER_LID, alt: OWNER, id: "A4", seconds: hourAgo }),
    wa({ imageMessage: { mimetype: "image/png", fileLength: 5 } }, { id: "A5", seconds: hourAgo }),
    wa({ conversation: "old from stranger" }, { chat: STRANGER, id: "A6", seconds: hourAgo }),
  ];
  assert.equal(readsUpsert("append"), true);
  const forwarded: InboundMessage[] = [];
  const missed = new Map<string, number>();
  const downloads: string[] = [];
  const download: Download = async (raw) => {
    downloads.push(String(raw.key?.id));
    return bytes(5);
  };
  for (const raw of batch) {
    const handled = await processInbound(raw, inboundCtx({ isOwner: onlyPhone, connectedAt }), download);
    if (handled === null) continue;
    if ("missed" in handled) missed.set(handled.missed, (missed.get(handled.missed) ?? 0) + 1);
    else forwarded.push(handled.message);
  }
  assert.deepEqual(forwarded, [
    { chat: OWNER, sender: "15550001", fromMe: false, id: "A1", timestampMs: NOW - 60_000, text: "fresh from owner" },
    { chat: STRANGER, sender: "15559999", fromMe: false, id: "A2", timestampMs: NOW - 60_000, text: "" },
  ]);
  assert.deepEqual(downloads, [], "nothing stale is downloaded");
  // Counted under the recorded id, with no content or ids; when the counts go to the box is tested in whatsapp-missed.test.ts.
  assert.deepEqual([...missed], [[OWNER, 3]]);
});

test("message-yourself mode counts stale notes to self under the self-chat", () => {
  const old = (NOW - 3_600_000) / 1_000;
  const self = inboundCtx({ mode: "self", isOwner: (chat) => chat === SELF });
  assert.deepEqual(planInbound(wa({ conversation: "x" }, { chat: SELF_LID, fromMe: true, seconds: old }), self), { missed: SELF });
  assert.equal(planInbound(wa({ conversation: "x" }, { chat: OWNER, seconds: old }), self), null, "another chat");
});

test("missedText: singular and plural, and a count over 999 is 'many'", () => {
  assert.equal(missedText(1), "I was offline when you sent 1 message, so I didn't act on it. Send it again if you still need to.");
  assert.equal(missedText(4), "I was offline when you sent 4 messages, so I didn't act on them. Send them again if you still need to.");
  assert.equal(missedText(999), "I was offline when you sent 999 messages, so I didn't act on them. Send them again if you still need to.");
  for (const count of [1_000, 1_000_000, Number.MAX_SAFE_INTEGER + 2, Number.POSITIVE_INFINITY, Number.NaN, 2.5]) {
    assert.equal(missedText(count), "I was offline when you sent many messages, so I didn't act on them. Send them again if you still need to.", String(count));
  }
});

// ---- declared sizes ----

test("a declared file size that is not a safe whole number counts as over the limit", () => {
  const huge = { low: 0, high: 268_435_456, unsigned: true, toNumber: () => 2 ** 60 };
  for (const fileLength of [huge, "12345678901234567", -1, 1.5, Number.MAX_VALUE, "NaN", { toNumber: () => { throw new Error("x"); } }]) {
    const converted = convert({ documentMessage: { mimetype: "application/pdf", fileName: "a.pdf", fileLength } });
    assert.equal(converted?.media, undefined, JSON.stringify(fileLength));
    assert.equal(converted?.message.text, OVERSIZED_TEXT, JSON.stringify(fileLength));
  }
  // No declared size at all is not a reason to refuse: the download itself is capped.
  assert.equal(convert({ documentMessage: { mimetype: "application/pdf" } })?.media?.declaredBytes, null);
});

// ---- outbound ----

test("outboundContent: local files only, text as the caption, never both text and a caption", () => {
  const file = { path: "C:\\Users\\me\\report.pdf", name: "report.pdf", mime: "application/pdf" };
  assert.deepEqual(outboundContent({ text: "hi" }), { text: "hi", linkPreview: null });
  assert.throws(() => outboundContent({}), /Nothing to send/);
  assert.throws(() => outboundContent({ text: "" }), /Nothing to send/);
  assert.deepEqual(outboundContent({ text: "here", file }), { document: { url: file.path }, mimetype: "application/pdf", fileName: "report.pdf", caption: "here" });
  assert.deepEqual(outboundContent({ file: { ...file, caption: "c" } }), { document: { url: file.path }, mimetype: "application/pdf", fileName: "report.pdf", caption: "c" });
  assert.equal("caption" in outboundContent({ file }), false);
  assert.throws(() => outboundContent({ text: "here", file: { ...file, caption: "c" } }), /both text and a caption/);
  assert.deepEqual(outboundContent({ file: { path: "/tmp/a.png", name: "a.png", mime: "image/png" } }), { image: { url: "/tmp/a.png" }, mimetype: "image/png", jpegThumbnail: "" });
  for (const path of ["https://example.com/a.pdf", "http://x/a", "file:///C:/a.pdf", "data:application/pdf;base64,AA", "relative\\a.pdf", "a.pdf", ""]) {
    assert.throws(() => outboundContent({ file: { ...file, path } }), /file on this PC/, path);
  }
  for (const path of ["C:\\a.pdf", "d:/a.pdf", "C:/Users/me/a.pdf", "/home/me/a.pdf"]) assert.equal(isLocalPath(path), true, path);
});

test("isLocalPath: a network path is never a file on this PC", () => {
  // Opening one on Windows connects to the host over SMB, which is a network fetch and can leak credentials.
  const network = [
    "\\\\server\\share\\a.pdf",
    "//server/share/a.pdf",
    "\\\\?\\UNC\\server\\share\\a.pdf",
    "\\\\?\\C:\\a.pdf",
    "\\\\.\\C:\\a.pdf",
    "\\/server\\share\\a.pdf",
    "/\\server\\share\\a.pdf",
    "\\\\server",
  ];
  for (const path of network) {
    assert.equal(isLocalPath(path), false, path);
    assert.throws(() => outboundContent({ file: { path, name: "a.pdf", mime: "application/pdf" } }), /file on this PC/, path);
  }
});
