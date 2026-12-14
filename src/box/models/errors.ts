// Sorts a failed model request by what the harness should do about it: retry
// it, compact the conversation, switch to the fallback model, or stop and show
// the message. And how a retry waits: a model step's and a helper call's alike.
import { ModelError } from "./types";

/** The waits before each retry of a model request that failed before anything came back. */
export const STEP_RETRY_DELAYS_MS = [2_000, 8_000, 30_000];

/** Waits `ms`; false, at once, when `signal` aborts first. */
export function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (waited: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      resolve(waited);
    };
    const aborted = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal.addEventListener("abort", aborted, { once: true });
  });
}

export type ModelErrorKind = "rate-limit" | "overloaded" | "timeout" | "network" | "auth" | "context-too-long" | "refused" | "bad-request" | "unknown";

export interface ErrorClass {
  kind: ModelErrorKind;
  /** Worth sending the same request again after a wait. */
  retry: boolean;
  /** The conversation has to be compacted before it can go through. */
  compact: boolean;
  /** A fallback model may answer instead. */
  fallback: boolean;
  /** What to tell the user. */
  message: string;
  /** How long the provider asked us to wait, when it said. */
  retryAfterMs: number | null;
}

const RETRY_AFTER_CAP_MS = 120_000;
const TOO_LONG = /context length|context window|maximum context|too many tokens|prompt is too long|input is too long|request too large/i;
const QUOTA = /usage_limit|insufficient_quota|quota/i;
/** Anthropic answers a used-up prepaid balance with a 400, not a 429. */
const NO_CREDIT = /credit balance is too low/i;
const USED_UP = "This account has used up its allowance with the model provider.";
/** A used-up ChatGPT plan: the same words the turn's error shows, with where to manage it. */
const PLAN_USED_UP = "You've reached the usage limit for ChatGPT plan requests in this app. Manage usage: https://chatgpt.com/settings/usage";
const NETWORK = /ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|UND_ERR|fetch failed|socket hang up/;
const UNREACHABLE = "The model provider couldn't be reached.";

export function classifyModelError(error: unknown): ErrorClass {
  if (error instanceof ModelError) {
    const { status, code, body, retryAfterMs } = error;
    const result = (kind: ModelErrorKind, retry: boolean, compact: boolean, fallback: boolean, message: string): ErrorClass => ({ kind, retry, compact, fallback, message, retryAfterMs });
    if (code === "context_length_exceeded" || ((status === 400 || status === 413 || status === 422) && TOO_LONG.test(body))) {
      return result("context-too-long", false, true, false, "The conversation is too long for this model.");
    }
    if (code === "subscription_sharing_usage_limit_exceeded") return result("rate-limit", false, false, true, PLAN_USED_UP);
    if (status === 429 && code != null && QUOTA.test(code)) return result("rate-limit", false, false, true, USED_UP);
    if (status === 400 && NO_CREDIT.test(body)) return result("rate-limit", false, false, true, USED_UP);
    if (status === 429) return result("rate-limit", true, false, true, "The model provider's rate limit was reached.");
    if (status === 408 || code === "stall" || code === "first-event-timeout") return result("timeout", true, false, true, "The model took too long to answer.");
    if ([500, 502, 503, 504, 529].includes(status)) return result("overloaded", true, false, true, "The model provider is busy.");
    if (status === 401 || status === 403) return result("auth", false, false, true, "The model provider refused the sign-in. Check it in Settings → Models.");
    // Status 0: no HTTP response at all (an adapter's SDK reported a failed connection).
    if (status === 0) return result("network", true, false, true, UNREACHABLE);
    if (status >= 400 && status < 500) return result("bad-request", false, false, false, body.slice(0, 300));
    return result("unknown", false, false, false, error.message);
  }
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const hints = [(error as { code?: unknown } | null)?.code, cause?.code, error instanceof Error ? error.message : null];
  if (hints.some((hint) => typeof hint === "string" && NETWORK.test(hint))) {
    return { kind: "network", retry: true, compact: false, fallback: true, message: UNREACHABLE, retryAfterMs: null };
  }
  return { kind: "unknown", retry: false, compact: false, fallback: false, message: error instanceof Error ? error.message : String(error), retryAfterMs: null };
}

/**
 * The HTTP date formats (RFC 9110 5.6.7): IMF-fixdate, and the obsolete RFC 850 and asctime forms a
 * recipient must still read. Date.parse alone takes far more ("May 5", "x -5").
 */
const DAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const LONG_DAY = "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)";
const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const TIME = String.raw`\d{2}:\d{2}:\d{2}`;
const HTTP_DATE = new RegExp(
  String.raw`^(?:${DAY}, \d{2} ${MONTH} \d{4} ${TIME} GMT|${LONG_DAY}, \d{2}-${MONTH}-\d{2} ${TIME} GMT|${DAY} ${MONTH} [ \d]\d ${TIME} \d{4})$`,
);

/**
 * A Retry-After header (seconds, or an HTTP date) as milliseconds from `now`, capped at two minutes;
 * null for anything else.
 */
export function parseRetryAfter(header: string | null, now: number): number | null {
  if (header == null) return null;
  const value = header.trim();
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(value)) ms = Number(value) * 1000;
  else {
    if (!HTTP_DATE.test(value)) return null;
    // An asctime date carries no zone, but means GMT.
    const at = Date.parse(/GMT$/.test(value) ? value : `${value} GMT`);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  return Math.min(Math.max(0, Math.round(ms)), RETRY_AFTER_CAP_MS);
}
