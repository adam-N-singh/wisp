// Between the messaging channels and the bots: a message from a paired phone
// becomes a turn on the chat's bot, and the phone's commands ("/bots", "/stop",
// …) are answered here. A message from anyone else is counted and otherwise
// ignored, unless it is the pairing code: nothing about it is kept, logged or
// answered. The router reaches the harness only through the methods listed in
// RouterDeps (a phone answers a bot's question only by sending a message, which
// the harness takes as the answer). It settles a permission request only through
// `approvals`, for an owner who turned approvals from the phone on, when the
// request is of a kind a phone may answer: the notice then carries a code made
// for that request and chat, and only "yes <code>" or "no <code>" from that chat,
// within PHONE_CODE_TTL_MS, allows the request once or refuses it. Codes live in
// memory only and are never logged.
//
// Outbound, the phone is told how a turn it started ended (from the turn's own
// outcome, never from the newest message), the questions and approvals of a turn
// its prompt is in or of one no one started in the app (an automation's, a task
// thread's), and the results of automations set to be delivered there. A turn
// started in the app with no phone's prompt in it sends no phone anything. Nothing
// goes to a chat that is not an owner's at the moment it is sent.
//
// An owner's photo or document rides with the burst it arrived in, as the app
// sends an attachment; a voice note is transcribed and sent as a voice memo, as
// the app's own are. A chat's voice notes are transcribed one at a time, and
// what the chat sends meanwhile waits behind them, so the bot hears it all in
// the order it was sent.
//
// Inbound text is untrusted. Every path here catches its own failures, so a
// message can neither throw out of inbound() nor leave a promise rejected, and
// nothing the harness calls (a turn's end, its activity) or a timer runs throws.
import { randomInt } from "node:crypto";
import { rmdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { COMPACT_BUSY, compactInfo } from "../../shared/compact";
import { type ChannelAdapter, type ChannelId, type ChannelStatus, type ChatRef, type InboundMessage, PHONE_COMMANDS } from "../../shared/channels";
import { type AgentSummary, type LocalToolAction, type LocalToolPermissionAsk, MAIN_SESSION, type ResultDelivery, type SendMessageEntry, type VoiceMemo, type VoiceTranscription, type Widget } from "../../shared/model";
import type { ActivityPayload, Harness, TurnOutcome } from "../harness";
import { CommandError } from "../http";
import { commandNames, promptCommand } from "../skills";
import type { BoxStore } from "../store";
import { VoiceError } from "../voice";
import { chunkText, toWhatsAppText } from "./format";
import type { Owners } from "./owners";
import { STALE_MS } from "./whatsapp-linked/filters";

/** How long the router waits for more of a burst before submitting it, and between the chunks of one reply. */
export const DEBOUNCE_MS = 500;
/** The inbound message ids kept per owner's chat, to drop a message delivered again. */
const SEEN_IDS = 500;
/** The most text one prompt carries: more in a burst is submitted as a prompt of its own. */
const MAX_PROMPT_CHARS = 200_000;
/** The longest /quiet. */
const MAX_QUIET_MS = 365 * 24 * 3_600_000;
/** How much of what the user typed a reply repeats back. */
const ECHO_CHARS = 60;
/** How much of an approval's target a phone is shown: a command with a token in it must not land whole in WhatsApp history. */
const TARGET_CHARS = 80;
/** How often "typing" is shown again while a phone's turn runs, and for how long at most in one turn. */
export const TYPING_EVERY_MS = 10_000;
export const TYPING_MAX_MS = 15 * 60_000;
/** Messages for one chat kept while they can't be sent, and for how long. */
const QUEUE_MAX = 20;
const QUEUE_TTL_MS = 10 * 60_000;
/** The step-limit notice a successful turn may end with (harness.ts words it). */
const STEP_LIMIT = /^Stopped after \d+ steps\b/;
/** The most attachments one prompt carries, as the app's own send allows: more in a burst start a prompt of their own. */
const MAX_ATTACHMENTS = 20;
/** How long a voice note's transcription may take before it is given up (a provider's request alone may take 100 s). */
export const TRANSCRIBE_TIMEOUT_MS = 120_000;
export const NO_TRANSCRIBER = "No connected provider can transcribe speech.";
export const transcribeFailed = (reason: string) => `I couldn't transcribe that voice note: ${reason}`;

export const STOPPED_AT_PC = "Stopped at the PC.";
export const THREAD_LINE = "This is in a task thread: answer it in the app.";
export const APPROVAL_LINE = "Open the app to approve. Reply /stop to cancel.";
/** A coded notice's middle line: the app can still answer it. */
export const APPROVAL_ELSEWHERE_LINE = "Answer in the app, or reply /stop to cancel.";
/** A coded notice's last line. */
export const codeLine = (code: string) => `Reply "yes ${code}" to allow it once, or "no ${code}" to refuse.`;
/** An approval a phone with approvals on would answer, but too long to show whole: the app answers it. */
export const TOO_LONG_LINE = "Too long to show here in full: open the app to approve. Reply /stop to cancel.";
export const ALLOWED_ONCE = "Allowed once.";
export const REFUSED = "Refused.";
export const NOT_WAITING = "That request is no longer waiting.";
export const CODES_CLOSED = "Three wrong codes: answer what is waiting in the app.";
/** To the other chats that held a code for the requests three wrong codes closed. */
export const CODES_CLOSED_ELSEWHERE = "Three wrong codes were sent from another phone: answer what is waiting in the app.";
/** Logged instead of sending a message that would read as an answer to a code. */
export const ANSWER_LIKE_DROPPED = "channels: a message that reads as an approval answer was not sent to a phone.";
/** How long a code answers its request. */
export const PHONE_CODE_TTL_MS = 10 * 60_000;
/** Wrong codes from a chat that close its codes. */
export const MAX_WRONG_APPROVAL_CODES = 3;
/** How long a code that stopped answering is remembered, to be told it is no longer waiting (not counted as wrong). */
const DEAD_CODE_MS = 60 * 60_000;
const DEAD_CODES_KEPT = 100;
/** The only messages that answer a code: "yes" or "no", then the four digits, in any case, with spaces around. */
const CODE_ANSWER = /^\s*(yes|no)\s+(\d{4})\s*$/i;
const VERBS: Record<LocalToolAction, string> = { "run-command": "run", "write-file": "write", "read-file": "read", "list-directory": "list", "use-app": "use" };

export const PAIRED = "Paired. Send /help to see what you can do.";
export const NO_BOTS = "There are no bots yet. Create one in the app first.";
export const UNKNOWN_COMMAND = "Unknown command. Send /help.";
export const QUIET_USAGE = "Use /quiet 2h, /quiet 30m or /quiet off.";
/** The reply to /help: every command a phone can send (the list Settings → Reach shows too). */
export const HELP = PHONE_COMMANDS.join("\n");

export interface RouterDeps {
  /** Read only: the bots, and their transcripts (cards, notices) to word what the phone is told. */
  store: Pick<BoxStore, "rosterAgents" | "getAgent" | "entries">;
  /** All the router may do to a bot. Never resolvePermission, answerCard or closeCard. */
  harness: Pick<Harness, "submitPrompt" | "interrupt" | "isRunning" | "isAwaiting" | "appPromptInTurn" | "startFresh" | "compactNow">;
  /** All the router may do about a permission request (routerApprovals in host.ts). */
  approvals: PhoneApprovals;
  owners: Owners;
  adapters: ChannelAdapter[];
  /** The "/name" commands the harness runs as a skill for the bot (each skill's qualifiedSkillCommand). */
  skillCommands(agentId: string): string[];
  /** Whether the bot's main session is summarising its earlier messages. */
  summarising(agentId: string): boolean;
  /** The channels state changed: the host broadcasts it. */
  changed(): void;
  /** Only the ignored count changed (a stranger's message): the host may send it out less often. Absent: changed(). */
  ignoredChanged?(): void;
  /**
   * Turns a voice note into text, as the app's own voice memos are (the host binds it to the current
   * model configuration, preferring the bot's provider). Absent: no voice note can be transcribed.
   */
  transcribe?: (audio: { bytes: Uint8Array; mime: string }, options: { agentId: string | null; signal: AbortSignal }) => Promise<VoiceTranscription>;
  /** TRANSCRIBE_TIMEOUT_MS by default; tests pass less. */
  transcribeTimeoutMs?: number;
  /** A number from 0 to 9999 for an approval's code. Default: node:crypto's randomInt (a test gives its own). */
  randomCode?: () => number;
  now?: () => number;
  /** DEBOUNCE_MS by default; tests pass 0. */
  debounceMs?: number;
  /** TYPING_EVERY_MS and TYPING_MAX_MS by default; tests pass less. */
  typingEveryMs?: number;
  typingMaxMs?: number;
  /** Never given message text, a pairing code, a chat id or a number. */
  log(line: string): void;
}

/** A permission request in a bot's chat, by the id its card carries. */
interface PermissionRequest {
  agentId: string;
  sessionId: string;
  requestId: string;
}

/**
 * What the router may do about a permission request. It names the request and, to settle it, allow
 * (once) or not, and the phone: never a kind of request or a grant. The harness checks the request again.
 */
export interface PhoneApprovals {
  /**
   * What a phone is shown of it when a phone may answer it now (still pending, of a kind a phone may
   * answer, box/phone-approvals.ts): the whole action, and where it would run (null: on the service it
   * names). "too-long": of such a kind, but too long to show whole, so the app answers it. null: no.
   */
  phoneAction(request: PermissionRequest): { text: string; where: string | null; pc: boolean } | "too-long" | null;
  /** One allow-once (`allow`) or one refusal, as from the app, recorded as this phone's. */
  answerPermission(answer: PermissionRequest & { allow: boolean; phone: { via: ChannelId; number: string; label: string } }): "allowed" | "denied" | "not-pending" | "refused";
}

/** A code a chat was sent for a permission request, while it answers it. */
interface ApprovalCode {
  code: string;
  channel: ChannelId;
  agentId: string;
  requestId: string;
  at: number;
  /** For a request on the PC (the daemon's): it answers only while the owner's second switch is on too. */
  pc: boolean;
}

/** A file an owner's message carried, already in the attachments folder (the adapter checked where). */
type Media = NonNullable<InboundMessage["media"]>;

/** A file that goes with a prompt, under the name it was sent with. */
interface Attachment {
  path: string;
  name: string;
}

/** Text and files an owner's chat sent that wait for the rest of its burst. */
interface Burst {
  channel: ChannelId;
  texts: string[];
  chars: number;
  attachments: Attachment[];
  /** The id of the burst's first message: its prompt's nonce is "wa-" and this. */
  firstId: string;
  timer: NodeJS.Timeout;
}

/** An owner's message as it came in, kept while it waits behind a voice note. */
interface Held {
  target: ChatRef;
  id: string;
  text: string;
  media?: Media;
  /** When it was sent, by WhatsApp's clock. */
  sentAt: number;
}

/** A chat's voice note being transcribed, and what the chat sent meanwhile, handled in order after it. */
interface Lane {
  abort: AbortController;
  /** By /stop, /new, stop() or the chat no longer being an owner's: its transcript is dropped, not sent. */
  cancelled: boolean;
  held: Held[];
}

/** A prompt a phone sent to a bot, until the turn that answers it ends. */
interface PhoneTurn {
  target: ChatRef;
  agentId: string;
  /** The phone sent /stop or /new for the bot meanwhile: if the turn ends cancelled, nothing is said. */
  stoppedByPhone: boolean;
}

/** What a turn's end is worded from, read from the transcript as it ends. */
interface Facts {
  name: string;
  /** Ended by the loop guard: the reply, then its notice. */
  loopGuard: boolean;
  /** The newest error notice after the newest user message. */
  errorNotice?: string;
  /** The step-limit notice a successful turn ended with. */
  endNotice?: string;
}

type Settling =
  | { kind: "phone"; turn: PhoneTurn; outcome: TurnOutcome; facts: Facts }
  | { kind: "automation"; outcome: TurnOutcome; facts: Facts };

/** One message for a chat, in WhatsApp's text, in chunks; `started` once a chunk has gone. */
interface Queued {
  target: ChatRef;
  chunks: string[];
  at: number;
  started: boolean;
}

/** "Typing" in a chat for a bot's turn the chat started. `shownMs`: how long it has been shown this turn. */
interface Typing {
  target: ChatRef;
  agentId: string;
  timer: NodeJS.Timeout | null;
  on: boolean;
  shownMs: number;
}

type Command = (target: ChatRef, args: string) => void;

export class ChannelRouter {
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly typingEveryMs: number;
  private readonly typingMaxMs: number;
  private readonly transcribeTimeoutMs: number;
  private readonly bursts = new Map<string, Burst>();
  /** By owner's chat: the voice note being transcribed, while one is. */
  private readonly lanes = new Map<string, Lane>();
  /** By owner's chat: the newest inbound ids, oldest first. */
  private readonly seen = new Map<string, Set<string>>();
  /** Every phone prompt whose turn has not ended yet. */
  private readonly inFlight = new Set<PhoneTurn>();
  /** By chat and agent id. */
  private readonly typing = new Map<string, Typing>();
  /** By chat: what waits for the link (or for a failed send to be tried again), oldest first. */
  private readonly queues = new Map<string, Queued[]>();
  /** The waits between a message's chunks: stop() ends them. */
  private readonly pauses = new Set<{ timer: NodeJS.Timeout; resolve: () => void }>();
  /** Turn ends heard in this tick, told together so one turn's end reaches a chat once. */
  private settling: Settling[] = [];
  /** By outcome (one object per run): the chats it was told to. */
  private readonly told = new WeakMap<TurnOutcome, Set<string>>();
  private readonly facts = new WeakMap<TurnOutcome, Facts>();
  /** Messages go out one after another, in the order they were made. */
  private outbox: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly commands: Record<string, Command>;
  /** By chat: the codes it was sent that still answer their request (as far as the router knows; see liveCodes). */
  private readonly codes = new Map<string, ApprovalCode[]>();
  /** By chat: codes that stopped answering, and when, so a late answer is told so without counting as wrong. */
  private readonly deadCodes = new Map<string, Map<string, number>>();
  /** By chat: wrong codes sent while it had live ones. */
  private readonly wrongCodes = new Map<string, number>();
  /** Requests (requestKey) three wrong codes closed to every phone, and when: no code answers them or is made for them. */
  private readonly closedRequests = new Map<string, number>();

  constructor(private readonly deps: RouterDeps) {
    this.now = deps.now ?? Date.now;
    this.debounceMs = Math.max(0, deps.debounceMs ?? DEBOUNCE_MS);
    this.typingEveryMs = Math.max(1, deps.typingEveryMs ?? TYPING_EVERY_MS);
    this.typingMaxMs = Math.max(0, deps.typingMaxMs ?? TYPING_MAX_MS);
    this.transcribeTimeoutMs = Math.max(1, deps.transcribeTimeoutMs ?? TRANSCRIBE_TIMEOUT_MS);
    this.commands = {
      help: (target) => this.reply(target, HELP),
      bots: (target) => this.listBots(target),
      bot: (target, args) => this.switchBot(target, args),
      status: (target) => this.status(target),
      stop: (target) => this.stopBot(target),
      new: (target) => this.startFresh(target),
      compact: (target) => this.compact(target),
      quiet: (target, args) => this.quiet(target, args),
    };
  }

  /** Starts every adapter with this router as its context. */
  async start(): Promise<void> {
    this.stopped = false;
    await Promise.all(
      this.deps.adapters.map(async (adapter) => {
        try {
          await adapter.start({ onInbound: (message) => this.inbound(adapter.id, message), onStatus: (status) => this.statusChanged(adapter, status) });
        } catch {
          this.deps.log(`channels: the ${adapter.id} channel could not start.`);
        }
      }),
    );
  }

  /**
   * Drops every burst still waiting and every voice note (with its file), so nothing more is submitted, and everything waiting to be
   * sent (typing, the rest of a message, what waited for the link), then stops the adapters.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const chat of [...this.bursts.keys(), ...this.lanes.keys()]) this.discard(chat);
    for (const typing of this.typing.values()) if (typing.timer != null) clearInterval(typing.timer);
    this.typing.clear();
    for (const pause of this.pauses) {
      clearTimeout(pause.timer);
      pause.resolve();
    }
    this.pauses.clear();
    this.queues.clear();
    this.settling = [];
    this.forgetCodes();
    await Promise.all(
      this.deps.adapters.map(async (adapter) => {
        try {
          await adapter.stop();
        } catch {
          this.deps.log(`channels: the ${adapter.id} channel could not stop cleanly.`);
        }
      }),
    );
  }

  /** Called by adapters. The adapter has already dropped group chats and its own sends. */
  inbound(channel: ChannelId, message: InboundMessage): void {
    // A downloaded file the router won't take (from a chat that is not an owner's, or of a kind it does not
    // know) is deleted at once: nothing of a stranger's is kept.
    if (this.stopped) return dropFile(message?.media);
    const chat = typeof message?.chat === "string" ? message.chat : "";
    const text = typeof message?.text === "string" ? message.text : "";
    let owner: boolean;
    try {
      owner = chat.length > 0 && this.deps.owners.isOwner(chat);
    } catch {
      return dropFile(message?.media);
    }
    if (!owner) {
      dropFile(message?.media);
      return this.stranger(channel, chat, text);
    }
    const media = mediaOf(message.media);
    if (media == null) dropFile(message.media);
    try {
      const sentAt = typeof message.timestampMs === "number" && Number.isFinite(message.timestampMs) ? message.timestampMs : 0;
      this.fromOwner({ target: { channel, chat }, id: String(message.id ?? ""), text, media, sentAt });
    } catch {
      this.deps.log("channels: a message from a phone could not be handled.");
    }
  }

  /**
   * The owners changed (the host calls this after removing one): what waits for a chat that is no
   * longer an owner's (messages to send, "typing", a burst, voice notes, approval codes) is dropped.
   */
  ownersChanged(): void {
    try {
      const chats = new Set([...this.queues.keys(), ...this.bursts.keys(), ...this.lanes.keys(), ...this.seen.keys(), ...this.codes.keys(), ...this.deadCodes.keys()]);
      for (const chat of chats) if (!this.isOwner(chat)) this.forget(chat);
      for (const [key, typing] of [...this.typing]) {
        if (this.isOwner(typing.target.chat)) continue;
        if (typing.timer != null) clearInterval(typing.timer);
        this.typing.delete(key);
      }
    } catch {
      this.deps.log("channels: a change of owners could not be handled.");
    }
  }

  /** Not an owner: the pairing code makes it one; anything else is counted, and nothing more (no reply, no entry, no log line). */
  private stranger(channel: ChannelId, chat: string, text: string): void {
    this.forget(chat);
    try {
      if (chat.length > 0 && this.deps.owners.tryPair(chat, text)) {
        this.deps.changed();
        this.reply({ channel, chat }, PAIRED);
        return;
      }
      this.deps.owners.countIgnored();
      if (this.deps.ignoredChanged != null) this.deps.ignoredChanged();
      else this.deps.changed();
    } catch {
      // Counting failed (the owners file could not be written): still nothing is said or kept.
    }
  }

  /** While a voice note of the chat's is transcribed, what follows it waits, except /stop and /new, which drop it all. */
  private fromOwner(message: Held): void {
    const { target, id } = message;
    if (id.length > 0 && this.repeated(target.chat, id)) {
      // Delivered again: the first delivery's file is the one the router uses.
      if (message.media != null) removeMedia(message.media.path);
      return;
    }
    this.deps.owners.setChat(target.chat, { lastInboundAt: this.now() });
    // An answer to an approval's code is taken at once, even while a voice note waits. A photo's or a
    // file's caption is read the same way (the file is then dropped, and nothing reaches the bot). A
    // voice note is not transcribed for codes: it goes to the bot as a prompt, as before.
    if (message.media?.kind !== "voice" && this.approvalAnswer(message)) {
      if (message.media != null) removeMedia(message.media.path);
      return;
    }
    const lane = this.lanes.get(target.chat);
    if (lane != null && !(message.media == null && dropsWaiting(message.text))) return void lane.held.push(message);
    this.handle(message);
  }

  private handle({ target, id, text, media }: Held): void {
    if (media?.kind === "voice") return this.voiceNote(target, id, media);
    const trimmed = text.trim();
    const attachment = media != null ? { path: media.path, name: media.name } : null;
    if (attachment != null) {
      // A file's caption is never a command; a skill's command still has to start its prompt to run it.
      if (trimmed.startsWith("/") && this.runsSkill(target.chat, trimmed)) this.flush(target.chat);
      return this.buffer(target, id, trimmed, attachment);
    }
    if (trimmed.length === 0) return;
    if (trimmed.startsWith("/")) {
      const space = trimmed.search(/\s/);
      const name = (space < 0 ? trimmed.slice(1) : trimmed.slice(1, space)).toLowerCase();
      const args = space < 0 ? "" : trimmed.slice(space).trim();
      const command = Object.hasOwn(this.commands, name) ? this.commands[name] : undefined;
      if (command != null) {
        // A command comes after what was sent before it; /stop and /new drop that instead.
        if (name === "stop" || name === "new") this.discard(target.chat);
        else this.flush(target.chat);
        return command(target, args);
      }
      // Either way what was sent before it goes first: a skill's command must start its prompt to run it.
      this.flush(target.chat);
      if (!this.runsSkill(target.chat, trimmed)) return this.reply(target, UNKNOWN_COMMAND);
    }
    this.buffer(target, id, trimmed, null);
  }

  /** True when the chat sent this id before; otherwise remembers it. */
  private repeated(chat: string, id: string): boolean {
    let ids = this.seen.get(chat);
    if (ids == null) this.seen.set(chat, (ids = new Set()));
    if (ids.has(id)) return true;
    ids.add(id);
    if (ids.size > SEEN_IDS) ids.delete(ids.values().next().value!);
    return false;
  }

  /** Whether "/name" runs one of the chat's bot's skills, as the harness would: then it goes as a prompt. */
  private runsSkill(chat: string, text: string): boolean {
    const typed = promptCommand(text);
    const bot = this.botFor(chat);
    return typed != null && bot != null && this.deps.skillCommands(bot.id).some((command) => commandNames(typed, command.replace(/^\//, "")));
  }

  /** Adds text (empty for a file alone) and a file to the chat's burst; one that would grow too large is submitted first. */
  private buffer(target: ChatRef, id: string, text: string, attachment: Attachment | null): void {
    const clipped = text.slice(0, MAX_PROMPT_CHARS);
    const waiting = this.bursts.get(target.chat);
    if (waiting != null && (waiting.chars + 1 + clipped.length > MAX_PROMPT_CHARS || (attachment != null && waiting.attachments.length >= MAX_ATTACHMENTS))) this.flush(target.chat);
    const burst = this.bursts.get(target.chat);
    if (burst != null) {
      clearTimeout(burst.timer);
      if (clipped.length > 0) {
        burst.chars += (burst.texts.length > 0 ? 1 : 0) + clipped.length;
        burst.texts.push(clipped);
      }
      if (attachment != null) burst.attachments.push(attachment);
      burst.timer = this.timer(target.chat);
      return;
    }
    this.bursts.set(target.chat, {
      channel: target.channel,
      texts: clipped.length > 0 ? [clipped] : [],
      chars: clipped.length,
      attachments: attachment != null ? [attachment] : [],
      firstId: id.length > 0 ? id : `${this.now()}`,
      timer: this.timer(target.chat),
    });
  }

  private timer(chat: string): NodeJS.Timeout {
    return setTimeout(() => {
      try {
        this.flush(chat);
      } catch {
        this.deps.log("channels: a message from a phone could not be sent to its bot.");
      }
    }, this.debounceMs);
  }

  /** The chat's burst, no longer waiting. */
  private take(chat: string): Burst | undefined {
    const burst = this.bursts.get(chat);
    if (burst != null) clearTimeout(burst.timer);
    this.bursts.delete(chat);
    return burst;
  }

  /** Drops what the chat sent that no bot has been given yet (its burst, its voice notes and what waits behind them) and their files. */
  private discard(chat: string): void {
    for (const attachment of this.take(chat)?.attachments ?? []) removeMedia(attachment.path);
    const lane = this.lanes.get(chat);
    if (lane == null) return;
    this.lanes.delete(chat);
    lane.cancelled = true;
    lane.abort.abort();
    // The note being transcribed removes its own recording once its transcription ends.
    for (const held of lane.held) if (held.media != null) removeMedia(held.media.path);
  }

  /** Forgets a chat that is not (or no longer) an owner's. */
  private forget(chat: string): void {
    this.discard(chat);
    this.seen.delete(chat);
    this.queues.delete(chat);
    this.codes.delete(chat);
    this.deadCodes.delete(chat);
    this.wrongCodes.delete(chat);
  }

  /** Submits the chat's burst now: its texts joined with newlines, its files attached in the order they came. */
  private flush(chat: string): void {
    const burst = this.take(chat);
    if (burst == null) return;
    // Unpaired while it waited: nothing goes to a bot.
    if (this.stopped || !this.deps.owners.isOwner(chat)) {
      for (const attachment of burst.attachments) removeMedia(attachment.path);
      return;
    }
    this.submit({ channel: burst.channel, chat }, burst.texts.join("\n"), burst.firstId, { attachments: burst.attachments });
  }

  // ---- voice notes ----------------------------------------------------------------------------

  /** What the chat sent before the voice note goes first; the note is transcribed, and what follows it waits. */
  private voiceNote(target: ChatRef, id: string, media: Media): void {
    this.flush(target.chat);
    const lane: Lane = { abort: new AbortController(), cancelled: false, held: [] };
    this.lanes.set(target.chat, lane);
    void this.transcribeNote(target, id, media, lane)
      .catch(() => this.deps.log("channels: a voice note from a phone could not be handled."))
      .finally(() => this.laneDone(target.chat, lane));
  }

  /**
   * Sends the transcript as a voice memo with the recording attached, or says why it couldn't be
   * transcribed; either way a note that is not sent has its recording deleted.
   */
  private async transcribeNote(target: ChatRef, id: string, media: Media, lane: Lane): Promise<void> {
    let heard: VoiceTranscription | null = null;
    let failure: string | null = null;
    try {
      heard = await this.transcribed(target.chat, media, lane);
    } catch (error) {
      failure = error instanceof VoiceError ? error.message : "The transcription failed.";
    }
    const text = heard?.text.trim() ?? "";
    if (failure == null && text.length === 0) failure = "No speech was heard.";
    if (lane.cancelled || this.stopped || !this.isOwner(target.chat) || heard == null || failure != null) {
      removeMedia(media.path);
      if (failure != null && !lane.cancelled && !this.stopped && this.isOwner(target.chat)) this.reply(target, transcribeFailed(failure));
      return;
    }
    const durationMs = heard.durationMs ?? media.durationMs ?? 0;
    const voiceMemo = { durationMs, provider: heard.provider, ...(heard.words != null ? { words: heard.words } : {}) };
    this.submit(target, text, id.length > 0 ? id : `${this.now()}`, { attachments: [{ path: media.path, name: media.name }], voiceMemo });
  }

  /** The recording's transcription; given up (and its request aborted) after transcribeTimeoutMs. */
  private async transcribed(chat: string, media: Media, lane: Lane): Promise<VoiceTranscription> {
    const transcribe = this.deps.transcribe;
    if (transcribe == null) throw new VoiceError("unavailable", NO_TRANSCRIBER);
    let bytes: Buffer;
    try {
      bytes = await readFile(media.path);
    } catch {
      throw new VoiceError("empty", "The recording could not be read.");
    }
    return await new Promise<VoiceTranscription>((resolve, reject) => {
      const timer = setTimeout(() => {
        lane.abort.abort();
        reject(new VoiceError("provider", "It took too long."));
      }, this.transcribeTimeoutMs);
      const settle = () => clearTimeout(timer);
      let started: Promise<VoiceTranscription>;
      try {
        started = Promise.resolve(transcribe({ bytes, mime: media.mime }, { agentId: this.botFor(chat)?.id ?? null, signal: lane.abort.signal }));
      } catch (error) {
        started = Promise.reject(error);
      }
      started.then(
        (result) => (settle(), resolve(result)),
        (error: unknown) => (settle(), reject(error)),
      );
    });
  }

  /** The voice note is done with: what the chat sent meanwhile is handled now, in order, until another voice note holds it up. */
  private laneDone(chat: string, lane: Lane): void {
    if (this.lanes.get(chat) !== lane) return;
    this.lanes.delete(chat);
    const held = lane.held;
    while (held.length > 0) {
      const next = this.lanes.get(chat);
      if (next != null) {
        next.held.push(...held.splice(0));
        return;
      }
      const message = held.shift()!;
      if (this.stopped || !this.isOwner(chat)) {
        if (message.media != null) removeMedia(message.media.path);
        continue;
      }
      try {
        this.handle(message);
      } catch {
        this.deps.log("channels: a message from a phone could not be handled.");
      }
    }
  }

  // ---- submitting ----------------------------------------------------------------------------

  /**
   * Sends a prompt to the chat's bot. With `voiceMemo` the one attachment is the recording and the
   * prompt its transcript, which is taken as said: never a question's option by number.
   */
  private submit(target: ChatRef, prompt: string, firstId: string, extra: { attachments?: Attachment[]; voiceMemo?: Pick<VoiceMemo, "durationMs" | "provider" | "words"> } = {}): void {
    const attachments = extra.attachments ?? [];
    const bot = this.botFor(target.chat);
    if (bot == null) {
      for (const attachment of attachments) removeMedia(attachment.path);
      return this.reply(target, NO_BOTS);
    }
    if (this.deps.owners.chat(target.chat).agentId !== bot.id) this.deps.owners.setChat(target.chat, { agentId: bot.id });
    const agentId = bot.id;
    const turn: PhoneTurn = { target, agentId, stoppedByPhone: false };
    this.inFlight.add(turn);
    const settled = (outcome: TurnOutcome) => {
      try {
        this.turnSettled(turn, outcome);
      } catch {
        this.deps.log("channels: a phone's turn could not be finished.");
      }
    };
    let accepted = false;
    try {
      const text = extra.voiceMemo == null && attachments.length === 0 ? this.chosenOption(agentId, prompt) : prompt;
      accepted = this.deps.harness.submitPrompt(
        agentId,
        {
          prompt: text,
          attachmentPaths: attachments.map((attachment) => attachment.path),
          attachmentNames: attachments.map((attachment) => attachment.name),
          clientNonce: `wa-${firstId}`,
          source: "channel",
          via: target.channel,
          ...(extra.voiceMemo != null ? { voiceMemo: extra.voiceMemo } : {}),
        },
        settled,
      );
    } catch {
      this.deps.log("channels: a message from a phone could not be sent to its bot.");
      this.reply(target, `That didn't reach ${bot.name}. Try again.`);
    }
    if (!accepted) return void this.inFlight.delete(turn);
    // A turn can end inside submitPrompt (no model, say): its `settled` has already run, and
    // nothing would end "typing" started now.
    if (this.inFlight.has(turn)) this.showTyping(target, agentId);
  }

  /**
   * A number from 1 to the number of options, while the bot's main session waits on a question
   * with options, is that option's value. Anything else (or with no such question) is as typed.
   */
  private chosenOption(agentId: string, text: string): string {
    const typed = text.trim();
    if (!/^\d{1,3}$/.test(typed)) return text;
    const options = this.pendingQuestion(agentId)?.options ?? [];
    const option = options[Number(typed) - 1];
    if (option == null) return text;
    return option.value != null && option.value.length > 0 ? option.value : option.label;
  }

  /** The question the bot's main session waits on: none while it waits on anything else, such as an approval. */
  private pendingQuestion(agentId: string): Widget | null {
    if (!this.deps.harness.isAwaiting(agentId, MAIN_SESSION) || this.deps.store.getAgent(agentId)?.awaitingUserResponse?.reason !== "question") return null;
    const card = this.pendingCard(agentId);
    return card?.message.type === "widget" ? card.message.widget : null;
  }

  /** The main session's newest card still waiting: a question not answered or dismissed, or a pending permission. */
  private pendingCard(agentId: string): SendMessageEntry | undefined {
    return this.deps.store
      .entries(agentId, MAIN_SESSION)
      .findLast(
        (entry): entry is SendMessageEntry =>
          entry.kind === "send-message" &&
          ((entry.message.type === "widget" && entry.respondedValue == null && entry.widgetDismissed !== true) || (entry.message.type === "local-tool-permission" && entry.message.ask.status === "pending")),
      );
  }

  /** The phone sent /stop or /new for the bot: the turns it has in flight end saying nothing. */
  private stoppedFromPhone(agentId: string): void {
    for (const turn of this.inFlight) if (turn.agentId === agentId) turn.stoppedByPhone = true;
  }

  // ---- how turns end ------------------------------------------------------------------------

  /**
   * How a turn a phone started ended (the harness calls this once per prompt, so a turn that took
   * in several of the chat's prompts, or an answer to its question, calls it more than once with the
   * same outcome). Read now, while the transcript is as the turn left it; told in a microtask.
   */
  private turnSettled(turn: PhoneTurn, outcome: TurnOutcome): void {
    this.inFlight.delete(turn);
    const still = [...this.inFlight].some((other) => other.agentId === turn.agentId && other.target.chat === turn.target.chat);
    if (!still) this.endTyping(turn.target.chat, turn.agentId);
    this.settle({ kind: "phone", turn, outcome, facts: this.factsOf(turn.agentId, outcome) });
  }

  /**
   * An automation's or scheduled skill's run ended (the host calls this from the scheduler). With
   * `deliver` "phone" or "both" its result goes to every owner's chat, except a quiet one and one
   * that already got this turn's result as the reply to its own message.
   */
  automationSettled(agentId: string, deliver: ResultDelivery | undefined, outcome: TurnOutcome): void {
    try {
      if (this.stopped || (deliver !== "phone" && deliver !== "both")) return;
      this.settle({ kind: "automation", outcome, facts: this.factsOf(agentId, outcome) });
    } catch {
      this.deps.log("channels: an automation's result could not be sent to a phone.");
    }
  }

  private settle(item: Settling): void {
    this.settling.push(item);
    if (this.settling.length === 1) queueMicrotask(() => this.tellSettled());
  }

  /** Every turn end heard in the last tick: a phone's own replies first, then automations' results. */
  private tellSettled(): void {
    const items = this.settling;
    this.settling = [];
    try {
      // A queued prompt dropped (by Start fresh, say) is told "cancelled" once per prompt, each with an outcome of its own.
      const cancelled = new Set<string>();
      for (const item of items) {
        if (item.kind !== "phone") continue;
        const { target, agentId, stoppedByPhone } = item.turn;
        if (!this.firstTime(item.outcome, target.chat)) continue;
        if (item.outcome.outcome === "cancelled") {
          const key = `${target.chat}\u0000${agentId}`;
          if (stoppedByPhone || cancelled.has(key)) continue;
          cancelled.add(key);
          this.post(target, STOPPED_AT_PC, item.facts.name);
          continue;
        }
        for (const message of resultMessages(item.outcome, item.facts)) this.post(target, message.text, message.named ? item.facts.name : undefined);
      }
      for (const item of items) {
        if (item.kind !== "automation") continue;
        const messages = resultMessages(item.outcome, item.facts);
        if (messages.length === 0) continue;
        for (const target of this.ownerTargets()) {
          if (this.told.get(item.outcome)?.has(target.chat) === true || this.isQuiet(target.chat)) continue;
          this.firstTime(item.outcome, target.chat);
          for (const message of messages) this.post(target, message.text, message.named ? item.facts.name : undefined);
        }
      }
    } catch {
      this.deps.log("channels: how a turn ended could not be sent to a phone.");
    }
  }

  /** True the first time the outcome is told to the chat; remembers it. */
  private firstTime(outcome: TurnOutcome, chat: string): boolean {
    let chats = this.told.get(outcome);
    if (chats == null) this.told.set(outcome, (chats = new Set()));
    if (chats.has(chat)) return false;
    chats.add(chat);
    return true;
  }

  /**
   * What the transcript says about the turn that just ended (the harness calls `settled` right after
   * writing its last entry): its error notice, a step-limit notice, whether the loop guard ended it.
   */
  private factsOf(agentId: string, outcome: TurnOutcome): Facts {
    const known = this.facts.get(outcome);
    if (known != null) return known;
    const row = this.deps.store.getAgent(agentId);
    const facts: Facts = { name: row?.name ?? "Your bot", loopGuard: outcome.outcome === "error" && row?.lastTurnSettlement?.errorCode === "loop-guard" };
    try {
      const entries = this.deps.store.entries(agentId, MAIN_SESSION);
      const since = entries.findLast((entry) => entry.kind === "message" && entry.role === "user")?.seq ?? -Infinity;
      for (const entry of entries) {
        if (entry.kind !== "notice" || entry.seq <= since) continue;
        if (entry.tone === "error") facts.errorNotice = entry.text;
        else if (STEP_LIMIT.test(entry.text)) facts.endNotice = entry.text;
      }
    } catch {
      // The bot is gone: its outcome alone words it.
    }
    this.facts.set(outcome, facts);
    return facts;
  }

  // ---- bots ---------------------------------------------------------------------------

  /** The bots a phone can talk to: every one that is not a group chat, oldest first. */
  private bots(): AgentSummary[] {
    return this.deps.store
      .rosterAgents()
      .filter((agent) => !agent.isGroup)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** The chat's bot while it still exists, else the oldest. */
  private botFor(chat: string): AgentSummary | null {
    const bots = this.bots();
    const chosen = this.deps.owners.chat(chat).agentId;
    return bots.find((bot) => bot.id === chosen) ?? bots[0] ?? null;
  }

  // ---- commands ---------------------------------------------------------------------------

  private listBots(target: ChatRef): void {
    const bots = this.bots();
    if (bots.length === 0) return this.reply(target, NO_BOTS);
    const current = this.botFor(target.chat);
    this.reply(target, ["Your bots:", ...bots.map((bot) => `• ${bot.name}${bot.id === current?.id ? " (current)" : ""}`)].join("\n"));
  }

  private switchBot(target: ChatRef, args: string): void {
    const bots = this.bots();
    if (bots.length === 0) return this.reply(target, NO_BOTS);
    if (args.length === 0) return this.reply(target, "Send /bot and a bot's name. Send /bots to list them.");
    const wanted = args.toLowerCase();
    const exact = bots.find((bot) => bot.name.toLowerCase() === wanted);
    const starting = bots.filter((bot) => bot.name.toLowerCase().startsWith(wanted));
    const chosen = exact ?? (starting.length === 1 ? starting[0] : null);
    if (chosen != null) {
      this.deps.owners.setChat(target.chat, { agentId: chosen.id });
      return this.reply(target, `Now talking to ${chosen.name}.`);
    }
    const shown = echo(args);
    if (starting.length === 0) return this.reply(target, `No bot named "${shown}". Send /bots to list them.`);
    this.reply(target, `More than one bot starts with "${shown}": ${starting.map((bot) => bot.name).join(", ")}.`);
  }

  private status(target: ChatRef): void {
    const bot = this.botFor(target.chat);
    if (bot == null) return this.reply(target, NO_BOTS);
    const { harness } = this.deps;
    if (this.deps.summarising(bot.id)) return this.reply(target, `${bot.name} is summarising earlier messages.`);
    // A turn that waits on the user is still running: waiting is said first. A turn started in the app with no prompt
    // from this chat in it waits for the app, and what it waits for isn't the phone's to read.
    if (harness.isAwaiting(bot.id, MAIN_SESSION)) {
      if (!this.flyingChats(bot.id).has(target.chat) && harness.appPromptInTurn(bot.id, MAIN_SESSION)) return this.reply(target, `${bot.name} is waiting for an answer in the app.`);
      const reason = this.deps.store.getAgent(bot.id)?.awaitingUserResponse?.reasonCopy?.trim();
      return this.reply(target, `${bot.name} is waiting for you.${reason != null && reason.length > 0 ? ` Waiting for: ${reason}` : ""}`);
    }
    this.reply(target, harness.isRunning(bot.id, MAIN_SESSION) ? `${bot.name} is working.` : `${bot.name} is idle.`);
  }

  private stopBot(target: ChatRef): void {
    const bot = this.botFor(target.chat);
    if (bot == null) return this.reply(target, NO_BOTS);
    this.stoppedFromPhone(bot.id);
    this.reply(target, this.deps.harness.interrupt(bot.id, MAIN_SESSION) ? "Stopped." : `${bot.name} wasn't doing anything.`);
  }

  private startFresh(target: ChatRef): void {
    const bot = this.botFor(target.chat);
    if (bot == null) return this.reply(target, NO_BOTS);
    this.stoppedFromPhone(bot.id);
    this.deps.harness.startFresh(bot.id, MAIN_SESSION);
    this.reply(target, `Started a fresh conversation with ${bot.name}.`);
  }

  private compact(target: ChatRef): void {
    const bot = this.botFor(target.chat);
    if (bot == null) return this.reply(target, NO_BOTS);
    let compacting: ReturnType<RouterDeps["harness"]["compactNow"]>;
    try {
      compacting = this.deps.harness.compactNow(bot.id, MAIN_SESSION);
    } catch (error) {
      return this.compactFailed(target, error);
    }
    compacting.then(
      (result) => {
        const said = result.compacted ? "Earlier messages summarised." : compactInfo(result.reason);
        if (said != null) this.reply(target, said);
      },
      (error: unknown) => this.compactFailed(target, error),
    );
  }

  /** Asked during a turn, it's said plainly, as the composer does; the box's own refusals are said in its words. */
  private compactFailed(target: ChatRef, error: unknown): void {
    if (error instanceof CommandError) return this.reply(target, error.failureCode === "compact.busy" ? COMPACT_BUSY : error.message);
    this.deps.log("channels: /compact from a phone failed.");
    this.reply(target, "Earlier messages could not be summarised.");
  }

  private quiet(target: ChatRef, args: string): void {
    const wanted = args.toLowerCase();
    if (wanted === "off") {
      this.deps.owners.setChat(target.chat, { quietUntil: 0 });
      return this.reply(target, "Quiet is off.");
    }
    const match = /^(\d{1,9})\s*([hm])$/.exec(wanted);
    const amount = match != null ? Number(match[1]) : 0;
    if (match == null || amount <= 0) return this.reply(target, QUIET_USAGE);
    const hours = match[2] === "h";
    const ms = amount * (hours ? 3_600_000 : 60_000);
    if (ms > MAX_QUIET_MS) return this.reply(target, "Quiet can last a year at most.");
    this.deps.owners.setChat(target.chat, { quietUntil: this.now() + ms });
    this.reply(target, `Quiet for ${amount} ${hours ? (amount === 1 ? "hour" : "hours") : amount === 1 ? "minute" : "minutes"}.`);
  }

  // ---- questions and approvals ------------------------------------------------------------------

  /**
   * A bot's activity, as the host hears it: its main session's (`from` "main") or one of its task
   * threads' ("thread"). Only a question or an approval is told; how a turn ends comes from its outcome.
   * A thread's is a notice only: nothing in a thread is read or answered from the phone.
   */
  activity(payload: ActivityPayload, from: "main" | "thread" = "main"): void {
    try {
      if (this.stopped || payload == null || (payload.kind !== "needs-approval" && payload.kind !== "question")) return;
      const agentId = payload.agentId;
      const row = this.deps.store.getAgent(agentId);
      if (row == null || row.isGroup) return;
      const name = row.name;
      let text: string;
      /** A main-session request a phone may answer: a chat whose owner turned approvals on gets a code for it. */
      let coded: { ask: LocalToolPermissionAsk; action: { text: string; where: string | null; pc: boolean } | "too-long" } | null = null;
      if (from === "thread") {
        text = payload.kind === "question" ? `❓ ${name} asks: ${payload.preview}\n${THREAD_LINE}` : `⏸ ${name} needs your OK on your PC to run: ${clipTarget(payload.preview)}\n${THREAD_LINE}`;
      } else {
        // The turn now waits on the user: no "typing" meanwhile.
        this.pauseTyping(agentId);
        text = payload.kind === "question" ? this.questionText(agentId, name, payload.preview) : this.approvalText(agentId, name, payload.preview);
        if (payload.kind === "needs-approval") coded = this.phoneAnswerable(agentId);
      }
      for (const target of this.noticeTargets(agentId, from === "main")) {
        if (coded == null || !this.deps.owners.approvesFromPhone(target.chat)) {
          this.post(target, text);
          continue;
        }
        const { ask, action } = coded;
        if (action === "too-long") {
          this.post(target, this.approvalText(agentId, name, payload.preview, TOO_LONG_LINE));
          continue;
        }
        // A request on the PC is offered only to a chat whose owner turned the second switch on too.
        if (action.pc && !this.deps.owners.approvesPcFromPhone(target.chat)) {
          this.post(target, text);
          continue;
        }
        const code = this.issueCode(target, agentId, ask.requestId, action.pc);
        this.post(target, code != null ? this.codedApprovalText(name, ask, action, code) : text);
      }
    } catch {
      this.deps.log("channels: a bot's question or approval could not be sent to a phone.");
    }
  }

  /** The question, from its card: the options numbered, for a number to answer it. In WhatsApp's text (the bot wrote it). */
  private questionText(agentId: string, name: string, preview: string): string {
    const card = this.pendingCard(agentId);
    const widget = card?.message.type === "widget" ? card.message.widget : null;
    const options = widget?.options ?? [];
    const lines = [`❓ ${name} asks: ${widget?.prompt ?? preview}`, ...options.map((option, index) => `${index + 1}. ${option.label}`)];
    lines.push(options.length > 0 ? "Reply with a number or your own answer." : "Reply to answer.");
    return toWhatsAppText(lines.join("\n"));
  }

  /**
   * The approval, from its card: the tool's action, the first TARGET_CHARS characters of what it would act
   * on (on one line), and on which computer. As written (a command is not Markdown); the PC shows all of it.
   */
  private approvalText(agentId: string, name: string, preview: string, line = APPROVAL_LINE): string {
    const card = this.pendingCard(agentId);
    const ask = card?.message.type === "local-tool-permission" ? card.message.ask : null;
    if (ask == null) return `⏸ ${name} needs your OK on your PC to run: ${clipTarget(preview)}\n${line}`;
    const what = `${ask.subagent != null ? `${ask.subagent.title}: ` : ""}${clipTarget(ask.target)}`;
    const where = ask.machineLabel != null && ask.machineLabel.length > 0 ? ` (on ${ask.machineLabel})` : "";
    return `⏸ ${name} needs your OK on your PC to ${VERBS[ask.action] ?? "run"}: ${what}${where}\n${line}`;
  }

  // ---- approvals from the phone -----------------------------------------------------------------

  /** The main session's pending permission card, when a phone may answer it, and what a phone is shown of it (the harness decides). */
  private phoneAnswerable(agentId: string): { ask: LocalToolPermissionAsk; action: { text: string; where: string | null; pc: boolean } | "too-long" } | null {
    const card = this.pendingCard(agentId);
    if (card?.message.type !== "local-tool-permission") return null;
    const ask = card.message.ask;
    const action = this.deps.approvals.phoneAction({ agentId, sessionId: MAIN_SESSION, requestId: ask.requestId });
    return action != null ? { ask, action } : null;
  }

  /**
   * The notice for a chat that may answer it: the whole action as the harness gives it, in a monospace
   * block so nothing in it is taken for WhatsApp formatting (it never holds "```" and is never clipped:
   * phoneShowable), where it would run, and the code's line last. Not "on your PC": the app answers it too.
   */
  private codedApprovalText(name: string, ask: LocalToolPermissionAsk, action: { text: string; where: string | null; pc: boolean }, code: string): string {
    const where = action.where != null ? ` (on ${action.where})` : "";
    return `⏸ ${name} needs your OK to ${VERBS[ask.action] ?? "run"}${where}:\n\`\`\`\n${action.text}\n\`\`\`\n${APPROVAL_ELSEWHERE_LINE}\n${codeLine(code)}`;
  }

  /**
   * A new four-digit code for this request and chat, from node:crypto, unlike any the chat holds or was
   * recently sent; null (the notice goes without one) when none could be drawn.
   */
  private issueCode(target: ChatRef, agentId: string, requestId: string, pc: boolean): string | null {
    const chat = target.chat;
    if (this.closedRequests.has(requestKey(agentId, requestId))) return null;
    const live = this.liveCodes(chat);
    const taken = new Set([...live.map((entry) => entry.code), ...(this.deadCodes.get(chat)?.keys() ?? [])]);
    for (let tries = 0; tries < 20; tries++) {
      const code = String(this.deps.randomCode?.() ?? randomInt(10_000)).padStart(4, "0");
      if (taken.has(code)) continue;
      this.codes.set(chat, [...live, { code, channel: target.channel, agentId, requestId, at: this.now(), pc }]);
      return code;
    }
    return null;
  }

  /**
   * The chat's codes that still answer: younger than PHONE_CODE_TTL_MS, the owner's setting still on (and
   * for a request on the PC, the second switch too),
   * and the request still one a phone may answer (pending: not settled anywhere, its turn not over).
   * The rest are moved to the dead ones.
   */
  private liveCodes(chat: string): ApprovalCode[] {
    const now = this.now();
    const allowed = this.deps.owners.approvesFromPhone(chat);
    const pcAllowed = this.deps.owners.approvesPcFromPhone(chat);
    const live: ApprovalCode[] = [];
    for (const entry of this.codes.get(chat) ?? []) {
      let answers = false;
      try {
        answers = allowed && (!entry.pc || pcAllowed) && now - entry.at < PHONE_CODE_TTL_MS && !this.closedRequests.has(requestKey(entry.agentId, entry.requestId)) && showable(this.deps.approvals.phoneAction({ agentId: entry.agentId, sessionId: MAIN_SESSION, requestId: entry.requestId }));
      } catch {
        answers = false;
      }
      if (answers) live.push(entry);
      else this.killCode(chat, entry.code);
    }
    if (live.length > 0) this.codes.set(chat, live);
    else {
      this.codes.delete(chat);
      this.wrongCodes.delete(chat);
    }
    const dead = this.deadCodes.get(chat);
    if (dead != null) {
      for (const [code, at] of dead) if (now - at >= DEAD_CODE_MS) dead.delete(code);
      if (dead.size === 0) this.deadCodes.delete(chat);
    }
    return live;
  }

  /** The code no longer answers: remembered for a while as dead. */
  private killCode(chat: string, code: string): void {
    const live = (this.codes.get(chat) ?? []).filter((entry) => entry.code !== code);
    if (live.length > 0) this.codes.set(chat, live);
    else this.codes.delete(chat);
    let dead = this.deadCodes.get(chat);
    if (dead == null) this.deadCodes.set(chat, (dead = new Map()));
    dead.set(code, this.now());
    if (dead.size > DEAD_CODES_KEPT) dead.delete(dead.keys().next().value!);
  }

  /**
   * "yes NNNN" or "no NNNN" (and nothing else) from a chat whose owner turned approvals on, or that holds
   * codes, is an answer, and true: a live code of the chat's settles its request once, as one allow-once
   * or one refusal from the app; a dead or unknown one is told it is no longer waiting; the third wrong
   * code while the chat has live ones closes them all (the app still answers them). A message sent longer
   * ago than STALE_MS is never an answer. Anything else is false and handled as before.
   */
  private approvalAnswer(message: Held): boolean {
    const match = CODE_ANSWER.exec(message.text);
    if (match == null) return false;
    const { target } = message;
    const chat = target.chat;
    const live = this.liveCodes(chat);
    if (live.length === 0 && !this.deadCodes.has(chat) && !this.deps.owners.approvesFromPhone(chat)) return false;
    if (message.sentAt < this.now() - STALE_MS) {
      this.reply(target, NOT_WAITING);
      return true;
    }
    const code = match[2];
    const hit = live.find((entry) => entry.code === code);
    if (hit != null) {
      this.killCode(chat, code);
      const owner = this.deps.owners.list().find((known) => known.chat === chat);
      const phone = { via: target.channel, number: owner?.number ?? "", label: owner?.label ?? "" };
      let result: ReturnType<PhoneApprovals["answerPermission"]>;
      try {
        result = this.deps.approvals.answerPermission({ agentId: hit.agentId, sessionId: MAIN_SESSION, requestId: hit.requestId, allow: match[1].toLowerCase() === "yes", phone });
      } catch {
        this.deps.log("channels: an answer from a phone could not be passed on.");
        result = "not-pending";
      }
      this.reply(target, result === "allowed" ? ALLOWED_ONCE : result === "denied" ? REFUSED : NOT_WAITING);
      return true;
    }
    if (live.length === 0 || this.deadCodes.get(chat)?.has(code) === true) {
      this.reply(target, NOT_WAITING);
      return true;
    }
    const wrong = (this.wrongCodes.get(chat) ?? 0) + 1;
    if (wrong < MAX_WRONG_APPROVAL_CODES) {
      this.wrongCodes.set(chat, wrong);
      this.reply(target, NOT_WAITING);
      return true;
    }
    this.closeRequests(chat, live);
    this.reply(target, CODES_CLOSED);
    return true;
  }

  /**
   * Three wrong codes from `chat`: the requests its live codes were for are closed to every phone. Every
   * code for them dies, none is made for them again, and each other chat that held one is told once.
   */
  private closeRequests(chat: string, live: ApprovalCode[]): void {
    const now = this.now();
    for (const [key, at] of this.closedRequests) if (now - at >= PHONE_CODE_TTL_MS) this.closedRequests.delete(key);
    const closing = new Set(live.map((entry) => requestKey(entry.agentId, entry.requestId)));
    for (const key of closing) this.closedRequests.set(key, now);
    this.wrongCodes.delete(chat);
    for (const [other, entries] of [...this.codes]) {
      const hit = entries.filter((entry) => closing.has(requestKey(entry.agentId, entry.requestId)));
      for (const entry of hit) this.killCode(other, entry.code);
      if (hit.length > 0 && other !== chat) this.reply({ channel: hit[0].channel, chat: other }, CODES_CLOSED_ELSEWHERE);
    }
  }

  /** An owner's setting changed (the host calls this): a chat whose owner turned it off holds no live code. */
  approvalsChanged(): void {
    try {
      for (const chat of [...this.codes.keys()]) this.liveCodes(chat);
    } catch {
      this.deps.log("channels: a change of approvals could not be handled.");
    }
  }

  /** Unlink, reset or the box stopping: no code answers anything any more, and none is remembered. */
  forgetCodes(channel?: ChannelId): void {
    for (const [chat, entries] of [...this.codes]) {
      if (channel != null && entries.every((entry) => entry.channel !== channel)) continue;
      this.codes.delete(chat);
      this.deadCodes.delete(chat);
      this.wrongCodes.delete(chat);
    }
    if (channel == null) {
      this.deadCodes.clear();
      this.wrongCodes.clear();
    }
  }

  /**
   * Who hears of a bot's question or approval. `ownTurn` (the main session's): the chats whose prompt is
   * in its turn (even a quiet one, for its own turn); with none, no one when the turn took in a prompt
   * from the app (the user is there), else (an automation's run, a run a background command's end
   * started) every owner's chat that isn't quiet. `ownTurn` false: a task thread's, which no chat
   * started: the in-flight chats that aren't quiet, or when all of them are, every owner's chat that
   * isn't quiet.
   */
  private noticeTargets(agentId: string, ownTurn: boolean): ChatRef[] {
    const flying = this.flyingChats(agentId);
    if (flying.size > 0 && ownTurn) return [...flying.values()];
    if (ownTurn && this.deps.harness.appPromptInTurn(agentId, MAIN_SESSION)) return [];
    const awake = [...flying.values()].filter((target) => !this.isQuiet(target.chat));
    return awake.length > 0 ? awake : this.ownerTargets().filter((target) => !this.isQuiet(target.chat));
  }

  /** The chats with a prompt in the bot's turn, by chat id. */
  private flyingChats(agentId: string): Map<string, ChatRef> {
    const flying = new Map<string, ChatRef>();
    for (const turn of this.inFlight) if (turn.agentId === agentId) flying.set(turn.target.chat, turn.target);
    return flying;
  }

  /** Every owner's chat, on each adapter. */
  private ownerTargets(): ChatRef[] {
    const owners = this.deps.owners.list();
    return this.deps.adapters.flatMap((adapter) => owners.map((owner) => ({ channel: adapter.id, chat: owner.chat })));
  }

  private isQuiet(chat: string): boolean {
    return this.deps.owners.chat(chat).quietUntil > this.now();
  }

  // ---- typing ---------------------------------------------------------------------------

  /** Shows "typing" in the chat while the bot's turn runs and doesn't wait on the user, refreshed, up to the cap. */
  private showTyping(target: ChatRef, agentId: string): void {
    if (this.stopped) return;
    const key = `${target.chat}\u0000${agentId}`;
    let typing = this.typing.get(key);
    if (typing == null) this.typing.set(key, (typing = { target, agentId, timer: null, on: false, shownMs: 0 }));
    const state = typing;
    if (state.timer == null && state.shownMs < this.typingMaxMs) state.timer = setInterval(() => this.typingTick(state), this.typingEveryMs);
    this.typingTick(state);
  }

  private typingTick(typing: Typing): void {
    try {
      if (this.stopped) return;
      const capped = typing.shownMs >= this.typingMaxMs;
      if (capped && typing.timer != null) {
        clearInterval(typing.timer);
        typing.timer = null;
      }
      if (capped || this.deps.harness.isAwaiting(typing.agentId, MAIN_SESSION)) {
        if (typing.on) this.setTyping(typing.target, false);
        typing.on = false;
        return;
      }
      typing.on = true;
      typing.shownMs += this.typingEveryMs;
      this.setTyping(typing.target, true);
    } catch {
      // "Typing" is only a hint.
    }
  }

  /** The bot's turn waits on the user: "typing" stops (and shows again, at a tick, once it runs on). */
  private pauseTyping(agentId: string): void {
    for (const typing of this.typing.values()) {
      if (typing.agentId !== agentId || !typing.on) continue;
      typing.on = false;
      this.setTyping(typing.target, false);
    }
  }

  private endTyping(chat: string, agentId: string): void {
    const key = `${chat}\u0000${agentId}`;
    const typing = this.typing.get(key);
    if (typing == null) return;
    this.typing.delete(key);
    if (typing.timer != null) clearInterval(typing.timer);
    if (typing.on) this.setTyping(typing.target, false);
  }

  /** To an owner's chat only; whatever goes wrong is ignored. */
  private setTyping(target: ChatRef, on: boolean): void {
    if (this.stopped || !this.isOwner(target.chat)) return;
    try {
      Promise.resolve(this.adapterFor(target.channel)?.setTyping?.(target, on)).catch(() => undefined);
    } catch {
      // Ignored, as a failed send of "typing" is.
    }
  }

  // ---- sending ---------------------------------------------------------------------------

  /** A command's reply: converted to the channel's format and sent after every message before it. */
  private reply(target: ChatRef, text: string): void {
    this.post(target, toWhatsAppText(text));
  }

  /**
   * Sends text already in WhatsApp's format, in chunks, after every message before it. `bot`: the
   * bot it is from, named on its first line when the phone can talk to more than one.
   */
  private post(target: ChatRef, text: string, bot?: string): void {
    this.outbox = this.outbox
      .then(() => this.send(target, text, bot))
      .catch(() => {
        this.deps.log("channels: a message to a phone could not be sent.");
      });
  }

  private async send(target: ChatRef, text: string, bot?: string): Promise<void> {
    if (this.stopped) return;
    // A message that reads as an answer to a code is never sent: with "my own number" it would land in the
    // chat the answers come from.
    if (CODE_ANSWER.test(text)) return void this.deps.log(ANSWER_LIKE_DROPPED);
    const adapter = this.adapterFor(target.channel);
    if (adapter == null) return;
    if (!this.isOwner(target.chat)) return void this.queues.delete(target.chat);
    const name = bot?.replace(/[*_~`]/g, "").trim() ?? "";
    const header = name.length > 0 && this.bots().length > 1 ? `*${name}*\n\n` : "";
    const chunks = chunkText(text, Math.max(1, adapter.capabilities.maxText - header.length));
    if (chunks.length === 0) return;
    if (chunks.some((chunk) => CODE_ANSWER.test(chunk))) return void this.deps.log(ANSWER_LIKE_DROPPED);
    chunks[0] = header + chunks[0];
    const queue = this.queues.get(target.chat) ?? [];
    queue.push({ target, chunks, at: this.now(), started: false });
    while (queue.length > QUEUE_MAX) queue.shift();
    this.queues.set(target.chat, queue);
    await this.sendQueued(target.chat);
  }

  /**
   * Sends what waits for the chat, in order, while the link is up; stops at a send that fails (it
   * is tried again with the chat's next message, or when the link reports up). What waited more than
   * QUEUE_TTL_MS is dropped, and all of it once the chat is no longer an owner's.
   */
  private async sendQueued(chat: string): Promise<void> {
    const queue = this.queues.get(chat);
    if (queue == null) return;
    while (queue.length > 0) {
      if (this.stopped) return;
      if (!this.isOwner(chat)) return void this.queues.delete(chat);
      const item = queue[0];
      const adapter = this.adapterFor(item.target.channel);
      if (adapter == null || this.now() - item.at > QUEUE_TTL_MS) {
        queue.shift();
        continue;
      }
      if (!connected(adapter)) return;
      while (item.chunks.length > 0) {
        if (item.started && this.debounceMs > 0) await this.pause(this.debounceMs);
        if (this.stopped) return;
        if (!this.isOwner(chat)) return void this.queues.delete(chat);
        try {
          await adapter.send(item.target, { text: item.chunks[0] });
        } catch {
          this.deps.log("channels: a message to a phone could not be sent; it waits to be sent again.");
          return;
        }
        item.chunks.shift();
        item.started = true;
      }
      queue.shift();
    }
    if (this.queues.get(chat) === queue) this.queues.delete(chat);
  }

  /** The adapter's link changed: what waited for it goes once it is up, and is dropped on logout or unlink. */
  private statusChanged(adapter: ChannelAdapter, status: ChannelStatus): void {
    try {
      if (!this.stopped && status?.state === "connected") {
        this.outbox = this.outbox
          .then(async () => {
            for (const chat of [...this.queues.keys()]) await this.sendQueued(chat);
          })
          .catch(() => {
            this.deps.log("channels: messages waiting for a phone could not be sent.");
          });
      } else if (status?.state === "off") {
        // Unlinked (from the app or the phone): no code sent over this channel answers anything.
        this.forgetCodes(adapter.id);
        for (const [chat, queue] of [...this.queues]) {
          const kept = queue.filter((item) => item.target.channel !== adapter.id);
          if (kept.length > 0) this.queues.set(chat, kept);
          else this.queues.delete(chat);
        }
      }
    } catch {
      this.deps.log("channels: a channel's status could not be handled.");
    }
    try {
      this.deps.changed();
    } catch {
      this.deps.log("channels: a channel's status could not be passed on.");
    }
  }

  /** Waits between a message's chunks; stop() ends the wait. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const pause = {
        timer: setTimeout(() => {
          this.pauses.delete(pause);
          resolve();
        }, ms),
        resolve,
      };
      this.pauses.add(pause);
    });
  }

  private adapterFor(channel: ChannelId): ChannelAdapter | undefined {
    return this.deps.adapters.find((candidate) => candidate.id === channel);
  }

  private isOwner(chat: string): boolean {
    try {
      return this.deps.owners.isOwner(chat);
    } catch {
      return false;
    }
  }
}

function connected(adapter: ChannelAdapter): boolean {
  try {
    return adapter.status().state === "connected";
  } catch {
    return false;
  }
}

/**
 * What the phone is told of a turn that ended: its reply (unless it is [SILENT]), then the notice a
 * step limit or the loop guard ended it with, as the transcript words it; for any other failure,
 * one line saying so. `named`: the text doesn't name the bot, so with several bots it is named.
 */
function resultMessages(outcome: TurnOutcome, facts: Facts): Array<{ text: string; named: boolean }> {
  const reply = outcome.texts.findLast((text) => text.trim().length > 0);
  const replied = reply != null && reply.trim() !== "[SILENT]" ? [{ text: toWhatsAppText(reply), named: true }] : [];
  if (outcome.outcome === "success") return facts.endNotice != null ? [...replied, { text: facts.endNotice, named: true }] : replied;
  if (outcome.outcome !== "error") return [];
  const error = facts.errorNotice ?? outcome.error ?? "The run failed.";
  if (facts.loopGuard) return [...replied, { text: error, named: true }];
  return [{ text: `⚠ ${facts.name} couldn't finish: ${error.replace(/^Stopped:\s*/, "")}`, named: false }];
}

/** A message's file, when it is one the router takes: a photo, a document or a voice note at a path. */
function mediaOf(media: InboundMessage["media"]): Media | undefined {
  if (media == null || typeof media !== "object") return undefined;
  const { kind, path, name, mime, bytes, durationMs } = media;
  if ((kind !== "image" && kind !== "document" && kind !== "voice") || typeof path !== "string" || path.length === 0) return undefined;
  const fallback = path.split(/[\\/]/).pop() ?? "attachment";
  return {
    kind,
    path,
    name: typeof name === "string" && name.length > 0 ? name : fallback,
    mime: typeof mime === "string" ? mime : "",
    bytes: typeof bytes === "number" ? bytes : 0,
    ...(typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs: Math.round(durationMs) } : {}),
  };
}

/** Deletes the file of a message the router drops, whatever its kind, when it names one. */
function dropFile(media: unknown): void {
  const path = media != null && typeof media === "object" ? (media as { path?: unknown }).path : undefined;
  if (typeof path === "string" && path.length > 0) removeMedia(path);
}

/** /stop and /new act at once, even while a voice note is transcribed, and drop what waits. */
function dropsWaiting(text: string): boolean {
  return /^\/(stop|new)(\s|$)/i.test(text.trim());
}

/** Deletes a file the router was handed and won't send on, and its folder (one per message) once empty. */
function removeMedia(path: string): void {
  try {
    rmSync(path, { force: true });
    rmdirSync(dirname(path));
  } catch {
    // Already gone, or other files are in the folder.
  }
}

/** The key of a pending request across bots: its bot's id and its request id, on two lines. */
function requestKey(agentId: string, requestId: string): string {
  return `${agentId}
${requestId}`;
}

/** A phone may answer it with a code: the harness gave the whole action to show (showable, not refused). */
function showable(action: ReturnType<PhoneApprovals["phoneAction"]>): boolean {
  return action != null && action !== "too-long";
}

/** An approval's target as a phone is shown it: on one line, its first TARGET_CHARS characters, "…" when cut. */
function clipTarget(target: string): string {
  const line = target.replace(/\s+/g, " ").trim();
  // Counted by code point, so a cut never leaves half a surrogate pair. Any 2 × TARGET_CHARS + 1 units
  // hold more than TARGET_CHARS code points, so no more than that is looked at.
  const points = Array.from(line.slice(0, 2 * TARGET_CHARS + 1));
  return points.length > TARGET_CHARS ? `${points.slice(0, TARGET_CHARS).join("")}…` : line;
}

/** What the user typed, as a reply repeats it: on one line, and short. */
function echo(text: string): string {
  const line = text.replace(/\s+/g, " ");
  return line.length > ECHO_CHARS ? `${line.slice(0, ECHO_CHARS)}…` : line;
}
