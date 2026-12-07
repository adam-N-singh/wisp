// Task threads: a thread is a task plus its `task:<taskId>` session in the same agent, made from a
// message in the agent's chat (makeThreadFromMessage).
// - The fork: the thread's session starts with a copy of the chat's entries the model reads, up to
//   and including the message (its prompt or its whole model step), as far back as the model reads
//   at that point (the harness's context budget). After a compaction, that is the latest compaction
//   whose cut is at or before the message, then the entries from its cut on: the thread starts from
//   the chat's summary, which it never writes again (forkedEntries, repairSummary). The copies keep
//   their seqs, so the cut and the stubs apply alike. The copies are `inherited`: hidden in the thread,
//   but its model conversation, so the thread's first request extends the chat's at the fork and
//   the provider's prompt cache hits. After that the thread only appends. The copy is the thread's
//   own: starting the chat fresh leaves it.
// - The thread is named after the message's first line and described by its text. The chat gets
//   the thread's card (a `task-changed` "created" entry).
// - Memory, skills, apps, the workspace and the computer are the agent's; the thread's run,
//   approvals, questions, todos, Claude Code session and turn numbers are its own (the session
//   layer, harness.ts). Its system prompt is the agent's, unchanged, for the prompt cache.
// - A reply the user hasn't seen is the thread's `unread*`; markThreadRead clears it. Its live
//   state (running, what it's doing, what it waits for) rides on the thread; the agent's row only
//   says which sessions run and wait (`runningSessionIds`, `awaitingSessionIds`).
// - "Mark as finished" posts a "done" entry in the chat and tells the chat's next turn, in a hidden
//   message, that the thread finished and what it last said: at once, or once a run under way in
//   the thread has ended, so the chat hears its final reply. A reply a finished thread writes later
//   (a background command woke it) is told the same way, and is the thread's new reply. A message
//   sent to a finished thread opens it again.
// - Deleting a thread deletes its session and stops the background commands it started, which tell
//   no one how they end; its cards in the chat stay, as a record. Deleting the agent deletes its
//   threads with its other sessions.
// - A thread's `subagentIds` are the subagents its session started (subagents.ts); deleting the
//   thread deletes them too (the harness's deleteSession).
import { randomUUID } from "node:crypto";
import { type AgentTask, type EventEntry, MAIN_SESSION, type MessageEntry, taskIdOf, taskSessionId, type TranscriptEntry } from "../shared/model";
import { type ActivityPayload, forkedEntries, type Harness, type SessionHooks, type SessionLiveState } from "./harness";
import type { BoxStore, TaskRecord } from "./store";

const NAME_LENGTH = 60;
const DESCRIPTION_LENGTH = 300;
/** How much of the thread's last reply the chat is told when it finishes. */
const FINISHED_NOTE_LENGTH = 600;

export class ThreadError extends Error {
  constructor(
    readonly code: "invalid" | "missing",
    message: string,
  ) {
    super(message);
    this.name = "ThreadError";
  }
}

export interface ThreadsDeps {
  store: BoxStore;
  harness(): Harness;
  emit(channel: string, payload: unknown): void;
  /** A thread's session was deleted: the background commands it started stop and tell no one (async-tasks.ts). */
  sessionDeleted?(agentId: string, sessionId: string): void;
  /** The subagents a thread's session started (subagents.ts), its `subagentIds`. */
  subagentIds?(agentId: string, sessionId: string): string[];
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);

/** Markdown as plain text, on one line. */
function plain(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** What a message says, as the thread made from it is named and described after it. */
function rootText(entry: TranscriptEntry): string {
  switch (entry.kind) {
    case "message":
      return entry.content;
    case "user-attachment":
      return entry.file_name ?? entry.file_path.split(/[\\/]/).pop() ?? "";
    case "tool-call":
      return entry.summary ?? entry.name;
    case "notice":
      return entry.text;
    case "event":
    case "compaction":
      return "";
    case "send-message": {
      const message = entry.message;
      if (message.type === "text") return message.content;
      if (message.type === "widget") return message.widget.prompt;
      if (message.type === "local-tool-permission") return message.ask.title ?? message.ask.target;
      return message.title;
    }
  }
}

/**
 * The copy a thread keeps of one of the chat's entries: its own object, without the user's reactions
 * and votes, and without the notes of what the agent learned (the thread's own snapshot lists that).
 */
function inheritedCopy(entry: TranscriptEntry): TranscriptEntry {
  const copy = structuredClone(entry);
  delete copy.reactions;
  if (copy.kind === "message") {
    delete copy.feedback;
    delete copy.contextNotes;
  }
  copy.inherited = true;
  return copy;
}

/** Pinned threads first, then open ones, each newest first. */
const order = (a: AgentTask, b: AgentTask) => (b.pinnedAtMs != null ? 1 : 0) - (a.pinnedAtMs != null ? 1 : 0) || (a.pinnedAtMs ?? 0) - (b.pinnedAtMs ?? 0) || Number(a.status === "done") - Number(b.status === "done") || b.createdAtMs - a.createdAtMs;

export class Threads {
  /** Threads' live state, by `<agentId>\0<sessionId>`. */
  private live = new Map<string, SessionLiveState>();

  /** What threads' sessions add to the harness: their live state, what they'd notify of, their runs ending, and their subagents. */
  readonly hooks: SessionHooks = {
    live: (agentId, sessionId, live) => this.liveChanged(agentId, sessionId, live),
    activity: (agentId, sessionId, payload) => this.threadActivity(agentId, sessionId, payload),
    settled: (agentId, sessionId) => this.tellChat(agentId, sessionId),
    subagents: (agentId, sessionId) => {
      if (taskIdOf(sessionId) != null && this.store.sessionState(agentId, sessionId).task != null) this.changed(agentId);
    },
  };

  constructor(private readonly deps: ThreadsDeps) {
    // No run survives a restart: a finished thread whose chat wasn't told what it said is told now.
    for (const agent of this.store.rosterAgents()) {
      for (const { sessionId, task } of this.store.taskRecords(agent.id)) if (task.status === "done") this.tellChat(agent.id, sessionId);
    }
  }

  private get store(): BoxStore {
    return this.deps.store;
  }

  /** The agent's threads, pinned ones first, then open ones, each newest first. */
  list(agentId: string): AgentTask[] {
    return this.store
      .taskRecords(agentId)
      .map(({ sessionId, task }) => this.view(agentId, sessionId, task))
      .sort(order);
  }

  /** Every agent's threads, by agent; agents with none are left out. */
  listAll(): Record<string, AgentTask[]> {
    return Object.fromEntries(this.store.rosterAgents().flatMap((agent) => (agent.isGroup ? [] : [[agent.id, this.list(agent.id)] as const])).filter(([, tasks]) => tasks.length > 0));
  }

  /**
   * A thread from one of the chat's messages: the chat up to it is the thread's hidden context, and
   * the chat gets the thread's card. Entry ids repeat across sessions, so a message named in another
   * of the agent's conversations (`fromSessionId`) is refused, never taken for the chat's.
   */
  create(agentId: string, entryId: string, fromSessionId: string = MAIN_SESSION): AgentTask {
    const agent = this.store.getAgent(agentId);
    if (agent == null) throw new ThreadError("missing", "That agent isn’t there any more.");
    if (agent.isGroup) throw new ThreadError("invalid", "A group chat has no threads of its own; its bots’ chats do.");
    if (fromSessionId !== MAIN_SESSION) throw new ThreadError("invalid", "A thread starts from a message in the agent’s chat, not from another thread or a group chat.");
    const root = this.store.entry(agentId, entryId);
    if (root == null) throw new ThreadError("missing", "That message isn’t in this conversation any more.");
    const inherited = forkedEntries(this.store.entries(agentId), root, this.deps.harness().agentBudget(agentId));
    if (inherited === "writing") throw new ThreadError("invalid", "Wait until the agent has finished with this message.");
    if (inherited === "too-long") throw new ThreadError("invalid", "The conversation up to this message is more than the agent reads at once, so a thread can’t start from it.");

    const id = randomUUID();
    const sessionId = taskSessionId(id);
    // Its transcript starts with the copies, sent to no one: no client has the thread open yet.
    this.store.clearTranscript(agentId, sessionId);
    for (const entry of inherited) this.store.upsertEntry(agentId, inheritedCopy(entry), true, sessionId);

    const text = plain(rootText(root));
    // Its first line with words in it (not a code fence).
    const first = rootText(root)
      .split(/\r?\n/)
      .find((line) => !/^\s*(```|~~~)/.test(line) && plain(line).length > 0);
    const name = clip(plain(first ?? ""), NAME_LENGTH) || "Thread";
    const now = Date.now();
    const record: TaskRecord = {
      id,
      name,
      description: clip(text, DESCRIPTION_LENGTH),
      status: "open",
      createdAtMs: now,
      updatedAtMs: now,
      rootEntryId: root.id,
      rootRole: root.kind === "message" ? root.role : root.kind === "user-attachment" ? "user" : "assistant",
    };
    this.save(agentId, sessionId, record);
    // The chat's card of it, once clients know the thread.
    const card = this.deps.harness().append<EventEntry>(agentId, MAIN_SESSION, { kind: "event", event: { type: "task-changed", action: "created", taskId: id, taskName: record.name, taskDescription: record.description } });
    this.save(agentId, sessionId, { ...record, cardEntryId: card.id });
    return this.view(agentId, sessionId, { ...record, cardEntryId: card.id });
  }

  /** Names the thread; its cards in the chat follow. */
  rename(agentId: string, taskId: string, name: string): AgentTask[] {
    const { sessionId, task } = this.require(agentId, taskId);
    const next = clip(name.replace(/\s+/g, " ").trim(), 120);
    if (next.length === 0) throw new ThreadError("invalid", "A thread needs a name.");
    if (next === task.name) return this.list(agentId);
    this.save(agentId, sessionId, { ...task, name: next, updatedAtMs: Date.now() });
    for (const entry of [...this.store.entries(agentId)]) {
      if (entry.kind !== "event" || entry.event.type !== "task-changed" || entry.event.taskId !== taskId) continue;
      this.deps.harness().replace(agentId, MAIN_SESSION, { ...entry, event: { ...entry.event, taskName: next } });
    }
    return this.list(agentId);
  }

  setPinned(agentId: string, taskId: string, isPinned: boolean): AgentTask[] {
    const { sessionId, task } = this.require(agentId, taskId);
    if ((task.pinnedAtMs != null) !== isPinned) {
      const { pinnedAtMs: _pinned, ...rest } = task;
      this.save(agentId, sessionId, isPinned ? { ...rest, pinnedAtMs: Date.now() } : rest);
    }
    return this.list(agentId);
  }

  /**
   * "Mark as finished": the chat gets a "done" entry, and its next turn is told in a hidden message
   * that the thread finished and what it last said. A run still under way in the thread goes on, and
   * the chat is told once it has ended (its `settled` hook), with the reply it ended on.
   */
  markDone(agentId: string, taskId: string): AgentTask[] {
    const { sessionId, task } = this.require(agentId, taskId);
    if (task.status === "done") return this.list(agentId);
    const { chatTold: _told, ...rest } = task;
    this.save(agentId, sessionId, { ...rest, status: "done", updatedAtMs: Date.now() });
    const harness = this.deps.harness();
    harness.append<EventEntry>(agentId, MAIN_SESSION, { kind: "event", event: { type: "task-changed", action: "done", taskId, taskName: task.name, taskDescription: task.description } });
    if (!harness.isRunning(agentId, sessionId)) this.tellChat(agentId, sessionId);
    return this.list(agentId);
  }

  /**
   * Tells the agent's chat, in a hidden message its next turn reads (no run of its own), what a
   * finished thread last said: once it's finished and no run is under way in it, then again for each
   * reply it writes after that. Nothing while it's open, running, or has nothing new to say.
   */
  private tellChat(agentId: string, sessionId: string): void {
    const task = taskIdOf(sessionId) != null && this.store.getAgent(agentId) != null ? this.store.sessionState(agentId, sessionId).task : undefined;
    const harness = this.deps.harness();
    if (task?.status !== "done" || harness.isRunning(agentId, sessionId)) return;
    const last = this.store
      .entries(agentId, sessionId)
      .findLast((entry): entry is MessageEntry => entry.kind === "message" && entry.role === "assistant" && entry.inherited !== true && !entry.isStreaming && entry.content.trim().length > 0);
    const lastId = last?.id ?? null;
    if (task.chatTold != null && task.chatTold.entryId === lastId) return;
    const said = last != null ? clip(plain(last.content), FINISHED_NOTE_LENGTH) : null;
    const text = task.chatTold != null ? `[Thread “${task.name}”, finished, replied again: ${said}]` : said != null ? `[Thread “${task.name}” finished: ${said}]` : `[Thread “${task.name}” finished.]`;
    this.save(agentId, sessionId, { ...task, chatTold: { atMs: Date.now(), entryId: lastId } });
    harness.notifyQuietly(agentId, text, false);
  }

  /** The user has seen the thread up to this entry: a reply that isn't newer is read. */
  markRead(agentId: string, taskId: string, entryId: string): AgentTask[] {
    const { sessionId, task } = this.require(agentId, taskId);
    if (task.unreadEntryId == null && task.unreadAtMs == null) return this.list(agentId);
    const seen = this.store.entry(agentId, entryId, sessionId);
    const unread = task.unreadEntryId != null ? this.store.entry(agentId, task.unreadEntryId, sessionId) : undefined;
    if (entryId === task.unreadEntryId || unread == null || (seen != null && seen.seq >= unread.seq)) this.save(agentId, sessionId, read(task));
    return this.list(agentId);
  }

  /** Deletes the thread and its conversation, and stops the background commands it started; its cards in the chat stay. */
  delete(agentId: string, taskId: string): AgentTask[] {
    const { sessionId } = this.require(agentId, taskId);
    this.deps.harness().deleteSession(agentId, sessionId);
    this.deps.sessionDeleted?.(agentId, sessionId);
    this.live.delete(`${agentId}\u0000${sessionId}`);
    this.changed(agentId);
    return this.list(agentId);
  }

  /** Throws as prompted() does when the session isn't one of the agent's threads, and changes nothing. */
  ensure(agentId: string, sessionId: string): void {
    const taskId = taskIdOf(sessionId);
    if (taskId == null) throw new ThreadError("missing", "That isn’t a thread.");
    this.require(agentId, taskId);
  }

  /** Before a message goes to a thread: there must be one, and a finished one opens again. The user has seen what's there. */
  prompted(agentId: string, sessionId: string): void {
    const taskId = taskIdOf(sessionId);
    if (taskId == null) throw new ThreadError("missing", "That isn’t a thread.");
    const { task } = this.require(agentId, taskId);
    if (task.status === "open" && task.unreadEntryId == null && task.unreadAtMs == null) return;
    // Open again, it'll tell the chat afresh when it's next finished.
    const { chatTold: _told, ...rest } = read(task);
    this.save(agentId, sessionId, { ...rest, status: "open", updatedAtMs: Date.now() });
  }

  /** After an agent was deleted (its sessions with it). */
  agentDeleted(agentId: string): void {
    for (const key of [...this.live.keys()]) if (key.startsWith(`${agentId}\u0000`)) this.live.delete(key);
    this.deps.emit("agent-threads", { agentId, tasks: [] });
  }

  private require(agentId: string, taskId: string): { sessionId: string; task: TaskRecord } {
    if (this.store.getAgent(agentId) == null) throw new ThreadError("missing", "That agent isn’t there any more.");
    const sessionId = taskSessionId(taskId);
    const task = this.store.sessionState(agentId, sessionId).task;
    if (task == null) throw new ThreadError("missing", "That thread isn’t there any more.");
    return { sessionId, task };
  }

  private save(agentId: string, sessionId: string, task: TaskRecord): void {
    this.store.setSessionState(agentId, sessionId, { ...this.store.sessionState(agentId, sessionId), task });
    this.changed(agentId);
  }

  private changed(agentId: string): void {
    if (this.store.getAgent(agentId) == null) return;
    this.deps.emit("agent-threads", { agentId, tasks: this.list(agentId) });
  }

  private view(agentId: string, sessionId: string, { chatTold: _told, ...task }: TaskRecord): AgentTask {
    const live = this.live.get(`${agentId}\u0000${sessionId}`);
    const subagentIds = this.deps.subagentIds?.(agentId, sessionId) ?? [];
    return {
      ...task,
      ...(subagentIds.length > 0 ? { subagentIds } : {}),
      sessionId,
      isRunning: this.deps.harness().isRunning(agentId, sessionId),
      ...(live?.isComposingMessage === true ? { isComposingMessage: true } : {}),
      ...(live?.currentActivity != null ? { currentActivity: live.currentActivity } : {}),
      ...(live?.awaitingUserResponse != null ? { awaitingUserResponse: live.awaitingUserResponse } : {}),
    };
  }

  private liveChanged(agentId: string, sessionId: string, live: SessionLiveState): void {
    if (taskIdOf(sessionId) == null || this.store.sessionState(agentId, sessionId).task == null) return;
    this.live.set(`${agentId}\u0000${sessionId}`, live);
    this.changed(agentId);
  }

  /**
   * What a thread would notify of goes out as the agent's, named after the thread; a reply (or a
   * failure) it finished with is unread until the user sees it.
   */
  private threadActivity(agentId: string, sessionId: string, payload: ActivityPayload): void {
    const task = taskIdOf(sessionId) != null ? this.store.sessionState(agentId, sessionId).task : undefined;
    if (task == null) return;
    if (payload.kind === "finished" || payload.kind === "error") {
      const newest = this.store.entries(agentId, sessionId).findLast((entry) => entry.kind === "message" && entry.role === "assistant" && entry.inherited !== true) ?? this.store.entries(agentId, sessionId).at(-1);
      const now = Date.now();
      this.save(agentId, sessionId, { ...task, updatedAtMs: now, unreadAtMs: now, unreadPreview: payload.preview, ...(newest != null ? { unreadEntryId: newest.id } : {}) });
    }
    this.deps.emit("activity", { ...payload, preview: clip(`${task.name}: ${payload.preview}`, 200) });
  }
}

/** The thread with its unread reply seen. */
function read(task: TaskRecord): TaskRecord {
  const { unreadAtMs: _at, unreadEntryId: _entry, unreadPreview: _preview, ...rest } = task;
  return rest;
}
