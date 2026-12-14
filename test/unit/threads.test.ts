// Task threads (src/box/threads.ts): Create Thread forks the agent's chat up to a message into a
// `task:<id>` session as hidden context, so the thread's first request extends the chat's at the
// fork; the thread then runs beside the chat with its own run, approvals, questions and todos; the
// chat's card follows it; and deleting a thread, Start fresh and deleting the agent do what they say.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { startBoxServer } from "../../src/box-server/server";
import { AsyncTasks } from "../../src/box/async-tasks";
import { summaryBlock } from "../../src/box/conversation-items";
import { Harness, type HarnessDeps } from "../../src/box/harness";
import { McpManager } from "../../src/box/mcp";
import { BoxStore } from "../../src/box/store";
import { Threads } from "../../src/box/threads";
import type { BackgroundShellStatus } from "../../src/shared/background-shell";
import type { LocalToolDescriptor, ToolResult } from "../../src/shared/gateway-protocol";
import { type AgentSummary, type AgentTask, type CompactionEntry, MAIN_SESSION, type MessageEntry, type SendMessageEntry, type TranscriptEntry } from "../../src/shared/model";
import { type ScriptedReply, type ScriptedRequest, startScriptedModel, until } from "./scripted-model";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function agent(id: string, name = "Tester"): AgentSummary {
  const now = Date.now();
  return {
    id, name, description: "", path: "", origin: "user", isGroup: false, memberIds: [], isActive: false, createdAt: now, updatedAt: now,
    isRunning: false, isComposingMessage: false, awaitingUserResponse: null, hasUnread: false, lastMessageId: null, lastEntry: null,
    notificationsEnabled: true, notifyOnUpdatesEnabled: true, avatarDataUrl: null, instructions: "", model: null, isPinned: false,
  };
}

const SHELL: LocalToolDescriptor = { name: "run_shell", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" }, background: { type: "boolean" } }, required: ["command"] }, permissionId: "shell", readOnly: false };

/** A harness with agent a1, its threads, and (optionally) background commands, on a scripted model. */
async function threadSetup(
  script: (request: ScriptedRequest) => ScriptedReply | Promise<ScriptedReply>,
  options: { callLocalTool?: (call: { args: Record<string, unknown>; approval: unknown }) => ToolResult; controlLocal?: (request: { shellId: number; action: string }) => ToolResult; extra?: Partial<HarnessDeps> } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "wisp-threads-"));
  dirs.push(dir);
  const model = await startScriptedModel(script);
  const store = new BoxStore(dir);
  store.putAgent(agent("a1"));
  const events: Array<{ channel: string; payload: any }> = [];
  const emit = (channel: string, payload: unknown) => events.push({ channel, payload: structuredClone(payload) });
  const tasks: AsyncTasks = new AsyncTasks({
    store,
    emit: () => undefined,
    patchAgent: (agentId, patch) => harness.patchAgent(agentId, patch),
    // As host.ts: a deleted thread's commands tell no one.
    ended: (record, text, wake) => {
      if (record.sessionId?.startsWith("task:") === true && !store.sessionIds(record.agentId).includes(record.sessionId)) return;
      harness.notifyQuietly(record.agentId, text, wake, record.sessionId ?? MAIN_SESSION);
    },
    controlLocal: async (request) => options.controlLocal?.(request) ?? { kind: "error", message: "no daemon" },
    localHost: () => "test-pc",
    cloud: null,
    log: () => undefined,
  });
  const harness: Harness = new Harness({
    store,
    models: () => model.models,
    resolveDeps: { chatGptToken: async () => "unused" },
    workspaceRoot: () => join(dir, "workspaces"),
    localTools: () => [SHELL],
    localMachine: () => ({ hostname: "test-pc", platform: "linux", osType: "Linux", osRelease: "6.0", workspaceRoot: "/home/test/workspaces" }),
    callLocalTool: async (call): Promise<ToolResult> =>
      options.callLocalTool != null
        ? options.callLocalTool(call)
        : call.approval == null
          ? { kind: "needs-approval", approvalId: `appr-${String(call.args.command)}`, ask: { action: "run-command", target: String(call.args.command), title: "Run a command", machineLabel: "Test PC", risk: "mutating", reasons: [], standingGrant: null } }
          : { kind: "ok", output: "ran\n" },
    asyncTasks: tasks,
    mcp: new McpManager(() => undefined, () => undefined),
    claudeCode: null,
    cloud: null,
    cloudConfig: () => null,
    sessions: {
      live: (agentId, sessionId, live) => threads.hooks.live?.(agentId, sessionId, live),
      activity: (agentId, sessionId, payload) => threads.hooks.activity?.(agentId, sessionId, payload),
      settled: (agentId, sessionId) => threads.hooks.settled?.(agentId, sessionId),
    },
    emit,
    log: () => undefined,
    ...options.extra,
  });
  const threads = new Threads({ store, harness: () => harness, emit, sessionDeleted: (agentId, sessionId) => tasks.forgetSession(agentId, sessionId) });
  after(async () => {
    tasks.stop();
    harness.shutdown();
    store.close();
    await model.close();
  });
  const send = (prompt: string, sessionId?: string) => {
    if (sessionId != null) threads.prompted("a1", sessionId);
    return harness.submitPrompt("a1", { prompt, attachmentPaths: [], attachmentNames: [], clientNonce: null, source: "user", ...(sessionId != null ? { sessionId } : {}) });
  };
  const idle = (what: string, sessionId?: string) => until(() => !harness.isRunning("a1", sessionId), 5_000, what);
  /** The session's entries as "kind:text", without the "[Sent …]" line. */
  const lines = (sessionId: string = MAIN_SESSION) =>
    store.entries("a1", sessionId).map((entry) => `${entry.kind}:${entry.kind === "message" ? entry.content.replace(/^\[Sent [^\]]*\]\n/, "") : entry.kind === "tool-call" ? entry.name : entry.kind === "event" ? entry.event.type : ""}`);
  const reply = (text: string, sessionId: string = MAIN_SESSION) => store.entries("a1", sessionId).find((entry): entry is MessageEntry => entry.kind === "message" && entry.role === "assistant" && entry.content === text)!;
  return { dir, store, harness, threads, tasks, model, events, send, idle, lines, reply };
}

/** The main-chat script: "run" calls the shell, "plan" writes todos, "slow" hangs, the rest answers in kind. */
function chatScript(request: ScriptedRequest): ScriptedReply {
  if (request.afterTools) return { text: "Ran it.\nAll good." };
  const said = request.lastUser;
  if (said.includes("[Background command")) return { text: "The build ended." };
  if (said.includes("slow")) return { hang: true };
  if (said.includes("run")) return { toolCalls: [{ id: `call_run_${request.messages.length}`, name: "run_shell", args: { command: "echo hi" } }] };
  if (said.includes("plan")) return { toolCalls: [{ id: `call_plan_${request.messages.length}`, name: "todo_write", args: { todos: [{ id: "1", content: "Thread step", status: "in_progress" }] } }] };
  if (said.includes("ask")) return { toolCalls: [{ id: `call_ask_${request.messages.length}`, name: "ask_user", args: { question: "Which?", options: ["A", "B"] } }] };
  return { text: `Answer to ${said.replace(/^\[Sent [^\]]*\]\n/, "")}.` };
}

test("Create Thread forks the chat up to the message as hidden context; the thread's first request extends the chat's at the fork", async () => {
  const { store, harness, threads, model, events, send, idle, lines, reply } = await threadSetup(chatScript);
  send("hello");
  await idle("the first reply");
  send("run it");
  await until(() => store.entries("a1").some((entry) => entry.kind === "send-message"), 5_000, "the approval");
  const card = store.entries("a1").find((entry): entry is SendMessageEntry => entry.kind === "send-message")!;
  harness.resolvePermission("a1", card.id, card.requestId!, "allow-once");
  await idle("the command");
  const root = reply("Ran it.\nAll good.");
  harness.annotate("a1", root.id, (entry) => (entry.reactions = [{ emoji: "👍", by: "user" }]));
  send("third");
  await idle("the third reply");
  const mainRequest = model.requests.at(-1)!;

  const task = threads.create("a1", root.id);
  assert.equal(task.sessionId, `task:${task.id}`);
  assert.equal(task.name, "Ran it.", "named after the message's first line");
  assert.equal(task.description, "Ran it. All good.");
  assert.equal(task.rootRole, "assistant");
  assert.equal(task.status, "open");
  // The copies: what the model reads, up to and including the message's step, without the approval card, the later turn or reactions.
  assert.deepEqual(lines(task.sessionId), ["message:hello", "message:Answer to hello.", "message:run it", "tool-call:run_shell", "message:Ran it.\nAll good."]);
  const copies = [...store.entries("a1", task.sessionId)];
  assert.ok(copies.every((entry) => entry.inherited === true && entry.reactions == null));
  const read = store.entries("a1").filter((entry) => (entry.kind === "message" || entry.kind === "tool-call") && entry.seq <= root.seq);
  assert.deepEqual(copies.map((entry) => `${entry.id}@${entry.seq}`), read.map((entry) => `${entry.id}@${entry.seq}`), "the copies keep their ids and order");
  assert.deepEqual(store.entry("a1", root.id)!.reactions, [{ emoji: "👍", by: "user" }], "the chat's own entry keeps its reaction");
  // The chat gets the thread's card.
  const created = store.entries("a1").at(-1)!;
  assert.deepEqual(created.kind === "event" ? created.event : null, { type: "task-changed", action: "created", taskId: task.id, taskName: "Ran it.", taskDescription: "Ran it. All good." });
  assert.equal(threads.list("a1")[0].cardEntryId, created.id);
  assert.ok(events.some((event) => event.channel === "agent-threads" && event.payload.tasks.some((listed: AgentTask) => listed.id === task.id)));

  send("in the thread", task.sessionId);
  await idle("the thread's reply", task.sessionId);
  const threadRequest = model.requests.at(-1)!;
  assert.equal(threadRequest.system, mainRequest.system, "the agent's system prompt, unchanged");
  // The thread's request is the chat's at the fork, then its own message: the prompt cache hits.
  assert.deepEqual(threadRequest.messages.slice(0, -1), mainRequest.messages.slice(0, -1), "everything up to the message, as the chat sent it");
  assert.match(threadRequest.lastUser, /in the thread$/);
  assert.deepEqual(lines(task.sessionId).slice(5), ["message:in the thread", "message:Answer to in the thread."]);
  assert.ok(store.entries("a1", task.sessionId).slice(5).every((entry) => entry.inherited == null));
  assert.ok(Math.min(...store.entries("a1", task.sessionId).slice(5).map((entry) => entry.turn)) > Math.max(...copies.map((entry) => entry.turn)), "its own turns come after the copies'");
  // The chat is untouched: no message from the thread, and its preview is its own.
  assert.ok(!lines().some((line) => line.includes("in the thread")));
  assert.equal(store.getAgent("a1")!.lastMessagePreview, "Answer to third.");

  // A step whose tool call is still running can't start a thread; its prompt, sent whole, can.
  send("run again");
  await until(() => store.entries("a1").some((entry) => entry.kind === "send-message" && entry.message.type === "local-tool-permission" && entry.message.ask.status === "pending"), 5_000, "the second approval");
  const waiting = store.entries("a1").findLast((entry): entry is SendMessageEntry => entry.kind === "send-message")!;
  assert.throws(() => threads.create("a1", waiting.id), /Wait until the agent has finished/);
  const prompt = store.entries("a1").findLast((entry) => entry.kind === "message" && entry.role === "user")!;
  assert.deepEqual(lines(threads.create("a1", prompt.id).sessionId).at(-1), "message:run again");
  harness.resolvePermission("a1", waiting.id, waiting.requestId!, "deny");
  await idle("the denied command");
  assert.throws(() => threads.create("a1", "t99s0"), /isn’t in this conversation/);
});

// ---- threads and compaction -----------------------------------------------------------

const HELPER = { provider: "custom" as const, model: "helper-1" };
const isHelper = (request: ScriptedRequest) => request.body.model === HELPER.model;
/** The bot's requests, without the helper's (one scripted server answers both). */
const botRequests = (requests: ScriptedRequest[]) => requests.filter((request) => !isHelper(request));
const compactionsIn = (store: BoxStore, sessionId: string = MAIN_SESSION) => store.entries("a1", sessionId).filter((entry): entry is CompactionEntry => entry.kind === "compaction");
const firstText = (request: ScriptedRequest) => String(request.messages[1].content);
const bigPrompt = (name: string) => `${name} ${"x".repeat(16_000)}`;
/** The chat's (or thread's) newest reply. */
const lastReply = (store: BoxStore, sessionId: string = MAIN_SESSION) => store.entries("a1", sessionId).findLast((entry): entry is MessageEntry => entry.kind === "message" && entry.role === "assistant")!;

/**
 * 16,000-character prompts at a 32,000-token window (it compacts past 24,000 tokens) until the
 * session has written a compaction of its own; `name(n)` names the nth prompt.
 */
async function promptUntilCompacted(store: BoxStore, send: (prompt: string, sessionId?: string) => unknown, idle: (what: string, sessionId?: string) => Promise<unknown>, name: (n: number) => string, sessionId?: string): Promise<CompactionEntry> {
  const own = () => compactionsIn(store, sessionId).filter((entry) => entry.inherited !== true);
  const before = own().length;
  for (let n = 1; n <= 10 && own().length === before; n++) {
    send(bigPrompt(name(n)), sessionId);
    await idle(name(n), sessionId);
  }
  assert.equal(own().length, before + 1, "one compaction written");
  return own().at(-1)!;
}

test("a thread made after a compaction starts from the summary", async () => {
  const { store, threads, model, send, idle } = await threadSetup((request) => ({ text: `Answer ${request.lastUser.replace(/^\[Sent [^\]]*\]\n/, "")}.` }));
  for (const said of ["one", "two", "three"]) {
    send(said);
    await idle(said);
  }
  // A summary written by hand, the chat's model reading from turn 3's prompt on.
  const third = store.entries("a1").find((entry) => entry.kind === "message" && entry.role === "user" && entry.content.endsWith("three"))!;
  const seq = store.nextSeq("a1");
  store.upsertEntry("a1", { kind: "compaction", id: `k${seq}`, seq, turn: third.turn, step: 0, timestampMs: Date.now(), stubBeforeSeq: third.seq, keptFromSeq: third.seq, summary: "## Goal\nShip it", model: "custom:helper-1", tokensBefore: 9, tokensAfter: 3 }, true);
  const task = threads.create("a1", lastReply(store).id);
  assert.deepEqual(
    store.entries("a1", task.sessionId).map((entry) => (entry.kind === "message" ? entry.content.replace(/^\[Sent [^\]]*\]\n/, "") : entry.kind)),
    ["three", "Answer three.", "compaction"],
    "the summary, then what the model reads from its cut",
  );
  send("carry on", task.sessionId);
  await idle("the thread", task.sessionId);
  const request = model.requests.at(-1)!;
  assert.ok(JSON.stringify(request.messages[1].content).includes("## Goal\\nShip it"));
  assert.match(request.lastUser, /carry on$/);
});

test("the copy is capped: a thread made after a compaction starts from the summary and the kept tail, and its first request is what the chat's model reads", async () => {
  const { store, threads, model, send, idle } = await threadSetup((request) => (isHelper(request) ? { text: "## Goal\nKeep going" } : { text: "ok" }));
  model.models.contextWindows = { "custom:scripted-1": 32_000 };
  model.models.helperModel = HELPER;
  const k = await promptUntilCompacted(store, send, idle, (n) => `prompt ${n}`);
  assert.equal(k.summary, "## Goal\nKeep going");
  assert.ok(k.keptFromSeq != null && k.keptFromSeq > store.entries("a1")[0].seq, "the chat was summarised");

  const root = lastReply(store);
  const task = threads.create("a1", root.id);
  // The copies: the compaction, and the entries the model reads from its cut up to the reply, at the same seqs.
  const read = store.entries("a1").filter((entry) => (entry.kind === "message" || entry.kind === "tool-call" || entry.kind === "compaction") && entry.seq >= k.keptFromSeq! && entry.seq <= Math.max(root.seq, k.seq));
  assert.deepEqual(
    store.entries("a1", task.sessionId).map((entry) => `${entry.kind}:${entry.id}@${entry.seq}`),
    read.map((entry) => `${entry.kind}:${entry.id}@${entry.seq}`),
  );
  assert.ok(store.entries("a1", task.sessionId).every((entry) => entry.inherited === true));
  const copied = readFileSync(join(store.dataDir, "sessions", "a1", `task~${task.id}.jsonl`), "utf8");
  assert.ok(!copied.includes(bigPrompt("prompt 1")), "nothing from before the cut");

  send("after", task.sessionId);
  await idle("the thread", task.sessionId);
  const threadRequest = botRequests(model.requests).at(-1)!;
  send("after");
  await idle("the chat");
  const mainRequest = botRequests(model.requests).at(-1)!;
  assert.ok(firstText(threadRequest).startsWith(summaryBlock("## Goal\nKeep going")), "the summary first");
  assert.deepEqual(threadRequest.messages.slice(0, -1), mainRequest.messages.slice(0, -1), "the same context as the chat's");
  assert.equal(threadRequest.system, mainRequest.system);
  assert.equal(compactionsIn(store).length, 1);
  assert.equal(compactionsIn(store, task.sessionId).length, 1, "the thread compacts nothing of its own");
});

test("a thread keeps the fallback summary it inherits word for word, and its own compactions are summarised and repaired on top of it", async () => {
  let clock = 1_000_000;
  let down = true;
  const { store, threads, model, send, idle } = await threadSetup((request) => (isHelper(request) ? (down ? { error: { status: 500, message: "down" } } : { text: "## Goal\nThe thread's" }) : { text: "ok" }), {
    extra: { retryDelaysMs: [0], now: () => clock },
  });
  model.models.contextWindows = { "custom:scripted-1": 32_000 };
  model.models.helperModel = HELPER;
  const fallback = await promptUntilCompacted(store, send, idle, (n) => `prompt ${n}`);
  assert.equal(fallback.model, null, "written without the helper");
  const summary = fallback.summary!;
  assert.match(summary, /^## Earlier requests from the user\n- prompt 1 /);

  const task = threads.create("a1", lastReply(store).id);
  // The helper is back and any backoff long over: the thread still never asks it to rewrite what it inherited.
  down = false;
  clock += 3_600_000;
  const asked = model.requests.filter(isHelper).length;
  for (const said of ["carry on", "and more"]) {
    send(said, task.sessionId);
    await idle(said, task.sessionId);
    assert.ok(firstText(botRequests(model.requests).at(-1)!).startsWith(summaryBlock(summary)), "the inherited summary, word for word");
  }
  assert.equal(model.requests.filter(isHelper).length, asked, "no helper request");
  assert.deepEqual(
    compactionsIn(store, task.sessionId).map((entry) => [entry.inherited, entry.summary]),
    [[true, summary]],
  );

  // The thread's own compaction, while the helper is down: the fallback adds the thread's requests to the inherited summary's list.
  down = true;
  const own = await promptUntilCompacted(store, send, idle, (n) => `thread ${n}`, task.sessionId);
  assert.equal(own.model, null);
  assert.ok(own.summary!.startsWith(`${summary}\n- `), "appended to its list");
  assert.ok(own.summary!.includes("\n- carry on\n- and more\n- thread 1 "), "the thread's requests");
  assert.equal(own.summary!.split("## Earlier requests from the user").length, 2);

  // Once the helper may be asked again, the thread's fallback is written again from the inherited summary and the thread's own messages.
  down = false;
  clock += 61_000;
  send("later", task.sessionId);
  await idle("later", task.sessionId);
  const repaired = compactionsIn(store, task.sessionId).at(-1)!;
  assert.equal(repaired.model, "custom:helper-1");
  assert.equal(repaired.summary, "## Goal\nThe thread's");
  assert.equal(repaired.keptFromSeq, own.keptFromSeq, "the same cut");
  const request = model.requests.filter(isHelper).at(-1)!.lastUser;
  assert.ok(request.startsWith(`Previous summary:\n${summary}\n\nConversation since then:\n`), "on top of the inherited summary");
  const since = request.slice(request.indexOf("\n\nConversation since then:\n"));
  assert.match(since, /thread 1 x/);
  assert.doesNotMatch(since, /prompt 1 x/, "not the chat's summarised messages again");
  assert.equal(compactionsIn(store, task.sessionId)[0].summary, summary, "the inherited entry is as it was");
  assert.equal(compactionsIn(store).length, 1, "the chat is untouched");
});

test("a thread's own stub-only compaction carrying the fallback it inherited asks the helper nothing", async () => {
  let clock = 1_000_000;
  let down = true;
  const { store, threads, model, send, idle } = await threadSetup((request) => (isHelper(request) ? (down ? { error: { status: 500, message: "down" } } : { text: "## Goal\nRewritten" }) : { text: "ok" }), {
    extra: { retryDelaysMs: [0], now: () => clock },
  });
  model.models.contextWindows = { "custom:scripted-1": 32_000 };
  model.models.helperModel = HELPER;
  const fallback = await promptUntilCompacted(store, send, idle, (n) => `prompt ${n}`);
  assert.equal(fallback.model, null);
  const task = threads.create("a1", lastReply(store).id);
  send("carry on", task.sessionId);
  await idle("carry on", task.sessionId);
  // The thread trims its own old tool output: its entry carries the inherited cut and summary.
  const [inherited] = compactionsIn(store, task.sessionId);
  const seq = store.nextSeq("a1", task.sessionId);
  const turn = Math.max(...store.entries("a1", task.sessionId).map((entry) => entry.turn));
  store.upsertEntry("a1", { ...inherited, id: `k${seq}`, seq, turn, timestampMs: clock, stubBeforeSeq: seq, inherited: undefined }, true, task.sessionId);
  down = false;
  clock += 3_600_000;
  const asked = model.requests.filter(isHelper).length;
  send("and more", task.sessionId);
  await idle("and more", task.sessionId);
  assert.equal(model.requests.filter(isHelper).length, asked, "nothing new since the inherited summary: no helper request");
  assert.equal(compactionsIn(store, task.sessionId).at(-1)!.seq, seq, "no repair written");
  assert.ok(firstText(botRequests(model.requests).at(-1)!).startsWith(summaryBlock(fallback.summary!)));
});

test("/compact in a thread whose stub-only entry carries the inherited summary looks for what is new after the inherited entry", async () => {
  const { store, harness, threads, model, send, idle } = await threadSetup((request) => (isHelper(request) ? { text: "## Goal\nThe thread's" } : { text: "ok" }));
  model.models.helperModel = HELPER;
  for (const said of ["one", "two", "three"]) {
    send(said);
    await idle(said);
  }
  const third = store.entries("a1").find((entry) => entry.kind === "message" && entry.role === "user" && entry.content.endsWith("three"))!;
  const seq = store.nextSeq("a1");
  store.upsertEntry("a1", { kind: "compaction", id: `k${seq}`, seq, turn: third.turn, step: 0, timestampMs: Date.now(), stubBeforeSeq: third.seq, keptFromSeq: third.seq, summary: "## Goal\nShip it", model: "custom:helper-1", tokensBefore: 9, tokensAfter: 3 }, true);
  /** A stub-only entry of the thread's own, carrying the inherited cut and summary, after everything in it. */
  const stubOnly = (sessionId: string) => {
    const [inherited] = compactionsIn(store, sessionId);
    assert.equal(inherited.inherited, true);
    const at = store.nextSeq("a1", sessionId);
    const turn = Math.max(...store.entries("a1", sessionId).map((entry) => entry.turn));
    store.upsertEntry("a1", { ...inherited, id: `k${at}`, seq: at, turn, stubBeforeSeq: at, inherited: undefined }, true, sessionId);
  };

  // Nothing said in the thread: only what it inherited, which the summary's entry came after.
  const quiet = threads.create("a1", lastReply(store).id);
  stubOnly(quiet.sessionId);
  assert.deepEqual(await harness.compactNow("a1", quiet.sessionId), { compacted: false, reason: "nothing-new" });

  // Said in the thread before its stub-only entry: new since the inherited summary.
  const busy = threads.create("a1", lastReply(store).id);
  send("carry on", busy.sessionId);
  await idle("carry on", busy.sessionId);
  stubOnly(busy.sessionId);
  assert.deepEqual(await harness.compactNow("a1", busy.sessionId), { compacted: true });
});

test("/compact in a thread, and Mark as finished while it runs: the chat is told once, when it ends", async () => {
  const { store, harness, threads, model, send, idle, lines, reply } = await threadSetup((request) =>
    isHelper(request) ? { text: "## Goal\nThe thread's", delayMs: 300 } : { text: `Answer to ${request.lastUser.replace(/^\[Sent [^\]]*\]\n/, "")}.` },
  );
  model.models.helperModel = HELPER;
  send("hello");
  await idle("hello");
  const task = threads.create("a1", reply("Answer to hello.").id);
  for (const said of ["one", "two", "three", "four"]) {
    send(said, task.sessionId);
    await idle(said, task.sessionId);
  }
  const told = () => lines().filter((line) => line.startsWith("message:[Thread"));
  const compacting = harness.compactNow("a1", task.sessionId);
  await until(() => model.requests.some(isHelper), 5_000, "the helper request");
  threads.markDone("a1", task.id);
  assert.deepEqual(told(), [], "not while it compacts");
  assert.deepEqual(await compacting, { compacted: true });
  await until(() => told().length > 0, 5_000, "the chat told");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(told(), ["message:[Thread “Answer to hello.” finished: Answer to four.]"], "exactly one line");
  const own = compactionsIn(store, task.sessionId).filter((entry) => entry.inherited !== true);
  assert.equal(own.length, 1);
  assert.equal(own[0].summary, "## Goal\nThe thread's");
  assert.equal(compactionsIn(store).length, 0, "the chat compacts nothing");
  // The thread's next request starts from its summary.
  send("five", task.sessionId);
  await idle("five", task.sessionId);
  assert.ok(firstText(botRequests(model.requests).at(-1)!).startsWith(summaryBlock("## Goal\nThe thread's")));
});

test("a thread runs beside the chat with its own run, approval, question and todos; the roster names it running and waiting", async () => {
  const { store, harness, threads, model, send, idle, lines, reply } = await threadSetup(chatScript);
  send("hello");
  await idle("the first reply");
  const task = threads.create("a1", reply("Answer to hello.").id);
  const session = task.sessionId;

  // Both at once.
  send("slow in the chat");
  send("slow in the thread", session);
  await until(() => model.requests.filter((request) => request.lastUser.includes("slow")).length === 2, 5_000, "both requests");
  assert.deepEqual(store.getAgent("a1")!.runningSessionIds, ["", session]);
  assert.equal(threads.list("a1")[0].isRunning, true);
  assert.equal(harness.interrupt("a1", session), true);
  await idle("the thread to stop", session);
  assert.equal(harness.isRunning("a1", MAIN_SESSION), true, "the chat's run goes on");
  assert.equal(store.getAgent("a1")!.runningSessionIds, undefined);
  harness.interrupt("a1");
  await idle("the chat to stop");

  // An approval in the thread is the thread's.
  send("run it", session);
  await until(() => store.entries("a1", session).some((entry) => entry.kind === "send-message"), 5_000, "the thread's approval");
  const permission = store.entries("a1", session).find((entry): entry is SendMessageEntry => entry.kind === "send-message")!;
  assert.deepEqual(store.getAgent("a1")!.awaitingSessionIds, [session]);
  assert.equal(store.getAgent("a1")!.awaitingUserResponse, null, "the chat isn't waiting");
  assert.equal(threads.list("a1")[0].awaitingUserResponse?.reason, "approval");
  assert.throws(() => harness.resolvePermission("a1", permission.id, permission.requestId!, "allow-once"), /no longer pending/);
  harness.resolvePermission("a1", permission.id, permission.requestId!, "allow-once", session);
  await idle("the thread's command", session);
  assert.equal(store.getAgent("a1")!.awaitingSessionIds, undefined);
  assert.equal(threads.list("a1")[0].awaitingUserResponse, undefined);

  // A question in the thread isn't answered from the chat.
  send("ask me", session);
  await until(() => store.entries("a1", session).some((entry) => entry.kind === "send-message" && entry.message.type === "widget"), 5_000, "the thread's question");
  const question = store.entries("a1", session).find((entry): entry is SendMessageEntry => entry.kind === "send-message" && entry.message.type === "widget")!;
  assert.equal(harness.answerCard("a1", question.id, "A"), false);
  assert.equal(harness.answerCard("a1", question.id, "A", session), true);
  await idle("the answered question", session);

  // Todos are the thread's; memory and skills are the agent's.
  send("make a plan", session);
  await until(() => store.todos("a1", session).length === 1, 5_000, "the thread's todos");
  await idle("the plan", session);
  assert.deepEqual(store.todos("a1"), []);
  const systems = new Set(model.requests.map((request) => request.system));
  assert.equal(systems.size, 1, "one system prompt for the chat and its thread");
  assert.ok(!lines().some((line) => line.includes("send-message")), "no card in the chat");
});

test("the chat's card follows its thread: a rename, an unread reply read, a pin, Mark as finished telling the chat's next turn, a message opening it again", async () => {
  const { store, threads, model, events, send, idle, lines, reply } = await threadSetup(chatScript);
  send("hello");
  await idle("the first reply");
  const task = threads.create("a1", store.entries("a1")[0].id);
  assert.equal(task.name, "hello");
  assert.equal(task.rootRole, "user");
  assert.deepEqual(lines(task.sessionId), ["message:hello"], "a prompt's thread inherits the prompt");

  threads.rename("a1", task.id, "  Hello   thread ");
  const card = store.entry("a1", task.cardEntryId!)!;
  assert.equal(card.kind === "event" && card.event.type === "task-changed" ? card.event.taskName : "", "Hello thread");
  assert.ok(events.some((event) => event.channel === "transcript" && event.payload.type === "updated" && event.payload.entry.id === card.id));
  assert.throws(() => threads.rename("a1", task.id, "   "), /needs a name/);

  // A reply is unread until the user has seen it; the agent's notification names the thread.
  send("in the thread", task.sessionId);
  await idle("the thread's reply", task.sessionId);
  const unread = threads.list("a1")[0];
  assert.equal(unread.unreadEntryId, reply("Answer to in the thread.", task.sessionId).id);
  assert.equal(unread.unreadPreview, "Answer to in the thread.");
  assert.ok(events.some((event) => event.channel === "activity" && event.payload.kind === "finished" && event.payload.preview === "Hello thread: Answer to in the thread."));
  assert.equal(store.getAgent("a1")!.unreadCount, 1, "the chat's unread count is the chat's");
  threads.markRead("a1", task.id, store.entries("a1", task.sessionId)[0].id);
  assert.equal(threads.list("a1")[0].unreadEntryId, unread.unreadEntryId, "an older entry doesn't read it");
  threads.markRead("a1", task.id, unread.unreadEntryId!);
  assert.equal(threads.list("a1")[0].unreadEntryId, undefined);

  // Pinned threads come first.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = threads.create("a1", store.entries("a1")[1].id);
  assert.deepEqual(threads.list("a1").map((listed) => listed.id), [second.id, task.id], "newest first");
  threads.setPinned("a1", task.id, true);
  assert.deepEqual(threads.list("a1").map((listed) => listed.id), [task.id, second.id]);
  assert.ok(threads.list("a1")[0].pinnedAtMs != null);
  threads.setPinned("a1", task.id, false);
  assert.equal(threads.list("a1").find((listed) => listed.id === task.id)!.pinnedAtMs, undefined);

  // Mark as finished: a "done" entry in the chat, and the chat's next turn hears how the thread ended, without a run of its own now.
  threads.markDone("a1", task.id);
  assert.equal(threads.list("a1").find((listed) => listed.id === task.id)!.status, "done");
  assert.deepEqual(threads.list("a1").map((listed) => listed.id), [second.id, task.id], "finished threads last");
  const done = store.entries("a1").findLast((entry) => entry.kind === "event")!;
  assert.deepEqual(done.kind === "event" ? done.event : null, { type: "task-changed", action: "done", taskId: task.id, taskName: "Hello thread", taskDescription: "hello" });
  const note = store.entries("a1").at(-1)!;
  assert.equal(note.kind === "message" ? note.suppressed : null, "quiet-wake");
  assert.equal(note.kind === "message" ? note.content : "", "[Thread “Hello thread” finished: Answer to in the thread.]");
  const requests = model.requests.length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(model.requests.length, requests, "no run for it");
  send("what happened");
  await idle("the chat's next turn");
  assert.ok(model.requests.at(-1)!.messages.some((message) => JSON.stringify(message.content).includes("[Thread “Hello thread” finished: Answer to in the thread.]")));

  // A message to a finished thread opens it again.
  send("one more", task.sessionId);
  await idle("the reopened thread", task.sessionId);
  assert.equal(threads.list("a1").find((listed) => listed.id === task.id)!.status, "open");
});

test("a background command started in a thread tells that thread and wakes it; the chat hears nothing", async () => {
  const running: BackgroundShellStatus = { id: 5150, agentId: "a1", command: "npm run build", cwd: "/home/test/workspaces/a1", pid: 9001, logPath: "/tmp/5150.txt", state: "running", exitCode: null, startedAt: Date.now(), endedAt: null, origin: "spawned" };
  const { store, threads, tasks, send, idle, lines } = await threadSetup(
    (request) => (request.afterTools ? { text: "Started the build." } : request.lastUser.includes("build") && !request.lastUser.includes("[Background") ? { toolCalls: [{ id: "call_build", name: "run_shell", args: { command: "npm run build", background: true } }] } : chatScript(request)),
    { callLocalTool: (call) => (call.args.background === true ? { kind: "ok", output: "Started background command 5150.", task: running } : { kind: "error", message: "no" }) },
  );
  send("hello");
  await idle("the first reply");
  const task = threads.create("a1", store.entries("a1")[0].id);
  send("start the build", task.sessionId);
  await idle("the thread's turn", task.sessionId);
  assert.equal(store.tasks().find((record) => record.key === "local:5150")?.sessionId, task.sessionId, "the command remembers the thread");
  const before = lines();

  tasks.noteShell("local", { ...running, state: "succeeded", exitCode: 0, endedAt: Date.now() }, "test-pc");
  await until(() => lines(task.sessionId).includes("message:The build ended."), 10_000, "the thread's answer");
  await idle("the woken thread", task.sessionId);
  const told = store.entries("a1", task.sessionId).find((entry) => entry.kind === "message" && entry.suppressed === "quiet-wake");
  assert.match(told?.kind === "message" ? told.content : "", /\[Background command 5150/);
  assert.deepEqual(lines(), before, "the chat wasn't told or woken");
  assert.equal(threads.list("a1")[0].unreadPreview, "The build ended.");
});

test("deleting a thread keeps its card; Start fresh keeps the threads; through the gateway, threads are made, listed, refused and deleted with their agent", async () => {
  const { store, harness, threads, send, idle, reply } = await threadSetup(chatScript);
  send("hello");
  await idle("the first reply");
  const task = threads.create("a1", reply("Answer to hello.").id);
  const file = join(store.dataDir, "sessions", "a1", `task~${task.id}.jsonl`);
  assert.ok(existsSync(file));

  // Start fresh on the chat: the thread keeps its copy and still answers from it.
  harness.startFresh("a1");
  assert.deepEqual(store.entries("a1"), []);
  assert.equal(threads.list("a1").length, 1);
  send("still here?", task.sessionId);
  await idle("the thread after Start fresh", task.sessionId);
  assert.equal(store.entries("a1", task.sessionId).filter((entry) => entry.inherited === true).length, 2);

  // Deleting the thread: its files go, and the other thread's card stays in the chat.
  send("hi again");
  await idle("the chat");
  const again = threads.create("a1", reply("Answer to hi again.").id);
  threads.delete("a1", task.id);
  assert.ok(!existsSync(file));
  assert.deepEqual(threads.list("a1").map((listed) => listed.id), [again.id]);
  assert.throws(() => send("hello?", task.sessionId), /isn’t there any more/);
  assert.ok(store.entries("a1").some((entry) => entry.kind === "event" && entry.event.type === "task-changed" && entry.event.taskId === again.id));
});

test("deleting a thread stops the background commands it started; when one ends anyway, the chat hears nothing and runs no turn", async () => {
  const running: BackgroundShellStatus = { id: 6060, agentId: "a1", command: "npm run dev", cwd: "/home/test/workspaces/a1", pid: 9100, logPath: "/tmp/6060.txt", state: "running", exitCode: null, startedAt: Date.now(), endedAt: null, origin: "spawned" };
  const stops: number[] = [];
  const { store, threads, tasks, model, send, idle, lines } = await threadSetup(
    (request) => (request.afterTools ? { text: "Started the server." } : request.lastUser.includes("serve") ? { toolCalls: [{ id: "call_serve", name: "run_shell", args: { command: "npm run dev", background: true } }] } : chatScript(request)),
    {
      callLocalTool: (call) => (call.args.background === true ? { kind: "ok", output: "Started background command 6060.", task: running } : { kind: "error", message: "no" }),
      // The PC is offline: the stop doesn't reach the command, which goes on and ends later by itself.
      controlLocal: (request) => {
        if (request.action === "stop") stops.push(request.shellId);
        return { kind: "error", message: "The PC isn't connected." };
      },
    },
  );
  send("hello");
  await idle("the first reply");
  const task = threads.create("a1", store.entries("a1")[0].id);
  send("serve it", task.sessionId);
  await idle("the thread's turn", task.sessionId);
  assert.equal(store.tasks().find((record) => record.key === "local:6060")?.sessionId, task.sessionId);
  const before = lines();
  const requests = model.requests.length;

  threads.delete("a1", task.id);
  await until(() => stops.includes(6060), 5_000, "the stop sent to the PC");
  await new Promise((resolve) => setTimeout(resolve, 20)); // its refusal
  tasks.noteShell("local", { ...running, state: "succeeded", exitCode: 0, endedAt: Date.now() }, "test-pc");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(store.tasks().find((record) => record.key === "local:6060")?.status, "succeeded", "it's in the Ended list");
  assert.deepEqual(lines(), before, "no hidden note in the chat");
  assert.equal(model.requests.length, requests, "and no turn about a command the chat never started");
  assert.deepEqual(store.sessionIds("a1"), [], "nor the thread's session made again");
});

test("Mark as finished while the thread runs: the chat hears the reply the run ends on, which is the thread's new reply; a later reply is told again", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { store, harness, threads, model, send, idle, lines } = await threadSetup(async (request) => {
    if (request.lastUser.includes("[Background command")) return { text: "The build ended." };
    if (request.afterTools) {
      await gate;
      return { text: "Final answer." };
    }
    if (request.lastUser.includes("dig in")) return { text: "Let me check.", toolCalls: [{ id: "call_dig", name: "todo_write", args: { todos: [{ id: "1", content: "Dig", status: "in_progress" }] } }] };
    return chatScript(request);
  });
  send("hello");
  await idle("the first reply");
  const task = threads.create("a1", store.entries("a1")[0].id);
  send("dig in", task.sessionId);
  await until(() => model.requests.some((request) => request.afterTools), 5_000, "the thread's second step");
  assert.ok(lines(task.sessionId).includes("message:Let me check."), "the step before has written its preamble");

  threads.markDone("a1", task.id);
  assert.equal(threads.list("a1")[0].status, "done");
  assert.equal(threads.list("a1")[0].isRunning, true, "its run goes on");
  assert.equal(lines().at(-1), "event:task-changed", "the chat says it's finished");
  assert.ok(!lines().some((line) => line.includes("[Thread")), "but isn't told what it said before the run ends");

  release();
  await idle("the thread's run", task.sessionId);
  const requests = model.requests.length;
  assert.equal(lines().at(-1), "message:[Thread “hello” finished: Final answer.]", "the reply the run ended on, not its preamble");
  const note = store.entries("a1").at(-1)!;
  assert.equal(note.kind === "message" ? note.suppressed : null, "quiet-wake");
  const finished = threads.list("a1")[0];
  assert.equal(finished.unreadPreview, "Final answer.", "a new reply for the user, though the thread is finished");
  assert.equal(finished.status, "done");

  // A background command wakes the finished thread: its reply is told to the chat again, and is new too.
  harness.notifyQuietly("a1", "[Background command 7 ended] exit 0", true, task.sessionId);
  await until(() => lines(task.sessionId).includes("message:The build ended."), 5_000, "the woken thread's reply");
  await idle("the woken thread", task.sessionId);
  assert.equal(lines().at(-1), "message:[Thread “hello”, finished, replied again: The build ended.]");
  assert.equal(threads.list("a1")[0].unreadPreview, "The build ended.");
  assert.equal(threads.list("a1")[0].status, "done", "still finished");
  assert.equal(model.requests.length, requests + 1, "the chat ran no turn of its own, only the thread did");
  assert.equal(lines().filter((line) => line.includes("[Thread")).length, 2, "each reply told once");
});

test("a finished thread whose chat wasn't told (the box stopped while it ran) is told when the box starts", async () => {
  const { store, harness, threads, send, idle, lines } = await threadSetup(chatScript);
  send("hello");
  await idle("the first reply");
  const task = threads.create("a1", store.entries("a1")[0].id);
  send("in the thread", task.sessionId);
  await idle("the thread's reply", task.sessionId);
  // As left by a restart mid-run: finished, never told.
  const state = store.sessionState("a1", task.sessionId);
  store.setSessionState("a1", task.sessionId, { ...state, task: { ...state.task!, status: "done" } });
  new Threads({ store, harness: () => harness, emit: () => undefined });
  assert.equal(lines().at(-1), "message:[Thread “hello” finished: Answer to in the thread.]");
  new Threads({ store, harness: () => harness, emit: () => undefined });
  assert.equal(lines().filter((line) => line.includes("[Thread")).length, 1, "and only once");
});

test("a thread starts only from the chat's own message, and not from a turn too long for the model to read", async () => {
  const { store, threads, send, idle } = await threadSetup(chatScript);
  send("hello");
  await idle("the first reply");
  assert.throws(() => threads.create("a1", store.entries("a1")[0].id, "task:other"), /starts from a message in the agent’s chat/);
  // A turn whose prompt alone is over the budget (460,800 characters for a 128,000-token window): the model reads nothing of it.
  const turn = store.nextTurn("a1");
  const at = Date.now();
  store.upsertEntry("a1", { kind: "message", id: `t${turn}s0`, seq: store.nextSeq("a1"), turn, step: 0, timestampMs: at, role: "user", content: `huge ${"x".repeat(470_000)}`, isStreaming: false }, true);
  store.upsertEntry("a1", { kind: "message", id: `t${turn}s1`, seq: store.nextSeq("a1"), turn, step: 1, timestampMs: at, role: "assistant", content: "Read it.", isStreaming: false }, true);
  assert.throws(() => threads.create("a1", `t${turn}s1`), /more than the agent reads at once/);
  assert.throws(() => threads.create("a1", `t${turn}s0`), /more than the agent reads at once/);
  // The turn after it fits, and its thread inherits that turn alone.
  send("small");
  await idle("the next reply");
  const after = threads.create("a1", store.entries("a1").at(-1)!.id);
  const copies = store.entries("a1", after.sessionId).map((entry) => (entry.kind === "message" ? entry.content.replace(/^\[Sent [^\]]*\]\n/, "") : entry.kind));
  assert.deepEqual(copies, ["small", "Answer to small."]);
});

test("the gateway: makeThreadFromMessage, the thread's messages, its refusals, and deleting the agent with its threads", async () => {
  const model = await startScriptedModel((request) => (request.afterTools ? { text: "Done." } : { text: `Answer to ${request.lastUser.replace(/^\[Sent [^\]]*\]\n/, "")}.` }));
  after(() => model.close());
  const dataDir = mkdtempSync(join(tmpdir(), "wisp-threads-gateway-"));
  dirs.push(dataDir);
  const token = "t".repeat(48);
  const server = await startBoxServer({
    settings: { dataDir, host: "127.0.0.1", port: 0, token, tls: null, behindTlsProxy: false, admin: true, configFile: join(dataDir, "box-config.json"), workspaceRoot: join(dataDir, "workspaces") },
    env: { WISP_BOX_DEFAULT_MODEL: "custom:scripted", WISP_BOX_CUSTOM_BASE_URL: model.baseUrl },
    version: "9.9.9-test",
    detectClaudeCode: async () => ({ executable: null, installed: false, version: null, signedIn: false, authMethod: null, checkedAt: 1 }),
    log: () => undefined,
  });
  after(() => server.close());
  const post = (method: string, args: unknown) => fetch(`${server.url}/api/${method}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(args) });
  const api = async <T = any>(method: string, args: unknown): Promise<T> => {
    const response = await post(method, args);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()) as T;
  };
  const settle = async (id: string) => {
    for (let tries = 0; tries < 250 && (await api<AgentSummary[]>("rosterAgents", {})).find((row) => row.id === id)!.isRunning; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const { agent: created } = await api<{ agent: AgentSummary }>("addAgent", { name: "Threader", description: "" });
  const id = created.id;
  await api("deliverMessage", { agentId: id, prompt: "hello", clientNonce: "m1" });
  await settle(id);
  const chat = (await api<{ entries: TranscriptEntry[] }>("readTranscriptEnd", { id, limit: 50 })).entries;
  const answer = chat.find((entry) => entry.kind === "message" && entry.role === "assistant")!;

  const task = await api<AgentTask>("makeThreadFromMessage", { agentId: id, entryId: answer.id });
  assert.equal(task.name, "Answer to hello.");
  assert.deepEqual((await api<AgentTask[]>("readAgentThreads", { agentId: id })).map((listed) => listed.id), [task.id]);
  assert.deepEqual(Object.keys(await api("allAgentThreads", {})), [id]);
  // The thread's tail holds the copies (clients hide them); the chat's has the card.
  const threadTail = await api<{ entries: TranscriptEntry[]; ordered: { replicaKey: string } }>("readTranscriptEnd", { id, limit: 50, sessionId: task.sessionId });
  assert.equal(threadTail.ordered.replicaKey, `transcript:${id}\u0000${task.sessionId}`);
  assert.deepEqual(threadTail.entries.map((entry) => entry.inherited), [true, true]);
  assert.ok(threadTail.entries.every((entry) => entry.kind !== "message" || entry.replay == null), "replay state stays in the box");
  const card = (await api<{ entries: TranscriptEntry[] }>("readTranscriptEnd", { id, limit: 50 })).entries.at(-1)!;
  assert.equal(card.kind === "event" ? card.event.type : "", "task-changed");

  await api("deliverMessage", { agentId: id, prompt: "in the thread", clientNonce: "t1", sessionId: task.sessionId });
  await settle(id);
  const threadReply = (await api<{ entries: TranscriptEntry[] }>("readTranscriptEnd", { id, limit: 50, sessionId: task.sessionId })).entries.at(-1)!;
  assert.equal(threadReply.kind === "message" ? threadReply.content : "", "Answer to in the thread.");
  const [read] = await api<AgentTask[]>("markThreadRead", { agentId: id, taskId: task.id, entryId: threadReply.id });
  assert.equal(read.unreadEntryId, undefined);
  assert.equal((await api<AgentTask[]>("changeThreadPinned", { agentId: id, taskId: task.id, isPinned: true }))[0].pinnedAtMs != null, true);
  assert.equal((await api<AgentTask[]>("retitleThread", { agentId: id, taskId: task.id, name: "Renamed" }))[0].name, "Renamed");
  assert.equal((await api<AgentTask[]>("finishThread", { agentId: id, taskId: task.id }))[0].status, "done");

  // Refusals: a message that isn't there, a thread that isn't, starting a thread fresh, a group chat's.
  assert.equal((await post("makeThreadFromMessage", { agentId: id, entryId: "t99s0" })).status, 404);
  // The thread's entry has an id the chat has too: named in the thread, it's refused, not taken for the chat's.
  assert.equal((await post("makeThreadFromMessage", { agentId: id, entryId: threadReply.id, sessionId: task.sessionId })).status, 400);
  assert.equal((await post("deliverMessage", { agentId: id, prompt: "hi", sessionId: "task:nope" })).status, 404);
  assert.equal((await post("resetConversation", { id, sessionId: task.sessionId })).status, 400);
  assert.equal((await post("finishThread", { agentId: id, taskId: "../x" })).status, 400);
  const { agent: other } = await api<{ agent: AgentSummary }>("addAgent", { name: "Other", description: "" });
  const { agent: room } = await api<{ agent: AgentSummary }>("makeGroupChat", { name: "Room", memberAgentIds: [id, other.id] });
  const roomEntry = (await api<{ entries: TranscriptEntry[] }>("readTranscriptEnd", { id: room.id, limit: 5 })).entries[0];
  assert.equal((await post("makeThreadFromMessage", { agentId: room.id, entryId: roomEntry.id })).status, 400);
  // /compact answers whether it compacted, in the chat and in its thread; a member's room session and a
  // thread that isn't there are refused as a message to them is.
  for (const args of [{ agentId: id }, { agentId: id, sessionId: task.sessionId }]) assert.equal(typeof (await api<{ compacted: unknown }>("compactConversation", args)).compacted, "boolean");
  for (const sessionId of [`group:${room.id}`, "task:nope"]) {
    const [compacting, sending] = [await post("compactConversation", { agentId: id, sessionId }), await post("deliverMessage", { agentId: id, prompt: "hi", sessionId })];
    assert.equal(compacting.status, sending.status, sessionId);
    assert.equal(((await compacting.json()) as { message?: string }).message, ((await sending.json()) as { message?: string }).message, sessionId);
  }
  assert.equal((await post("compactConversation", { agentId: id, sessionId: "task:nope" })).status, 404);

  // Deleting the agent deletes its threads.
  await api("removeAgents", { ids: [id] });
  assert.ok(!existsSync(join(dataDir, "sessions", id)));
  assert.equal((await post("readAgentThreads", { agentId: id })).status, 404);
  assert.deepEqual(Object.keys(await api("allAgentThreads", {})), []);
});
