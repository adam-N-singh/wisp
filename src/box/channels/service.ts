// The phone channel as the box runs it: the owners list, the WhatsApp linked
// device and the router, built once the key that seals their files is known
// (on a box server at once, with none), and what the gateway's methods do with
// them. Until they are built, or when the saved owners can't be opened on this
// PC, the state says so and every method that would change anything refuses.
//
// The host gives it the harness and the store only as objects holding the
// methods the router's RouterDeps names (routerHarness and routerStore in
// host.ts), so no channel code holds either or can reach anything else of
// them at run time. A permission request is settled from a phone only through
// routerApprovals in host.ts: one allow-once or one refusal, which the harness
// checks again against box/phone-approvals.ts.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelsState, ChannelStatus } from "../../shared/channels";
import type { ResultDelivery } from "../../shared/model";
import { replaceFileSync } from "../../shared/replace-file";
import type { ActivityPayload, TurnOutcome } from "../harness";
import { CommandError } from "../http";
import { Owners } from "./owners";
import { ChannelRouter, type RouterDeps } from "./router";
import { SealedNoKeyError, SealedUnreadableError } from "./sealed";
import { WhatsAppLinked, type WorkerHandle } from "./whatsapp-linked/adapter";

export type WhatsAppMode = ChannelsState["whatsapp"]["mode"];

export const NO_KEY = "The saved phone pairing can't be opened on this PC.";
export const UNREADABLE = "The saved phone pairing could not be read.";
const NOT_READY = "The phone channel isn't ready yet. Try again in a moment.";
export const LINK_REFUSED = {
  connected: "WhatsApp is already linked. Unlink it first.",
  pairing: "WhatsApp is already being linked. Cancel that first.",
  connecting: "WhatsApp is connecting with the saved link. Unlink it first to link again.",
  unreadable: "The saved WhatsApp session can't be opened on this PC. Reset to start over.",
} as const;
export const MODE_UNSAVED = "The WhatsApp setting could not be saved, so linking was not started.";
export const SESSION_UNREADABLE = "The saved WhatsApp session could not be read, so linking was not started.";
export const RESET_INCOMPLETE = "Some of the phone link's files could not be deleted. Close other programs that may use them and reset again.";
/** A change of the ignored count alone goes out at most once in this long. */
export const IGNORED_BROADCAST_MS = 2_000;
/** A mode that could not be saved is tried again at a change at most once in this long. */
const SAVE_RETRY_MS = 5_000;
/** Errors of a file another program holds for a moment (a scanner, a backup): the read is tried again. */
const PASSING_READ_ERRORS = new Set(["EBUSY", "EPERM", "EACCES"]);
/** The waits between those tries: about a second in all. */
const READ_RETRY_DELAYS_MS = [50, 100, 150, 200, 250, 250];

export interface PhoneChannelsDeps {
  /** The box's data folder: the channel keeps its files in <dataDir>/channels. */
  dataDir: string;
  /** Absolute: where the worker downloads an owner's attachments. */
  attachmentsDir: string;
  /** The store's three methods the router reads (routerStore in host.ts). */
  store: RouterDeps["store"];
  /** The harness's seven methods the router calls (routerHarness in host.ts). */
  harness: RouterDeps["harness"];
  /** What the router may do about a permission request (routerApprovals in host.ts). */
  approvals: RouterDeps["approvals"];
  /** A bot's skill commands, each with its leading "/". */
  skillCommands: RouterDeps["skillCommands"];
  /** Whether a bot's main chat is being summarised. */
  summarising: RouterDeps["summarising"];
  /** Starts the WhatsApp worker; called only when linking or when a saved session exists. */
  spawnWorker(): WorkerHandle;
  transcribe: RouterDeps["transcribe"];
  /** The box runs on this PC (not a server): only then can a phone approve commands and file edits on it. */
  onThisPc?: boolean;
  /** The channels state changed: the host broadcasts it. */
  changed(state: ChannelsState): void;
  /** Never given a QR string, a pairing code, a chat id or a number. */
  log(line: string): void;
  /** Tests look at what the router is given. */
  createRouter?: (deps: RouterDeps) => ChannelRouter;
  /** Tests drive the ignored count's save and broadcast by hand. Returns a function that cancels the timer. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** Deletes a file or folder of the channel's in a reset; tests make it fail. */
  remove?: (path: string) => void;
  /** Writes a file of the channel's settings; tests make it fail part-way. */
  writeFile?: (path: string, data: string) => void;
  /** Reads settings.json or the stored session; tests make it fail. */
  readFile?: (path: string) => Buffer;
  /** The clock that spaces out tries to save the mode; tests set it. */
  now?: () => number;
}

/**
 * What the phone channel hears of the box's events, never of broadcast itself: every activity of a
 * bot's main session (from the harness), and a task thread's questions and approvals (from Threads).
 */
export function phoneTaps(phone: () => PhoneChannels | null) {
  return {
    main(channel: string, payload: unknown): void {
      if (channel === "activity") phone()?.activity(payload as ActivityPayload, "main");
    },
    thread(channel: string, payload: unknown): void {
      const kind = (payload as ActivityPayload | null)?.kind;
      if (channel === "activity" && (kind === "needs-approval" || kind === "question")) phone()?.activity(payload as ActivityPayload, "thread");
    },
  };
}

/**
 * settings.json. While a link attempt is under way, `linkingFrom` holds the mode in force before it and
 * the SHA-256 of the session stored then (null with none), so a box that ends during the attempt can
 * tell which session, and so which mode, is in force when it starts again.
 */
interface Settings {
  whatsappMode: WhatsAppMode;
  linkingFrom?: { mode: WhatsAppMode; session: string | null };
}

interface Built {
  owners: Owners;
  adapter: WhatsAppLinked;
  router: ChannelRouter;
}

export class PhoneChannels {
  private readonly dir: string;
  private readonly settingsFile: string;
  /** The adapter's stored session (whatsapp-linked/adapter.ts keeps it there). */
  private readonly sessionFile: string;
  private mode: WhatsAppMode;
  /** While a link attempt is under way: the mode in force before it, put back if the attempt does not link. */
  private linkingFrom: WhatsAppMode | null = null;
  /** The mode in force could not be saved: tried again at a change, at most once every SAVE_RETRY_MS, until it is. */
  private modeUnsaved = false;
  /** When the mode was last tried to be saved, by the `now` clock. */
  private lastSave = -Infinity;
  /**
   * The saved mode could not be read, so "self" is in force for this run as a guess: it is never saved,
   * and settings.json stays as it is for a later start to read.
   */
  private modeGuessed = false;
  private started = false;
  /** The key start() was given: a reset builds the channel again with it. */
  private key: Buffer | null = null;
  private built: Built | null = null;
  /** stop() was called (the box is closing): a reset under way builds nothing again. */
  private stopped = false;
  /** Why the channel can't run (the owners file can't be opened): shown as its state. */
  private failure: string | null = null;
  private readonly setTimer: (fn: () => void, ms: number) => () => void;
  /** The ignored count changed since the state last went out. */
  private ignoredPending = false;
  /** Set while a broadcast of the ignored count waits out IGNORED_BROADCAST_MS. */
  private cancelIgnoredBroadcast: (() => void) | null = null;

  constructor(private readonly deps: PhoneChannelsDeps) {
    this.dir = join(deps.dataDir, "channels");
    this.settingsFile = join(this.dir, "settings.json");
    this.sessionFile = join(this.dir, "whatsapp", "session.bin");
    this.mode = this.readMode();
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        timer.unref?.();
        return () => clearTimeout(timer);
      });
  }

  /**
   * Builds the channel and starts it (the worker only if a session is saved). Once; later calls do nothing.
   * An owners file that exists but can't be read leaves the channel off with an error, the file untouched.
   */
  start(key: Buffer | null): void {
    if (this.started) return;
    this.started = true;
    this.key = key;
    let owners: Owners;
    try {
      owners = new Owners(join(this.dir, "owners.json"), key, Date.now, undefined, this.setTimer);
    } catch (error) {
      this.failure = error instanceof SealedNoKeyError || error instanceof SealedUnreadableError ? NO_KEY : UNREADABLE;
      this.deps.log(error instanceof SealedNoKeyError ? "channels: the owners file is sealed and this box has no key for it; the phone channel is off." : "channels: the owners file could not be read; the phone channel is off.");
      return this.changed();
    }
    const adapter = new WhatsAppLinked({
      dir: join(this.dir, "whatsapp"),
      key,
      mode: () => this.mode,
      isOwner: (chat) => owners.isOwner(chat),
      owners: () => owners.list().map((owner) => owner.chat),
      spawnWorker: () => this.deps.spawnWorker(),
      attachmentsDir: this.deps.attachmentsDir,
      log: this.deps.log,
    });
    const routerDeps: RouterDeps = {
      store: this.deps.store,
      harness: this.deps.harness,
      approvals: this.deps.approvals,
      owners,
      adapters: [adapter],
      skillCommands: this.deps.skillCommands,
      summarising: this.deps.summarising,
      changed: () => this.changed(),
      ignoredChanged: () => this.ignoredChanged(),
      ...(this.deps.transcribe != null ? { transcribe: this.deps.transcribe } : {}),
      log: this.deps.log,
    };
    const router = (this.deps.createRouter ?? ((d) => new ChannelRouter(d)))(routerDeps);
    this.built = { owners, adapter, router };
    void router.start().then(
      () => this.changed(),
      () => this.deps.log("channels: the phone channel could not start."),
    );
  }

  state(): ChannelsState {
    const onThisPc = this.deps.onThisPc === true;
    const off = (status: ChannelStatus): ChannelsState => ({ whatsapp: { ...status, mode: this.mode }, onThisPc, owners: [], pairing: null, ignored: 0, pairingCancelled: false });
    if (this.failure != null) return off({ state: "error", detail: this.failure, reason: "unreadable" });
    const built = this.built;
    if (built == null) return off({ state: "off" });
    return {
      whatsapp: { ...built.adapter.status(), mode: this.mode },
      onThisPc,
      owners: built.owners.list(),
      pairing: built.owners.pairing(),
      ignored: built.owners.ignored(),
      pairingCancelled: built.owners.pairingCancelled(),
    };
  }

  /**
   * Starts pairing: the state shows "pairing" with a QR once the worker has one. Refused while linked,
   * linking, or while a saved link is connecting or reconnecting (linking would retire a working session),
   * and while the saved session can't be read (only a reset goes past that).
   *
   * The mode is saved before the attempt starts, with the stored session's digest; when the session can't
   * be read or the mode can't be saved, a CommandError says so and nothing starts. While the attempt is
   * under way the mode is the attempt's. When the attempt links, its mode is kept; when it ends any other
   * way (it does not start, is cancelled, times out, is refused), the mode in force before it is put back,
   * in memory and on disk, so a session stored before it runs again in its own mode. A mode guessed at
   * start (see readMode) is read again first.
   */
  link(mode: WhatsAppMode): void {
    const { adapter } = this.ready();
    const status = adapter.status();
    const refuse = (sentence: string) => new CommandError(409, sentence, "channels.refused");
    if (status.state === "connected") throw refuse(LINK_REFUSED.connected);
    if (status.state === "pairing") throw refuse(LINK_REFUSED.pairing);
    if (status.reason === "connecting" || status.reason === "reconnecting") throw refuse(LINK_REFUSED.connecting);
    if (status.reason === "unreadable") throw refuse(LINK_REFUSED.unreadable);
    if (this.modeGuessed) this.mode = this.readMode();
    const before = this.mode;
    let session: string | null;
    try {
      session = this.digest();
    } catch {
      this.deps.log("channels: the saved WhatsApp session could not be read, so linking was not started.");
      throw new CommandError(500, SESSION_UNREADABLE, "channels.session-unreadable");
    }
    try {
      this.writeSettings({ whatsappMode: mode, linkingFrom: { mode: before, session } });
    } catch {
      this.deps.log("channels: the WhatsApp mode could not be saved, so linking was not started.");
      throw new CommandError(500, MODE_UNSAVED, "channels.mode-unsaved");
    }
    this.modeUnsaved = false;
    this.modeGuessed = false;
    // The worker is started with the mode, so it is set before the attempt starts.
    this.mode = mode;
    this.linkingFrom = before;
    try {
      adapter.link();
    } catch (error) {
      this.endAttempt(before);
      throw error;
    }
    this.changed();
  }

  /** Logs the device out when it is linked; while it is still pairing, stops the worker without logging out. */
  async unlink(): Promise<void> {
    const { adapter, router } = this.ready();
    // No code a phone was sent answers anything once the link is going.
    router.forgetCodes();
    await adapter.unlink();
    this.changed();
  }

  /** A new six-digit code a phone sends to become an owner; the worker hears until when it is open. */
  startPairing(): { code: string; expiresAt: number } {
    const { owners, adapter } = this.ready();
    const pairing = owners.startPairing();
    adapter.setPairing(pairing.expiresAt);
    this.changed();
    return pairing;
  }

  /** Removes every owner with this number; what waited for their chats is dropped. */
  removeOwner(number: string): void {
    const { owners, router } = this.ready();
    owners.remove(number);
    router.ownersChanged();
    this.changed();
  }

  /**
   * Whether every owner with this number may answer approvals from their phone; turned off, no code their
   * chats were sent answers anything. Refused (404) for a number no owner has.
   */
  changeApprovals(number: string, allowed: boolean): void {
    const { owners, router } = this.ready();
    if (!owners.setApprovals(number, allowed)) throw new CommandError(404, "No paired phone has that number.", "channels/no-owner");
    router.approvalsChanged();
    this.changed();
  }

  /**
   * Whether every owner with this number may also approve commands and file edits on this PC (it counts
   * only with approvals from the phone on); turned off, no code for such a request their chats were sent
   * answers anything. Refused (409) on a box that isn't on this PC, and (404) for a number no owner has.
   */
  changePcApprovals(number: string, allowed: boolean): void {
    const { owners, router } = this.ready();
    if (this.deps.onThisPc !== true) throw new CommandError(409, "Only the box on this PC can let a phone approve commands and file edits on it.", "channels/not-on-this-pc");
    if (!owners.setPcApprovals(number, allowed)) throw new CommandError(404, "No paired phone has that number.", "channels/no-owner");
    router.approvalsChanged();
    this.changed();
  }

  /**
   * Starts over, in any state, and is the one method that works when the saved owners can't be opened
   * here: stops the worker if one runs, deletes the channel's saved session, owners and mode, and builds
   * the channel afresh (off, with no owners) with the key the box has now. In a healthy state this is
   * unlinking without logging out on WhatsApp's side, plus removing every owner. (WhatsApp may then list
   * the device as linked until the phone removes it.) When a file could not be deleted, the channel is
   * still built again from what is left, and then a CommandError says so.
   */
  async reset(): Promise<void> {
    const built = this.built;
    const wasStarted = this.started;
    this.built = null;
    this.failure = null;
    this.started = false;
    this.linkingFrom = null;
    this.modeUnsaved = false;
    this.modeGuessed = false;
    this.endIgnoredBroadcast();
    if (built != null) {
      // A count not yet saved would write the owners file again after it is deleted.
      built.owners.discardPending();
      try {
        await built.router.stop();
      } catch {
        this.deps.log("channels: the phone channel did not stop cleanly before its reset.");
      }
    }
    // The files of owners.ts and the adapter, on their known paths: neither offers a reset of its own.
    let incomplete = false;
    for (const path of [join(this.dir, "whatsapp"), join(this.dir, "owners.json"), this.settingsFile]) {
      try {
        (this.deps.remove ?? removePath)(path);
      } catch {
        incomplete = true;
        this.deps.log("channels: a file of the phone channel could not be deleted.");
      }
    }
    this.mode = "dedicated";
    this.deps.log(incomplete ? "channels: the phone channel was reset, but not every file of it was deleted." : "channels: the phone channel was reset.");
    // A box on this PC that has not had its first configure yet builds it then, as it would have.
    if (!this.stopped) {
      if (wasStarted) this.start(this.key);
      else this.changed();
    }
    if (incomplete) throw new CommandError(500, RESET_INCOMPLETE, "channels.reset-incomplete");
  }

  /** A bot's activity: its main session's, or (`from` "thread") one of its task threads'. */
  activity(payload: ActivityPayload, from: "main" | "thread" = "main"): void {
    this.built?.router.activity(payload, from);
  }

  /** An automation's or scheduled skill's run ended, with the outcome object the harness gave. */
  automationSettled(agentId: string, deliver: ResultDelivery | undefined, outcome: TurnOutcome): void {
    this.built?.router.automationSettled(agentId, deliver, outcome);
  }

  /** Stops the router, which stops the adapter and its worker, and writes an ignored count not yet saved. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.endIgnoredBroadcast();
    const built = this.built;
    if (built == null) return;
    try {
      await built.router.stop();
    } finally {
      try {
        built.owners.flush();
      } catch {
        this.deps.log("channels: the count of ignored messages could not be saved.");
      }
    }
  }

  private ready(): Built {
    if (this.failure != null) throw new CommandError(409, this.failure, "channels.unavailable");
    if (this.built == null) throw new CommandError(409, NOT_READY, "channels.unavailable");
    return this.built;
  }

  /**
   * A mode not yet saved is saved (tried at most once every SAVE_RETRY_MS), the mode is settled if a link
   * attempt has ended, the worker's view of the owners and the pairing is brought up to date, then the
   * state goes out.
   */
  private changed(): void {
    try {
      if (this.modeUnsaved && this.linkingFrom == null && this.now() - this.lastSave >= SAVE_RETRY_MS) this.saveMode();
      const built = this.built;
      if (built != null) {
        this.settleAttempt(built.adapter.status().state);
        built.adapter.ownersChanged();
        built.adapter.setPairing(built.owners.pairing()?.expiresAt ?? null);
      }
      this.publish();
    } catch {
      this.deps.log("channels: the phone channel's state could not be passed on.");
    }
  }

  /**
   * Called on every status the adapter gives, before it acts on it: the adapter tells its status before
   * it starts a worker, so a stored session put back in service after an attempt starts in its own mode.
   * While "pairing" the attempt goes on; "connected" means it linked, and its mode is kept; anything else
   * means it ended without linking.
   */
  private settleAttempt(state: ChannelStatus["state"]): void {
    const before = this.linkingFrom;
    if (before == null || state === "pairing") return;
    this.endAttempt(state === "connected" ? this.mode : before);
  }

  /** The attempt is over and `mode` is in force: saved without the attempt's record (see saveMode). */
  private endAttempt(mode: WhatsAppMode): void {
    this.mode = mode;
    this.linkingFrom = null;
    this.saveMode();
  }

  /**
   * Written whole or not at all, as sealed.ts writes: to a temporary file, renamed over settings.json. A
   * write that fails part-way leaves the earlier file as it was, and the temporary file is removed.
   */
  private writeSettings(settings: Settings): void {
    mkdirSync(this.dir, { recursive: true });
    const temp = `${this.settingsFile}.${process.pid}.tmp`;
    try {
      (this.deps.writeFile ?? writeSettingsFile)(temp, `${JSON.stringify(settings)}\n`);
    } catch (error) {
      try {
        rmSync(temp, { force: true });
      } catch {
        // The write's error is the one passed on.
      }
      throw error;
    }
    replaceFileSync(temp, this.settingsFile);
  }

  /**
   * Saves the mode in force, with no attempt's record. When it can't, it is tried again at a later change,
   * at most once every SAVE_RETRY_MS, until it is. A guessed mode is never saved.
   */
  private saveMode(): void {
    if (this.modeGuessed) return;
    this.lastSave = this.now();
    try {
      this.writeSettings({ whatsappMode: this.mode });
      this.modeUnsaved = false;
    } catch {
      if (!this.modeUnsaved) this.deps.log("channels: the WhatsApp mode could not be saved.");
      this.modeUnsaved = true;
    }
  }

  /**
   * The saved mode; "dedicated" when there is no settings.json. A box that ended during a link attempt
   * finds the attempt's record: the mode before it holds if the session stored then is still the one
   * stored, and the attempt's mode if the attempt stored a new one. It is decided without reading the
   * session when it can be: when both modes are the same, and when no session was stored before the
   * attempt and one is there now. The answer is then saved without the record (and, when that fails, at a
   * later change).
   *
   * A read that fails as a file held for a moment does is tried again for about a second. When settings.json
   * is there but still can't be read or parsed, or the session the record needs can't be read (so one of
   * its two modes is "self"), "self" is the guess for this run: the more closed mode, as only the
   * self-chat is heard in it. A guess is never saved: settings.json stays as it is for a later start, and
   * a link reads it again first.
   */
  private readMode(): WhatsAppMode {
    this.modeGuessed = false;
    let stored: { whatsappMode?: unknown; linkingFrom?: { mode?: unknown; session?: unknown } } | null;
    try {
      stored = JSON.parse(this.read(this.settingsFile).toString("utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "dedicated";
      return this.guessSelf();
    }
    const mode = asMode(stored?.whatsappMode);
    const from = stored?.linkingFrom;
    if (from == null || typeof from !== "object") return mode;
    const before = asMode(from.mode);
    let settled: WhatsAppMode;
    if (before === mode) settled = mode;
    else if (from.session == null && existsSync(this.sessionFile)) settled = mode;
    else {
      try {
        settled = this.digest() === from.session ? before : mode;
      } catch {
        return this.guessSelf();
      }
    }
    this.lastSave = this.now();
    try {
      this.writeSettings({ whatsappMode: settled });
    } catch {
      this.deps.log("channels: the WhatsApp mode could not be saved.");
      this.modeUnsaved = true;
    }
    return settled;
  }

  /** The mode could not be read: "self" is in force for this run only (see readMode). */
  private guessSelf(): WhatsAppMode {
    this.modeGuessed = true;
    this.deps.log(`channels: the WhatsApp mode could not be read; "my own number" is used for this run.`);
    return "self";
  }

  /** The stored session's SHA-256 in hex, or null when there is none. Any other error reading it is thrown. */
  private digest(): string | null {
    let bytes: Buffer;
    try {
      bytes = this.read(this.sessionFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    return createHash("sha256").update(bytes).digest("hex");
  }

  /** Reads a file, trying again for about a second while it fails as a file held for a moment does. */
  private read(path: string): Buffer {
    const read = this.deps.readFile ?? ((file: string) => readFileSync(file));
    for (const delay of READ_RETRY_DELAYS_MS) {
      try {
        return read(path);
      } catch (error) {
        if (!PASSING_READ_ERRORS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
        sleepSync(delay);
      }
    }
    return read(path);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * Only the ignored count changed (a stranger's message): the worker needs nothing, and the state goes out
   * at once, then at most once every IGNORED_BROADCAST_MS while more come.
   */
  private ignoredChanged(): void {
    this.ignoredPending = true;
    if (this.cancelIgnoredBroadcast == null) this.ignoredBroadcast();
  }

  private ignoredBroadcast(): void {
    if (!this.ignoredPending || this.stopped) return;
    this.publish();
    this.cancelIgnoredBroadcast = this.setTimer(() => {
      this.cancelIgnoredBroadcast = null;
      this.ignoredBroadcast();
    }, IGNORED_BROADCAST_MS);
  }

  private endIgnoredBroadcast(): void {
    this.cancelIgnoredBroadcast?.();
    this.cancelIgnoredBroadcast = null;
    this.ignoredPending = false;
  }

  /** The state goes out, with the ignored count as it is now. */
  private publish(): void {
    this.ignoredPending = false;
    try {
      this.deps.changed(this.state());
    } catch {
      this.deps.log("channels: the phone channel's state could not be passed on.");
    }
  }
}

/** A file or folder and everything in it; a file another program holds is tried again a few times (Windows). */
function removePath(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function writeSettingsFile(path: string, data: string): void {
  writeFileSync(path, data, { mode: 0o600 });
}

function asMode(value: unknown): WhatsAppMode {
  return value === "self" ? "self" : "dedicated";
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
