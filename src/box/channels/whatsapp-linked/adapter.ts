// The WhatsApp channel as the box sees it: it spawns the worker (the only
// process that loads Baileys), keeps the session sealed on disk, restarts the
// worker with back-off when the link is lost, and turns the worker's messages
// into the channel interface. Every message from the worker is checked against
// the protocol's schema and then filtered again by the same rules the worker
// applies (filters.ts), so a worker that misbehaves cannot pass more through.
// It sends only to paired owners.
//
// The stored session is deleted only by unlink(), by WhatsApp logging the
// device out, or by a new link succeeding (and by the box's reset, which
// deletes the folder). A link attempt that is cancelled or times out puts a
// stored session back in service; a stored session that can't be read is left
// as it is.
import { rmdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ChannelAdapter, ChannelContext, ChannelStatus, ChatRef, Outbound } from "../../../shared/channels";
import { readSealed, SealedNoKeyError, SealedUnreadableError, writeSealed } from "../sealed";
import { classify, missedText, outboundContent, ownerOf, shape, type FilterContext } from "./filters";
import { fromWorker, toWorker, type CloseReason, type FromWorker, type InboundMessage, type ToWorker } from "./protocol";

/** Delays before each restart after a loss; after the last, every 300,000 ms for as long as the link is down. */
export const RECONNECT_MS = [2_000, 5_000, 15_000, 60_000, 300_000];
export const PAIRING_TIMEOUT_MS = 300_000;
export const SEND_TIMEOUT_MS = 30_000;
/** How long stop() waits for the worker to save the session and exit before killing it. */
export const STOP_WAIT_MS = 5_000;
/** How long unlink() waits for WhatsApp to remove the linked device before killing the worker. */
export const UNLINK_WAIT_MS = 10_000;
/** How many of this device's sent message ids are remembered, to drop their echo. */
export const SENT_IDS = 200;
/** At most this many "missed messages" notes go to one chat per connection, whatever the worker reports. */
export const MISSED_NOTES_PER_CHAT = 3;

export const DETAILS = {
  loggedOut: "WhatsApp unlinked this device. Link it again.",
  outdated: "WhatsApp refused this version of the app. Update the app.",
  replaced: "WhatsApp is open in another session with these keys.",
  refused: "WhatsApp refused this device. Link it again.",
  noKey: "The saved WhatsApp session can't be opened on this PC.",
  unreadable: "The saved WhatsApp session could not be read.",
  notScanned: "The code wasn't scanned in time.",
  workerStopped: "The WhatsApp connection stopped unexpectedly. Reconnecting…",
  lost: "The connection to WhatsApp was lost. Reconnecting…",
  connecting: "Connecting to WhatsApp…",
} as const;

export interface LinkedDeps {
  /** <dataDir>/channels/whatsapp */
  dir: string;
  key: Buffer | null;
  mode(): "dedicated" | "self";
  /** Whether a full chat id is a paired owner's. */
  isOwner(chat: string): boolean;
  /** The owners' chat ids. */
  owners(): string[];
  /** The host spawns the real worker (with the attachments folder as its first argument); tests pass a fake. */
  spawnWorker(): WorkerHandle;
  attachmentsDir: string;
  now?: () => number;
  /** Tests drive time by hand. Returns a function that cancels the timer. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** Never given message text, a chat id, a number or session data. */
  log?: (line: string) => void;
}

/** The worker process. What it sends is untrusted until parsed, so `onMessage` hands over `unknown`. */
export interface WorkerHandle {
  send(message: ToWorker): void;
  onMessage(fn: (message: unknown) => void): void;
  onExit(fn: (code: number | null) => void): void;
  kill(): void;
}

interface Worker {
  handle: WorkerHandle;
  /** Set when the box asked it to stop or log out: its exit is then expected. */
  ending: "stop" | "unlink" | null;
  exited: boolean;
  waiters: Array<() => void>;
}

interface PendingSend {
  resolve(): void;
  reject(error: Error): void;
  cancel(): void;
}

export class WhatsAppLinked implements ChannelAdapter {
  readonly id = "whatsapp-linked" as const;
  readonly capabilities: ChannelAdapter["capabilities"] = { maxText: 4_096, buttons: "none", voiceNotes: true, windowHours: null };

  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => () => void;
  private readonly file: string;
  private ctx: ChannelContext | null = null;
  private current: ChannelStatus = { state: "off" };
  private worker: Worker | null = null;
  private stopped = false;
  /** The stored session, as last written. */
  private sessionAuth: string | null = null;
  /** In link(): the session is held here until the first `open`, and only then written over the stored one. */
  private linking = false;
  private pendingAuth: string | null = null;
  /** The first write after a link replaces the stored file, even a sealed one this PC has no key for. */
  private replaceSession = false;
  private attempt = 0;
  private cancelRestart: (() => void) | null = null;
  private cancelPairing: (() => void) | null = null;
  private ownIds: string[] = [];
  private pairingUntil: number | null = null;
  private readonly sentOrder: string[] = [];
  private readonly sentIds = new Set<string>();
  private readonly pending = new Map<string, PendingSend>();
  private sendCount = 0;
  private malformedCount = 0;
  private malformedLoggedAt = -Infinity;
  /** "Missed messages" notes sent per owner's chat since the connection opened. */
  private readonly missedNotes = new Map<string, number>();

  constructor(private readonly deps: LinkedDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      });
    this.file = join(deps.dir, "session.bin");
  }

  /**
   * Starts the worker if a session is stored; otherwise stays "off" until link(). A stored session that
   * can't be read (sealed with no key or another key, damaged, of another shape) is an error, "unreadable",
   * and the file is left as it is. Called again, it first retires the worker it had.
   */
  async start(ctx: ChannelContext): Promise<void> {
    if (this.worker !== null) this.retire(this.worker);
    this.clearTimers();
    this.endLinking();
    this.ctx = ctx;
    this.stopped = false;
    this.sessionAuth = null;
    let stored: unknown;
    try {
      stored = readSealed<unknown>(this.file, this.deps.key);
    } catch (error) {
      const sealed = error instanceof SealedNoKeyError || error instanceof SealedUnreadableError;
      this.log(error instanceof SealedNoKeyError ? "whatsapp: the saved session is sealed and this box has no key for it." : "whatsapp: the saved session could not be read.");
      return this.setStatus({ state: "error", detail: sealed ? DETAILS.noKey : DETAILS.unreadable, reason: "unreadable" });
    }
    if (stored === null) return this.setStatus({ state: "off" });
    const auth = sessionFrom(stored);
    if (auth === null) {
      this.log("whatsapp: the saved session could not be read.");
      return this.setStatus({ state: "error", detail: DETAILS.noKey, reason: "unreadable" });
    }
    this.sessionAuth = auth;
    this.resume();
  }

  /** Asks the worker to save the session and exit, then kills it if it has not within STOP_WAIT_MS. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    const worker = this.worker;
    if (worker !== null) {
      worker.ending = "stop";
      this.post(worker, { type: "stop" });
      await this.waitForExit(worker, STOP_WAIT_MS);
      this.retire(worker);
    }
    this.endLinking();
    this.setStatus({ state: "off" });
  }

  status(): ChannelStatus {
    return { ...this.current };
  }

  /** Resolves when the worker confirms; rejects on a failure, after SEND_TIMEOUT_MS, or when the worker closes or exits first. */
  async send(chat: ChatRef, out: Outbound): Promise<void> {
    if (chat.channel !== this.id || !this.ownerChat(chat.chat)) throw new Error("The chat is not a paired owner.");
    const worker = this.worker;
    if (this.current.state !== "connected" || worker === null || worker.ending !== null) throw new Error("WhatsApp is not connected.");
    const id = `send-${++this.sendCount}`;
    const checked = toWorker.safeParse({ type: "send", id, to: chat.chat, ...(out.text !== undefined ? { text: out.text } : {}), ...(out.file !== undefined ? { file: out.file } : {}) });
    if (!checked.success || checked.data.type !== "send" || (out.text === undefined && out.file === undefined)) throw new Error("The message can't be sent to WhatsApp.");
    // The worker applies the same rules; refusing here gives the reason without a round trip.
    outboundContent(checked.data);
    await new Promise<void>((resolve, reject) => {
      const cancel = this.setTimer(() => {
        if (this.pending.delete(id)) reject(new Error("WhatsApp did not confirm the message in time."));
      }, SEND_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, cancel });
      if (!this.post(worker, checked.data)) this.settle(id, new Error("The message could not be passed to WhatsApp."));
    });
  }

  /** Shows or stops "typing…" in an owner's chat while connected. Failures are ignored. */
  setTyping(chat: ChatRef, on: boolean): void {
    const worker = this.worker;
    if (chat.channel !== this.id || worker === null || worker.ending !== null || this.current.state !== "connected" || !this.ownerChat(chat.chat)) return;
    this.post(worker, { type: "typing", chat: chat.chat, on: on === true });
  }

  /** Starts pairing: status becomes "pairing" with a QR. Does nothing while already linking or connected. */
  link(): void {
    if (this.stopped || this.ctx === null) return;
    if (this.linking || (this.worker !== null && this.current.state === "connected")) return;
    if (this.worker !== null) this.retire(this.worker);
    this.clearTimers();
    this.linking = true;
    this.pendingAuth = null;
    this.replaceSession = true;
    this.attempt = 0;
    this.setStatus({ state: "pairing" });
    this.cancelPairing = this.setTimer(() => this.pairingTimedOut(), PAIRING_TIMEOUT_MS);
    this.spawn(null);
  }

  /**
   * Logs the device out (so WhatsApp removes it) when connected, then deletes the stored session. Works with
   * no worker running. While linking it cancels the attempt: a session stored before it is started again and
   * kept; with none, the channel is off.
   */
  async unlink(): Promise<void> {
    this.clearTimers();
    const worker = this.worker;
    const cancelsLink = this.linking;
    if (worker !== null) {
      if (this.current.state === "connected" && !this.linking && worker.ending === null) {
        worker.ending = "unlink";
        this.post(worker, { type: "logout" });
        await this.waitForExit(worker, UNLINK_WAIT_MS);
      }
      this.retire(worker);
    }
    this.endLinking();
    if (cancelsLink && this.resumeStored()) return;
    this.forgetSession();
    this.attempt = 0;
    this.ownIds = [];
    this.setStatus({ state: "off" });
  }

  /** The host calls this whenever the owners change; the worker downloads media only for them. */
  ownersChanged(): void {
    const worker = this.worker;
    if (worker !== null && worker.ending === null) this.post(worker, { type: "owners", chats: this.ownerChats() });
  }

  /** The host calls this when a pairing opens (until when) or closes (null). */
  setPairing(until: number | null): void {
    this.pairingUntil = typeof until === "number" && Number.isFinite(until) ? until : null;
    const worker = this.worker;
    if (worker !== null && worker.ending === null) this.post(worker, { type: "pairing", until: this.pairingUntil });
  }

  // ---- the worker ----------------------------------------------------------------

  private spawn(auth: string | null): void {
    let handle: WorkerHandle;
    try {
      handle = this.deps.spawnWorker();
    } catch {
      this.log("whatsapp: the worker could not be started.");
      return this.lost(DETAILS.workerStopped);
    }
    const worker: Worker = { handle, ending: null, exited: false, waiters: [] };
    this.worker = worker;
    try {
      handle.onMessage((raw) => this.received(worker, raw));
      handle.onExit(() => this.exited(worker));
    } catch {
      this.retire(worker);
      return this.lost(DETAILS.workerStopped);
    }
    this.post(worker, { type: "start", auth, mode: this.deps.mode(), owners: this.ownerChats(), pairingUntil: this.pairingUntil });
  }

  private received(worker: Worker, raw: unknown): void {
    if (this.worker !== worker) return; // a worker that was replaced or killed
    const parsed = fromWorker.safeParse(raw);
    if (!parsed.success) return this.malformed();
    const message = parsed.data;
    if (worker.ending !== null) {
      // Stopping: only the final session and send confirmations are still taken; a message's download is deleted.
      if (message.type === "auth" && worker.ending === "stop") this.saveAuth(message.auth);
      if (message.type === "sent") this.sent(message);
      if (message.type === "message") this.discardMedia(message.message.media);
      return;
    }
    switch (message.type) {
      case "qr":
        // A stored session that asks to be paired again is no longer linked.
        if (this.linking) this.setStatus({ state: "pairing", qr: message.qr });
        else this.sessionEnded(worker);
        return;
      case "open":
        return this.opened(message.number, message.ownIds);
      case "auth":
        return this.saveAuth(message.auth);
      case "close":
        return this.closed(worker, message.reason);
      case "message":
        return this.inbound(message.message);
      case "missed":
        return this.missed(message.chat, message.count);
      case "sent":
        return this.sent(message);
    }
  }

  private exited(worker: Worker): void {
    worker.exited = true;
    for (const waiter of worker.waiters.splice(0)) waiter();
    if (this.worker !== worker || worker.ending !== null) return;
    this.retire(worker);
    this.lost(DETAILS.workerStopped);
  }

  private opened(number: string, ownIds: string[]): void {
    if (this.linking) {
      const auth = this.pendingAuth;
      this.endLinking();
      this.sessionAuth = auth;
      if (auth !== null) this.writeSession(auth);
    }
    this.attempt = 0;
    this.ownIds = ownIds;
    this.missedNotes.clear();
    this.setStatus({ state: "connected", number });
  }

  /** The worker's own detail text is not shown: the status carries only this file's fixed words. */
  private closed(worker: Worker, reason: CloseReason): void {
    this.retire(worker);
    if (reason === "lost") return this.lost(DETAILS.lost);
    if (reason === "logged-out") {
      if (!this.linking) this.forgetSession();
      this.endLinking();
      return this.setStatus({ state: "off", detail: DETAILS.loggedOut, reason: "logged-out" });
    }
    this.endLinking();
    this.setStatus({ state: "error", detail: DETAILS[reason], reason });
  }

  /** The link is down: restart with the session after the next back-off delay. While linking, pairing goes on. */
  private lost(detail: string): void {
    this.setStatus(this.linking ? { state: "pairing" } : { state: "error", detail, reason: "reconnecting" });
    if (this.stopped) return;
    const delay = RECONNECT_MS[Math.min(this.attempt, RECONNECT_MS.length - 1)];
    this.attempt += 1;
    this.cancelRestart?.();
    this.cancelRestart = this.setTimer(() => {
      this.cancelRestart = null;
      if (!this.stopped && this.worker === null) this.spawn(this.linking ? this.pendingAuth : this.sessionAuth);
    }, delay);
  }

  private sessionEnded(worker: Worker): void {
    this.retire(worker);
    this.clearTimers();
    this.forgetSession();
    this.setStatus({ state: "off", detail: DETAILS.loggedOut, reason: "logged-out" });
  }

  /** The code was not scanned in time: a session stored before the attempt is started again; with none, off. */
  private pairingTimedOut(): void {
    this.cancelPairing = null;
    if (!this.linking) return;
    if (this.worker !== null) this.retire(this.worker);
    this.clearTimers();
    this.endLinking();
    if (this.resumeStored()) return;
    this.attempt = 0;
    this.setStatus({ state: "off", detail: DETAILS.notScanned, reason: "qr-timeout" });
  }

  /** "connecting" until the stored session's worker opens. */
  private resume(): void {
    this.attempt = 0;
    // The status goes out before the worker starts: on it the host settles the mode the worker starts with.
    this.setStatus({ state: "off", detail: DETAILS.connecting, reason: "connecting" });
    this.spawn(this.sessionAuth);
  }

  /** After a link attempt ended without linking: true when a session was stored before it and is running again. */
  private resumeStored(): boolean {
    if (this.sessionAuth === null || this.stopped || this.ctx === null) return false;
    this.replaceSession = false;
    this.resume();
    return true;
  }

  /** Forgets the worker, kills it, and fails every send still waiting on it. Its later messages and exit are ignored. */
  private retire(worker: Worker): void {
    if (this.worker === worker) this.worker = null;
    try {
      worker.handle.kill();
    } catch {
      // Already gone.
    }
    for (const id of [...this.pending.keys()]) this.settle(id, new Error("The WhatsApp connection closed before the message was sent."));
  }

  private waitForExit(worker: Worker, ms: number): Promise<void> {
    if (worker.exited) return Promise.resolve();
    return new Promise((resolve) => {
      const cancel = this.setTimer(resolve, ms);
      worker.waiters.push(() => {
        cancel();
        resolve();
      });
    });
  }

  private post(worker: Worker, message: ToWorker): boolean {
    try {
      worker.handle.send(message);
      return true;
    } catch {
      return false;
    }
  }

  // ---- messages --------------------------------------------------------------------

  private filterContext(): FilterContext {
    return {
      mode: this.deps.mode(),
      isOwner: (chat) => this.ownerChat(chat),
      ownIds: this.ownIds,
      pairingUntil: this.pairingUntil,
      now: this.now(),
      sentIds: this.sentIds,
    };
  }

  /**
   * An owner's message goes on in full under the id the owner was recorded with
   * (it may have arrived under the other form); anything else as a preview or a
   * bare marker under its own chat. `chatAlt` never goes past this point. A
   * downloaded file that is not passed on is deleted here.
   */
  private inbound(message: InboundMessage): void {
    const ctx = this.filterContext();
    const verdict = classify(message, ctx);
    const owner = verdict === "full" ? ownerOf(message, ctx) : null;
    let shaped = shape(message, verdict, owner ?? undefined);
    if (shaped === null || this.ctx === null) return this.discardMedia(message.media);
    if (shaped.media !== undefined && !this.inAttachments(shaped.media.path)) {
      const { media: _ignored, ...rest } = shaped;
      shaped = rest;
    }
    if (verdict === "full" && shaped.text === "" && shaped.media === undefined) {
      // Nothing in it to act on: passed on as a marker (no quoted id).
      shaped = { chat: shaped.chat, sender: shaped.sender, fromMe: shaped.fromMe, id: shaped.id, timestampMs: shaped.timestampMs, text: "" };
    }
    // Stripped by the verdict (the worker's owner list can lag a removal), or dropped above.
    if (shaped.media === undefined) this.discardMedia(message.media);
    try {
      this.ctx.onInbound(shaped);
    } catch {
      this.log("whatsapp: an inbound message could not be passed on.");
    }
  }

  /**
   * Messages an owner sent while this device was offline were not acted on:
   * the owner is told how many. The worker reports a chat again only for
   * messages that came after its last report, but whatever it sends, a chat
   * gets at most MISSED_NOTES_PER_CHAT notes per connection. Ignored for a
   * chat that is not an owner's, and while not connected (the worker reports
   * only after `open`, and a closed worker's messages are not taken).
   */
  private missed(chat: string, count: number): void {
    if (this.current.state !== "connected") return;
    const owner = ownerOf({ chat, fromMe: false }, this.filterContext());
    if (owner === null) return;
    const notes = this.missedNotes.get(owner) ?? 0;
    if (notes >= MISSED_NOTES_PER_CHAT) return;
    this.missedNotes.set(owner, notes + 1);
    this.send({ channel: this.id, chat: owner }, { text: missedText(count) }).catch(() => this.log("whatsapp: the note about missed messages could not be sent."));
  }

  private sent(message: Extract<FromWorker, { type: "sent" }>): void {
    if (!this.pending.has(message.id)) return;
    if (message.ok && message.messageId !== undefined) this.rememberSent(message.messageId);
    this.settle(message.id, message.ok ? null : new Error(message.error ?? "WhatsApp could not send the message."));
  }

  private settle(id: string, error: Error | null): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    pending.cancel();
    if (error === null) pending.resolve();
    else pending.reject(error);
  }

  private rememberSent(messageId: string): void {
    if (this.sentIds.has(messageId)) return;
    this.sentIds.add(messageId);
    this.sentOrder.push(messageId);
    while (this.sentOrder.length > SENT_IDS) this.sentIds.delete(this.sentOrder.shift()!);
  }

  /** An attachment the worker reports must be a file it wrote: `<attachmentsDir>/<folder>/<name>`. */
  private inAttachments(path: string): boolean {
    if (!isAbsolute(path)) return false;
    const rel = relative(resolve(this.deps.attachmentsDir), resolve(path));
    // On Windows a path on another drive comes back absolute, not as "..\…".
    if (rel.length === 0 || isAbsolute(rel) || rel.startsWith("..")) return false;
    const parts = rel.split(sep);
    return parts.length === 2 && parts.every((part) => part.length > 0 && part !== "..");
  }

  /**
   * Deletes a file the worker downloaded for a message that is not passed on, and its folder (one per
   * message) once empty. Only a file inside the attachments folder: any other path is left alone.
   */
  private discardMedia(media: InboundMessage["media"]): void {
    if (media === undefined || !this.inAttachments(media.path)) return;
    try {
      rmSync(media.path, { force: true });
      rmdirSync(dirname(media.path));
    } catch {
      // Already gone, or other files are in the folder.
    }
  }

  private malformed(): void {
    this.malformedCount += 1;
    const now = this.now();
    if (this.malformedCount === 1 || now - this.malformedLoggedAt >= 60_000) {
      this.malformedLoggedAt = now;
      this.log(`whatsapp: a message from the worker did not parse and was dropped (${this.malformedCount} so far).`);
    }
  }

  // ---- the session -------------------------------------------------------------------

  private saveAuth(auth: string): void {
    if (this.linking) {
      this.pendingAuth = auth;
      return;
    }
    this.sessionAuth = auth;
    this.writeSession(auth);
  }

  private writeSession(auth: string): void {
    try {
      try {
        writeSealed(this.file, this.deps.key, { auth });
      } catch (error) {
        // Linking again replaces a session this PC could not open.
        if (!(this.replaceSession && error instanceof SealedNoKeyError)) throw error;
        rmSync(this.file, { force: true });
        writeSealed(this.file, this.deps.key, { auth });
      }
      this.replaceSession = false;
    } catch {
      this.log("whatsapp: the session could not be saved.");
    }
  }

  private forgetSession(): void {
    this.sessionAuth = null;
    this.replaceSession = false;
    try {
      rmSync(this.file, { force: true });
    } catch {
      this.log("whatsapp: the saved session could not be deleted.");
    }
  }

  private endLinking(): void {
    this.linking = false;
    this.pendingAuth = null;
    this.cancelPairing?.();
    this.cancelPairing = null;
  }

  private clearTimers(): void {
    this.cancelRestart?.();
    this.cancelRestart = null;
    this.cancelPairing?.();
    this.cancelPairing = null;
  }

  // ---- small helpers -------------------------------------------------------------------

  /** `status()` already says what the context is told, so a listener that asks sees the new state. */
  private setStatus(status: ChannelStatus): void {
    this.current = status;
    try {
      this.ctx?.onStatus({ ...status });
    } catch {
      this.log("whatsapp: a status change could not be passed on.");
    }
  }

  private ownerChat(chat: string): boolean {
    try {
      return typeof chat === "string" && this.deps.isOwner(chat);
    } catch {
      return false;
    }
  }

  private ownerChats(): string[] {
    try {
      return this.deps
        .owners()
        .filter((chat) => typeof chat === "string" && chat.length > 0 && chat.length <= 200)
        .slice(0, 1_000);
    } catch {
      return [];
    }
  }

  private log(line: string): void {
    try {
      this.deps.log?.(line);
    } catch {
      // Logging must not break the channel.
    }
  }
}

/** The stored session's auth string, or null when there is none of the right shape. */
function sessionFrom(stored: unknown): string | null {
  if (stored === null || typeof stored !== "object") return null;
  const auth = (stored as { auth?: unknown }).auth;
  return typeof auth === "string" && auth.length > 0 ? auth : null;
}
