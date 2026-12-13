// The types every messaging channel shares: what a channel adapter offers the
// box, the messages that flow through it, and the state the app shows in
// Settings. Only WhatsApp (as a linked device) exists today.

export type ChannelId = "whatsapp-linked";

/** A chat on a channel. `chat` is the channel's own chat id. */
export interface ChatRef {
  channel: ChannelId;
  chat: string;
}

export interface InboundMessage {
  /** The channel's own chat id. */
  chat: string;
  /** Digits only. */
  sender: string;
  fromMe: boolean;
  id: string;
  timestampMs: number;
  text: string;
  /** `durationMs`: a voice note's length, as WhatsApp reports it, when it does. */
  media?: { kind: "image" | "document" | "voice"; path: string; name: string; mime: string; bytes: number; durationMs?: number };
  quotedId?: string;
}

export interface Outbound {
  text?: string;
  file?: { path: string; name: string; mime: string; caption?: string };
}

/**
 * Why a channel is in its state, for the page to choose what it offers (`detail` is the sentence shown):
 * "connecting" a stored session is starting; "reconnecting" a stored session lost its connection and is
 * being retried; "logged-out" WhatsApp unlinked the device; "qr-timeout" a linking code was not scanned in
 * time; "replaced", "refused", "outdated" WhatsApp closed the link for that reason; "unreadable" a saved file
 * (the owners or the session) exists but can't be read or opened here, and only a reset goes past it.
 */
export type ChannelReason = "connecting" | "reconnecting" | "logged-out" | "qr-timeout" | "replaced" | "refused" | "outdated" | "unreadable";

export interface ChannelStatus {
  state: "off" | "pairing" | "connected" | "error";
  qr?: string;
  number?: string;
  detail?: string;
  reason?: ChannelReason;
}

export interface ChannelContext {
  onInbound(message: InboundMessage): void;
  onStatus(status: ChannelStatus): void;
}

export interface ChannelAdapter {
  readonly id: ChannelId;
  readonly capabilities: {
    maxText: number;
    buttons: "none" | "three" | "list";
    voiceNotes: boolean;
    windowHours: number | null;
  };
  start(ctx: ChannelContext): Promise<void>;
  stop(): Promise<void>;
  status(): ChannelStatus;
  send(chat: ChatRef, out: Outbound): Promise<void>;
  /** Shows (or stops showing) that the bot is typing in the chat. Optional; a failure is ignored. */
  setTyping?(chat: ChatRef, on: boolean): void | Promise<void>;
}

/**
 * A phone allowed to reach the bots. An owner is identified by `chat`, the full
 * chat id recorded when they paired (WhatsApp may address the same person by a
 * phone-number id or a linked id, so numbers are never compared). `number` is
 * the digits before the `@` of that chat id, for display and for removing an
 * owner by number; never for deciding whether a chat is an owner.
 */
export interface ChannelOwner {
  chat: string;
  number: string;
  pairedAt: number;
  label: string;
  /**
   * The phone may answer the approval requests a phone may answer (box/phone-approvals.ts) with the code
   * its notice carries. False until turned on in Settings → Reach; an owner saved before it existed is false.
   */
  approvals: boolean;
  /**
   * With `approvals` on, the phone may also approve commands and file edits on this PC (the box on this PC
   * only: shared/phone-pc-approvals.ts). False until turned on in Settings → Reach; an owner saved before it existed is false.
   */
  pcApprovals: boolean;
}

export interface ChannelsState {
  whatsapp: ChannelStatus & { mode: "dedicated" | "self" };
  /** The box runs on this PC (not a server): only then can a phone approve commands and file edits on it. */
  onThisPc: boolean;
  owners: ChannelOwner[];
  pairing: { code: string; expiresAt: number } | null;
  ignored: number;
  /** The last pairing was cancelled after too many wrong codes (until a new one starts). */
  pairingCancelled: boolean;
}

/**
 * What a paired phone can send, one line per command: the router's /help reply (the lines joined)
 * and the list under "From your phone you can" in Settings → Reach.
 */
export const PHONE_COMMANDS: readonly string[] = [
  "/bots — list your bots",
  "/bot <name> — switch bot",
  "/status — what the current bot is doing",
  "/stop — stop it",
  "/new — start a fresh conversation",
  "/compact — summarise earlier messages",
  "/quiet 2h — no unasked messages for a while",
];
