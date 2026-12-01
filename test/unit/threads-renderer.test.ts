// The renderer's side of task threads against a fake gateway: a thread's state in a word (a finished
// thread's later reply is its New reply), and reading a reply aloud kept apart from the reply with
// the same entry id in the agent's chat.
import { fake } from "./fake-desktop";
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AgentSummary, type AgentTask, MAIN_SESSION } from "../../src/shared/model";
import { hasUnreadReply, taskState } from "../../src/renderer/store/tasks";
import { readAloud, readAloudErrors, readAloudKey, readingAloud } from "../../src/renderer/store/voice";

const thread = (patch: Partial<AgentTask> = {}): AgentTask => ({
  id: "t1",
  name: "Plan",
  description: "Plan",
  status: "open",
  updatedAtMs: 1,
  sessionId: "task:t1",
  createdAtMs: 1,
  rootEntryId: "t1s0",
  rootRole: "user",
  isRunning: false,
  ...patch,
});

test("a finished thread's reply the user hasn't seen is its New reply; seen, it's Done", () => {
  assert.equal(taskState(thread()).label, "Open");
  assert.equal(taskState(thread({ status: "done" })).label, "Done");
  const replied = thread({ status: "done", unreadEntryId: "t3s1", unreadAtMs: 5, unreadPreview: "Final answer." });
  assert.equal(hasUnreadReply(replied), true);
  assert.deepEqual(taskState(replied), { label: "New reply", tone: "default" });
  assert.equal(taskState(thread({ status: "done", isRunning: true })).label, "Working…");
  assert.equal(taskState(thread({ status: "done", unreadAtMs: 5, awaitingUserResponse: { reason: "approval", since: 1, tabId: "chat" } })).label, "Needs attention");
});

test("reading a thread's reply aloud asks for it in the thread, and its error isn't the chat's reply with the same id", async () => {
  const agent = { id: "a1", name: "Wisp", voiceSpeed: 1 } as AgentSummary;
  fake.answer.speakMessage = async () => {
    throw new Error("voice/unavailable: No voice is connected.");
  };
  await readAloud(agent, "t2s1", "task:t1");
  const asked = fake.calls.filter((call) => call.method === "speakMessage").at(-1)?.args as Record<string, unknown>;
  assert.equal(asked.sessionId, "task:t1");
  assert.equal(readAloudErrors.get()[readAloudKey("a1", "t2s1", "task:t1")], "No voice is connected.");
  assert.equal(readAloudErrors.get()[readAloudKey("a1", "t2s1")], undefined, "the chat's t2s1 shows no error");
  assert.equal(readingAloud.get(), null);

  // The chat's reply with the same id is read on its own, without a session.
  await readAloud(agent, "t2s1", MAIN_SESSION);
  const main = fake.calls.filter((call) => call.method === "speakMessage").at(-1)?.args as Record<string, unknown>;
  assert.equal("sessionId" in main, false);
  assert.notEqual(readAloudKey("a1", "t2s1"), readAloudKey("a1", "t2s1", "task:t1"));
  assert.ok(readAloudErrors.get()[readAloudKey("a1", "t2s1", "task:t1")] != null, "each keeps its own error");
});
