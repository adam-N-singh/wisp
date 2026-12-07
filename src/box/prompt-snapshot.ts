// A conversation's system prompt and tool list, frozen when it starts (prompt caching needs the
// request's prefix to stay byte for byte the same). The store keeps one per session, in a file of
// its own, and the harness sends it on every step until the conversation changes (Start fresh), the
// agent's settings change (the prompt but its memories and skills), its tool list changes, or the
// harness drops it (resetPrompt). What the agent learns meanwhile (memories, skills) reaches the
// model as notes instead, with two exceptions: once the request no longer holds the conversation's
// start, the notes may have slid out of it, so a change takes a new one ("window"); and text the
// user takes out of memory stops being sent at once (Harness.userRemovedMemory, "settings").
import { createHash } from "node:crypto";
import type { AgentMemory, Skill, TranscriptEntry } from "../shared/model";
import { memoriesForPrompt } from "./memory";
import type { ToolSpec } from "./models";

/** What the model has been told of the learned content: the snapshot's lists plus every note since. */
export interface LearnedState {
  /** Memory id -> text, current memories only (not pending review). */
  memories: Record<string, string>;
  /** Skill id -> `${name}: ${description}` with whitespace collapsed. */
  skills: Record<string, string>;
}

export interface PromptSnapshot {
  /** The conversation it belongs to (conversationKey). */
  epoch: string;
  /** Everything in the system prompt but memories and skills (the agent's settings): the base part and the learned part's frame. */
  base: string;
  /** toolsKey(tools). */
  toolsKey: string;
  system: string;
  tools: ToolSpec[];
  /** What the model has been told: `rendered`, then every note and every change the bot made itself since. */
  learned: LearnedState;
  /** The memories and skills `system` lists, as they were when it was taken. */
  rendered: LearnedState;
  takenAt: number;
  /** "window": the request no longer holds the conversation's start, so notes may have slid out of it (harness promptCheck). */
  reason: "new" | "settings" | "tools" | "compaction" | "window";
}

export function learnedState(memories: AgentMemory[], skills: Skill[]): LearnedState {
  return {
    memories: Object.fromEntries(memoriesForPrompt(memories).current.map((memory) => [memory.id, memory.text])),
    skills: Object.fromEntries(skills.map((skill) => [skill.id, `${skill.name}: ${skill.description.replace(/\s+/g, " ")}`])),
  };
}

export function toolsKey(tools: ToolSpec[]): string {
  return createHash("sha256").update(JSON.stringify(tools)).digest("hex");
}

/**
 * Why a new snapshot is needed, or null to reuse the one there is. Switching the model takes none:
 * the system prompt and the tool list don't depend on the model.
 */
export function snapshotReason(current: PromptSnapshot | undefined, epoch: string, base: string, key: string): PromptSnapshot["reason"] | null {
  if (current == null || current.epoch !== epoch) return "new";
  if (current.base !== base) return "settings";
  if (current.toolsKey !== key) return "tools";
  return null;
}

/** Whether two learned states list different memories or skills. */
export function learnedDiffers(a: LearnedState, b: LearnedState): boolean {
  return learnedNotes(a, b).length > 0;
}

/** The ids of either map, sorted: a removed item sorts by the id it had. */
function unionIds(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
}

/** What changed from `before` to `after`, one note per item: memories first, then skills, each by id. */
export function learnedNotes(before: LearnedState, after: LearnedState): string[] {
  const notes: string[] = [];
  for (const id of unionIds(before.memories, after.memories)) {
    const was = before.memories[id];
    const now = after.memories[id];
    if (was === now) continue;
    if (now == null) notes.push(`memory removed [${id}]`);
    else notes.push(`memory ${was == null ? "added" : "changed"} [${id}]: "${now}"`);
  }
  for (const id of unionIds(before.skills, after.skills)) {
    const was = before.skills[id];
    const now = after.skills[id];
    if (was === now) continue;
    // Kept as `${name}: ${description}`; a removed skill is named only (up to its first ": ", if it has one).
    if (now == null) notes.push(`skill removed: ${was.includes(": ") ? was.slice(0, was.indexOf(": ")) : was}`);
    else notes.push(`skill ${was == null ? "added" : "changed"}: ${now}`);
  }
  return notes;
}

/** A user message's notes as the model reads them, at the top of its text. */
export function contextNotesText(notes: string[] | undefined): string {
  return notes == null || notes.length === 0 ? "" : `[Since this conversation started: ${notes.join("; ")}]\n`;
}

/** `told` with every item that differs between `before` and `after` (added, changed or removed) as it is in `after`. */
export function applyDelta(told: LearnedState, before: LearnedState, after: LearnedState): LearnedState {
  const move = (into: Record<string, string>, was: Record<string, string>, now: Record<string, string>) => {
    const next = { ...into };
    for (const id of unionIds(was, now)) {
      if (was[id] === now[id]) continue;
      if (now[id] == null) delete next[id];
      else next[id] = now[id];
    }
    return next;
  };
  return { memories: move(told.memories, before.memories, after.memories), skills: move(told.skills, before.skills, after.skills) };
}

/**
 * Names the conversation a session's transcript holds: the same after a box restart, different after
 * Start fresh. It relies on the first entry never being removed or rewritten except by clearing the
 * transcript.
 */
export function conversationKey(entries: TranscriptEntry[]): string {
  return entries.length === 0 ? "" : `${entries[0].id}@${entries[0].timestampMs}`;
}
