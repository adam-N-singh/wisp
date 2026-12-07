// Short side calls to a model for background work (summaries and the like). They go to the
// helper model set in Settings → Models, a cheaper one if the user picks it, or else to the
// bot's own model. Claude Code runs as its own engine, so it can't serve them.
// A call runs like a model step: under the watchdog, and retried after a failure a retry may fix
// while nothing has come back yet, except a timeout, which ends the call at once, as does a provider
// asking to wait longer than the retry's planned delay.
import type { BoxModelConfig } from "../shared/edges";
import { type ModelRef, PROVIDER_LABELS } from "../shared/model";
import { type ResolvedModel, type ResolveDeps, resolveModel, streamModel } from "./models";
import { classifyModelError, STEP_RETRY_DELAYS_MS, waitUnlessAborted } from "./models/errors";
import { type WatchdogLimits, watchdogFor, watched } from "./models/watchdog";

export interface HelperDeps {
  models(): BoxModelConfig | null;
  resolveDeps: ResolveDeps;
  /** The waits before each retry, when not STEP_RETRY_DELAYS_MS (tests); as many retries as waits. */
  retryDelaysMs?: number[];
  /** How long the stream may stay silent, when not watchdogFor's limits (tests). */
  watchdog?: Partial<WatchdogLimits>;
}

export interface HelperRequest {
  system: string;
  user: string;
  signal: AbortSignal;
  /** The text is cut here; without maxOutputTokens, the provider is asked for no more than this many characters' worth of tokens (four characters each). */
  maxOutputChars?: number;
  /** The provider's own output limit, in tokens, when it is not maxOutputChars' (room for a model's reasoning tokens). */
  maxOutputTokens?: number;
  /** Called once for each attempt that reported usage, however it ended, so the caller can write a usage row. A throw from it is caught and ignored, so it never hides the call's result or error. */
  onUsage?(used: { input: number; output: number; cached: number }, ref: ModelRef): void;
}

export interface HelperResult {
  text: string;
  model: ModelRef;
  /** The tokens of the attempt that answered (failed attempts go only to onUsage). */
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** The answer was cut for length: the provider stopped at its output limit, or the maxOutputChars cut removed some. */
  truncated: boolean;
}

/** Resolution only reads the config; a token is asked for when a request goes out, which helperRef never sends. */
const NO_TOKEN: ResolveDeps = { chatGptToken: () => Promise.reject(new Error("helperRef sends no request.")) };

/** The model callHelper uses: the helper model when it can be used now, else `fallback` (the bot's own model), else none. */
function helperModel(config: BoxModelConfig | null, fallback: ModelRef, resolveDeps: ResolveDeps): ResolvedModel | null {
  const usable = (ref: ModelRef): ResolvedModel | null => {
    if (ref.provider === "claude-code") return null;
    const resolution = resolveModel(config, ref, resolveDeps);
    return resolution.ok ? resolution.model : null;
  };
  return usable(config?.helperModel ?? fallback) ?? usable(fallback);
}

/** Which model callHelper would use with this config, or null when none can serve it. */
export function helperRef(config: BoxModelConfig | null, fallback: ModelRef): ModelRef | null {
  return helperModel(config, fallback, NO_TOKEN)?.ref ?? null;
}

export async function callHelper(deps: HelperDeps, fallback: ModelRef, request: HelperRequest): Promise<HelperResult> {
  // No provider search either: it would add tools, cost and delay (and on Anthropic, pause_turn finishes).
  // With web search off, X search is off too.
  const live = deps.models();
  const config = live == null ? null : { ...live, webSearch: false };
  const model = helperModel(config, fallback, deps.resolveDeps);
  if (model == null) throw new Error("No model is available for background work.");

  const delays = deps.retryDelaysMs ?? STEP_RETRY_DELAYS_MS;
  const base = watchdogFor(model);
  const limits: WatchdogLimits = { firstEventMs: deps.watchdog?.firstEventMs ?? base.firstEventMs, idleMs: deps.watchdog?.idleMs ?? base.idleMs };
  const maxOutputTokens = request.maxOutputTokens ?? (request.maxOutputChars != null ? Math.ceil(request.maxOutputChars / 4) : undefined);
  const stopped = () => request.signal.reason ?? new Error("The background request was stopped.");

  for (let retries = 0; ; retries++) {
    let text = "";
    let used: { input: number; output: number; cached: number } | null = null;
    let finish = "stop";
    // The attempt's own abort follows the caller's, so the watchdog can end a silent stream on its own.
    const attempt = new AbortController();
    const follow = () => attempt.abort(request.signal.reason);
    if (request.signal.aborted) follow();
    else request.signal.addEventListener("abort", follow, { once: true });
    try {
      const events = watched(
        streamModel(model, { system: request.system, items: [{ kind: "user", parts: [{ type: "text", text: request.user }] }], tools: [], signal: attempt.signal, maxOutputTokens }),
        limits,
        () => attempt.abort(),
        PROVIDER_LABELS[model.ref.provider],
      );
      // Only text, usage and how it finished matter here; every other event (reasoning, progress, …) is ignored.
      for await (const event of events) {
        if (event.type === "text") text += event.delta;
        else if (event.type === "usage") {
          used ??= { input: 0, output: 0, cached: 0 };
          used.input += event.inputTokens;
          used.output += event.outputTokens;
          used.cached += event.cachedTokens;
        } else if (event.type === "done") {
          if (event.finishReason === "refusal") throw new Error(`The model refused the background request${event.detail != null ? `: ${event.detail}` : "."}`);
          finish = event.finishReason;
        }
      }
      // Some adapters end quietly when aborted: what came so far is no answer.
      if (request.signal.aborted) throw stopped();
      const kept = request.maxOutputChars != null ? text.slice(0, request.maxOutputChars) : text;
      const truncated = finish === "length" || finish === "pause_turn" || kept.length < text.length;
      return { text: kept, model: model.ref, inputTokens: used?.input ?? 0, outputTokens: used?.output ?? 0, cachedTokens: used?.cached ?? 0, truncated };
    } catch (error) {
      if (request.signal.aborted) throw stopped();
      // A timeout (the watchdog's or the provider's) is not retried: a hung helper would hold the turn for minutes,
      // and the caller's fallback, and a later try, cover a slow helper. A model step does retry it (harness.ts).
      const failure = classifyModelError(error);
      if (!failure.retry || failure.kind === "timeout" || text.length > 0 || retries >= delays.length) throw error;
      // A retry never waits longer than planned: a provider asking for more ends the call, and the caller's fallback covers it.
      if (failure.retryAfterMs != null && failure.retryAfterMs > delays[retries]) throw error;
      if (!(await waitUnlessAborted(failure.retryAfterMs ?? delays[retries], request.signal))) throw stopped();
    } finally {
      request.signal.removeEventListener("abort", follow);
      if (used != null) {
        try {
          request.onUsage?.(used, model.ref);
        } catch {
          // A usage row that wasn't written must not replace the call's result or error.
        }
      }
    }
  }
}
