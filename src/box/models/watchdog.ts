// Ends a model stream that has gone silent: no first event in time, or too long
// between events. The stream's request is aborted and a timeout (status 408) is
// thrown, which the harness's retry loop treats like any other timeout.
import { ModelError, type ResolvedModel } from "./types";

export interface WatchdogLimits {
  /** How long the first event may take. */
  firstEventMs: number;
  /** How long the stream may go without an event once it has started. */
  idleMs: number;
}

/**
 * The adapters send a progress event for anything the provider sends that becomes no other event
 * (a tool call's arguments as they stream, reasoning, keep-alives), so the first event is the
 * provider's first sign of life and silence is real silence, not a long tool call being written.
 */
const FIRST_EVENT_MS = 90_000;
const IDLE_MS = 120_000;
/** A model at high reasoning effort may think for a long time before and between events. */
const HIGH_EFFORT_MS = 300_000;

export function watchdogFor(model: ResolvedModel): WatchdogLimits {
  const high = ("effort" in model ? model.effort : null) === "high";
  return { firstEventMs: high ? HIGH_EFFORT_MS : FIRST_EVENT_MS, idleMs: high ? HIGH_EFFORT_MS : IDLE_MS };
}

const TIMED_OUT = Symbol("timed out");
const seconds = (ms: number) => Math.ceil(ms / 1000);

/**
 * Passes `stream`'s events through. When a limit passes while it waits for the next event, calls
 * `abort()` and throws a ModelError (status 408). Only the wait counts: not the time the consumer
 * takes with an event.
 */
export async function* watched<T>(stream: AsyncGenerator<T>, limits: WatchdogLimits, abort: () => void, provider: string): AsyncGenerator<T> {
  let first = true;
  /** The consumer may leave while an event is with it; the stream is ended then too. */
  let atYield = false;
  try {
    for (;;) {
      const pending = stream.next();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limitMs = first ? limits.firstEventMs : limits.idleMs;
      const timeout = new Promise<typeof TIMED_OUT>((resolve) => (timer = setTimeout(() => resolve(TIMED_OUT), limitMs)));
      let result: IteratorResult<T> | typeof TIMED_OUT;
      try {
        result = await Promise.race([pending, timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (result === TIMED_OUT) {
        // The pending next() settles (or not) once the abort reaches the request: nobody waits for it.
        // An awaited return() would never settle behind it, and some adapters end quietly when aborted,
        // so the error is thrown here rather than left to come from the stream.
        pending.catch(() => undefined);
        abort();
        stream.return(undefined).catch(() => undefined);
        throw first
          ? new ModelError(408, `The model sent nothing for ${seconds(limitMs)} seconds.`, "first-event-timeout", provider)
          : new ModelError(408, `The model went silent for ${seconds(limitMs)} seconds.`, "stall", provider);
      }
      if (result.done === true) return;
      first = false;
      atYield = true;
      yield result.value;
      atYield = false;
    }
  } finally {
    if (atYield) await stream.return(undefined);
  }
}
