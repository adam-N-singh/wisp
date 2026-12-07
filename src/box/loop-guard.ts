// Stops a bot that keeps making the same failing tool call: from the second identical failure the
// result carries a warning, after the fourth the call isn't run, and the harness ends a turn in
// which three calls were refused.

/** The failure from which a result carries a warning. */
export const WARN_FROM = 2;
/** Failures after which the same call is not run again. */
export const BLOCK_AFTER = 4;
/** Calls refused in one turn after which the harness stops the turn. */
export const STOP_AFTER_BLOCKED = 3;
export const BLOCKED_MESSAGE = "Not run: this exact call has failed 4 times with the same error. Try something different, or tell the user what is blocking you.";

/** How much of an error's text decides whether it is the same error. */
const ERROR_CHARS = 300;

/** JSON with every object's keys sorted, so the same arguments give the same text in any order. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner != null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );
}

export class LoopGuard {
  /** Each failing call's last error (its first ERROR_CHARS characters) and how many times in a row it failed with it. */
  private readonly failures = new Map<string, { error: string; count: number }>();
  private refused = 0;

  /** Calls refused by `blocked` since `newTurn`. */
  get blockedCalls(): number {
    return this.refused;
  }

  /** Call before running a tool: true (and counted) when this exact call has failed BLOCK_AFTER times with the same error. */
  blocked(name: string, args: unknown): boolean {
    if ((this.failures.get(keyOf(name, args))?.count ?? 0) < BLOCK_AFTER) return false;
    this.refused++;
    return true;
  }

  /** Call after a tool ran. Returns text to append to a failed result, or null. */
  record(name: string, args: unknown, outcome: { ok: boolean; error: string | null; mutating: boolean }): string | null {
    const key = keyOf(name, args);
    if (outcome.ok) {
      // A change may be what the failing calls were waiting for.
      if (outcome.mutating) this.failures.clear();
      else this.failures.delete(key);
      return null;
    }
    const error = (outcome.error ?? "").slice(0, ERROR_CHARS);
    const previous = this.failures.get(key);
    const count = previous?.error === error ? previous.count + 1 : 1;
    this.failures.set(key, { error, count });
    return count >= WARN_FROM ? `\n\nThis exact call has now failed ${count} times with the same error. Change the approach instead of repeating it.` : null;
  }

  /** A new turn: its refused calls count from zero; the failures stay. */
  newTurn(): void {
    this.refused = 0;
  }
}

const keyOf = (name: string, args: unknown): string => `${name}\u0000${stableJson(args)}`;
