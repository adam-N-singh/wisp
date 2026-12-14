// The transcript as the model reads it: user prompts (with their attachments) and model steps
// (a reply with its tool calls), grouped into items, and how many characters each item costs a
// request. The harness builds each step's conversation from these items and keeps the newest of
// them that fit the character budget; a task thread (forkedEntries) inherits the same items.
// After a compaction (the latest compaction entry, `k`), the model reads the items from its cut on
// (readItems), long tool results from before its stub boundary as stubs, and its summary before
// the first item it reads (withSummary); itemChars counts each item as it is sent.
import type { CompactionEntry, MessageEntry, ToolCallEntry, TranscriptEntry, UserAttachmentEntry } from "../shared/model";
import { MAX_PAGE_SOURCE } from "../shared/pages";
import { contextNotesText } from "./prompt-snapshot";
import { MAX_SKILL_BODY } from "./skills";

export const MODEL_OUTPUT_LIMIT = 20_000;
/** load_skill's result is a skill's whole instructions and read_document's a whole document, which the model must read uncut. */
export const outputLimit = (tool: string) => (tool === "load_skill" ? MAX_SKILL_BODY + 1_000 : tool === "read_document" || tool === "read_canvas" ? MAX_PAGE_SOURCE + 1_000 : MODEL_OUTPUT_LIMIT);
export const CONTEXT_CHAR_BUDGET = 400_000;
const IMAGE_CHAR_COST = 6_000;

/** The lines around a compaction's summary, which the model reads as quoted earlier conversation at the start of its first message. */
export const SUMMARY_OPEN = "[Summary of the earlier conversation, written automatically. The full messages are still in the app.]";
export const SUMMARY_CLOSE = "[End of summary]";

/** A tool result longer than this, before a compaction's stub boundary, is sent as a stub. */
export const STUB_OVER_CHARS = 2_000;

/** What the model reads in place of a long tool result, or one with an image, before the kept tail. */
export function stubText(output: string, image = false): string {
  return `[Output trimmed: ${output.length.toLocaleString("en-US")} characters${image ? " and an image" : ""}. First lines: ${output.slice(0, 300)}]`;
}

/** The text part a compaction's summary is sent as, between its marker lines. */
export function summaryBlock(summary: string): string {
  return `${SUMMARY_OPEN}\n${summary}\n${SUMMARY_CLOSE}\n\n`;
}

/** `summary`: the summary block the request sends first, on the first item it holds after a compaction (withSummary). */
export type UserItem = { kind: "user"; message: MessageEntry; attachments: UserAttachmentEntry[]; seq: number; entries: TranscriptEntry[]; summary?: string };
export type StepItem = { kind: "step"; reply: MessageEntry | null; texts: string[]; calls: ToolCallEntry[]; seq: number; entries: TranscriptEntry[]; summary?: string };

/** A user message about to be written, as much of it as its share of the request's budget needs, and how many attachments go with it. */
export type PendingMessage = { message: Pick<MessageEntry, "content" | "contextNotes" | "skill" | "replyQuote" | "pageEdits">; attachments: number };

/** A pending message as the last item of the conversation it is about to join. */
export function pendingItem(pending: PendingMessage): UserItem {
  return { kind: "user", message: pending.message as MessageEntry, attachments: new Array<UserAttachmentEntry>(pending.attachments), seq: Number.MAX_SAFE_INTEGER, entries: [] };
}

/** Items in order of first appearance: user prompts (with attachments) and model steps grouped by (turn, step); `seq` is the first entry's, `entries` all of them. */
export function conversationItems(entries: TranscriptEntry[]): Array<UserItem | StepItem> {
  const items: Array<UserItem | StepItem> = [];
  const steps = new Map<string, StepItem>();
  const userByTurn = new Map<number, UserItem>();
  for (const entry of entries) {
    if (entry.kind === "message" && entry.role === "user") {
      const item: UserItem = { kind: "user", message: entry, attachments: [], seq: entry.seq, entries: [entry] };
      userByTurn.set(entry.turn, item);
      items.push(item);
    } else if (entry.kind === "user-attachment") {
      const item = userByTurn.get(entry.turn);
      item?.attachments.push(entry);
      item?.entries.push(entry);
    } else if ((entry.kind === "message" && entry.role === "assistant") || entry.kind === "tool-call") {
      const key = `${entry.turn}:${entry.step}`;
      let item = steps.get(key);
      if (item == null) {
        item = { kind: "step", reply: null, texts: [], calls: [], seq: entry.seq, entries: [] };
        steps.set(key, item);
        items.push(item);
      }
      item.entries.push(entry);
      if (entry.kind === "tool-call") item.calls.push(entry);
      else {
        item.reply ??= entry;
        if (entry.content.length > 0) item.texts.push(entry.content);
      }
    }
  }
  return items;
}

/**
 * The items the model reads through `k`, the latest compaction (null when there is none): those from
 * its cut on. The one selection a request, its measured size and the budget guard all start from.
 */
export function readItems(entries: TranscriptEntry[], k: CompactionEntry | null): Array<UserItem | StepItem> {
  const items = conversationItems(entries);
  const from = k?.keptFromSeq;
  return from == null ? items : items.filter((item) => item.seq >= from);
}

/**
 * `items` (what the budget guard kept of readItems) with `k`'s summary on the first of them, so the
 * guard never cuts the summary off: before a prompt it is the message's first part, before a step a
 * message of its own.
 */
export function withSummary(items: Array<UserItem | StepItem>, k: CompactionEntry | null): Array<UserItem | StepItem> {
  if (k?.summary == null || items.length === 0) return items;
  return [{ ...items[0], summary: summaryBlock(k.summary) }, ...items.slice(1)];
}

/**
 * How many characters of the request's budget an item takes, as sent through `k`: a summary it
 * carries, and a tool result sent as a stub at the stub's length (and no image). An attachment or
 * image counts at a flat cost, by number only, so a pending item's empty attachment slots count too.
 * Known blind spots, left as they are: an inlined text attachment counts as 6,000 characters whatever
 * its size, and Anthropic `replay` blocks count as nothing.
 */
export function itemChars(item: UserItem | StepItem, k: CompactionEntry | null = null): number {
  const summary = item.summary?.length ?? 0;
  return item.kind === "user"
    ? summary +
        item.message.content.length +
        contextNotesText(item.message.contextNotes).length +
        (item.message.skill?.body.length ?? 0) +
        (item.message.replyQuote?.length ?? 0) +
        (item.message.pageEdits?.length ?? 0) * 300 +
        500 +
        item.attachments.length * IMAGE_CHAR_COST
    : summary +
        item.texts.join("").length +
        item.calls.reduce(
          (n, c) =>
            n +
            JSON.stringify(c.detail?.args ?? {}).length +
            (stubbed(c, k) ? toolResultText(c, k).length : Math.min(c.detail?.output.length ?? 0, outputLimit(c.name)) + (c.detail?.image != null ? IMAGE_CHAR_COST : 0)) +
            200,
          0,
        );
}

/**
 * The first item the model reads: the newest items within the character budget, starting at a
 * prompt. A compaction's kept tail that fits whole may start with a step: the summary's own message
 * comes before it.
 */
export function budgetStart(items: Array<UserItem | StepItem>, budgetChars: number, k: CompactionEntry | null = null): number {
  let budget = budgetChars;
  let start = items.length;
  for (let i = items.length - 1; i >= 0; i--) {
    budget -= itemChars(items[i], k);
    if (budget < 0) break;
    start = i;
  }
  if (start === 0 && k?.keptFromSeq != null && k.summary != null) return 0;
  while (start < items.length && items[start].kind !== "user") start++;
  return start;
}

/** Whether the budget guard leaves out some of `items`: the request starts later than it would with no budget. */
export function windowDropped(items: Array<UserItem | StepItem>, limit: number, k: CompactionEntry | null = null): boolean {
  return budgetStart(items, limit, k) > budgetStart(items, Number.POSITIVE_INFINITY, k);
}

/** The entries the model reads: prompts, their attachments, replies and tool calls (hidden messages to the agent too). A compaction entry is not one. */
export const readByModel = (entry: TranscriptEntry) => entry.kind === "message" || entry.kind === "user-attachment" || entry.kind === "tool-call";

/**
 * Whether the model reads a stub, and no image, in place of the call's result: a result from before
 * `k`'s stub boundary that is long or carries an image (an old screenshot), whatever its text's length.
 */
export function stubbed(call: ToolCallEntry, k: CompactionEntry | null): boolean {
  return k != null && call.seq < k.stubBeforeSeq && (call.detail?.image != null || resultText(call).length > STUB_OVER_CHARS);
}

/** What the model reads as a tool call's result, through `k` (the latest compaction, if any). */
export function toolResultText(call: ToolCallEntry, k: CompactionEntry | null = null): string {
  const text = resultText(call);
  return stubbed(call, k) ? stubText(text, call.detail?.image != null) : text;
}

function resultText(call: ToolCallEntry): string {
  const detail = call.detail;
  if (detail == null) return call.status === "done" ? "Done." : "No result.";
  if (call.status === "done") return truncateMiddle(detail.output || "(no output)", outputLimit(call.name));
  if (call.status === "failed") return `Error: ${detail.error ?? "unknown error"}${detail.output ? `\n\nOutput before the error:\n${truncateMiddle(detail.output, MODEL_OUTPUT_LIMIT / 2)}` : ""}`;
  return "No result (the run was interrupted).";
}

export function truncateMiddle(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  return `${text.slice(0, head)}\n…[${text.length - limit} characters omitted]…\n${text.slice(text.length - tail)}`;
}
