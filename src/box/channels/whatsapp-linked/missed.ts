// When the worker tells the box about messages an owner sent while this device
// was offline. A stale message is never acted on; it is counted per chat, and
// the counts go to the box only after a quiet period: QUIET_MS with no further
// stale message for any chat, the clock starting when WhatsApp says the
// offline backlog is in (`receivedPendingNotifications`) or, if it never does,
// FALLBACK_MS after the connection opens. Baileys 7.0.2 sends that signal
// before it has finished decrypting the backlog (its offline-node processor
// runs on its own and yields every 10 nodes), so stale messages can still
// arrive after it; the quiet period takes them in. The report itself runs
// behind the worker's inbound queue, so it cannot overtake messages still being
// handled. A chat already reported keeps counting: what arrives later goes in
// a further report, for the further count only. An owner is never told a
// number lower than what was dropped.
//
// One reporter per connection. Once closed, every call returns at once, so a
// call left over from an old connection does nothing to the new one. Time and
// the queue are passed in, so this file is tested without a socket.

export const FALLBACK_MS = 30_000;
export const QUIET_MS = 5_000;

export interface MissedDeps {
  /** Runs `fn` after `ms`; returns a function that cancels it. */
  setTimer(fn: () => void, ms: number): () => void;
  /** Runs `fn` after everything already in the worker's inbound queue. */
  afterQueue(fn: () => void): void;
  /** Tells the box: `count` more stale messages in `chat`. */
  report(chat: string, count: number): void;
}

export class MissedReporter {
  private readonly counts = new Map<string, number>();
  private closed = false;
  private open = false;
  /** The backlog signal came (or the fallback passed): a count now starts the quiet period. */
  private armed = false;
  private cancelQuiet: (() => void) | null = null;
  private cancelFallback: (() => void) | null = null;

  constructor(private readonly deps: MissedDeps) {}

  /** The connection opened: wait for the backlog signal, at most FALLBACK_MS. */
  opened(): void {
    if (this.closed || this.open) return;
    this.open = true;
    if (this.armed) return this.restartQuiet();
    this.cancelFallback = this.deps.setTimer(() => {
      this.cancelFallback = null;
      this.backlogIn();
    }, FALLBACK_MS);
  }

  /** WhatsApp says the offline backlog is in. */
  backlogIn(): void {
    if (this.closed) return;
    this.cancelFallback?.();
    this.cancelFallback = null;
    this.armed = true;
    this.restartQuiet();
  }

  /** One stale message in `chat`. */
  count(chat: string): void {
    if (this.closed) return;
    this.counts.set(chat, (this.counts.get(chat) ?? 0) + 1);
    if (this.armed) this.restartQuiet();
  }

  /** The connection is gone: nothing more is reported, and every timer stops. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelQuiet?.();
    this.cancelFallback?.();
    this.cancelQuiet = this.cancelFallback = null;
    this.counts.clear();
  }

  private restartQuiet(): void {
    this.cancelQuiet?.();
    this.cancelQuiet = this.deps.setTimer(() => {
      this.cancelQuiet = null;
      this.deps.afterQueue(() => this.flush());
    }, QUIET_MS);
  }

  private flush(): void {
    // A stale message that came while waiting for the queue started a new quiet period; that one reports.
    if (this.closed || !this.open || this.cancelQuiet !== null) return;
    const taken = [...this.counts];
    this.counts.clear();
    for (const [chat, count] of taken) this.deps.report(chat, count);
  }
}
