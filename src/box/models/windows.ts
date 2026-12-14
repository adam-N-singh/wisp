// Context window sizes, in tokens, so a long conversation can be summarised before
// it outgrows its model. A per-model override in the box's model config
// (BoxModelConfig.contextWindows, keyed "provider:model", or "provider:*" for every
// model of a provider, the exact key first) wins over the table;
// a model the table doesn't know, and the mock provider, get DEFAULT_CONTEXT_WINDOW.
import { formatModelRef, type ModelRef, type ProviderId } from "../../shared/model";

export const DEFAULT_CONTEXT_WINDOW = 128_000;

export type WindowRow = [provider: ProviderId, modelPrefix: string, tokens: number];

// Checked 2026-12-05 against each provider's own model documentation:
// - xAI: https://docs.grok.com/docs/models (and /docs/models/grok-4.7, /docs/models/grok-4.3)
// - OpenAI: https://developers.openai.com/api/docs/models (and /docs/models/gpt-6.1-sol, /docs/models/gpt-6.2-sol)
// - Anthropic: https://platform.claude.com/docs/en/about-claude/models/overview (and /docs/en/models/opus-5-5/overview)
// A prefix also covers the model's dated snapshots and "-latest" aliases: it matches the whole id, or the
// id up to a "-" (so grok-4.5 is not grok-4.50).
export const WINDOWS: WindowRow[] = [
  ["xai", "grok-4.7", 500_000],
  ["xai", "grok-4.6", 500_000],
  ["xai", "grok-4.5", 500_000],
  ["xai", "grok-4.3", 1_000_000],
  ["xai", "grok-4.20", 1_000_000],

  ["openai", "gpt-6.2-astra", 1_050_000],
  ["openai", "gpt-6.2-sol", 1_050_000],
  ["openai", "gpt-6.1-sol", 1_050_000],
  ["openai", "gpt-6.1-terra", 1_050_000],
  ["openai", "gpt-6-luna", 1_050_000],

  ["anthropic", "claude-fable-5", 1_000_000],
  ["anthropic", "claude-mythos-5", 1_000_000],
  ["anthropic", "claude-opus-5", 1_000_000],
  ["anthropic", "claude-opus-4-8", 1_000_000],
  ["anthropic", "claude-opus-4-7", 1_000_000],
  ["anthropic", "claude-opus-4-6", 1_000_000],
  ["anthropic", "claude-opus-4-5", 200_000],
  ["anthropic", "claude-sonnet-5", 1_000_000],
  ["anthropic", "claude-sonnet-4-6", 1_000_000],
  ["anthropic", "claude-haiku-5-5", 1_000_000],
  ["anthropic", "claude-haiku-4-5", 200_000],
];

/** The tokens of the table's longest prefix matching the model (the whole id, or up to a "-"), or null when no row matches. */
export function lookupWindow(table: readonly WindowRow[], ref: ModelRef): number | null {
  let best: WindowRow | null = null;
  for (const row of table) {
    const [provider, prefix] = row;
    if (provider !== ref.provider || !(ref.model === prefix || ref.model.startsWith(`${prefix}-`))) continue;
    if (best == null || prefix.length > best[1].length) best = row;
  }
  return best?.[2] ?? null;
}

export function contextWindow(ref: ModelRef, overrides?: Record<string, number>): number {
  const override = overrides?.[formatModelRef(ref)] ?? overrides?.[`${ref.provider}:*`];
  if (override != null) return override;
  if (ref.provider === "mock") return DEFAULT_CONTEXT_WINDOW;
  return lookupWindow(WINDOWS, ref) ?? DEFAULT_CONTEXT_WINDOW;
}
