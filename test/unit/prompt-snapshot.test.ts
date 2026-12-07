// Prompt snapshots (src/box/prompt-snapshot.ts): what a conversation's system prompt and tool list
// were when it started, and when the harness takes a new one.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolSpec } from "../../src/box/models";
import { applyDelta, contextNotesText, conversationKey, learnedNotes, learnedState, snapshotReason, toolsKey } from "../../src/box/prompt-snapshot";
import type { AgentMemory, Skill, TranscriptEntry } from "../../src/shared/model";

test("snapshotReason", () => {
  const snap = { epoch: "e1", base: "B", toolsKey: "k", system: "", tools: [], learned: { memories: {}, skills: {} }, rendered: { memories: {}, skills: {} }, takenAt: 0, reason: "new" as const };
  assert.equal(snapshotReason(undefined, "e1", "B", "k"), "new");
  assert.equal(snapshotReason(snap, "e2", "B", "k"), "new");
  assert.equal(snapshotReason(snap, "e1", "B2", "k"), "settings");
  assert.equal(snapshotReason(snap, "e1", "B", "k2"), "tools");
  assert.equal(snapshotReason(snap, "e1", "B", "k"), null);
});

test("conversationKey names the first entry and its time", () => {
  assert.equal(conversationKey([]), "");
  assert.equal(conversationKey([{ id: "t1s0", timestampMs: 42 } as TranscriptEntry, { id: "t1s1", timestampMs: 50 } as TranscriptEntry]), "t1s0@42");
});

test("learnedState leaves out memories waiting for review", () => {
  const memory = (id: string, text: string, review: AgentMemory["review"]): AgentMemory => ({ id, agentId: "a1", text, createdAt: 1, updatedAt: 1, source: "agent", review });
  const skill = { id: "weekly", name: "Weekly report", description: "Use when the user asks\nfor  the weekly report." } as Skill;
  const state = learnedState([memory("aaaa1111", "Likes tea", null), memory("bbbb2222", "Likes coffee", { action: "add", requestedAt: 2 })], [skill]);
  assert.deepEqual(state, { memories: { aaaa1111: "Likes tea" }, skills: { weekly: "Weekly report: Use when the user asks for the weekly report." } });
});

test("toolsKey is stable for equal lists and differs when a description changes", () => {
  const tool = (description: string): ToolSpec => ({ type: "function", function: { name: "echo", description, parameters: { type: "object", properties: {} } } });
  assert.match(toolsKey([tool("Echo.")]), /^[0-9a-f]{64}$/);
  assert.equal(toolsKey([tool("Echo.")]), toolsKey([tool("Echo.")]));
  assert.notEqual(toolsKey([tool("Echo.")]), toolsKey([tool("Echo it back.")]));
  assert.notEqual(toolsKey([]), toolsKey([tool("Echo.")]));
});

// ---- notes: what changed in the learned content since the model was last told ----

test("learnedNotes words each change", () => {
  const before = { memories: { m1: "Likes tea", m2: "Lives in Leeds" }, skills: { s1: "report: Weekly report" } };
  const after = { memories: { m1: "Likes coffee", m3: "Uses pnpm" }, skills: { s2: "invoice: Send invoices" } };
  assert.deepEqual(learnedNotes(before, after), [
    'memory changed [m1]: "Likes coffee"',
    "memory removed [m2]",
    'memory added [m3]: "Uses pnpm"',
    "skill removed: report",
    "skill added: invoice: Send invoices",
  ]);
});

test("learnedNotes words a changed skill, and sorts each kind by id", () => {
  const before = { memories: { b: "Two" }, skills: { s1: "report: Weekly report" } };
  const after = { memories: { a: "One", b: "Two", c: "Three" }, skills: { s1: "report: Monthly report" } };
  assert.deepEqual(learnedNotes(before, after), ['memory added [a]: "One"', 'memory added [c]: "Three"', "skill changed: report: Monthly report"]);
});

test("no change, no notes", () => assert.deepEqual(learnedNotes({ memories: {}, skills: {} }, { memories: {}, skills: {} }), []));

test("contextNotesText", () => {
  assert.equal(contextNotesText(undefined), "");
  assert.equal(contextNotesText([]), "");
  assert.equal(contextNotesText(["a", "b"]), "[Since this conversation started: a; b]\n");
});

test("applyDelta moves only what changed between before and after", () => {
  const told = { memories: { m1: "Likes tea", m2: "Lives in Leeds", m9: "Told in a note" }, skills: { s1: "report: Weekly report" } };
  const before = { memories: { m1: "Likes tea", m2: "Lives in Leeds", m9: "Changed outside, not told" }, skills: { s1: "report: Weekly report" } };
  const after = { memories: { m1: "Likes coffee", m9: "Changed outside, not told", m3: "Uses pnpm" }, skills: { s1: "report: Weekly report" } };
  assert.deepEqual(applyDelta(told, before, after), {
    memories: { m1: "Likes coffee", m9: "Told in a note", m3: "Uses pnpm" },
    skills: { s1: "report: Weekly report" },
  });
  assert.deepEqual(told.memories, { m1: "Likes tea", m2: "Lives in Leeds", m9: "Told in a note" }, "told is left as it was");
});

test("a removed skill kept without a description is named whole", () => {
  assert.deepEqual(learnedNotes({ memories: {}, skills: { s1: "report" } }, { memories: {}, skills: {} }), ["skill removed: report"]);
});
