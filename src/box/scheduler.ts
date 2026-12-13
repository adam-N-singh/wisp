// Cron scheduler: every 30 s, due automations hand their prompt to the harness
// as a user message (source "automation"), and skills with a trigger run on the
// same clock. Each firing is recorded as a run, newest first, keeping the last 20.
// A run whose time passed long ago (the PC asleep, the app closed) is recorded as
// "missed" instead of firing late, unless the automation or skill is set to catch up.
// Nothing fires, and nothing is marked missed, before the box has its model configuration:
// due items wait for it and are then handled as usual, against the time they are handled.
// A fired run is recorded as "ok"; once its turn ends, one that failed becomes "error".
import { randomUUID } from "node:crypto";
import type { AgentId, Automation, AutomationRun, AutomationSpec, Skill } from "../shared/model";
import { describeCron, isValidCron, nextCronRun } from "./cron";
import type { BoxStore } from "./store";

const MAX_RUNS = 20;

export function computeNextRun(automation: Pick<Automation, "isEnabled" | "schedule">, from: number): number | null {
  if (!automation.isEnabled || !isValidCron(automation.schedule)) return null;
  return nextCronRun(automation.schedule, from);
}

/** A skill's trigger in the terms automations use. */
export function skillSchedule(skill: Pick<Skill, "trigger">): Pick<Automation, "isEnabled" | "schedule"> {
  return { isEnabled: skill.trigger?.isEnabled === true, schedule: skill.trigger?.schedule ?? "" };
}

export function buildAutomation(agentId: AgentId, spec: AutomationSpec, existing?: Automation): Automation {
  if (!isValidCron(spec.trigger.schedule)) throw new Error(`Invalid cron schedule "${spec.trigger.schedule}".`);
  const now = Date.now();
  const id = existing?.id ?? randomUUID();
  const catchUp = spec.catchUp ?? existing?.catchUp;
  const deliver = spec.deliver ?? existing?.deliver;
  const automation: Automation = {
    id,
    agentId,
    name: spec.name,
    prompt: spec.prompt,
    isEnabled: spec.isEnabled ?? existing?.isEnabled ?? true,
    createdAt: existing?.createdAt ?? now,
    lastRunAt: existing?.lastRunAt ?? null,
    nextRunAt: null,
    schedule: spec.trigger.schedule,
    trigger: { type: "cron", schedule: spec.trigger.schedule },
    triggerDescription: describeCron(spec.trigger.schedule),
    runs: existing?.runs ?? [],
    ...(catchUp != null ? { catchUp } : {}),
    ...(deliver != null ? { deliver } : {}),
    filePath: `automations/${id}.json`,
    ...(existing?.provenance != null ? { provenance: existing.provenance } : {}),
  };
  automation.nextRunAt = computeNextRun(automation, now);
  return automation;
}

function newRun(id: string, now: number, finishedAt: number, trigger: AutomationRun["trigger"], accepted: boolean): AutomationRun {
  return { id, startedAt: now, finishedAt, status: accepted ? "ok" : "error", trigger, ...(accepted ? {} : { detail: "The agent no longer exists." }) };
}

/**
 * Told once the turn a run started has ended: null when it went through (or was stopped), else
 * why it failed. A turn that never got going (no model configured) counts as failed.
 */
export type RunSettled = (failure: string | null) => void;

/** How late a scheduled run may still fire: half its period, from 2 minutes to 2 hours (2 hours when it has no next run). */
export function missedGraceMs(periodMs: number | null): number {
  if (periodMs == null) return 7_200_000;
  return Math.min(Math.max(periodMs / 2, 120_000), 7_200_000);
}

/** Whether a run due at `dueAt` is now too late to fire: the PC was asleep or the app closed past its grace. */
function isMissed(schedule: Pick<Automation, "isEnabled" | "schedule">, dueAt: number, catchUp: boolean | undefined, now: number): boolean {
  if (catchUp === true) return false;
  const following = computeNextRun(schedule, dueAt);
  return now - dueAt > missedGraceMs(following == null ? null : following - dueAt);
}

/** A run due at `dueAt` that was skipped; it was recorded at `now`. */
function missedRun(dueAt: number, now: number): AutomationRun {
  return { id: randomUUID(), startedAt: dueAt, finishedAt: now, status: "missed", trigger: "schedule", detail: "The app wasn't running at the scheduled time." };
}

/** `runs` with the run `runId` marked failed, or null when it isn't there any more. */
function failRun(runs: AutomationRun[], runId: string, failure: string, now: number): AutomationRun[] | null {
  if (!runs.some((run) => run.id === runId)) return null;
  return runs.map((run) => (run.id === runId ? { ...run, status: "error" as const, finishedAt: now, detail: failure } : run));
}

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: BoxStore,
    /** Starts the automation's turn; false when it couldn't (its agent is gone). `settled` hears how the turn ended. */
    /** Starts an automation's run; `trigger` says whether Run now ("manual") or the schedule started it. */
    private readonly fire: (automation: Automation, settled: RunSettled, trigger: AutomationRun["trigger"]) => boolean,
    private readonly onChanged: (agentId: AgentId) => void,
    private readonly skills: { fire(skill: Skill, trigger: AutomationRun["trigger"], settled: RunSettled): boolean; onChanged(agentId: AgentId): void } | null = null,
    private readonly now: () => number = Date.now,
    /** The box has its model configuration; until then the clock fires nothing and marks nothing missed. */
    private readonly ready: () => boolean = () => true,
  ) {}

  start(): void {
    this.timer ??= setInterval(() => this.tick(), 30_000);
    this.tick();
  }

  stop(): void {
    if (this.timer != null) clearInterval(this.timer);
    this.timer = null;
  }

  /** The box's time zone changed: recompute every enabled automation's and skill's next run from now. */
  reschedule(): void {
    const now = this.now();
    const agents = new Set<AgentId>();
    for (const automation of this.store.listAutomations()) {
      // A run already due stays due: the next tick fires it or records it as missed.
      if (!automation.isEnabled || (automation.nextRunAt != null && automation.nextRunAt <= now)) continue;
      this.store.putAutomation({ ...automation, nextRunAt: computeNextRun(automation, now) });
      agents.add(automation.agentId);
    }
    for (const agentId of agents) this.onChanged(agentId);
    const skillAgents = new Set<AgentId>();
    for (const skill of this.store.listSkills()) {
      if (!skillSchedule(skill).isEnabled || (skill.nextRunAt != null && skill.nextRunAt <= now)) continue;
      this.store.putSkill({ ...skill, nextRunAt: computeNextRun(skillSchedule(skill), now) });
      skillAgents.add(skill.agentId);
    }
    for (const agentId of skillAgents) this.skills?.onChanged(agentId);
  }

  runNow(id: string): boolean {
    const automation = this.store.listAutomations().find((a) => a.id === id);
    if (automation == null) return false;
    this.execute(automation, this.now(), "manual");
    return true;
  }

  runSkillNow(agentId: AgentId, id: string): boolean {
    const skill = this.store.getSkill(agentId, id);
    if (skill == null) return false;
    this.executeSkill(skill, this.now(), "manual");
    return true;
  }

  /** Fires what is due; a run long overdue (and not set to catch up) is recorded as missed instead. */
  tick(): void {
    if (!this.ready()) return;
    const now = this.now();
    for (const automation of this.store.listAutomations()) {
      if (!automation.isEnabled) continue;
      if (automation.nextRunAt == null) {
        const nextRunAt = computeNextRun(automation, now);
        if (nextRunAt != null) this.store.putAutomation({ ...automation, nextRunAt });
        continue;
      }
      if (automation.nextRunAt > now) continue;
      if (isMissed(automation, automation.nextRunAt, automation.catchUp, now)) this.miss(automation, now);
      else this.execute(automation, now, "schedule");
    }
    for (const skill of this.store.listSkills()) {
      const schedule = skillSchedule(skill);
      if (!schedule.isEnabled) continue;
      if (skill.nextRunAt == null) {
        const nextRunAt = computeNextRun(schedule, now);
        if (nextRunAt != null) this.store.putSkill({ ...skill, nextRunAt });
        continue;
      }
      if (skill.nextRunAt > now) continue;
      if (isMissed(schedule, skill.nextRunAt, skill.trigger?.catchUp, now)) this.missSkill(skill, now);
      else this.executeSkill(skill, now, "schedule");
    }
  }

  /** Records a missed run and moves on to the next time; `lastRunAt` stays, since nothing ran. */
  private miss(automation: Automation, now: number): void {
    this.store.putAutomation({ ...automation, nextRunAt: computeNextRun(automation, now), runs: [missedRun(automation.nextRunAt ?? now, now), ...automation.runs].slice(0, MAX_RUNS) });
    this.onChanged(automation.agentId);
  }

  private missSkill(skill: Skill, now: number): void {
    this.store.putSkill({ ...skill, nextRunAt: computeNextRun(skillSchedule(skill), now), runs: [missedRun(skill.nextRunAt ?? now, now), ...skill.runs].slice(0, MAX_RUNS) });
    this.skills?.onChanged(skill.agentId);
  }

  private execute(automation: Automation, now: number, trigger: AutomationRun["trigger"]): void {
    const id = randomUUID();
    const later = this.settledLater((failure) => this.settleAutomation(automation.id, id, failure));
    const run = newRun(id, now, this.now(), trigger, this.fire(automation, later.settled, trigger));
    this.store.putAutomation({ ...automation, lastRunAt: now, nextRunAt: computeNextRun(automation, now), runs: [run, ...automation.runs].slice(0, MAX_RUNS) });
    this.onChanged(automation.agentId);
    later.stored();
  }

  private executeSkill(skill: Skill, now: number, trigger: AutomationRun["trigger"]): void {
    const id = randomUUID();
    const later = this.settledLater((failure) => this.settleSkill(skill.agentId, skill.id, id, failure));
    const run = newRun(id, now, this.now(), trigger, this.skills?.fire(skill, trigger, later.settled) ?? false);
    this.store.putSkill({ ...skill, lastRunAt: now, nextRunAt: computeNextRun(skillSchedule(skill), now), runs: [run, ...skill.runs].slice(0, MAX_RUNS) });
    this.skills?.onChanged(skill.agentId);
    later.stored();
  }

  /**
   * A run's `settled`, which passes what it hears to `apply` once the run is stored: a turn that
   * can't start ends before fire() returns, and what it said waits until then.
   */
  private settledLater(apply: (failure: string | null) => void): { settled: RunSettled; stored(): void } {
    let isStored = false;
    let heard: { failure: string | null } | null = null;
    return {
      settled: (failure) => (isStored ? apply(failure) : (heard = { failure })),
      stored: () => {
        isStored = true;
        if (heard != null) apply(heard.failure);
      },
    };
  }

  /** The turn a run started ended: a failed one is no longer "ok". */
  private settleAutomation(automationId: string, runId: string, failure: string | null): void {
    if (failure == null) return;
    const automation = this.store.listAutomations().find((candidate) => candidate.id === automationId);
    const runs = automation == null ? null : failRun(automation.runs, runId, failure, this.now());
    if (automation == null || runs == null) return;
    this.store.putAutomation({ ...automation, runs });
    this.onChanged(automation.agentId);
  }

  private settleSkill(agentId: AgentId, skillId: string, runId: string, failure: string | null): void {
    if (failure == null) return;
    const skill = this.store.getSkill(agentId, skillId);
    const runs = skill == null ? null : failRun(skill.runs, runId, failure, this.now());
    if (skill == null || runs == null) return;
    this.store.putSkill({ ...skill, runs });
    this.skills?.onChanged(agentId);
  }
}
