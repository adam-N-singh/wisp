// The messages the box and the WhatsApp worker exchange over the worker's IPC
// channel. The box sends `ToWorker` with `child.send`; the worker answers with
// `FromWorker` through `process.send`. Each side parses what it receives with
// these schemas, so a malformed message is dropped rather than acted on.
import { z } from "zod";
import type { InboundMessage as SharedInboundMessage } from "../../../shared/channels";

/** WhatsApp's own limit on a text message, in characters. */
export const MAX_INBOUND_TEXT = 65_536;
/** Inbound media is accepted up to 20 MB (MiB). */
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;

const chatId = z.string().min(1).max(200);
const messageId = z.string().min(1).max(200);

/** A message from a one-to-one chat, as the worker forwards it (see filters.ts for what is forwarded). */
export const inboundMessage = z.object({
  chat: chatId,
  /**
   * The same chat's other id (phone-number id or linked id), when WhatsApp gives
   * one for a message this account did not send. Used to recognise an owner
   * recorded under the other form; never passed on to the router.
   */
  chatAlt: chatId.optional(),
  /** Digits only. */
  sender: z.string().max(40),
  fromMe: z.boolean(),
  id: messageId,
  timestampMs: z.number().finite(),
  text: z.string().max(MAX_INBOUND_TEXT),
  media: z
    .object({
      kind: z.enum(["image", "document", "voice"]),
      path: z.string().min(1).max(1_000),
      name: z.string().min(1).max(200),
      mime: z.string().min(1).max(200),
      bytes: z.number().int().min(0).max(MAX_MEDIA_BYTES),
      durationMs: z.number().finite().min(0).optional(),
    })
    .optional(),
  quotedId: messageId.optional(),
});
export type InboundMessage = z.infer<typeof inboundMessage>;

// The worker's message must be a valid shared InboundMessage: this fails to compile if the two drift apart.
const _compatible: (message: InboundMessage) => SharedInboundMessage = (message) => message;
void _compatible;

const ownerChats = z.array(chatId).max(1_000);
/** A time in milliseconds until which a pairing code is open, or null when none is. */
const pairingUntil = z.number().finite().nullable();

export const toWorker = z.discriminatedUnion("type", [
  /** `auth`: the serialized session, or null to pair. `owners`: the owners' chat ids. */
  z.object({ type: z.literal("start"), auth: z.string().nullable(), mode: z.enum(["dedicated", "self"]), owners: ownerChats, pairingUntil }),
  z.object({
    type: z.literal("send"),
    id: messageId,
    to: chatId,
    text: z.string().max(MAX_INBOUND_TEXT).optional(),
    file: z
      .object({ path: z.string().min(1).max(1_000), name: z.string().min(1).max(200), mime: z.string().min(1).max(200), caption: z.string().max(MAX_INBOUND_TEXT).optional() })
      .optional(),
  }),
  /** Shows or stops "typing…" in a chat. */
  z.object({ type: z.literal("typing"), chat: chatId, on: z.boolean() }),
  /** The owners' chat ids, whenever they change. */
  z.object({ type: z.literal("owners"), chats: ownerChats }),
  /** Whether a pairing is open: until when, or null. */
  z.object({ type: z.literal("pairing"), until: pairingUntil }),
  z.object({ type: z.literal("logout") }),
  z.object({ type: z.literal("stop") }),
]);
export type ToWorker = z.infer<typeof toWorker>;

/** `refused`: WhatsApp will not take this device (forbidden, multi-device mismatch); retrying cannot fix it. */
export const CLOSE_REASONS = ["logged-out", "outdated", "replaced", "refused", "lost"] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];

export const fromWorker = z.discriminatedUnion("type", [
  /** The raw QR payload. */
  z.object({ type: z.literal("qr"), qr: z.string().min(1).max(4_000) }),
  /** `number`: digits only, no "+". `ownIds`: the account's own chat ids (phone-number id and linked id). */
  z.object({ type: z.literal("open"), number: z.string().max(40), ownIds: z.array(chatId).max(4) }),
  z.object({ type: z.literal("close"), reason: z.enum(CLOSE_REASONS), detail: z.string().max(200) }),
  /** The whole session, serialized; sent after every change, at most once a second. */
  z.object({ type: z.literal("auth"), auth: z.string().min(1) }),
  z.object({ type: z.literal("message"), message: inboundMessage }),
  /** `messageId`: WhatsApp's id for the sent message, when it was sent. */
  z.object({ type: z.literal("sent"), id: messageId, ok: z.boolean(), messageId: messageId.optional(), error: z.string().max(200).optional() }),
  /**
   * Messages in an owner's chat that were too old when they arrived (offline backlog) and were not forwarded: a count,
   * no content. A chat can be reported again for old messages that arrive after its last report; the adapter sends at
   * most 3 notes per chat per connection (MISSED_NOTES_PER_CHAT).
   */
  z.object({ type: z.literal("missed"), chat: chatId, count: z.number().int().min(1).max(1_000_000) }),
]);
export type FromWorker = z.infer<typeof fromWorker>;
