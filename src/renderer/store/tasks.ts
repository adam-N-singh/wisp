// Task threads, by agent: every agent's threads read once (`allAgentThreads`) for the sidebar's
// thread rows, and kept live from "agent-threads" events, which carry an agent's threads as they are
// now. The actions are the gateway's; their replies (the agent's threads) land here too.
import type { AgentTask } from "../../shared/model";
import { gateway } from "../bridge";
import { Store } from "./store";

export const tasks = new Store<{ byAgent: Record<string, AgentTask[]>; loaded: boolean }>({ byAgent: {}, loaded: false });

/** Bumped by every event and reply per agent, so a slower read that started earlier doesn't land over it. */
const versions = new Map<string, number>();

function setTasks(agentId: string, list: AgentTask[]): void {
  versions.set(agentId, (versions.get(agentId) ?? 0) + 1);
  tasks.set((state) => ({ ...state, byAgent: { ...state.byAgent, [agentId]: list } }));
}

/** The agent's thread, while it's there. */
export function findTask(agentId: string, taskId: string): AgentTask | undefined {
  return tasks.get().byAgent[agentId]?.find((task) => task.id === taskId);
}

export async function loadAllTasks(): Promise<void> {
  const before = new Map(versions);
  try {
    const all = await gateway.allAgentThreads({});
    tasks.set((state) => {
      const byAgent: Record<string, AgentTask[]> = {};
      // An agent whose threads changed while this read was on its way keeps what it got since.
      for (const agentId of new Set([...Object.keys(all), ...Object.keys(state.byAgent)])) byAgent[agentId] = versions.get(agentId) !== before.get(agentId) ? (state.byAgent[agentId] ?? []) : (all[agentId] ?? []);
      return { byAgent, loaded: true };
    });
  } catch {
    // offline; events and the next connection fill it in
  }
}

/** Runs a thread action and takes the agent's threads from its reply. */
async function act(agentId: string, call: Promise<AgentTask[]>): Promise<void> {
  setTasks(agentId, await call);
}

/** Create Thread on a message in the agent's chat: the new thread, which the caller opens. */
export async function createThread(agentId: string, entryId: string): Promise<AgentTask> {
  const task = await gateway.makeThreadFromMessage({ agentId, entryId });
  const current = tasks.get().byAgent[agentId] ?? [];
  if (!current.some((known) => known.id === task.id)) setTasks(agentId, [task, ...current]);
  return task;
}

export const markTaskDone = (agentId: string, taskId: string) => act(agentId, gateway.finishThread({ agentId, taskId }));
export const setTaskPinned = (agentId: string, taskId: string, isPinned: boolean) => act(agentId, gateway.changeThreadPinned({ agentId, taskId, isPinned }));
export const renameTask = (agentId: string, taskId: string, name: string) => act(agentId, gateway.retitleThread({ agentId, taskId, name }));
export const deleteTask = (agentId: string, taskId: string) => act(agentId, gateway.removeThread({ agentId, taskId }));

/** The user saw the thread up to this entry; nothing to do when it has no unread reply. */
export function markTaskRead(agentId: string, taskId: string, entryId: string): void {
  const task = findTask(agentId, taskId);
  if (task == null || !hasUnreadReply(task)) return;
  void act(agentId, gateway.markThreadRead({ agentId, taskId, entryId })).catch(() => undefined);
}

/** The thread has a reply the user hasn't seen. */
export const hasUnreadReply = (task: AgentTask) => task.unreadEntryId != null || task.unreadAtMs != null;

/** A thread's state in a word, as its card and rows say it. A reply a finished thread wrote since is its New reply until it's seen. */
export function taskState(task: AgentTask | undefined): { label: string; tone: "default" | "working" | "attention" | "done" } {
  if (task == null) return { label: "Deleted", tone: "done" };
  if (task.awaitingUserResponse != null) return { label: "Needs attention", tone: "attention" };
  if (task.isRunning) return { label: task.isComposingMessage === true ? "Writing…" : "Working…", tone: "working" };
  if (hasUnreadReply(task)) return { label: "New reply", tone: "default" };
  if (task.status === "done") return { label: "Done", tone: "done" };
  return { label: "Open", tone: "default" };
}

let started = false;
export function startTasks(): void {
  if (started) return;
  started = true;
  gateway.subscribe({
    "agent-threads": ({ agentId, tasks: list }) => setTasks(agentId, list),
    "agent-deleted": ({ ids }) => {
      for (const id of ids) versions.set(id, (versions.get(id) ?? 0) + 1);
      tasks.set((state) => ({ ...state, byAgent: Object.fromEntries(Object.entries(state.byAgent).filter(([agentId]) => !ids.includes(agentId))) }));
    },
    // Events may have been missed while the box was out of reach.
    "gateway-link": ({ state }) => {
      if (state === "connected") void loadAllTasks();
    },
  });
  void loadAllTasks();
}
