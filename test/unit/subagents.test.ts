// Subagents (src/box/subagents.ts): the `task` tool runs a child loop in a `task:<id>:<parent>`
// session of its own. A foreground child's final reply is the parent's tool result; a background
// one is an Async task that wakes its parent when it ends. Children get fewer tools (explore only
// read-only ones), are capped in number, steps and tokens, send their approval cards to the
// parent's chat (a background one fails what needs approval unless the agent lets it ask), stop
// with their parent's run, go with their parent's session, end aborted after a restart, and
// Claude Code's own subagents get a conversation of their own too.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { startBoxServer } from "../../src/box-server/server";
import { AsyncTasks } from "../../src/box/async-tasks";
import type { ClaudeCodeEngine, EngineHost } from "../../src/box/claude-code";
import type { CloudConfig } from "../../src/box/cloud-computer";
import { Harness, type HarnessDeps, type LocalToolCall, type SessionHooks, type TurnOutcome } from "../../src/box/harness";
import { McpManager } from "../../src/box/mcp";
import { Rooms } from "../../src/box/rooms";
import { BoxStore } from "../../src/box/store";
import type { SubagentLimits } from "../../src/box/subagents";
import { Threads } from "../../src/box/threads";
import { buildSkill } from "../../src/box/skills";
import { backgroundText } from "../../src/renderer/components/activity";
import type { BackgroundShellStatus } from "../../src/shared/background-shell";
import type { BoxModelConfig } from "../../src/shared/edges";
import type { LocalToolDescriptor, ToolResult } from "../../src/shared/gateway-protocol";
import { type AgentSummary, MAIN_SESSION, type MessageEntry, type SendMessageEntry, subagentOf, subagentSessionId, type SubagentInfo, type ToolCallEntry, type TranscriptEntry } from "../../src/shared/model";
import { type ScriptedReply, type ScriptedRequest, startScriptedModel, until } from "./scripted-model";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function agent(id: string, name: string): AgentSummary {
  const now = Date.now();
  return {
    id, name, description: "", path: "", origin: "user", isGroup: false, memberIds: [], isActive: false, createdAt: now, updatedAt: now,
    isRunning: false, isComposingMessage: false, awaitingUserResponse: null, hasUnread: false, lastMessageId: null, lastEntry: null,
    notificationsEnabled: true, notifyOnUpdatesEnabled: true, avatarDataUrl: null, instructions: "", model: null, isPinned: false,
  };
}

const SHELL: LocalToolDescriptor = { name: "run_shell", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" }, background: { type: "boolean" } }, required: ["command"] }, permissionId: "shell", readOnly: false };
const READ: LocalToolDescriptor = { name: "read_file", description: "Read a file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, permissionId: "files.read", readOnly: true };
const AWAIT: LocalToolDescriptor = { name: "await_command", description: "Wait for a background command.", parameters: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] }, permissionId: "shell", readOnly: true };
const STOP: LocalToolDescriptor = { name: "stop_command", description: "Stop a background command.", parameters: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] }, permissionId: "shell", readOnly: false };

/** Background command 7 on the PC, as the daemon reports it. */
const shell7 = (state: BackgroundShellStatus["state"], exitCode: number | null = null): BackgroundShellStatus => ({ id: 7, agentId: "a1", command: "npm run dev", cwd: "/w", pid: 123, logPath: "/w/terminals/7.txt", state, exitCode, startedAt: Date.now() - 1_000, endedAt: state === "running" ? null : Date.now(), origin: "spawned" });
/** The PC's daemon for background command 7: run_shell starts it, await_command sees it still running, stop_command stops it. */
const daemon7 = (call: LocalToolCall): ToolResult =>
  call.tool === "run_shell" ? { kind: "ok", output: "Started background command 7.", task: shell7("running") } : call.tool === "stop_command" ? { kind: "ok", output: "Stopped.", task: shell7("aborted") } : { kind: "ok", output: "Still running.", task: shell7("running") };

/** A child's request: its system prompt has the subagent section. */
const isChild = (request: ScriptedRequest) => request.system.includes("## Subagent");
/** The agent a request is for, from its system prompt. */
const who = (request: ScriptedRequest) => /^You are (.+?), an AI agent/m.exec(request.system)?.[1] ?? "?";
const tools = (request: ScriptedRequest) => (request.body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
const task = (args: Record<string, unknown>, id = `call_task_${randomUUID().slice(0, 8)}`) => ({ id, name: "task", args });

/**
 * A box as host.ts wires it, without the gateway: agents a1 (Tester) and a2 (Helper), the harness on a
 * scripted model, background commands, threads and group chats, with the host's session hooks.
 */
async function setup(
  script: (request: ScriptedRequest) => ScriptedReply | Promise<ScriptedReply>,
  options: { agents?: Array<[string, string]>; localTools?: LocalToolDescriptor[]; callLocalTool?: (call: LocalToolCall) => ToolResult; limits?: Partial<SubagentLimits>; claudeCode?: ClaudeCodeEngine; models?: BoxModelConfig; dir?: string; cloudConfig?: CloudConfig } = {},
) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "wisp-subagents-"));
  dirs.push(dir);
  const model = await startScriptedModel(script);
  const store = new BoxStore(dir);
  for (const [id, name] of options.agents ?? [["a1", "Tester"], ["a2", "Helper"]]) if (store.getAgent(id) == null) store.putAgent(agent(id, name));
  const events: Array<{ channel: string; payload: any }> = [];
  const emit = (channel: string, payload: unknown) => events.push({ channel, payload: structuredClone(payload) });
  const localCalls: LocalToolCall[] = [];
  /** What was asked of the PC's daemon for background commands (stops, output reads). */
  const controls: Array<{ shellId: number; action: string }> = [];
  const tasks: AsyncTasks = new AsyncTasks({
    store,
    emit,
    patchAgent: (agentId, patch) => harness.patchAgent(agentId, patch),
    // As host.ts: a deleted session's commands tell no one.
    ended: (record, text, wake) => {
      if (record.sessionId != null && !store.sessionIds(record.agentId).includes(record.sessionId)) return;
      harness.notifyQuietly(record.agentId, text, wake, record.sessionId ?? MAIN_SESSION);
    },
    controlLocal: async (request) => (controls.push({ shellId: request.shellId, action: request.action }), { kind: "error", message: "no daemon" }),
    localHost: () => "test-pc",
    cloud: null,
    log: () => undefined,
  });
  const hooksOf = (sessionId: string): SessionHooks | undefined => (sessionId.startsWith("group:") ? rooms.hooks : sessionId.startsWith("task:") ? threads.hooks : undefined);
  const deps: HarnessDeps = {
    store,
    models: () => options.models ?? model.models,
    resolveDeps: { chatGptToken: async () => "unused" },
    workspaceRoot: () => join(dir, "workspaces"),
    localTools: () => options.localTools ?? [SHELL],
    localMachine: () => ({ hostname: "test-pc", platform: "linux", osType: "Linux", osRelease: "6.0", workspaceRoot: "/home/test/workspaces" }),
    callLocalTool: async (call): Promise<ToolResult> => {
      localCalls.push(call);
      if (options.callLocalTool != null) return options.callLocalTool(call);
      return call.approval == null
        ? { kind: "needs-approval", approvalId: `appr-${randomUUID().slice(0, 8)}`, ask: { action: "run-command", target: String(call.args.command), title: "Run a command", machineLabel: "Test PC", risk: "mutating", reasons: [], standingGrant: null } }
        : { kind: "ok", output: "ran\n" };
    },
    asyncTasks: tasks,
    mcp: new McpManager(() => undefined, () => undefined),
    claudeCode: options.claudeCode ?? null,
    cloud: null,
    cloudConfig: () => options.cloudConfig ?? null,
    sessions: {
      instructions: (agentId, sessionId) => hooksOf(sessionId)?.instructions?.(agentId, sessionId) ?? null,
      live: (agentId, sessionId, live) => hooksOf(sessionId)?.live?.(agentId, sessionId, live),
      entry: (agentId, sessionId, entry) => hooksOf(sessionId)?.entry?.(agentId, sessionId, entry),
      activity: (agentId, sessionId, payload) => hooksOf(sessionId)?.activity?.(agentId, sessionId, payload),
      wake: (agentId, sessionId) => hooksOf(sessionId)?.wake?.(agentId, sessionId) ?? false,
      settled: (agentId, sessionId) => hooksOf(sessionId)?.settled?.(agentId, sessionId),
      subagents: (agentId, sessionId) => hooksOf(sessionId)?.subagents?.(agentId, sessionId),
    },
    ...(options.limits != null ? { subagentLimits: options.limits } : {}),
    emit,
    log: () => undefined,
  };
  const harness: Harness = new Harness(deps);
  const rooms: Rooms = new Rooms({ store, harness: () => harness, newRow: (input) => ({ ...agent(randomUUID(), input.name), description: input.description }), emit, log: () => undefined, sessionDeleted: (agentId, sessionId) => tasks.forgetSession(agentId, sessionId) });
  const threads: Threads = new Threads({ store, harness: () => harness, emit, sessionDeleted: (agentId, sessionId) => tasks.forgetSession(agentId, sessionId), subagentIds: (agentId, sessionId) => harness.subagents.idsOf(agentId, sessionId) });
  tasks.start();
  harness.subagents.start();
  after(async () => {
    tasks.stop();
    rooms.shutdown();
    harness.shutdown();
    // Runs still winding down write once more before the store closes.
    await until(() => store.rosterAgents().every((row) => !harness.isRunning(row.id)), 5_000, "the runs to stop").catch(() => undefined);
    store.close();
    await model.close();
  });
  const send = (agentId: string, prompt: string, sessionId?: string) => harness.submitPrompt(agentId, { prompt, attachmentPaths: [], attachmentNames: [], clientNonce: null, source: "user", ...(sessionId != null ? { sessionId } : {}) });
  /** The session (the main one by default) has no run under way; its subagents may still run. */
  const idle = (agentId: string, what: string, sessionId: string = MAIN_SESSION) => until(() => !harness.isRunning(agentId, sessionId), 10_000, what);
  const subagents = (agentId = "a1") => harness.subagents.list(agentId);
  const calls = (name: string, agentId = "a1", sessionId: string = MAIN_SESSION) => store.entries(agentId, sessionId).filter((entry): entry is ToolCallEntry => entry.kind === "tool-call" && entry.name === name);
  /** The hidden messages the box wrote to a session. */
  const told = (agentId = "a1", sessionId: string = MAIN_SESSION) => store.entries(agentId, sessionId).filter((entry): entry is MessageEntry => entry.kind === "message" && entry.suppressed != null).map((entry) => entry.content);
  return { dir, store, harness, rooms, threads, tasks, model, events, localCalls, controls, send, idle, subagents, calls, told };
}

test("a foreground subagent works in a session of its own; its final reply, cut to about 8k characters, is the parent's tool result", async () => {
  const report = `Report: ${"x".repeat(12_000)} The end.`;
  const { store, harness, model, events, send, idle, subagents, calls } = await setup((request) => {
    if (isChild(request)) return { text: report };
    if (request.afterTools) return { text: "Thanks." };
    return { toolCalls: [task({ description: "Count the files", prompt: "Count the files in the workspace." })] };
  });
  send("a1", "delegate it");
  await idle("a1", "the parent's turn");

  // A fresh conversation: the prompt alone, with a section of its own and fewer tools.
  const child = model.requests.find(isChild)!;
  assert.deepEqual(child.messages.map((message) => message.role), ["system", "user"]);
  assert.match(child.lastUser, /Count the files in the workspace\.$/);
  assert.doesNotMatch(JSON.stringify(child.messages), /delegate it/);
  assert.match(child.system, /^You are Tester, an AI agent/);
  for (const refused of ["ask_user", "save_memory", "update_memory", "forget_memory", "schedule_automation", "delete_automation", "show_visualization", "create_document", "edit_document", "write_canvas", "task"]) assert.ok(!tools(child).includes(refused), `${refused} isn't a subagent's`);
  for (const kept of ["run_shell", "read_document", "read_canvas", "web_fetch", "todo_write", "list_automations"]) assert.ok(tools(child).includes(kept), `${kept} is`);
  assert.ok(tools(model.requests[0]).includes("task"), "the parent has the task tool");
  assert.match(model.requests[0].system, /- task runs a subagent: /);

  // Its final reply, cut in the middle, is the call's result, which the parent's next request reads.
  const [call] = calls("task");
  assert.equal(call.status, "done");
  assert.equal(call.summary, "Ran a subagent: Count the files");
  const output = call.detail!.output;
  assert.ok(output.length > 7_900 && output.length < 8_100, `about 8k characters (${output.length})`);
  assert.match(output, /^Report: x+\n…\[\d+ characters omitted\]…\nx+ The end\.$/);
  const next = model.requests.find((request) => !isChild(request) && request.afterTools)!;
  assert.match(JSON.stringify(next.messages.at(-1)), /Report: x/);

  // Its record and session.
  const [info] = subagents();
  assert.match(info.subagentId, /^subagent-[0-9a-f-]{36}$/);
  assert.deepEqual(
    { ...info, startedAtMs: 0, endedAtMs: 0 },
    { subagentId: info.subagentId, subagentType: "general", title: "Count the files", status: "done", startedAtMs: 0, endedAtMs: 0, sessionId: subagentSessionId(info.subagentId, MAIN_SESSION), parentSessionId: "", background: false },
  );
  assert.equal(info.sessionId, `task:${info.subagentId}:main`);
  assert.deepEqual(subagentOf(info.sessionId), { subagentId: info.subagentId, parentSessionId: "" });
  assert.deepEqual(store.sessionIds("a1"), [info.sessionId]);
  assert.deepEqual(
    store.entries("a1", info.sessionId).map((entry) => `${entry.kind}:${entry.kind === "message" ? entry.role : ""}`),
    ["message:user", "message:assistant"],
  );
  // Only background ones are Async tasks.
  assert.equal(store.getAgent("a1")!.asyncTaskCount ?? 0, 0);

  // Clients heard of it, and its conversation's outline is its own, named by its id.
  assert.ok(events.some((event) => event.channel === "subagents" && event.payload.parentAgentId === "a1" && event.payload.subagents[0]?.status === "running"));
  assert.ok(events.some((event) => event.channel === "subagents" && event.payload.subagents[0]?.status === "done"));
  const outline = (id: string) => events.filter((event) => event.channel === "outline" && event.payload.agentId === id).map((event) => JSON.stringify(event.payload));
  assert.ok(outline(info.subagentId).some((payload) => payload.includes("Report: x")));
  assert.ok(outline("a1").every((payload) => !payload.includes("Report: x")), "the main outline has its call, not its reply");
  assert.equal(harness.subagents.find(info.subagentId)?.sessionId, info.sessionId);
});

test("an explore subagent gets only read-only tools, and a subagent's call to a tool it isn't given fails with why", async () => {
  const { store, model, send, idle, subagents, localCalls } = await setup(
    (request) => {
      if (isChild(request)) {
        if (request.afterTools) return { text: "Looked around." };
        return {
          toolCalls: [
            { id: "c_ask", name: "ask_user", args: { question: "Which?" } },
            { id: "c_mem", name: "save_memory", args: { text: "Likes tea" } },
            { id: "c_run", name: "run_shell", args: { command: "rm -rf build" } },
            { id: "c_task", name: "task", args: { description: "Nested", prompt: "Go deeper." } },
            { id: "c_read", name: "read_file", args: { path: "notes.txt" } },
          ],
        };
      }
      return request.afterTools ? { text: "Done." } : { toolCalls: [task({ description: "Look around", prompt: "See what's in notes.txt.", subagent_type: "explore" })] };
    },
    { localTools: [SHELL, READ], callLocalTool: () => ({ kind: "ok", output: "some notes\n" }) },
  );
  send("a1", "explore it");
  await idle("a1", "the parent's turn");
  const child = model.requests.find(isChild)!;
  assert.deepEqual(tools(child), ["list_automations", "load_skill", "read_canvas", "read_document", "read_file", "web_fetch"], "what changes nothing");
  assert.match(child.system, /explore subagent, read-only/);

  const [info] = subagents();
  assert.equal(info.subagentType, "explore");
  const outcomes = store.entries("a1", info.sessionId).flatMap((entry) => (entry.kind === "tool-call" ? [`${entry.name}:${entry.status}:${entry.detail?.error ?? ""}`] : []));
  assert.deepEqual(outcomes, [
    "ask_user:failed:A subagent can't ask the user anything: say what you'd need to know in your final reply.",
    "save_memory:failed:A subagent can't change the agent's memory.",
    "run_shell:failed:An explore subagent is read-only: it can't use run_shell. Report what would need changing in your final reply.",
    "task:failed:A subagent can't start subagents of its own.",
    "read_file:done:",
  ]);
  assert.deepEqual(localCalls.map((call) => call.tool), ["read_file"], "only the read ran");
  assert.deepEqual(store.listMemories("a1"), []);
  assert.equal(store.entries("a1").find((entry): entry is ToolCallEntry => entry.kind === "tool-call" && entry.name === "task")?.detail?.output, "Looked around.");
});

test("a background subagent is one of the agent's Async tasks; its end wakes the parent, and the user's Stop tells it without waking it", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { store, tasks, model, send, idle, subagents, calls, told } = await setup(async (request) => {
    if (isChild(request)) {
      if (request.lastUser.includes("Wait forever")) return { hang: true };
      await gate;
      return { text: "Background report." };
    }
    if (request.lastUser.includes("[Subagent")) return { text: "Got the report." };
    if (request.afterTools) return { text: "Started it." };
    if (request.lastUser.includes("second")) return { toolCalls: [task({ description: "Second job", prompt: "Wait forever.", background: true })] };
    return { toolCalls: [task({ description: "Long job", prompt: "Do the long job.", background: true })] };
  });
  send("a1", "run it in the background");
  await idle("a1", "the parent's turn, which doesn't wait");
  const [call] = calls("task");
  assert.equal(call.summary, "Started a subagent in the background: Long job");
  assert.match(call.detail!.output, /^Started subagent “Long job” \(subagent-[0-9a-f-]+\) in the background\. /);
  const [info] = subagents();
  assert.equal(info.status, "running");
  assert.equal(info.background, true);

  // While it runs: an Async task of the agent's, counted on its row, with its progress as output.
  const [running] = tasks.info("a1");
  assert.deepEqual(
    { ...running, startedAtMs: 0 },
    { id: `subagent:${info.subagentId}`, kind: "subagent", label: "Long job", labelKind: "task", startedAtMs: 0, status: "running", subagentType: "general", detailParams: { subagentType: "general" }, command: "Do the long job.", subagentId: info.subagentId },
  );
  assert.equal(store.getAgent("a1")!.asyncTaskCount, 1);
  assert.equal(store.getAgent("a1")!.asyncSubagentCount, 1);
  assert.equal(backgroundText(store.getAgent("a1")!), "1 subagent running");
  assert.equal((await tasks.readOutput("a1", running.id, 4_000)).status, "running");

  // It ends: the parent's session is told in a hidden message, and a run answers it.
  release();
  await until(() => told().some((text) => text.startsWith("[Subagent")), 10_000, "the parent to be told");
  await until(() => model.requests.some((request) => !isChild(request) && request.lastUser.includes("[Subagent")), 10_000, "the parent to wake");
  await idle("a1", "the parent's answer");
  assert.match(told()[0], /^\[Subagent “Long job” \(general\) finished after [\d.]+s\]\nBackground report\.$/);
  assert.deepEqual(tasks.info("a1"), []);
  assert.equal(store.getAgent("a1")!.asyncTaskCount, 0);
  assert.equal(store.getAgent("a1")!.asyncSubagentCount, undefined);
  const [ended] = tasks.ended("a1");
  assert.equal(ended.kind, "subagent");
  assert.equal(ended.status, "succeeded");
  assert.equal(ended.tail, "Background report.");
  assert.equal((await tasks.readOutput("a1", ended.id, 4_000)).text, "Background report.");

  // Stopped from the panel: told, not woken.
  send("a1", "start a second one");
  await until(() => tasks.info("a1").length === 1 && model.requests.some((request) => isChild(request) && request.lastUser.includes("Wait forever")), 10_000, "the second one");
  await idle("a1", "the parent's turn");
  const asked = model.requests.length;
  await tasks.cancel("a1", tasks.info("a1")[0].id);
  await until(() => told().length === 2, 10_000, "the stop to be told");
  assert.match(told()[1], /^\[Subagent “Second job” \(general\) was stopped by the user after [\d.]+s\]$/);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(model.requests.length, asked, "the parent isn't woken");
  assert.equal(subagents()[1].status, "aborted");
  assert.deepEqual(
    tasks.ended("a1").map((task) => `${task.label}:${task.status}:${task.stoppedBy ?? ""}`),
    ["Second job:stopped:user", "Long job:succeeded:"],
  );
});

test("limits: 3 subagents running per agent and 6 in the box", async () => {
  const { store, harness, send, idle, calls } = await setup(
    (request) => {
      if (isChild(request)) return { hang: true };
      if (request.afterTools || request.lastUser.includes("[Subagent")) return { text: "ok" };
      return { toolCalls: [1, 2, 3, 4].map((n) => task({ description: `Job ${n}`, prompt: `Job ${n}.`, background: true })) };
    },
    { agents: [["a1", "Tester"], ["a2", "Helper"], ["a3", "Third"]] },
  );
  send("a1", "four at once");
  await idle("a1", "a1's turn");
  assert.deepEqual(
    calls("task", "a1").map((call) => call.status),
    ["done", "done", "done", "failed"],
  );
  assert.match(calls("task", "a1")[3].detail!.error!, /^You already have 3 subagents running, the most at once\./);
  send("a2", "four at once");
  await idle("a2", "a2's turn");
  assert.deepEqual(
    calls("task", "a2").map((call) => call.status),
    ["done", "done", "done", "failed"],
  );
  send("a3", "four at once");
  await idle("a3", "a3's turn");
  assert.match(calls("task", "a3")[0].detail!.error!, /^6 subagents are running in the app, the most at once\./);
  assert.equal(calls("task", "a3").filter((call) => call.status === "done").length, 0);
  assert.equal(store.getAgent("a1")!.asyncTaskCount, 3);
  // Once some have ended, there's room again.
  for (const id of ["a1", "a2", "a3"]) harness.interrupt(id);
  await until(() => ["a1", "a2"].every((id) => harness.subagents.list(id).every((info) => info.status !== "running")), 10_000, "the children to stop");
  await until(() => ["a1", "a2"].every((id) => !harness.isRunning(id)), 10_000, "their parents' answers");
  assert.equal(store.getAgent("a1")!.asyncTaskCount, 0);
  send("a3", "four at once");
  await idle("a3", "a3's second turn");
  assert.deepEqual(
    calls("task", "a3").slice(4).map((call) => call.status),
    ["done", "done", "done", "failed"],
  );
  harness.interrupt("a3");
});

test("a subagent stops at 25 steps, and at its token budget; its parent's call says why", async () => {
  const { store, model, send, idle, subagents, calls } = await setup(
    (request) => {
      if (isChild(request)) return { toolCalls: [{ id: `c_${request.messages.length}`, name: "todo_write", args: { todos: [{ id: "1", content: "Again", status: "in_progress" }] } }], usage: request.lastUser.includes("budget") || request.messages.some((message) => JSON.stringify(message).includes("budget")) ? { input: 400, output: 200 } : undefined };
      if (request.afterTools) return { text: "ok" };
      return { toolCalls: [task({ description: request.lastUser.includes("budget") ? "Spend tokens" : "Loop", prompt: request.lastUser.includes("budget") ? "Loop on a budget." : "Loop forever." })] };
    },
    { limits: { tokens: 1_000 } },
  );
  send("a1", "loop");
  await idle("a1", "the looping child");
  assert.equal(model.requests.filter((request) => isChild(request) && JSON.stringify(request.messages).includes("Loop forever.")).length, 25);
  assert.equal(calls("task")[0].status, "failed");
  assert.match(calls("task")[0].detail!.error!, /^The subagent didn't finish: It reached its limit of 25 steps\./);
  const [looped] = subagents();
  assert.equal(looped.status, "error");
  assert.ok(store.entries("a1", looped.sessionId).some((entry) => entry.kind === "notice" && entry.text === "Stopped after 25 steps, a subagent's limit."));

  send("a1", "on a budget");
  await idle("a1", "the child on a budget");
  // 600 tokens a step: the third step would go past 1,000.
  assert.equal(model.requests.filter((request) => isChild(request) && JSON.stringify(request.messages).includes("Loop on a budget.")).length, 2);
  assert.match(calls("task")[1].detail!.error!, /^The subagent didn't finish: It reached its limit of 1,000 tokens\./);
});

test("a subagent's approval card shows in its parent's chat, named after it, and is answered on its own entry; a background one fails it unless the agent lets it ask", async () => {
  const { store, harness, events, send, idle, subagents, calls, told } = await setup((request) => {
    if (isChild(request)) return request.afterTools ? { text: "Built." } : { toolCalls: [{ id: `c_${randomUUID().slice(0, 6)}`, name: "run_shell", args: { command: "make build" } }] };
    if (request.lastUser.includes("[Subagent")) return { text: "Noted." };
    if (request.afterTools) return { text: "Done." };
    if (request.lastUser.includes("background")) return { toolCalls: [task({ description: "Build quietly", prompt: "Run make build.", background: true })] };
    return { toolCalls: [task({ description: "Build it", prompt: "Run make build." })] };
  });
  const copies = () => store.entries("a1").filter((entry): entry is SendMessageEntry => entry.kind === "send-message" && entry.forwarded != null);
  const status = (entry: SendMessageEntry) => (entry.message.type === "local-tool-permission" ? entry.message.ask.status : "");

  send("a1", "build it");
  await until(() => copies().length === 1, 10_000, "the card's copy in the chat");
  const [child] = subagents();
  const copy = copies()[0];
  const [call] = calls("task");
  assert.deepEqual(copy.forwarded, { agentId: "a1", sessionId: child.sessionId, entryId: copy.forwarded!.entryId });
  assert.equal(store.entry("a1", copy.forwarded!.entryId, child.sessionId)?.kind, "send-message", "the card itself is in the child's session");
  assert.deepEqual([copy.turn, copy.step], [call.turn, call.step], "beside the call that waits on it");
  assert.ok(copy.message.type === "local-tool-permission");
  if (copy.message.type === "local-tool-permission") {
    assert.deepEqual(copy.message.ask.subagent, { id: child.subagentId, parentAgentId: "a1", title: "Build it", type: "general" });
    assert.equal(copy.message.ask.title, "Run a command");
  }
  // The chat waits for the user meanwhile, and notifies as the agent's.
  assert.equal(store.getAgent("a1")!.awaitingUserResponse?.reason, "approval");
  assert.equal(store.getAgent("a1")!.awaitingUserResponse?.reasonCopy, "Build it: Run a command");
  assert.ok(events.some((event) => event.channel === "activity" && event.payload.agentId === "a1" && event.payload.kind === "needs-approval" && event.payload.preview === "Build it: Run a command"));
  assert.throws(() => harness.resolvePermission("a1", copy.id, copy.requestId!, "allow-once"), /no longer pending/, "it's answered on the child's entry");
  harness.resolvePermission("a1", copy.forwarded!.entryId, copy.requestId!, "allow-once", child.sessionId);
  await idle("a1", "the parent's turn");
  assert.equal(status(copies()[0]), "allowed", "the copy follows the card");
  assert.equal(store.getAgent("a1")!.awaitingUserResponse, null);
  assert.equal(calls("task")[0].detail?.output, "Built.");

  // In the background, it fails without a card.
  send("a1", "build it in the background");
  await until(() => subagents().length === 2 && subagents()[1].status === "done", 10_000, "the background build");
  assert.equal(copies().length, 1, "no card");
  const [quiet] = calls("run_shell", "a1", subagents()[1].sessionId);
  assert.equal(quiet.status, "failed");
  assert.match(quiet.detail!.error!, /^Not run: this needs the user's approval, which a background subagent can't ask for\./);
  await until(() => told().length === 1, 10_000, "the parent to hear");
  await idle("a1", "the parent's answer");

  // Unless the agent lets it ask: then its card shows in the chat as a foreground one's does.
  harness.patchAgent("a1", { backgroundSubagentApprovals: true });
  send("a1", "build it in the background again");
  await until(() => copies().length === 2, 10_000, "the background card's copy");
  const allowed = copies()[1];
  if (allowed.message.type === "local-tool-permission") assert.equal(allowed.message.ask.subagent?.title, "Build quietly");
  harness.resolvePermission("a1", allowed.forwarded!.entryId, allowed.requestId!, "allow-once", allowed.forwarded!.sessionId);
  await until(() => told().length === 2, 10_000, "the parent to hear");
  assert.match(told()[1], /^\[Subagent “Build quietly” \(general\) finished after [\d.]+s\]\nBuilt\.$/);
  assert.equal(status(copies()[1]), "allowed");
});

test("deleting a subagent's parent session deletes it, stops it and drops what it would say: a thread, a group chat, the agent", async () => {
  const { store, harness, rooms, threads, tasks, events, model, send, idle, subagents, told } = await setup((request) => {
    if (isChild(request)) return { hang: true };
    if (request.afterTools) return { text: "Started." };
    if (request.lastUser.includes("helper")) return { toolCalls: [task({ description: "Helper", prompt: "Help out.", background: true })] };
    return { text: `${who(request)} here.` };
  });
  // A thread's.
  send("a1", "hello");
  await idle("a1", "the first reply");
  const root = store.entries("a1").find((entry) => entry.kind === "message" && entry.role === "assistant")!;
  const thread = threads.create("a1", root.id);
  threads.prompted("a1", thread.sessionId);
  send("a1", "start a background helper", thread.sessionId);
  await until(() => subagents().length === 1 && tasks.info("a1").length === 1, 10_000, "the thread's helper");
  await idle("a1", "the thread's turn", thread.sessionId);
  const [helper] = subagents();
  assert.equal(helper.parentSessionId, thread.sessionId);
  assert.equal(helper.sessionId, `task:${helper.subagentId}:${thread.sessionId}`);
  assert.deepEqual(threads.list("a1")[0].subagentIds, [helper.subagentId]);
  assert.ok(events.some((event) => event.channel === "agent-threads" && event.payload.tasks[0]?.subagentIds?.[0] === helper.subagentId), "the thread's subagents are told");
  threads.delete("a1", thread.id);
  assert.deepEqual(subagents(), []);
  assert.deepEqual(store.sessionIds("a1"), []);
  assert.deepEqual(tasks.info("a1"), []);
  await until(() => !harness.isRunning("a1"), 10_000, "the helper to stop");

  // A group chat's.
  const room = rooms.makeGroupChat({ name: "Team", memberAgentIds: ["a1", "a2"] });
  rooms.post(room.id, { prompt: "@Tester start a background helper", clientNonce: null });
  await until(() => subagents().length === 1, 10_000, "the member's helper");
  assert.equal(subagents()[0].parentSessionId, `group:${room.id}`);
  await until(() => !rooms.isRunning(room.id), 10_000, "the round");
  rooms.deleteRoom(room.id);
  assert.deepEqual(subagents(), []);
  assert.deepEqual(store.sessionIds("a1"), []);
  await until(() => !harness.isRunning("a1"), 10_000, "the helper to stop");
  // Neither one told a1's chat, where a note for a session that's gone would have gone.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(told("a1"), []);
  assert.ok(!store.entries("a1").some((entry) => entry.kind === "message" && entry.content.includes("[Subagent")));
  assert.equal(model.requests.filter((request) => !isChild(request) && who(request) === "Tester" && request.lastUser.includes("[Subagent")).length, 0, "and a1 wasn't woken");

  // The agent's, as host.ts deletes one.
  send("a1", "start a background helper");
  await until(() => subagents().length === 1 && model.requests.filter(isChild).length === 3, 10_000, "the chat's helper");
  await idle("a1", "the chat's turn", MAIN_SESSION);
  const last = subagents()[0];
  harness.interrupt("a1");
  tasks.forgetAgent("a1");
  store.deleteAgent("a1");
  threads.agentDeleted("a1");
  harness.subagents.agentDeleted("a1");
  assert.deepEqual(harness.subagents.list("a1"), []);
  assert.equal(harness.subagents.find(last.subagentId), null);
  assert.ok(events.some((event) => event.channel === "subagents" && event.payload.parentAgentId === "a1" && event.payload.subagents.length === 0));
  await until(() => !harness.isRunning("a1"), 10_000, "the helper to stop");

  // The deleted agent's helper woke no one either.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(model.requests.filter((request) => !isChild(request) && request.lastUser.includes("[Subagent")).length, 0);
});

test("Start fresh deletes the conversation's subagents; interrupting the parent stops its foreground subagent, not its background one", async () => {
  const { store, harness, send, idle, subagents, calls, told } = await setup((request) => {
    if (isChild(request)) return { hang: true };
    if (request.afterTools) return { text: "ok" };
    if (request.lastUser.includes("background")) return { toolCalls: [task({ description: "In the background", prompt: "Wait.", background: true })] };
    return { toolCalls: [task({ description: "In the foreground", prompt: "Wait." })] };
  });
  send("a1", "one in the background");
  await until(() => subagents().length === 1, 10_000, "the background one");
  await idle("a1", "the parent's turn", MAIN_SESSION);
  send("a1", "one in the foreground");
  await until(() => subagents().length === 2 && harness.isRunning("a1", subagents()[1].sessionId), 10_000, "the foreground one");
  const [background, foreground] = subagents();
  assert.deepEqual(store.getAgent("a1")!.runningSessionIds, ["", background.sessionId, foreground.sessionId].sort());

  harness.interrupt("a1", MAIN_SESSION);
  await until(() => subagents()[1].status === "aborted", 10_000, "the foreground one to stop");
  assert.equal(calls("task")[1].detail?.error, "Interrupted.");
  assert.equal(store.sessionState("a1", foreground.sessionId).subagent?.detail, "It stopped with the run that started it.");
  assert.equal(subagents()[0].status, "running", "the background one goes on");
  assert.equal(harness.isRunning("a1", background.sessionId), true);

  harness.startFresh("a1");
  assert.deepEqual(subagents(), []);
  assert.deepEqual(store.sessionIds("a1"), []);
  await until(() => !harness.isRunning("a1"), 10_000, "the background one to stop");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(told(), [], "the fresh conversation hears nothing of them");
});

test("after a restart, a subagent that was running is aborted, and a background one tells its parent; nothing waits on them", async () => {
  const { dir, send, idle, subagents, harness } = await setup((request) => {
    if (isChild(request)) return { hang: true };
    if (request.afterTools) return { text: "ok" };
    if (request.lastUser.includes("background")) return { toolCalls: [task({ description: "Long job", prompt: "Wait.", background: true })] };
    return { toolCalls: [task({ description: "Waited on", prompt: "Wait." })] };
  });
  send("a1", "start a background one");
  await until(() => subagents().length === 1, 10_000, "the background one");
  await idle("a1", "the parent's turn", MAIN_SESSION);
  send("a1", "and one it waits on");
  await until(() => subagents().length === 2 && harness.isRunning("a1", subagents()[1].sessionId), 10_000, "the foreground one");

  // The box stops here: its folder as it was, opened by a box that starts again.
  const copy = mkdtempSync(join(tmpdir(), "wisp-subagents-restart-"));
  cpSync(dir, copy, { recursive: true });
  const restarted = await setup(
    (request) => (request.lastUser.includes("[Subagent") ? { text: "I'll start it again." } : { text: "ok" }),
    { dir: copy },
  );
  const [background, foreground] = restarted.subagents();
  assert.deepEqual([background.status, foreground.status], ["aborted", "aborted"]);
  assert.equal(restarted.store.sessionState("a1", background.sessionId).subagent?.detail, "The app restarted while it was running.");
  assert.equal(restarted.calls("task")[1].status, "failed");
  assert.equal(restarted.calls("task")[1].detail?.error, "Interrupted (the app restarted).");
  // The background one's parent was told (by start(), as the box began serving) and answers; the foreground one's call already failed.
  await until(() => restarted.told().length === 1, 10_000, "the parent to hear");
  assert.match(restarted.told()[0], /^\[Subagent “Long job” \(general\) was aborted: The app restarted while it was running\.\]$/);
  await until(() => restarted.model.requests.some((request) => request.lastUser.includes("[Subagent")), 10_000, "the parent to wake");
  await restarted.idle("a1", "the parent's answer");
  assert.equal(restarted.harness.isRunning("a1"), false);
  assert.deepEqual(restarted.tasks.info("a1"), []);
  assert.equal(restarted.tasks.ended("a1")[0].status, "lost");
});

test("Claude Code: a subagent of its own (a Task call) gets a conversation of its own, with its outline, and ends with the Task's result", async () => {
  const engine = {
    runTurn: async (engineHost: EngineHost) => {
      const writer = engineHost.openSubagent!("toolu_task", { description: "Find the config", prompt: "Look for the config file.", subagent_type: "Explore" });
      assert.ok(writer != null);
      const reply = writer.beginReply(writer.newStep());
      reply.content = "Found it in config/app.json.";
      reply.isStreaming = false;
      writer.commit(reply);
      const read = writer.createToolEntry(writer.newStep(), "Read", "Read config/app.json", "toolu_read", { file_path: "config/app.json" });
      writer.finishToolEntry(read, "done", "{}", null);
      writer.end("done", "The config is config/app.json.");
      return { sessionId: "cc-1", failed: null, text: "Done." };
    },
  } as unknown as ClaudeCodeEngine;
  const { store, events, send, idle, subagents } = await setup(() => ({ text: "unused" }), {
    claudeCode: engine,
    models: { defaultModel: { provider: "claude-code", model: "default" }, reasoningEffort: "default", temperature: null, xai: null, openai: null, anthropic: null, custom: null, claudeCode: { executable: "claude" } },
  });
  send("a1", "find the config");
  await idle("a1", "the Claude Code turn");
  const [info] = subagents();
  assert.deepEqual(
    { ...info, startedAtMs: 0, endedAtMs: 0 },
    { subagentId: info.subagentId, subagentType: "Explore", title: "Find the config", status: "done", startedAtMs: 0, endedAtMs: 0, sessionId: `task:${info.subagentId}:main`, parentSessionId: "", background: false, engine: "claude-code" },
  );
  assert.deepEqual(
    store.entries("a1", info.sessionId).map((entry: TranscriptEntry) => (entry.kind === "message" ? `${entry.role}:${entry.content}` : entry.kind === "tool-call" ? `tool:${entry.name}:${entry.status}` : entry.kind)),
    ["user:Look for the config file.", "assistant:Found it in config/app.json.", "tool:Read:done"],
  );
  assert.equal(store.sessionState("a1", info.sessionId).subagent?.result, "The config is config/app.json.");
  assert.ok(events.some((event) => event.channel === "outline" && event.payload.agentId === info.subagentId && JSON.stringify(event.payload).includes("Found it in config/app.json.")));
  assert.ok(!store.entries("a1").some((entry) => entry.kind === "message" && entry.content.includes("Found it")), "the agent's chat doesn't get it");
});

test("the gateway: readSubagents, a subagent's outline and tool calls by its id; its session takes no messages; deleting the agent deletes it", async () => {
  const model = await startScriptedModel((request) => {
    if (isChild(request) && request.lastUser.includes("Wait here")) return { hang: true };
    if (isChild(request)) return request.afterTools ? { text: "All read." } : { toolCalls: [{ id: "c_read", name: "read_document", args: { document_id: "doc-missing" } }] };
    if (request.afterTools || request.lastUser.includes("[Subagent")) return { text: "Done." };
    if (request.lastUser.includes("background")) return { toolCalls: [task({ description: "Slow job", prompt: "Wait here.", background: true })] };
    return { toolCalls: [task({ description: "Read it", prompt: "Read the document." })] };
  });
  after(() => model.close());
  const dataDir = mkdtempSync(join(tmpdir(), "wisp-subagents-gateway-"));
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
  const { agent: created } = await api<{ agent: AgentSummary }>("addAgent", { name: "Gatekeeper", description: "" });
  const id = created.id;
  const settle = async () => {
    for (let tries = 0; tries < 300 && (await api<AgentSummary[]>("rosterAgents", {})).find((row) => row.id === id)!.isRunning; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  await api("deliverMessage", { agentId: id, prompt: "read it", clientNonce: "m1" });
  await settle();
  const [info] = await api<SubagentInfo[]>("readSubagents", { id });
  assert.equal(info.title, "Read it");
  assert.equal(info.status, "done");

  // Its conversation is named by its id.
  const outline = await api<Array<{ id: string; kind: string; text?: string }>>("readOutline", { id: info.subagentId });
  assert.deepEqual(outline.map((item) => item.kind), ["user", "tool-call", "assistant-text"]);
  assert.equal(outline[2].text, "All read.");
  const detail = await api<{ args: Record<string, unknown> }>("getToolCallDetail", { id: info.subagentId, entryId: outline[1].id });
  assert.deepEqual(detail.args, { document_id: "doc-missing" });
  assert.ok(!(await api<Array<{ text?: string }>>("readOutline", { id })).some((item) => item.text === "All read."), "not in the agent's own");
  const tail = await api<{ entries: TranscriptEntry[]; ordered: { replicaKey: string } }>("readTranscriptEnd", { id, limit: 50, sessionId: info.sessionId });
  assert.ok(tail.entries.some((entry) => entry.kind === "message" && entry.content === "All read."));
  assert.equal(tail.ordered.replicaKey, `transcript:${id}\u0000${info.sessionId}`);

  // It takes no messages, and isn't started fresh.
  assert.equal((await post("deliverMessage", { agentId: id, prompt: "hi", sessionId: info.sessionId })).status, 400);
  assert.equal((await post("resetConversation", { id, sessionId: info.sessionId })).status, 400);

  // A background one is an Async task, stopped from there.
  await api("deliverMessage", { agentId: id, prompt: "a background one", clientNonce: "m2" });
  let running: Array<{ id: string; kind: string }> = [];
  for (let tries = 0; tries < 300 && running.length === 0; tries++) {
    running = await api("readAsyncTasks", { id });
    if (running.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(running[0].kind, "subagent");
  assert.equal(running[0].id, `subagent:${(await api<SubagentInfo[]>("readSubagents", { id }))[1].subagentId}`);
  await api("cancelAsyncTask", { id, taskId: running[0].id });
  for (let tries = 0; tries < 300 && (await api<unknown[]>("readAsyncTasks", { id })).length > 0; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await api("readAsyncTasks", { id }), []);
  assert.equal((await api<Array<{ kind: string; status: string }>>("getEndedAsyncTasks", { id }))[0].status, "stopped");

  await api("removeAgents", { ids: [id] });
  assert.equal((await post("readOutline", { id: info.subagentId })).status, 404);
});

test("a group chat member's subagent asks in the room, and the room's copy of its card is answered on the subagent's own entry", async () => {
  const { store, harness, rooms, subagents } = await setup((request) => {
    if (isChild(request)) return request.afterTools ? { text: "Built." } : { toolCalls: [{ id: "c_make", name: "run_shell", args: { command: "make" } }] };
    if (request.afterTools) return { text: "It's built." };
    return request.lastUser.includes("build") ? { toolCalls: [task({ description: "Build it", prompt: "Run make." })] } : { text: "[pass]" };
  });
  const room = rooms.makeGroupChat({ name: "Team", memberAgentIds: ["a1", "a2"] });
  rooms.post(room.id, { prompt: "@Tester build it", clientNonce: null });
  const inRoom = () => store.entries(room.id).find((entry): entry is SendMessageEntry => entry.kind === "send-message" && entry.message.type === "local-tool-permission");
  await until(() => inRoom() != null, 10_000, "the card in the room");
  const [child] = subagents();
  const card = inRoom()!;
  assert.equal(child.parentSessionId, `group:${room.id}`);
  assert.equal(card.forwarded?.sessionId, child.sessionId, "answered on the subagent's entry, not on the member's copy of it");
  assert.equal(card.fromAgent?.name, "Tester");
  if (card.message.type === "local-tool-permission") assert.equal(card.message.ask.subagent?.title, "Build it");
  assert.equal(harness.isAwaiting("a1", child.parentSessionId), true, "the member's turn waits for the user, which its deadline doesn't count");
  harness.resolvePermission("a1", card.forwarded!.entryId, card.requestId!, "allow-once", card.forwarded!.sessionId);
  await until(() => !rooms.isRunning(room.id), 10_000, "the round");
  const settled = inRoom()!;
  assert.equal(settled.message.type === "local-tool-permission" ? settled.message.ask.status : "", "allowed", "the room's copy follows the card");
  assert.ok(store.entries(room.id).some((entry) => entry.kind === "message" && entry.role === "assistant" && entry.content === "It's built."));
});

test("the sidebar's line for background work names subagents apart from commands", () => {
  assert.equal(backgroundText({ asyncTaskCount: 2 }), "2 background commands running");
  assert.equal(backgroundText({ asyncTaskCount: 2, asyncSubagentCount: 2 }), "2 subagents running");
  assert.equal(backgroundText({ asyncTaskCount: 3, asyncSubagentCount: 1 }), "2 background commands and 1 subagent running");
  assert.equal(backgroundText({ asyncTaskCount: 0, runningSessionIds: ["", "task:subagent-1:main"] }), "Running a subagent");
  assert.equal(backgroundText({ asyncTaskCount: 0, runningSessionIds: ["task:t1", "task:subagent-1:task:t1"] }), "Working in a thread");
});

// ---- review fixes ------------------------------------------------------------------------------------

test("a subagent or a thread that waits for the chat's background command doesn't take it over: the chat hears how it ends", async () => {
  const { store, threads, tasks, controls, model, send, idle, subagents, told } = await setup(
    (request) => {
      if (isChild(request)) return request.afterTools ? { text: "Checked on it." } : { toolCalls: [{ id: "c_await", name: "await_command", args: { id: 7 } }] };
      if (request.afterTools || request.lastUser.includes("[Background command")) return { text: "ok" };
      if (request.lastUser.includes("dev server")) return { toolCalls: [{ id: "c_dev", name: "run_shell", args: { command: "npm run dev", background: true } }] };
      if (request.lastUser.includes("check")) return { toolCalls: [task({ description: "Check the server", prompt: "Wait for background command 7.", subagent_type: "explore" })] };
      if (request.lastUser.includes("thread")) return { toolCalls: [{ id: "c_thread_await", name: "await_command", args: { id: 7 } }] };
      return { text: "Hi." };
    },
    { localTools: [SHELL, AWAIT, STOP], callLocalTool: daemon7 },
  );
  send("a1", "start the dev server");
  await idle("a1", "the start");
  assert.equal(tasks.record("local:7")?.sessionId, undefined, "the chat's");

  // An explore child waits for it (await_command is read-only), and ends.
  send("a1", "check on it");
  await idle("a1", "the check");
  assert.equal(subagents()[0].status, "done");
  // A thread waits for it too.
  const root = store.entries("a1").find((entry) => entry.kind === "message" && entry.role === "assistant")!;
  const thread = threads.create("a1", root.id);
  threads.prompted("a1", thread.sessionId);
  send("a1", "wait for it in the thread", thread.sessionId);
  await idle("a1", "the thread's wait", thread.sessionId);

  const record = tasks.record("local:7")!;
  assert.equal(record.sessionId, undefined, "still the chat's: only the call that started it claims it");
  assert.equal(record.notified, false);
  assert.equal(record.status, "running");
  assert.ok(!controls.some((control) => control.action === "stop"), "the child's end didn't stop it");

  // It ends: the chat is told, and answers.
  tasks.noteShell("local", shell7("succeeded", 0), "test-pc");
  await until(() => told().some((text) => text.startsWith("[Background command 7 finished")), 10_000, "the chat to be told");
  await until(() => model.requests.some((request) => !isChild(request) && request.lastUser.includes("[Background command 7 finished")), 10_000, "the chat to wake");
  assert.ok(!store.entries("a1", thread.sessionId).some((entry) => entry.kind === "message" && entry.suppressed != null), "not the thread");
  await idle("a1", "the chat's answer");
});

test("a subagent that stops the chat's background command leaves the chat to be told, without waking it", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { harness, tasks, model, send, idle, subagents, told } = await setup(
    async (request) => {
      if (isChild(request)) {
        if (!request.afterTools) return { toolCalls: [{ id: "c_stop", name: "stop_command", args: { id: 7 } }] };
        await gate;
        return { text: "Stopped it." };
      }
      if (request.afterTools || request.lastUser.includes("[Subagent")) return { text: "ok" };
      if (request.lastUser.includes("dev server")) return { toolCalls: [{ id: "c_dev", name: "run_shell", args: { command: "npm run dev", background: true } }] };
      return { toolCalls: [task({ description: "Stop the server", prompt: "Stop background command 7.", background: true })] };
    },
    { localTools: [SHELL, AWAIT, STOP], callLocalTool: daemon7 },
  );
  send("a1", "start the dev server");
  await idle("a1", "the start");
  send("a1", "now stop it");
  await idle("a1", "the parent's turn");
  await until(() => told().length === 1, 10_000, "the chat to be told of the stop");
  const record = tasks.record("local:7")!;
  assert.equal(record.status, "stopped");
  assert.equal(record.sessionId, undefined, "still the chat's");
  assert.match(told()[0], /^\[Background command 7 was stopped after [\d.]+s\]/);
  // Told, not woken: no run starts for it while the subagent still works.
  const asked = model.requests.length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(harness.isRunning("a1", MAIN_SESSION), false);
  assert.equal(model.requests.length, asked);
  release();
  await until(() => subagents()[0].status === "done" && !harness.isRunning("a1"), 10_000, "the subagent and the parent's answer");
});

test("a subagent's prompt that starts with /<command> is its task, never a skill run as the user's", async () => {
  const long = "y".repeat(3_000);
  const { store, model, send, idle, subagents } = await setup((request) => {
    if (isChild(request)) return { text: "done" };
    if (request.afterTools) return { text: "ok" };
    return { toolCalls: [task({ description: "Deploy", prompt: `/deploy-prod now ${long}` })] };
  });
  store.putSkill(buildSkill("a1", { name: "deploy-prod", description: "Deploys production.", body: "SECRET-SKILL-BODY: push to prod", trigger: null }, []), "disable-model-invocation: true");
  send("a1", "go");
  await idle("a1", "the turn");
  const child = model.requests.find(isChild)!;
  assert.match(child.lastUser, /\/deploy-prod now y+$/);
  assert.doesNotMatch(JSON.stringify(child.messages), /SECRET-SKILL-BODY|ran the skill/);
  const [info] = subagents();
  const first = store.entries("a1", info.sessionId).find((entry): entry is MessageEntry => entry.kind === "message" && entry.role === "user")!;
  assert.equal(first.skill, undefined);
  assert.ok(first.content.endsWith(long), "the conversation keeps the whole prompt");
  assert.equal(store.sessionState("a1", info.sessionId).subagent?.prompt.length, 2_000, "the record keeps a clip of it");
});

test("a note for a subagent that has ended goes nowhere", async () => {
  const { store, harness, model, send, idle, subagents, told } = await setup((request) => (isChild(request) ? { text: "Done." } : request.afterTools ? { text: "ok" } : { toolCalls: [task({ description: "Quick", prompt: "Be quick." })] }));
  send("a1", "go");
  await idle("a1", "the turn");
  const [child] = subagents();
  const before = store.entries("a1", child.sessionId).length;
  const asked = model.requests.length;
  harness.notifyQuietly("a1", "[Background command 9 finished: exit code 0 after 2s]", true, child.sessionId);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(store.entries("a1", child.sessionId).length, before, "not in the ended child");
  assert.deepEqual(told(), [], "nor in its parent's chat");
  assert.equal(model.requests.length, asked, "and nobody runs");
});

test("after a restart, the background commands a subagent left are stopped and tell no one", async () => {
  const { dir, send, idle, subagents, tasks } = await setup(
    (request) => {
      if (isChild(request)) return request.afterTools ? { hang: true } : { toolCalls: [{ id: "c_dev", name: "run_shell", args: { command: "npm run dev", background: true } }] };
      if (request.afterTools) return { text: "ok" };
      return { toolCalls: [task({ description: "Serve it", prompt: "Start the dev server.", background: true })] };
    },
    { localTools: [SHELL, AWAIT, STOP], callLocalTool: daemon7 },
  );
  send("a1", "serve it in the background");
  await until(() => tasks.record("local:7") != null, 10_000, "the child's command");
  await idle("a1", "the parent's turn");
  assert.equal(tasks.record("local:7")?.sessionId, subagents()[0].sessionId, "the child started it");
  const copy = mkdtempSync(join(tmpdir(), "wisp-subagents-restart-"));
  cpSync(dir, copy, { recursive: true });
  const restarted = await setup((request) => ({ text: request.lastUser.includes("[Subagent") ? "noted" : "ok" }), { dir: copy, localTools: [SHELL, AWAIT, STOP] });
  const [child] = restarted.subagents();
  assert.equal(child.status, "aborted");
  const record = restarted.tasks.record("local:7")!;
  assert.equal(record.notified, true, "nobody will be told how it ends");
  assert.ok(restarted.controls.some((control) => control.shellId === 7 && control.action === "stop"), "a stop was sent for it");
  await until(() => restarted.told().length === 1, 10_000, "the parent told of the child");
  // It ends later after all: no note in the child or its parent.
  restarted.tasks.noteShell("local", shell7("succeeded", 0), "test-pc");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(!restarted.store.entries("a1", child.sessionId).some((entry) => entry.kind === "message" && entry.suppressed != null));
  assert.equal(restarted.told().length, 1);
  assert.match(restarted.told()[0], /^\[Subagent “Serve it” \(general\) was aborted/);
});

test("an explore subagent on the cloud computer gets only its tools that read or wait, as on the PC", async () => {
  const { harness, model, send, idle } = await setup(
    (request) => {
      if (isChild(request)) return { text: "Looked." };
      if (request.afterTools) return { text: "ok" };
      const explore = request.lastUser.includes("explore");
      return { toolCalls: [task({ description: explore ? "Look" : "Work", prompt: "Look around.", subagent_type: explore ? "explore" : "general" })] };
    },
    { cloudConfig: { apiKey: "test", kind: "desktop", idleMinutes: 10, askBeforeCommands: false } },
  );
  harness.patchAgent("a1", { computer: "cloud" });
  send("a1", "explore the cloud computer");
  await idle("a1", "the explore turn");
  const explore = model.requests.find(isChild)!;
  assert.deepEqual(tools(explore), ["await_command", "list_automations", "list_directory", "load_skill", "read_canvas", "read_document", "read_file", "search_files", "take_screenshot", "web_fetch"], "no stop_command, mouse moves or scrolls");
  send("a1", "work on the cloud computer");
  await idle("a1", "the general turn");
  const general = model.requests.filter(isChild)[1];
  for (const name of ["stop_command", "computer_move", "computer_scroll", "run_shell"]) assert.ok(tools(general).includes(name), `a general one keeps ${name}`);
});

test("a subagent's wait and its parent's own don't clear each other: the parent's own shows first, then the subagent's", async () => {
  const { store, harness, send, idle, subagents } = await setup((request) => {
    if (isChild(request)) return request.afterTools ? { text: "Built." } : { delayMs: 200, toolCalls: [{ id: `c_${randomUUID().slice(0, 6)}`, name: "run_shell", args: { command: "make build" } }] };
    if (request.lastUser.includes("[Subagent")) return { text: "Noted." };
    if (request.afterTools) return { text: "Done." };
    if (request.lastUser.includes("ask me")) return { toolCalls: [task({ description: "Build quietly", prompt: "Run make build.", background: true }), { id: "c_ask", name: "ask_user", args: { question: "Which branch?" } }] };
    if (request.lastUser.includes("background")) return { toolCalls: [task({ description: "Build quietly", prompt: "Run make build.", background: true })] };
    return { toolCalls: [{ id: `c_own_${randomUUID().slice(0, 6)}`, name: "run_shell", args: { command: "ls" } }] };
  });
  harness.patchAgent("a1", { backgroundSubagentApprovals: true });
  const pending = (forwarded: boolean) =>
    store.entries("a1").filter((entry): entry is SendMessageEntry => entry.kind === "send-message" && (entry.forwarded != null) === forwarded && entry.message.type === "local-tool-permission" && entry.message.ask.status === "pending");
  const waiting = () => store.getAgent("a1")!.awaitingUserResponse?.reasonCopy ?? null;

  // A subagent waits first, then the parent's own approval: the parent's shows, and stays when the subagent's is answered.
  send("a1", "build in the background");
  await until(() => pending(true).length === 1, 10_000, "the subagent's card");
  await idle("a1", "the parent's turn");
  assert.equal(waiting(), "Build quietly: Run a command");
  assert.equal(harness.isAwaiting("a1"), false, "a background subagent's card doesn't hold the chat's run");
  send("a1", "run your own command");
  await until(() => pending(false).length === 1, 10_000, "the parent's own card");
  assert.equal(waiting(), "Run a command");
  const child = pending(true)[0];
  harness.resolvePermission("a1", child.forwarded!.entryId, child.requestId!, "allow-once", child.forwarded!.sessionId);
  await until(() => subagents()[0].status === "done", 10_000, "the subagent");
  assert.equal(waiting(), "Run a command", "the parent's own still waits");
  const own = pending(false)[0];
  harness.resolvePermission("a1", own.id, own.requestId!, "allow-once");
  await idle("a1", "the parent's command");
  await until(() => !harness.isRunning("a1"), 10_000, "the parent's answer to its subagent");
  assert.equal(store.getAgent("a1")!.awaitingUserResponse, null);

  // The parent's own question first, then a subagent asks: the question shows until it's answered, then the subagent's.
  send("a1", "ask me while it builds");
  await until(() => pending(true).length === 1, 10_000, "the second subagent's card");
  await until(() => store.entries("a1").some((entry) => entry.kind === "send-message" && entry.message.type === "widget" && entry.respondedValue == null), 10_000, "the question");
  assert.equal(waiting(), "Which branch?");
  const question = store.entries("a1").find((entry) => entry.kind === "send-message" && entry.message.type === "widget" && entry.respondedValue == null)!;
  harness.answerCard("a1", question.id, "main");
  await until(() => waiting() === "Build quietly: Run a command", 10_000, "the subagent's wait to show");
  const second = pending(true)[0];
  harness.resolvePermission("a1", second.forwarded!.entryId, second.requestId!, "allow-once", second.forwarded!.sessionId);
  await until(() => subagents()[1].status === "done" && !harness.isRunning("a1"), 10_000, "both to finish");
  assert.equal(store.getAgent("a1")!.awaitingUserResponse, null);
});

test("a subagent's end is told even when cleaning up after it fails, and a run that fails or never settles still frees its slot", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { harness, tasks, send, idle, subagents, calls, told } = await setup(
    async (request) => {
      if (isChild(request)) {
        await gate;
        return { text: "Report." };
      }
      if (request.afterTools || request.lastUser.includes("[Subagent")) return { text: "ok" };
      const foreground = request.lastUser.includes("foreground");
      return { toolCalls: [task({ description: foreground ? "Fails" : "Job", prompt: "Do it.", background: !foreground })] };
    },
    { limits: { perAgent: 1 } },
  );
  // Stopping its background commands throws: its parent still hears how it ended.
  send("a1", "run one");
  await until(() => subagents().length === 1, 10_000, "the child");
  await idle("a1", "the parent's turn");
  const forget = tasks.forgetSession.bind(tasks);
  tasks.forgetSession = () => {
    throw new Error("boom");
  };
  release();
  await until(() => told().length === 1, 10_000, "the parent to be told");
  tasks.forgetSession = forget;
  assert.match(told()[0], /^\[Subagent “Job” \(general\) finished/);
  await until(() => !harness.isRunning("a1"), 10_000, "the parent's answer");

  // A run that fails to settle: the child fails, and its slot (one per agent here) is free again.
  const runTurn = harness.runTurn.bind(harness);
  harness.runTurn = () => Promise.reject(new Error("the model went away"));
  send("a1", "one in the foreground");
  await idle("a1", "the failing child");
  assert.match(calls("task")[1].detail!.error!, /^The subagent didn't finish: the model went away/);
  // One that never settles: Stop closes it out as stopped, and its slot is free.
  harness.runTurn = () => new Promise<TurnOutcome>(() => undefined);
  send("a1", "run another");
  await until(() => subagents().length === 3 && tasks.info("a1").length === 1, 10_000, "the stuck child");
  await idle("a1", "the parent's turn");
  await tasks.cancel("a1", tasks.info("a1")[0].id);
  await until(() => subagents()[2].status === "aborted", 10_000, "the stop");
  await until(() => told().length === 2, 10_000, "the stop told");
  assert.match(told()[1], /was stopped by the user/);
  harness.runTurn = runTurn;
  send("a1", "and one more");
  await until(() => subagents().length === 4, 10_000, "a slot again");
  await idle("a1", "the last turn");
  assert.equal(calls("task").at(-1)!.status, "done", "started, not refused");
});

test("a stop that comes once a subagent's run is over loses to how it ended: a finished child is done, its result kept", async () => {
  const { harness, tasks, send, idle, subagents, calls, told, model } = await setup((request) => {
    if (request.lastUser.includes("[Subagent")) return { text: "noted" };
    if (request.afterTools) return { text: "ok" };
    return { toolCalls: [task({ description: "Race", prompt: "Race.", background: request.lastUser.includes("background") })] };
  });
  // The user's Stop arrives after the run ended, before its end was taken in.
  let settle: (outcome: { outcome: "success"; texts: string[] }) => void = () => undefined;
  harness.runTurn = () => new Promise<TurnOutcome>((resolve) => (settle = resolve));
  send("a1", "in the background");
  await until(() => tasks.info("a1").length === 1, 10_000, "the child");
  await idle("a1", "the parent's turn");
  await tasks.cancel("a1", tasks.info("a1")[0].id);
  settle({ outcome: "success", texts: ["All done."] });
  await until(() => told().length === 1, 10_000, "the parent told");
  assert.equal(subagents()[0].status, "done");
  assert.match(told()[0], /finished after .*\nAll done\.$/);
  await until(() => model.requests.some((request) => request.lastUser.includes("[Subagent “Race”")), 10_000, "and woken");
  await idle("a1", "the parent's answer");

  // The Stop reaches its run as the run ends anyway, the stop changing nothing: still done, and woken (not "stopped by the user").
  send("a1", "in the background again");
  await until(() => tasks.info("a1").length === 1, 10_000, "the second child");
  await idle("a1", "the parent's turn");
  const isRunning = harness.isRunning.bind(harness);
  const interrupt = harness.interrupt.bind(harness);
  harness.isRunning = (agentId, sessionId) => (sessionId != null && subagentOf(sessionId) != null ? true : isRunning(agentId, sessionId));
  harness.interrupt = () => false;
  await tasks.cancel("a1", tasks.info("a1")[0].id);
  harness.isRunning = isRunning;
  harness.interrupt = interrupt;
  settle({ outcome: "success", texts: ["Done anyway."] });
  await until(() => told().length === 2, 10_000, "the parent told");
  assert.equal(subagents()[1].status, "done");
  assert.match(told()[1], /finished after .*\nDone anyway\.$/);
  await until(() => model.requests.some((request) => request.lastUser.includes("Done anyway.")), 10_000, "and woken");
  await idle("a1", "the parent's answer");

  // The parent's run is stopped as its foreground child finishes: the result is still the call's.
  send("a1", "in the foreground");
  await until(() => subagents().length === 3, 10_000, "the third child");
  harness.interrupt("a1", MAIN_SESSION);
  settle({ outcome: "success", texts: ["Finished in time."] });
  await idle("a1", "the stopped parent");
  assert.equal(subagents()[2].status, "done");
  assert.equal(calls("task")[2].status, "done");
  assert.equal(calls("task")[2].detail?.output, "Finished in time.");
});

test("only a foreground subagent's wait holds up its parent's run (a group chat member's deadline pauses for it alone)", async () => {
  const { store, harness, send, idle, subagents } = await setup((request) => {
    if (isChild(request)) return request.afterTools ? { text: "Built." } : { toolCalls: [{ id: `c_${randomUUID().slice(0, 6)}`, name: "run_shell", args: { command: "make" } }] };
    if (request.lastUser.includes("[Subagent")) return { text: "noted" };
    if (request.afterTools) return { text: "ok" };
    return { toolCalls: [task({ description: "Build", prompt: "Run make.", background: request.lastUser.includes("background") })] };
  });
  harness.patchAgent("a1", { backgroundSubagentApprovals: true });
  const card = () => store.entries("a1").find((entry): entry is SendMessageEntry => entry.kind === "send-message" && entry.forwarded != null && entry.message.type === "local-tool-permission" && entry.message.ask.status === "pending");
  send("a1", "in the background");
  await until(() => card() != null, 10_000, "the background card");
  await idle("a1", "the parent's turn");
  assert.equal(harness.isAwaiting("a1"), false);
  assert.ok(store.getAgent("a1")!.awaitingUserResponse != null, "the chat still says it waits for you");
  const first = card()!;
  harness.resolvePermission("a1", first.forwarded!.entryId, first.requestId!, "allow-once", first.forwarded!.sessionId);
  await until(() => subagents()[0].status === "done" && !harness.isRunning("a1"), 10_000, "the first");
  send("a1", "in the foreground");
  await until(() => card() != null, 10_000, "the foreground card");
  assert.equal(harness.isAwaiting("a1"), true);
  const second = card()!;
  harness.resolvePermission("a1", second.forwarded!.entryId, second.requestId!, "allow-once", second.forwarded!.sessionId);
  await idle("a1", "the second");
});

test("Claude Code: a background subagent of its own is recorded as one, kept out of Async tasks, and its approvals name it on the row and in the notification", async () => {
  const seen: { tasks?: number } = {};
  const box: { tasks: AsyncTasks | null } = { tasks: null };
  const engine = {
    runTurn: async (engineHost: EngineHost) => {
      const writer = engineHost.openSubagent!("toolu_bg", { description: "Watch the logs", prompt: "Tail the logs.", subagent_type: "general-purpose", run_in_background: true })!;
      seen.tasks = box.tasks?.info("a1").length;
      const tail = writer.createToolEntry(writer.newStep(), "Bash", "Ran tail -f log", "toolu_tail", { command: "tail -f log" });
      // Its tool's approval goes through the bridge, on the agent's own conversation, naming it.
      const card = engineHost.createToolEntry(1, "Bash", "Ran tail -f log", "toolu_tail", { command: "tail -f log" });
      await engineHost.requestApproval(card, { action: "run-command", target: "tail -f log", title: "Run a command", subagent: { id: writer.subagent.id, title: writer.subagent.title, type: writer.subagent.type, parentAgentId: "a1" } });
      writer.finishToolEntry(tail, "done", "…", null);
      writer.end("done", "Nothing odd in the logs.");
      return { sessionId: "cc-2", failed: null, text: "Done." };
    },
  } as unknown as ClaudeCodeEngine;
  const { store, harness, events, tasks, send, idle, subagents } = await setup(() => ({ text: "unused" }), {
    claudeCode: engine,
    models: { defaultModel: { provider: "claude-code", model: "default" }, reasoningEffort: "default", temperature: null, xai: null, openai: null, anthropic: null, custom: null, claudeCode: { executable: "claude" } },
  });
  box.tasks = tasks;
  send("a1", "watch the logs");
  const card = () => store.entries("a1").find((entry): entry is SendMessageEntry => entry.kind === "send-message" && entry.message.type === "local-tool-permission" && entry.message.ask.status === "pending");
  await until(() => card() != null, 10_000, "the approval");
  assert.equal(store.getAgent("a1")!.awaitingUserResponse?.reasonCopy, "Watch the logs: Run a command");
  assert.ok(events.some((event) => event.channel === "activity" && event.payload.kind === "needs-approval" && event.payload.preview === "Watch the logs: Run a command"));
  const pendingCard = card()!;
  harness.resolvePermission("a1", pendingCard.id, pendingCard.requestId!, "allow-once");
  await idle("a1", "the Claude Code turn");
  assert.equal(seen.tasks, 0, "not an Async task");
  const [info] = subagents();
  assert.equal(info.background, true);
  assert.equal(info.status, "done");
});
