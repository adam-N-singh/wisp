// The renderer's side of compaction: where the transcript draws its dividers (transcript-rows.ts),
// what a running agent's line says while it summarises (activity.ts, Sidebar's statusLine), and what
// /compact says when it compacted nothing (compactInfo, which the composer and the phone share).
import { fake } from "./fake-desktop";
import assert from "node:assert/strict";
import { test } from "node:test";
import { COMPACT_BUSY, compactInfo } from "../../src/shared/compact";
import { activityText } from "../../src/renderer/components/activity";
import { CONTEXT_WINDOW_RANGE, parseContextWindow } from "../../src/renderer/components/SettingsView";
import { statusLine } from "../../src/renderer/components/Sidebar";
import { type Row, toRows } from "../../src/renderer/components/transcript-rows";
import type { AgentSummary, CompactionEntry, MessageEntry, ToolCallEntry, TranscriptEntry } from "../../src/shared/model";

void fake;

const at = 1_700_000_000_000;
const user = (seq: number, content: string, extra: Partial<MessageEntry> = {}): MessageEntry => ({ kind: "message", role: "user", id: `u${seq}`, seq, turn: seq, step: 0, timestampMs: at + seq, content, isStreaming: false, ...extra });
const reply = (seq: number, content: string): MessageEntry => ({ kind: "message", role: "assistant", id: `a${seq}`, seq, turn: seq, step: 1, timestampMs: at + seq, content, isStreaming: false });
const call = (seq: number): ToolCallEntry => ({ kind: "tool-call", id: `c${seq}`, seq, turn: seq, step: 1, timestampMs: at + seq, name: "read_file", status: "done", detail: { callId: `call_${seq}`, args: {}, output: "x", error: null, image: null, startedAt: 0, finishedAt: 0 } });
const compaction = (seq: number, keptFromSeq: number | null, stubBeforeSeq: number, summary: string | null, extra: Partial<CompactionEntry> = {}): CompactionEntry => ({
  kind: "compaction", id: `k${seq}`, seq, turn: seq, step: 0, timestampMs: at + seq, stubBeforeSeq, keptFromSeq, summary, model: null, tokensBefore: 9, tokensAfter: 3, ...extra,
});
/** The rows, without timestamps: "user:…", "assistant:…", "tools:n", "summary:<summary>", "stubs". */
const shown = (entries: TranscriptEntry[]) =>
  toRows(entries, [])
    .filter((row) => row.kind !== "time")
    .map((row: Row) =>
      row.kind === "divider" ? (row.variant === "summary" ? `summary:${row.entry.summary}` : "stubs") : row.kind === "tools" ? `tools:${row.calls.length}` : row.kind === "entry" && row.entry.kind === "message" ? `${row.entry.role}:${row.entry.content}` : row.kind,
    );

test("the summary's divider is drawn right above the first message the model still reads, and once per cut, after a repair too", () => {
  const entries: TranscriptEntry[] = [user(1, "one"), reply(2, "One."), user(3, "two"), reply(4, "Two."), compaction(5, 3, 3, "Fallback"), user(6, "three"), reply(7, "Three.")];
  assert.deepEqual(shown(entries), ["user:one", "assistant:One.", "summary:Fallback", "user:two", "assistant:Two.", "user:three", "assistant:Three."]);
  // The helper's summary in place of the fallback, at the same cut: one divider, opening to it.
  entries.push(compaction(8, 3, 3, "Repaired"), user(9, "four"));
  assert.deepEqual(shown(entries), ["user:one", "assistant:One.", "summary:Repaired", "user:two", "assistant:Two.", "user:three", "assistant:Three.", "user:four"]);
  // Above the timestamp that heads the first kept message, not between them.
  const rows = toRows([user(1, "one"), { ...user(3, "two"), timestampMs: at + 3_600_000 }, compaction(5, 3, 3, "S")], []);
  assert.deepEqual(rows.map((row) => row.kind), ["time", "entry", "divider", "time", "entry"]);
});

test("a cut inside a step's tool calls is drawn above the group, not through it; trimmed output is a plain line for the newest entry only", () => {
  const entries: TranscriptEntry[] = [user(1, "go"), reply(2, "Working."), call(3), call(4), call(5), reply(6, "Done."), compaction(7, 4, 4, "S")];
  assert.deepEqual(shown(entries), ["user:go", "assistant:Working.", "summary:S", "tools:3", "assistant:Done."]);
  // Stubs only, then later stubs: one line, above the newer stub line.
  const stubbed: TranscriptEntry[] = [user(1, "go"), reply(2, "Working."), call(3), user(4, "more"), compaction(5, null, 3, null), reply(6, "Ok."), user(7, "again"), compaction(8, null, 7, null)];
  assert.deepEqual(shown(stubbed), ["user:go", "assistant:Working.", "tools:1", "user:more", "assistant:Ok.", "stubs", "user:again"]);
  // A stub line where a summary's divider already is: the summary's alone.
  assert.deepEqual(shown([user(1, "a"), reply(2, "A."), user(3, "b"), compaction(4, 3, 3, "S")]), ["user:a", "assistant:A.", "summary:S", "user:b"]);
  // A stub line elsewhere is drawn beside the summary's divider.
  assert.deepEqual(shown([user(1, "a"), reply(2, "A."), user(3, "b"), reply(4, "B."), user(5, "c"), compaction(6, 3, 5, "S")]), ["user:a", "assistant:A.", "summary:S", "user:b", "assistant:B.", "stubs", "user:c"]);
});

test("two cuts on one row draw the newest summary's divider", () => {
  const group: TranscriptEntry[] = [user(1, "go"), reply(2, "Working."), call(3), call(4), call(5), reply(6, "Done.")];
  assert.deepEqual(shown([...group, compaction(7, 4, 4, "Older"), compaction(8, 5, 5, "Newer")]), ["user:go", "assistant:Working.", "summary:Newer", "tools:3", "assistant:Done."]);
  // Whatever order the cuts are in: the newer entry may carry the earlier cut.
  assert.deepEqual(shown([...group, compaction(7, 5, 5, "Older"), compaction(8, 4, 4, "Newer")]), ["user:go", "assistant:Working.", "summary:Newer", "tools:3", "assistant:Done."]);
});

test("a thread's inherited compaction isn't drawn, nor a divider whose message isn't loaded or is one of the thread's copies", () => {
  const inherited: TranscriptEntry[] = [compaction(5, 3, 3, "Chat's", { inherited: true }), { ...user(3, "two"), inherited: true }, { ...reply(4, "Two."), inherited: true }, user(9, "mine")];
  assert.deepEqual(shown(inherited), ["user:mine"]);
  // The thread's own stub-only entry carrying the inherited cut: its cut is a copy, so no summary divider.
  assert.deepEqual(shown([...inherited, compaction(10, 3, 9, "Chat's")]), ["stubs", "user:mine"]);
  // The page with the cut isn't loaded yet.
  assert.deepEqual(shown([user(20, "later"), compaction(21, 3, 3, "S")]), ["user:later"]);
});

test("a running agent's line says it's summarising, in its row too; otherwise it's thinking", () => {
  assert.equal(activityText({ kind: "thinking", detail: "Summarising earlier messages" }), "Summarising earlier messages…");
  assert.equal(activityText({ kind: "thinking" }), "Thinking…");
  const agent = { id: "a1", name: "Tester", isGroup: false, isRunning: true, isComposingMessage: false, awaitingUserResponse: null, memberIds: [] } as unknown as AgentSummary;
  assert.deepEqual(statusLine({ ...agent, currentActivity: { kind: "thinking", detail: "Summarising earlier messages" } }), { text: "Summarising earlier messages…", tone: "working" });
  assert.deepEqual(statusLine({ ...agent, currentActivity: { kind: "thinking" } }), { text: "Thinking…", tone: "working" });
  assert.deepEqual(statusLine({ ...agent, isComposingMessage: true }), { text: "Writing…", tone: "working" });
});

test("/compact that compacted nothing says why, as information", () => {
  assert.equal(compactInfo("nothing-yet"), "Nothing to compact yet.");
  assert.equal(compactInfo("nothing-new"), "Nothing new to compact.");
  assert.equal(compactInfo("claude-code"), "Claude Code keeps its own context, so there’s nothing to compact.");
  assert.equal(compactInfo("stopped"), null, "Stop ended it: nothing to say");
  assert.equal(COMPACT_BUSY, "Wait until the agent has finished.");
});

test("the context window field takes digits, with or without thousands separators, from 16,000 to 10,000,000", () => {
  for (const [typed, tokens] of [["200000", 200_000], ["200,000", 200_000], ["200 000", 200_000], ["1\u2009048\u2009576", 1_048_576], [" 16,000 ", 16_000], ["10,000,000", 10_000_000], ["", null]] as const) assert.equal(parseContextWindow(typed), tokens, typed);
  for (const typed of ["1e5", "0x4000", "15,999", "10,000,001", "12.5", "-20000", "20,00", "2,0000", "200_000", "Infinity"]) assert.equal(parseContextWindow(typed), "invalid", typed);
  assert.equal(CONTEXT_WINDOW_RANGE, "Enter a whole number of tokens between 16,000 and 10,000,000.");
});
