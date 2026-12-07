// What a running agent is doing, as one line of text.
import { type AgentSummary, type CurrentActivity, subagentOf } from "../../shared/model";

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * "2 background commands running" (or subagents), while an agent that has finished its turn still
 * has some, or what it does in another of its conversations while its chat is idle.
 */
export function backgroundText(agent: Pick<AgentSummary, "asyncTaskCount" | "asyncSubagentCount" | "runningSessionIds">): string {
  const count = agent.asyncTaskCount ?? 0;
  const elsewhere = (agent.runningSessionIds ?? []).filter((sessionId) => sessionId !== "");
  if (count === 0 && elsewhere.length > 0) {
    if (elsewhere.some((sessionId) => sessionId.startsWith("group:"))) return "Replying in a group chat";
    if (elsewhere.some((sessionId) => sessionId.startsWith("task:") && subagentOf(sessionId) == null)) return "Working in a thread";
    return elsewhere.some((sessionId) => subagentOf(sessionId) != null) ? "Running a subagent" : "Working in another conversation";
  }
  const subagents = Math.min(count, agent.asyncSubagentCount ?? 0);
  const commands = count - subagents;
  if (subagents === 0) return `${counted(commands, "background command", "background commands")} running`;
  if (commands === 0) return `${counted(subagents, "subagent", "subagents")} running`;
  return `${counted(commands, "background command", "background commands")} and ${counted(subagents, "subagent", "subagents")} running`;
}

/** A tool's summary, a search line while the model searches (with the query once known), else thinking, or what it thinks about when that's said. */
export function activityText(activity: CurrentActivity | undefined): string {
  if (activity?.kind === "tool") return activity.detail ?? "Working…";
  if (activity?.kind === "searching") {
    const where = activity.tool === "x_search" ? " on X" : "";
    return activity.detail != null ? `Searching the web${where} for “${activity.detail}”` : `Searching the web${where}…`;
  }
  // Thinking with a say of what: "Summarising earlier messages…".
  if (activity?.kind === "thinking" && activity.detail != null) return `${activity.detail}…`;
  return "Thinking…";
}
