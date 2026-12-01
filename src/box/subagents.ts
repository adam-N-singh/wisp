// Subagents. An agent's `task` tool runs a child loop: a helper with a fresh context of its own,
// in a session of its own on the session layer, `task:<subagentId>:<parent>` (the parent is the
// session whose call started it: "main" for the agent's chat, a thread's `task:<id>` or a group
// chat member's `group:<roomId>`). The gateway lists them with `readSubagents` and the
// "subagents" event, approvals name the subagent asking, and the tool takes `description`,
// `prompt` and `subagent_type`. How a child runs:
// - Its conversation starts with the prompt alone. Its system prompt is the agent's with a
//   "Subagent" section; memory, skills, apps, the workspace and the computer are the agent's.
// - It can't ask the user anything (ask_user, handing the user the browser), change memory or
//   automations, show visualizations or write documents and canvases (its report is the parent's to
//   use), or start subagents of its own. An "explore" child is read-only: only tools that change
//   nothing.
// - Foreground: the parent's call waits, and the child's final reply, cut to about 8k characters,
//   is its result. Stopping the parent's run stops the child.
// - Background: the call returns at once; the child is one of the agent's Async tasks (kind
//   "subagent", with Stop) and, when it ends, tells the parent's session in a hidden message that
//   wakes it, unless the user stopped it (told, not woken), as a background command does.
// - Limits: 3 children running per agent and 6 per box; 25 model steps and 1.5M tokens (input plus
//   output, from the adapters' usage events) each.
// - Approvals: a child's approval card is copied into the parent's chat, where it reads
//   "{title}: …" and is answered on the child's own entry (`forwarded`); meanwhile the parent shows
//   it waits for the user. A background child fails what needs approval, unless the agent's
//   `backgroundSubagentApprovals` lets it ask the same way.
// - Its conversation has an outline tab of its own (`readOutline({id: subagentId})`);
//   a thread lists its subagents (`subagentIds`).
// - Lifecycle: deleting the parent's session (a thread, a group chat, the agent) or starting it
//   fresh deletes its children: their runs stop, the background commands they left stop, and
//   nothing they would still say is told. A child's background commands also stop when it ends.
//   After a restart, a child that was running is aborted, and a background one tells its parent so.
// - Claude Code's own subagents (its Task tool) get a record and a conversation too, written from
//   the stream messages that carry their `parent_tool_use_id` (claude-code.ts). Claude Code runs
//   them: the limits and approvals above aren't theirs.
import { randomUUID } from "node:crypto";
import { formatDuration } from "../shared/background-shell";
import {
  type AgentSummary,
  type AsyncTaskInfo,
  type AsyncTaskOutput,
  type EndedAsyncTask,
  type LocalToolPermissionAsk,
  MAIN_SESSION,
  type SendMessageEntry,
  type SubagentInfo,
  subagentOf,
  subagentSessionId,
  type SubagentStatus,
  type TranscriptEntry,
} from "../shared/model";
import { type AsyncTasks, type AsyncTaskSource, AsyncTaskError } from "./async-tasks";
import type { BoxToolResult } from "./box-tools";
import type { ActivityPayload, Harness, NewEntry, SessionHooks, SessionLiveState, TurnOutcome } from "./harness";
import { OutlineTracker } from "./outline";
import type { BoxStore } from "./store";

export interface SubagentLimits {
  /** Children running at once, per agent and in the whole box. */
  perAgent: number;
  perBox: number;
  /** Model steps per child. */
  steps: number;
  /** Tokens per child: input plus output, summed over its steps. */
  tokens: number;
  /** How much of a child's final reply its parent gets. */
  resultChars: number;
}

export const SUBAGENT_LIMITS: SubagentLimits = { perAgent: 3, perBox: 6, steps: 25, tokens: 1_500_000, resultChars: 8_000 };

export type SubagentType = "general" | "explore";
export const SUBAGENT_TYPES: readonly SubagentType[] = ["general", "explore"];

/** What the parent's `task` call asks for. */
export interface TaskSpec {
  description: string;
  prompt: string;
  subagentType: SubagentType;
  background: boolean;
}

/** The `task` call that starts a child: its session, and where its entry is. */
export interface ParentCall {
  agentId: string;
  sessionId: string;
  turn: number;
  step: number;
  callId: string;
}

/** A subagent as the box keeps it, in its session's state (store.ts `SessionState.subagent`). */
export interface SubagentRecord {
  id: string;
  /** "general" or "explore"; a Claude Code subagent's own type. */
  type: string;
  title: string;
  prompt: string;
  parentSessionId: string;
  background: boolean;
  /** One of Claude Code's own (its Task tool), written from its stream: the box doesn't run it. */
  engine?: "claude-code";
  /** The parent's call that started it (Claude Code's tool use id for one of its own). */
  toolCallId: string | null;
  /** A foreground child's parent call's turn and step: its cards' copies go there in the parent's chat. */
  parentAt?: { turn: number; step: number };
  status: SubagentStatus;
  startedAtMs: number;
  endedAtMs?: number;
  /** Why it failed or stopped. */
  detail?: string;
  /** Its final reply, as its parent gets it. */
  result?: string;
  /** Who stopped it: the user (Async tasks' Stop), or its parent's run stopping. */
  stoppedBy?: "user" | "parent";
  /** It hit a limit. */
  limit?: "steps" | "tokens";
  /** Its parent knows how it ended: its call's result said, or it was told. */
  notified: boolean;
}

export interface SubagentsDeps {
  store: BoxStore;
  harness: Harness;
  emit(channel: string, payload: unknown): void;
  log(line: string): void;
  asyncTasks?: AsyncTasks;
  /** The host's hooks for a session (a thread's), which hear when its subagents change. */
  parentHooks(sessionId: string): SessionHooks | undefined;
  /** Posts an entry in one of the agent's sessions: in the turn and step given, or as a turn of its own. */
  post(agentId: string, sessionId: string, body: NewEntry<SendMessageEntry>, at?: { turn: number; step: number }): SendMessageEntry;
  /** What one of the agent's sessions waits for the user for changed with its children's: its own wait first, else a child's (awaitingFor). */
  awaitingChanged(agentId: string, sessionId: string): void;
  /** "activity" as the session's own (main's, or the thread's or group chat's to tell). */
  activity(agentId: string, sessionId: string, payload: ActivityPayload): void;
  limits?: Partial<SubagentLimits>;
}

/** What a Claude Code subagent's conversation is written from: its Task tool's input. */
export interface ClaudeTaskInput {
  description?: unknown;
  prompt?: unknown;
  subagent_type?: unknown;
  run_in_background?: unknown;
}

const TITLE_LENGTH = 80;
const MAX_PROMPT = 100_000;
/** How much of its prompt a child's record keeps (for Async tasks); the whole prompt is its conversation's first message. */
const RECORD_PROMPT = 2_000;
/** At most this many children's conversations are kept per agent; the oldest ended ones go first. */
const KEEP_PER_AGENT = 40;
/** A card's title when its ask has none, as the chat would show it. */
const ASK_TITLES: Record<LocalToolPermissionAsk["action"], string> = {
  "run-command": "Run on your computer",
  "read-file": "Read a file",
  "list-directory": "Look in a folder",
  "write-file": "Change a file",
  "use-app": "Use your computer",
};

const keyOf = (agentId: string, sessionId: string) => `${agentId}\u0000${sessionId}`;
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);
/** The start and end of a long text, as the harness cuts tool output. */
function clipMiddle(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.6);
  return `${text.slice(0, head)}\n…[${text.length - limit} characters omitted]…\n${text.slice(text.length - (limit - head))}`;
}

/** A subagent as its Async tasks row says how it ended. */
function endedStatus(record: SubagentRecord): EndedAsyncTask["status"] {
  if (record.status === "done") return "succeeded";
  if (record.status === "error") return "failed";
  return record.stoppedBy != null ? "stopped" : "lost";
}

/** Why a child stopped short, in a few words. */
function stoppedDetail(outcome: TurnOutcome, limits: SubagentLimits, stoppedBy: SubagentRecord["stoppedBy"]): string | undefined {
  if (outcome.limit === "steps") return `It reached its limit of ${limits.steps} steps.`;
  if (outcome.limit === "tokens") return `It reached its limit of ${limits.tokens.toLocaleString("en-US")} tokens.`;
  if (outcome.outcome === "error") return outcome.error ?? "It failed.";
  if (outcome.outcome === "cancelled") return stoppedBy === "user" ? "The user stopped it." : stoppedBy === "parent" ? "It stopped with the run that started it." : "It was stopped.";
  return undefined;
}

/** What a background child's parent is told when it ends. */
export function completionText(record: SubagentRecord): string {
  const name = `Subagent “${record.title}” (${record.type})`;
  const after = formatDuration((record.endedAtMs ?? Date.now()) - record.startedAtMs);
  const head =
    record.status === "done"
      ? `${name} finished after ${after}`
      : record.status === "error"
        ? `${name} failed after ${after}: ${record.detail ?? "it failed."}`
        : record.stoppedBy === "user"
          ? `${name} was stopped by the user after ${after}`
          : `${name} was aborted: ${record.detail ?? "it stopped before it finished."}`;
  const lines = [`[${head}]`];
  if (record.result != null) lines.push(record.status === "done" ? record.result : `What it wrote last:\n${record.result}`);
  else if (record.status === "done") lines.push("(It finished without a reply.)");
  return lines.join("\n");
}

export class Subagents {
  readonly limits: SubagentLimits;
  /** Every subagent the box keeps, by `<agentId>\0<sessionId>` (its session's state holds the same). */
  private records = new Map<string, SubagentRecord>();
  /** Where each subagent is, by its id. */
  private where = new Map<string, { agentId: string; sessionId: string }>();
  /** Children the harness runs now, by key. */
  private active = new Set<string>();
  /** Children's live state, by key. */
  private live = new Map<string, SessionLiveState>();
  /** The parent's copy of a child's card, by `<key>\0<entryId>`. */
  private copies = new Map<string, string>();
  /** Each child's conversation outline, by subagent id (its conversation's id). */
  private outline = new OutlineTracker();
  /** Background children a restart aborted: their parents are told once the box serves (start). */
  private untold: string[] = [];

  /** What children's sessions add to the harness: their section of the prompt, live state, cards and notifications. */
  readonly hooks: SessionHooks = {
    instructions: (agentId, sessionId) => this.instructions(agentId, sessionId),
    live: (agentId, sessionId, live) => this.liveChanged(agentId, sessionId, live),
    entry: (agentId, sessionId, entry) => this.entry(agentId, sessionId, entry),
    activity: (agentId, sessionId, payload) => this.childActivity(agentId, sessionId, payload),
    // A child runs only for the call that started it: what it's told later (a background command's end) waits in its conversation.
    wake: () => true,
  };

  /** Background children, as Async tasks list them. */
  readonly tasks: AsyncTaskSource = {
    prefix: "subagent:",
    running: (agentId) => this.backgroundOf(agentId, true).map((record) => this.taskInfo(record)),
    ended: (agentId) => this.backgroundOf(agentId, false).map((record) => this.endedTask(record)),
    cancel: async (agentId, id) => this.stop(agentId, id),
    output: (agentId, id, tailChars) => this.output(agentId, id, tailChars),
  };

  constructor(private readonly deps: SubagentsDeps) {
    this.limits = { ...SUBAGENT_LIMITS, ...deps.limits };
    this.recover();
    deps.asyncTasks?.addSource(this.tasks);
  }

  private get store(): BoxStore {
    return this.deps.store;
  }

  /** Once the box serves: background children a restart aborted tell their parents. */
  start(): void {
    for (const key of this.untold.splice(0)) {
      const record = this.records.get(key);
      const where = record != null ? this.where.get(record.id) : undefined;
      if (record != null && where != null && !record.notified) this.tell(where.agentId, where.sessionId, record);
    }
  }

  // ---- what the harness asks --------------------------------------------------------------

  /** The subagent a session is, when it is one the box keeps. */
  record(agentId: string, sessionId: string): SubagentRecord | undefined {
    return subagentOf(sessionId) != null ? this.records.get(keyOf(agentId, sessionId)) : undefined;
  }

  /** A child the harness runs: its type, for its tools. Null for any other session (Claude Code's subagents too). */
  typeOf(agentId: string, sessionId: string): SubagentType | null {
    const record = this.record(agentId, sessionId);
    return record != null && record.engine == null ? (record.type === "explore" ? "explore" : "general") : null;
  }

  /** A child's step and token limits; null for any other session. */
  limitsFor(agentId: string, sessionId: string): { steps: number; tokens: number } | null {
    return this.typeOf(agentId, sessionId) != null ? { steps: this.limits.steps, tokens: this.limits.tokens } : null;
  }

  /** Why the child can't ask for the user's approval, or null when it can (a foreground one, or a background one the agent lets ask). */
  approvalRefusal(agentId: string, sessionId: string): string | null {
    const record = this.record(agentId, sessionId);
    if (record == null || !record.background || this.store.getAgent(agentId)?.backgroundSubagentApprovals === true) return null;
    return "Not run: this needs the user's approval, which a background subagent can't ask for. Do without it, or say in your final reply what needs the user's approval.";
  }

  /**
   * What a child waiting for the user shows on its parent's session; null while none of its children
   * waits. `foregroundOnly`: only a child the parent's run waits on (what holds the run up).
   */
  awaitingFor(agentId: string, parentSessionId: string, options: { foregroundOnly?: boolean } = {}): AgentSummary["awaitingUserResponse"] {
    for (const [key, record] of this.records) {
      if (!key.startsWith(`${agentId}\u0000`) || record.parentSessionId !== parentSessionId || (options.foregroundOnly === true && record.background)) continue;
      const waiting = this.live.get(key)?.awaitingUserResponse;
      if (waiting != null) return { ...waiting, reasonCopy: clip(`${record.title}: ${waiting.reasonCopy ?? ""}`, 200) };
    }
    return null;
  }

  // ---- the task tool --------------------------------------------------------------------------

  /** The `task` tool: runs a child for the parent's call; a foreground one's final reply is the result. */
  async run(parent: ParentCall, spec: TaskSpec, signal: AbortSignal): Promise<BoxToolResult> {
    const { agentId } = parent;
    if (subagentOf(parent.sessionId) != null) return { output: "A subagent can't start subagents of its own.", isError: true };
    const title = clip(spec.description.replace(/\s+/g, " ").trim(), TITLE_LENGTH);
    const prompt = spec.prompt.trim();
    if (title.length === 0) return { output: "Give the subagent a description: a few words on what it does.", isError: true };
    if (prompt.length === 0) return { output: "Give the subagent a prompt: everything it needs to know to do the task, since it sees nothing of this conversation.", isError: true };
    if (prompt.length > MAX_PROMPT) return { output: `The prompt is too long (${prompt.length} characters, at most ${MAX_PROMPT}).`, isError: true };
    const mine = [...this.active].filter((key) => key.startsWith(`${agentId}\u0000`)).length;
    if (mine >= this.limits.perAgent) return { output: `You already have ${mine} subagents running, the most at once. Wait for one to end (a background one tells you), then try again.`, isError: true };
    if (this.active.size >= this.limits.perBox) return { output: `${this.active.size} subagents are running in the app, the most at once. Try again once one has ended.`, isError: true };
    if (signal.aborted) throw new Error("interrupted");

    const id = `subagent-${randomUUID()}`;
    const sessionId = subagentSessionId(id, parent.sessionId);
    const key = keyOf(agentId, sessionId);
    this.store.clearTranscript(agentId, sessionId);
    const record: SubagentRecord = {
      id,
      type: spec.subagentType,
      title,
      prompt: clip(prompt, RECORD_PROMPT),
      parentSessionId: parent.sessionId,
      background: spec.background,
      toolCallId: parent.callId,
      ...(spec.background ? {} : { parentAt: { turn: parent.turn, step: parent.step } }),
      status: "running",
      startedAtMs: Date.now(),
      notified: false,
    };
    this.where.set(id, { agentId, sessionId });
    this.save(agentId, sessionId, record);
    this.active.add(key);
    this.prune(agentId);
    this.changed(agentId, parent.sessionId, spec.background);
    // The agent wrote the prompt: one that starts with "/<command>" is text, never a skill the user ran.
    // A run that fails to settle (it shouldn't) still ends the child, so its slot comes back.
    const turn = this.deps.harness
      .runTurn(agentId, sessionId, { prompt, attachmentPaths: [], attachmentNames: [], clientNonce: null, source: "user", skill: null })
      .catch((error: unknown): TurnOutcome => ({ outcome: "error", texts: [], error: error instanceof Error ? error.message : String(error) }));
    if (spec.background) {
      void turn.then((outcome) => this.finished(agentId, sessionId, outcome));
      return {
        output: `Started subagent “${title}” (${id}) in the background. It works on its own: a message that starts with [Subagent “${title}” …] tells you when it ends. Don't wait for it; go on with other work, or end your turn.`,
      };
    }
    // Stopping the parent's run stops the child with it.
    const stop = () => this.deps.harness.interrupt(agentId, sessionId);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    let outcome: TurnOutcome;
    try {
      outcome = await turn;
    } finally {
      signal.removeEventListener("abort", stop);
    }
    const ended = this.finished(agentId, sessionId, outcome, signal.aborted ? "parent" : undefined);
    // A child that finished before the parent's stop reached it still gives its result.
    if (signal.aborted && ended?.status !== "done") throw new Error("interrupted");
    if (ended == null) return { output: "The subagent is gone: its conversation was deleted while it ran.", isError: true };
    if (ended.status === "done") return { output: ended.result ?? "(The subagent finished without a reply.)" };
    return { output: `The subagent didn't finish: ${ended.detail ?? "it stopped."}${ended.result != null ? `\n\nWhat it wrote last:\n${ended.result}` : ""}`, isError: true };
  }

  /**
   * A child's run ended: its record says how, and a background one tells its parent. Null when it's
   * gone. How the run ended wins over a stop that came too late to change it (the user's Stop, the
   * parent's interrupt): a child that finished is done. Its slot is free whatever happens here, and
   * its parent is told even if cleaning up after it fails.
   */
  private finished(agentId: string, sessionId: string, outcome: TurnOutcome, stoppedBy?: SubagentRecord["stoppedBy"]): SubagentRecord | null {
    const key = keyOf(agentId, sessionId);
    this.active.delete(key);
    const record = this.records.get(key);
    // The agent, or the child's session, was deleted meanwhile.
    if (record == null || this.store.getAgent(agentId) == null) return null;
    // Stopped with the box: still running as far as the next start knows, which aborts it and tells its parent then.
    if (record.status !== "running" || this.deps.harness.isClosing) return record;
    if (outcome.outcome === "cancelled") record.stoppedBy ??= stoppedBy;
    else delete record.stoppedBy;
    const text = outcome.texts.filter((said) => said.trim().length > 0).at(-1)?.trim() ?? "";
    record.status = outcome.outcome === "success" && outcome.limit == null ? "done" : outcome.outcome === "cancelled" ? "aborted" : "error";
    const detail = stoppedDetail(outcome, this.limits, record.stoppedBy);
    if (detail != null) record.detail = detail;
    if (outcome.limit != null) record.limit = outcome.limit;
    if (text.length > 0) record.result = clipMiddle(text, this.limits.resultChars);
    record.endedAtMs = Date.now();
    // A foreground child's end is its parent's call's result.
    if (!record.background) record.notified = true;
    this.live.delete(key);
    const safely = (what: string, step: () => void) => {
      try {
        step();
      } catch (error) {
        this.deps.log(`subagent ${record.id} of ${agentId} ended, but ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    safely("saving it", () => this.save(agentId, sessionId, record));
    // What it left running stops with it; nobody is told how that ends.
    safely("stopping its background commands", () => this.deps.asyncTasks?.forgetSession(agentId, sessionId));
    safely("telling clients", () => this.changed(agentId, record.parentSessionId, record.background));
    if (!record.notified) this.tell(agentId, sessionId, record);
    return record;
  }

  /** Tells a background child's parent how it ended: woken, unless the user stopped it. Nothing once the parent's session is gone. */
  private tell(agentId: string, sessionId: string, record: SubagentRecord): void {
    record.notified = true;
    try {
      this.save(agentId, sessionId, record);
      if (!this.parentHere(agentId, record)) return;
      this.deps.harness.notifyQuietly(agentId, completionText(record), record.stoppedBy !== "user", record.parentSessionId);
    } catch (error) {
      this.deps.log(`couldn't tell subagent ${record.id}'s parent how it ended: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * A note for one of the agent's sessions (how a background command ended): a child takes it only
   * while it runs, so none lands in a child that has ended (its parent was told its report already).
   */
  takesNotes(agentId: string, sessionId: string): boolean {
    if (subagentOf(sessionId) == null) return true;
    const record = this.records.get(keyOf(agentId, sessionId));
    return record != null && record.engine == null && record.status === "running" && this.deps.harness.isRunning(agentId, sessionId);
  }

  /** The child's parent session is still there (its agent too). */
  private parentHere(agentId: string, record: SubagentRecord): boolean {
    if (this.store.getAgent(agentId) == null) return false;
    return record.parentSessionId === MAIN_SESSION || this.store.sessionIds(agentId).includes(record.parentSessionId);
  }

  /** Async tasks' Stop on a background child: its parent is told, but not woken. */
  private stop(agentId: string, taskId: string): void {
    const found = this.where.get(taskId.slice(this.tasks.prefix.length));
    const record = found?.agentId === agentId ? this.records.get(keyOf(agentId, found.sessionId)) : undefined;
    if (found == null || record == null || !record.background || record.engine != null) throw new AsyncTaskError("missing", "That task isn’t there any more.");
    if (record.status !== "running") return;
    if (!this.deps.harness.isRunning(agentId, found.sessionId)) {
      // Its run is over and its outcome on the way, which wins; one that never comes is closed out as stopped.
      setImmediate(() => {
        if (this.records.get(keyOf(agentId, found.sessionId))?.status === "running" && !this.deps.harness.isRunning(agentId, found.sessionId)) this.finished(agentId, found.sessionId, { outcome: "cancelled", texts: [] }, "user");
      });
      return;
    }
    record.stoppedBy = "user";
    this.save(agentId, found.sessionId, record);
    this.deps.harness.interrupt(agentId, found.sessionId);
  }

  // ---- Claude Code's own subagents -------------------------------------------------------------

  /**
   * Claude Code started a subagent (its Task tool) in a run of the session: a conversation of its own
   * for it. One with `run_in_background` is a background one: Claude Code answers its Task call at
   * once, and it goes on until it reports or the run ends (claude-code.ts). It isn't one of the
   * agent's Async tasks: Claude Code runs it, and no Stop here would reach it.
   */
  openClaudeChild(agentId: string, parentSessionId: string, toolUseId: string, input: ClaudeTaskInput): { sessionId: string; prompt: string; background: boolean } | null {
    if (this.store.getAgent(agentId) == null || subagentOf(parentSessionId) != null) return null;
    const id = `subagent-${randomUUID()}`;
    const sessionId = subagentSessionId(id, parentSessionId);
    const prompt = typeof input.prompt === "string" ? input.prompt.slice(0, MAX_PROMPT) : "";
    const title = clip((typeof input.description === "string" ? input.description : "").replace(/\s+/g, " ").trim(), TITLE_LENGTH) || "Subagent";
    const background = input.run_in_background === true;
    this.store.clearTranscript(agentId, sessionId);
    const record: SubagentRecord = {
      id,
      type: typeof input.subagent_type === "string" && input.subagent_type.length > 0 ? clip(input.subagent_type, 60) : "general-purpose",
      title,
      prompt: clip(prompt, RECORD_PROMPT),
      parentSessionId,
      background,
      engine: "claude-code",
      toolCallId: toolUseId,
      status: "running",
      startedAtMs: Date.now(),
      notified: true,
    };
    this.where.set(id, { agentId, sessionId });
    this.save(agentId, sessionId, record);
    this.prune(agentId);
    this.changed(agentId, parentSessionId, false);
    return { sessionId, prompt, background };
  }

  /** A Claude Code subagent ended: its Task tool's result came back (its report), or its run ended without one. */
  closeClaudeChild(agentId: string, sessionId: string, status: Exclude<SubagentStatus, "running">, text: string): void {
    const key = keyOf(agentId, sessionId);
    const record = this.records.get(key);
    this.live.delete(key);
    if (record == null || record.status !== "running" || this.store.getAgent(agentId) == null) return;
    record.status = status;
    if (status === "aborted") record.detail = "It stopped with the run that started it.";
    if (status === "error") record.detail = "Claude Code reported that it failed.";
    if (text.trim().length > 0) record.result = clipMiddle(text.trim(), this.limits.resultChars);
    record.endedAtMs = Date.now();
    this.save(agentId, sessionId, record);
    this.changed(agentId, record.parentSessionId, false);
  }

  // ---- what the gateway reads --------------------------------------------------------------------

  /** The agent's subagents, oldest first. */
  list(agentId: string): SubagentInfo[] {
    return this.recordsOf(agentId).map(({ sessionId, record }) => ({
      subagentId: record.id,
      subagentType: record.type,
      title: record.title,
      status: record.status,
      startedAtMs: record.startedAtMs,
      sessionId,
      parentSessionId: record.parentSessionId,
      background: record.background,
      ...(record.endedAtMs != null ? { endedAtMs: record.endedAtMs } : {}),
      ...(record.engine != null ? { engine: record.engine } : {}),
    }));
  }

  /** The ids of the subagents a session started (a thread's `subagentIds`). */
  idsOf(agentId: string, parentSessionId: string): string[] {
    return this.recordsOf(agentId)
      .filter(({ record }) => record.parentSessionId === parentSessionId)
      .map(({ record }) => record.id);
  }

  /** The agent and session of a subagent, by its id (its conversation's). */
  find(subagentId: string): { agentId: string; sessionId: string } | null {
    const found = this.where.get(subagentId);
    return found != null && this.records.has(keyOf(found.agentId, found.sessionId)) ? found : null;
  }

  // ---- lifecycle ----------------------------------------------------------------------------------

  /**
   * One of the agent's sessions was deleted or started fresh: the children it started go with it.
   * Their runs stop, the background commands they left stop, and nothing they'd still say is told.
   */
  parentGone(agentId: string, parentSessionId: string): void {
    const children = this.recordsOf(agentId).filter(({ record }) => record.parentSessionId === parentSessionId);
    if (children.length === 0) return;
    for (const { sessionId, record } of children) {
      record.notified = true;
      this.deps.emit("outline", this.forget(keyOf(agentId, sessionId), record));
      this.deps.asyncTasks?.forgetSession(agentId, sessionId);
      this.deps.harness.deleteSession(agentId, sessionId);
    }
    this.changed(agentId, parentSessionId, children.some(({ record }) => record.background));
  }

  /** After an agent was deleted (its sessions with it; its runs were stopped). */
  agentDeleted(agentId: string): void {
    const mine = [...this.records].filter(([key]) => key.startsWith(`${agentId}\u0000`));
    for (const [key, record] of mine) this.forget(key, record);
    if (mine.length > 0) this.deps.emit("subagents", { parentAgentId: agentId, subagents: [] });
  }

  /** Drops what the box keeps of a child in memory; the outline's event that empties its conversation, for clients that show it. */
  private forget(key: string, record: SubagentRecord): ReturnType<OutlineTracker["cleared"]> {
    this.records.delete(key);
    this.where.delete(record.id);
    this.active.delete(key);
    this.live.delete(key);
    for (const copy of [...this.copies.keys()]) if (copy.startsWith(`${key}\u0000`)) this.copies.delete(copy);
    return this.outline.cleared(record.id);
  }

  /** Keeps the agent's newest children: the oldest ended ones' conversations go past KEEP_PER_AGENT. */
  private prune(agentId: string): void {
    const ended = this.recordsOf(agentId).filter(({ record }) => record.status !== "running");
    const extra = this.recordsOf(agentId).length - KEEP_PER_AGENT;
    for (const { sessionId, record } of ended.slice(0, Math.max(0, extra))) {
      this.deps.emit("outline", this.forget(keyOf(agentId, sessionId), record));
      this.deps.harness.deleteSession(agentId, sessionId);
    }
  }

  /**
   * After a restart: a child that was running stopped with the box. The background commands it left
   * are stopped (as far as they can be) and tell no one; a background child's parent that wasn't
   * told how it ended (it was running, or the box stopped before the telling) is told once the box
   * serves (start).
   */
  private recover(): void {
    for (const agent of this.store.rosterAgents()) {
      for (const { sessionId, subagent } of this.store.subagentRecords(agent.id)) {
        if (subagentOf(sessionId)?.subagentId !== subagent.id) continue;
        const key = keyOf(agent.id, sessionId);
        this.records.set(key, subagent);
        this.where.set(subagent.id, { agentId: agent.id, sessionId });
        const wasRunning = subagent.status === "running";
        if (wasRunning) {
          subagent.status = "aborted";
          subagent.detail = "The app restarted while it was running.";
          subagent.endedAtMs = Date.now();
          // A foreground child's parent call failed with the restart.
          if (!subagent.background || subagent.engine != null) subagent.notified = true;
          this.store.setSessionState(agent.id, sessionId, { ...this.store.sessionState(agent.id, sessionId), subagent });
          if (subagent.engine == null) this.deps.asyncTasks?.forgetSession(agent.id, sessionId);
        }
        if (subagent.background && subagent.engine == null && !subagent.notified) this.untold.push(key);
      }
    }
  }

  // ---- children's sessions ----------------------------------------------------------------------

  private instructions(agentId: string, sessionId: string): string[] | null {
    const record = this.record(agentId, sessionId);
    if (record == null || record.engine != null) return null;
    const name = this.store.getAgent(agentId)?.name ?? "The agent";
    return [
      "## Subagent",
      `You're working as a subagent: ${name} handed you one task, which you work on alone in a fresh conversation. Nobody reads along, and your final reply is all ${name} gets back: make it a complete report of what you found or did, with the details needed to act on it (paths, names, numbers).`,
      "- You can't ask the user anything, change your memory or automations, show visualizations, write documents or canvases, or start subagents: those tools aren't yours here, whatever the instructions above say. If you're blocked, say so in your final reply.",
      ...(record.type === "explore" ? ["- You're an explore subagent, read-only: read, search and fetch, but change nothing (no writing files, no commands that change anything)."] : []),
      ...(this.approvalRefusal(agentId, sessionId) != null ? ["- You run in the background, where what needs the user's approval fails: prefer what doesn't need it."] : []),
      `- You have at most ${this.limits.steps} steps, so keep to the task.`,
    ];
  }

  private liveChanged(agentId: string, sessionId: string, live: SessionLiveState): void {
    const key = keyOf(agentId, sessionId);
    const record = this.records.get(key);
    if (record == null) return;
    const before = this.live.get(key)?.awaitingUserResponse ?? null;
    this.live.set(key, live);
    // The parent waits for the user while its child does, and stops waiting when none of its children does.
    if ((before == null) !== (live.awaitingUserResponse == null)) this.deps.awaitingChanged(agentId, record.parentSessionId);
  }

  /** A child's approval notifies as its parent's, named after the child; how it ended is the parent's to report. */
  private childActivity(agentId: string, sessionId: string, payload: ActivityPayload): void {
    const record = this.record(agentId, sessionId);
    if (record == null || payload.kind !== "needs-approval" || !this.parentHere(agentId, record)) return;
    this.deps.activity(agentId, record.parentSessionId, { ...payload, preview: clip(`${record.title}: ${payload.preview}`, 200) });
  }

  private entry(agentId: string, sessionId: string, entry: TranscriptEntry): void {
    const record = this.record(agentId, sessionId);
    if (record == null) return;
    for (const event of this.outline.changes(record.id, entry)) this.deps.emit("outline", event);
    this.copyCard(agentId, sessionId, record, entry);
  }

  /**
   * A child's approval card: its parent's chat gets a copy that names the child, answered on the
   * child's own entry, which the copy follows as it's answered or expires.
   */
  private copyCard(agentId: string, sessionId: string, record: SubagentRecord, entry: TranscriptEntry): void {
    if (entry.kind !== "send-message" || entry.message.type !== "local-tool-permission" || !this.parentHere(agentId, record)) return;
    const parent = record.parentSessionId;
    const copyKey = `${keyOf(agentId, sessionId)}\u0000${entry.id}`;
    const known = this.copies.get(copyKey);
    const copy =
      (known != null ? this.store.entry(agentId, known, parent) : undefined) ??
      this.store.entries(agentId, parent).findLast((candidate) => candidate.kind === "send-message" && candidate.forwarded?.agentId === agentId && candidate.forwarded.sessionId === sessionId && candidate.forwarded.entryId === entry.id);
    const ask = entry.message.ask;
    const body: NewEntry<SendMessageEntry> = {
      kind: "send-message",
      message: { ...entry.message, ask: { ...ask, title: ask.title ?? ASK_TITLES[ask.action], subagent: { id: record.id, parentAgentId: agentId, title: record.title, type: record.type } } },
      ...(entry.requestId != null ? { requestId: entry.requestId } : {}),
      forwarded: { agentId, sessionId, entryId: entry.id },
    };
    if (copy?.kind === "send-message") {
      this.copies.set(copyKey, copy.id);
      this.deps.harness.replace(agentId, parent, { ...copy, ...body });
    } else {
      this.copies.set(copyKey, this.deps.post(agentId, parent, body, record.parentAt).id);
    }
  }

  // ---- inside ---------------------------------------------------------------------------------------

  private recordsOf(agentId: string): Array<{ sessionId: string; record: SubagentRecord }> {
    const prefix = `${agentId}\u0000`;
    return [...this.records]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, record]) => ({ sessionId: key.slice(prefix.length), record }))
      .sort((a, b) => a.record.startedAtMs - b.record.startedAtMs);
  }

  /** The background children the box runs (Claude Code's own aren't Async tasks: no Stop here reaches them). */
  private backgroundOf(agentId: string, running: boolean): SubagentRecord[] {
    return this.recordsOf(agentId)
      .map(({ record }) => record)
      .filter((record) => record.background && record.engine == null && (record.status === "running") === running);
  }

  private taskInfo(record: SubagentRecord): AsyncTaskInfo {
    return {
      id: `${this.tasks.prefix}${record.id}`,
      kind: "subagent",
      label: record.title,
      labelKind: "task",
      startedAtMs: record.startedAtMs,
      status: "running",
      subagentType: record.type,
      detailParams: { subagentType: record.type },
      command: record.prompt,
      subagentId: record.id,
    };
  }

  private endedTask(record: SubagentRecord): EndedAsyncTask {
    return {
      id: `${this.tasks.prefix}${record.id}`,
      kind: "subagent",
      label: record.title,
      labelKind: "task",
      command: record.prompt,
      subagentType: record.type,
      subagentId: record.id,
      status: endedStatus(record),
      exitCode: null,
      startedAtMs: record.startedAtMs,
      endedAtMs: record.endedAtMs ?? record.startedAtMs,
      ...(record.stoppedBy === "user" ? { stoppedBy: "user" as const } : {}),
      ...(record.detail != null ? { detail: record.detail } : {}),
      ...(record.result != null ? { tail: record.result } : {}),
      logExists: false,
    };
  }

  /** A child's progress, as the Async tasks panel shows a command's output: what it did and said, newest last. */
  private output(agentId: string, taskId: string, tailChars: number): AsyncTaskOutput {
    const found = this.where.get(taskId.slice(this.tasks.prefix.length));
    const record = found?.agentId === agentId ? this.records.get(keyOf(agentId, found.sessionId)) : undefined;
    if (found == null || record == null) throw new AsyncTaskError("missing", "That task isn’t there any more.");
    const lines = this.store.entries(agentId, found.sessionId).flatMap((entry) => {
      if (entry.kind === "tool-call") return [`› ${entry.summary ?? entry.name}${entry.status === "failed" ? " (failed)" : ""}`];
      if (entry.kind === "message" && entry.role === "assistant" && entry.content.trim().length > 0) return [entry.content.trim()];
      if (entry.kind === "notice") return [`[${entry.text}]`];
      return [];
    });
    const text = lines.join("\n");
    const shown = text.length > tailChars ? text.slice(-tailChars) : text;
    return { text: shown, truncated: shown.length < text.length, outputBytes: Buffer.byteLength(text), status: record.status === "running" ? "running" : endedStatus(record), exitCode: null };
  }

  private save(agentId: string, sessionId: string, record: SubagentRecord): void {
    this.records.set(keyOf(agentId, sessionId), record);
    this.store.setSessionState(agentId, sessionId, { ...this.store.sessionState(agentId, sessionId), subagent: record });
  }

  /** Clients hear of the agent's subagents; Async tasks of its background ones; a thread of its own. */
  private changed(agentId: string, parentSessionId: string, background: boolean): void {
    if (this.store.getAgent(agentId) == null) return;
    this.deps.emit("subagents", { parentAgentId: agentId, subagents: this.list(agentId) });
    if (background) this.deps.asyncTasks?.refresh(agentId);
    this.deps.parentHooks(parentSessionId)?.subagents?.(agentId, parentSessionId);
  }
}
