// Who may talk to the bots from a phone: the owners, each identified by the
// chat id recorded when they paired, with whether they may answer approvals
// from the phone (off until the app turns it on), and the per-chat state the router keeps
// (which bot the chat talks to, quiet mode, the last message's time). A phone
// becomes an owner by sending the six-digit pairing code the app shows. The
// code is a credential: it is drawn from node:crypto, compared in constant
// time, held in memory only, and cancelled after five wrong codes. Owners and
// chat states are saved, sealed when a key is available, on every change; the
// count of ignored messages, which a stranger can raise as often as they like,
// is saved with them, or on its own at most once every IGNORED_SAVE_MS and on
// flush(). A saved file that can't be read is never treated as empty.
import { randomInt, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { ChannelOwner } from "../../shared/channels";
import { readSealed, SealedUnreadableError, writeSealed } from "./sealed";

export const PAIRING_TTL_MS = 600_000;
/** Wrong codes, from chats that are not owners, that cancel an open pairing. */
export const MAX_WRONG_CODES = 5;
/** How long a change of the ignored count alone waits before it is written. */
export const IGNORED_SAVE_MS = 5_000;
const CODE_DIGITS = 6;
const CODE_RANGE = 1_000_000;

export interface ChatState {
  agentId: string | null;
  quietUntil: number;
  lastInboundAt: number;
}

const DEFAULT_CHAT: ChatState = { agentId: null, quietUntil: 0, lastInboundAt: 0 };

/** `approvals` is absent in a file saved before it existed: read as false. */
const ownerSchema = z.object({ chat: z.string().min(1), number: z.string(), pairedAt: z.number(), label: z.string(), approvals: z.boolean().optional(), pcApprovals: z.boolean().optional() });
const chatStateSchema = z.object({ agentId: z.string().nullable(), quietUntil: z.number(), lastInboundAt: z.number() });
/** The whole file: anything else is a file that can't be read, not an empty one. */
const storedSchema = z.object({
  owners: z.array(ownerSchema),
  chats: z.record(z.string(), chatStateSchema),
  ignored: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

interface Stored {
  owners: ChannelOwner[];
  chats: Record<string, ChatState>;
  ignored: number;
}

/** A fraction in [0, 1) from the system's secure random source, in steps of one millionth. */
const secureFraction = () => randomInt(CODE_RANGE) / CODE_RANGE;

/** A timer that does not keep the process alive. Returns a function that cancels it. */
const unrefTimer = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

export class Owners {
  private owners: ChannelOwner[];
  private chats: Map<string, ChatState>;
  private ignoredCount: number;
  /** The ignored count on disk is behind the one in memory. */
  private ignoredUnsaved = false;
  /** Set while a save of the ignored count alone is scheduled. */
  private cancelIgnoredSave: (() => void) | null = null;
  private code: { code: string; expiresAt: number } | null = null;
  private wrongCodes = 0;
  private cancelled = false;

  /**
   * `file`: <dataDir>/channels/owners.json. Throws SealedNoKeyError when the file is sealed and `key` is
   * null, and SealedUnreadableError when it exists but can't be opened with `key`, is not JSON, or is not
   * of the owners file's shape; the file is left as it is.
   */
  constructor(
    private readonly file: string,
    private readonly key: Buffer | null,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = secureFraction,
    private readonly setTimer: (fn: () => void, ms: number) => () => void = unrefTimer,
  ) {
    const loaded = parseStored(readSealed<unknown>(file, key));
    this.owners = loaded.owners;
    this.chats = new Map(Object.entries(loaded.chats));
    this.ignoredCount = loaded.ignored;
  }

  /** Six digits, zero-padded; replaces any earlier code and resets the wrong-code count. */
  startPairing(): { code: string; expiresAt: number } {
    this.code = { code: codeFrom(this.random()), expiresAt: this.now() + PAIRING_TTL_MS };
    this.wrongCodes = 0;
    this.cancelled = false;
    return { ...this.code };
  }

  /** The open pairing; null once expired, used or cancelled. */
  pairing(): { code: string; expiresAt: number } | null {
    if (this.code === null || this.now() >= this.code.expiresAt) return null;
    return { ...this.code };
  }

  /** True from the cancellation after too many wrong codes until the next startPairing(). */
  pairingCancelled(): boolean {
    return this.cancelled;
  }

  /**
   * True when `text`, with every character that is not a digit removed, is the
   * open code and `chat` is not yet an owner: the chat becomes an owner and the
   * code is used up. Six other digits from a chat that is not an owner count as
   * a wrong code; text with any other number of digits is not an attempt.
   */
  tryPair(chat: string, text: string): boolean {
    const open = this.pairing();
    if (open === null || this.isOwner(chat)) return false;
    const digits = text.replace(/\D/g, "");
    if (digits.length !== CODE_DIGITS) return false;
    if (!sameCode(digits, open.code)) {
      this.wrongCodes += 1;
      if (this.wrongCodes >= MAX_WRONG_CODES) {
        this.code = null;
        this.cancelled = true;
      }
      return false;
    }
    const number = numberOf(chat);
    const owner: ChannelOwner = { chat, number, pairedAt: this.now(), label: labelFor(chat, number), approvals: false, pcApprovals: false };
    this.code = null;
    this.save({ owners: [...this.owners, owner] });
    return true;
  }

  isOwner(chat: string): boolean {
    return this.owners.some((owner) => owner.chat === chat);
  }

  list(): ChannelOwner[] {
    return this.owners.map((owner) => ({ ...owner }));
  }

  /** Removes every owner with this number, and their chats' state. */
  remove(number: string): void {
    const removed = this.owners.filter((owner) => owner.number === number);
    if (removed.length === 0) return;
    const chats = new Map(this.chats);
    for (const owner of removed) chats.delete(owner.chat);
    this.save({ owners: this.owners.filter((owner) => owner.number !== number), chats });
  }

  /**
   * Whether every owner with this number may answer approvals from their phone (Settings → Reach, through
   * the gateway's changePhoneApprovals; nothing a phone sends reaches this). False when no owner has it.
   * Turned off, the second switch (approvals on this PC) goes off with it.
   */
  setApprovals(number: string, allowed: boolean): boolean {
    if (!this.owners.some((owner) => owner.number === number)) return false;
    this.save({ owners: this.owners.map((owner) => (owner.number === number ? { ...owner, approvals: allowed, ...(allowed ? {} : { pcApprovals: false }) } : owner)) });
    return true;
  }

  /** Whether the chat is an owner's that turned approvals from the phone on. */
  approvesFromPhone(chat: string): boolean {
    return this.owners.some((owner) => owner.chat === chat && owner.approvals === true);
  }

  /**
   * Whether every owner with this number may also approve commands and file edits on this PC from their phone
   * (Settings → Reach, the box on this PC only, through the gateway's changePhonePcApprovals). False when no owner has it.
   */
  setPcApprovals(number: string, allowed: boolean): boolean {
    if (!this.owners.some((owner) => owner.number === number)) return false;
    this.save({ owners: this.owners.map((owner) => (owner.number === number ? { ...owner, pcApprovals: allowed } : owner)) });
    return true;
  }

  /** Whether the chat is an owner's with both switches on: approvals from the phone, and of commands and file edits on this PC. */
  approvesPcFromPhone(chat: string): boolean {
    return this.owners.some((owner) => owner.chat === chat && owner.approvals === true && owner.pcApprovals === true);
  }

  ignored(): number {
    return this.ignoredCount;
  }

  /** Counted in memory at once; written within IGNORED_SAVE_MS, with the next other change, or on flush(). */
  countIgnored(): void {
    this.ignoredCount = Math.min(Number.MAX_SAFE_INTEGER, this.ignoredCount + 1);
    this.ignoredUnsaved = true;
    if (this.cancelIgnoredSave !== null) return;
    this.cancelIgnoredSave = this.setTimer(() => {
      this.cancelIgnoredSave = null;
      try {
        this.flush();
      } catch {
        // Not written this time: the next count, change or flush() tries again.
      }
    }, IGNORED_SAVE_MS);
  }

  /** Writes an ignored count not yet on disk (the box is stopping). A failed write is thrown. */
  flush(): void {
    if (!this.ignoredUnsaved) return;
    this.save({});
  }

  /** Forgets that the ignored count is not yet on disk, without writing it (the files are being deleted). */
  discardPending(): void {
    this.cancelIgnoredSave?.();
    this.cancelIgnoredSave = null;
    this.ignoredUnsaved = false;
  }

  chat(chat: string): ChatState {
    return { ...(this.chats.get(chat) ?? DEFAULT_CHAT) };
  }

  setChat(chat: string, patch: Partial<ChatState>): void {
    const next = this.chat(chat);
    if (patch.agentId !== undefined) next.agentId = patch.agentId;
    if (patch.quietUntil !== undefined) next.quietUntil = patch.quietUntil;
    if (patch.lastInboundAt !== undefined) next.lastInboundAt = patch.lastInboundAt;
    this.save({ chats: new Map(this.chats).set(chat, next) });
  }

  /** Writes the changed state, then keeps it, so a failed write leaves memory as it was on disk. */
  private save(change: { owners?: ChannelOwner[]; chats?: Map<string, ChatState>; ignored?: number }): void {
    const owners = change.owners ?? this.owners;
    const chats = change.chats ?? this.chats;
    const ignored = change.ignored ?? this.ignoredCount;
    const stored: Stored = { owners, chats: Object.fromEntries(chats), ignored };
    writeSealed(this.file, this.key, stored);
    this.owners = owners;
    this.chats = chats;
    this.ignoredCount = ignored;
    // The count went with it.
    this.discardPending();
  }
}

/** What was read from disk (an owner listed twice is kept once); no file is empty, a file of another shape throws. */
function parseStored(raw: unknown): Stored {
  if (raw === null) return { owners: [], chats: {}, ignored: 0 };
  const parsed = storedSchema.safeParse(raw);
  if (!parsed.success) throw new SealedUnreadableError();
  const owners: ChannelOwner[] = [];
  for (const owner of parsed.data.owners) if (!owners.some((known) => known.chat === owner.chat)) owners.push({ ...owner, approvals: owner.approvals === true, pcApprovals: owner.pcApprovals === true });
  return { owners, chats: { ...parsed.data.chats }, ignored: parsed.data.ignored };
}

/** Six digits from a fraction in [0, 1); a value at the very top of the range gives 999999, never seven digits. */
function codeFrom(fraction: number): string {
  const value = Math.round(fraction * CODE_RANGE);
  if (!Number.isFinite(value)) throw new Error("The pairing code's random source gave no number.");
  return String(Math.min(CODE_RANGE - 1, Math.max(0, value))).padStart(CODE_DIGITS, "0");
}

function sameCode(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The digits before the first ":" or "@" of a chat id. */
function numberOf(chat: string): string {
  return chat.split(/[:@]/, 1)[0].replace(/\D/g, "");
}

/** A phone-number id shows as the number; a linked id is not a phone number, so only its last four digits show. */
function labelFor(chat: string, number: string): string {
  return chat.endsWith("@s.whatsapp.net") ? `+${number}` : `Phone …${number.slice(-4)}`;
}
