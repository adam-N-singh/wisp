import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildAutomation, missedGraceMs, type RunSettled, Scheduler } from "../../src/box/scheduler";
import { startBoxHost } from "../../src/box/host";
import { buildSkill } from "../../src/box/skills";
import { BoxStore } from "../../src/box/store";
import type { BoxModelConfig } from "../../src/shared/edges";
import type { AgentSummary, Automation } from "../../src/shared/model";

const dirs: string[] = [];
const stores: BoxStore[] = [];
after(() => {
  stores.forEach((store) => store.close());
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

// Local times: cron runs in local time.
const DAY1_0900 = new Date(2026, 0, 1, 9, 0).getTime();
const DAY4_1030 = new Date(2026, 0, 4, 10, 30).getTime();
const DAY5_0900 = new Date(2026, 0, 5, 9, 0).getTime();
const DAILY = "0 9 * * *";

/**
 * A store with one automation (daily unless `schedule` says) due at day 1 09:00, and a scheduler
 * whose clock reads `clock.now` and which is ready while `clock.ready`. Each run's `settled` is kept.
 */
function setup(now: number, catchUp?: boolean, schedule = DAILY) {
  const dir = mkdtempSync(join(tmpdir(), "wisp-scheduler-"));
  dirs.push(dir);
  const store = new BoxStore(dir);
  stores.push(store);
  const automation = buildAutomation("a1", { name: "Briefing", prompt: "Brief me.", trigger: { type: "cron", schedule }, ...(catchUp != null ? { catchUp } : {}) });
  store.putAutomation({ ...automation, nextRunAt: DAY1_0900 });
  let fired = 0;
  const changed: string[] = [];
  const settles: RunSettled[] = [];
  const clock = { now, ready: true, accept: true };
  const scheduler = new Scheduler(store, (_, settled) => (fired++, settles.push(settled), clock.accept), (agentId) => changed.push(agentId), null, () => clock.now, () => clock.ready);
  return { store, scheduler, fired: () => fired, changed, settles, clock };
}

test("missedGraceMs", () => {
  assert.equal(missedGraceMs(60_000), 120_000); // every minute: the 2-minute floor
  assert.equal(missedGraceMs(3_600_000), 1_800_000); // hourly: half an hour
  assert.equal(missedGraceMs(86_400_000), 7_200_000); // daily: the 2-hour cap
  assert.equal(missedGraceMs(null), 7_200_000);
});

test("a daily automation three days overdue is recorded as missed once and not fired", () => {
  const { store, scheduler, fired, changed } = setup(DAY4_1030);
  scheduler.tick();
  scheduler.tick();
  assert.equal(fired(), 0);
  const [automation] = store.listAutomations();
  assert.equal(automation.runs.length, 1);
  assert.deepEqual(
    { status: automation.runs[0].status, trigger: automation.runs[0].trigger, startedAt: automation.runs[0].startedAt, finishedAt: automation.runs[0].finishedAt, detail: automation.runs[0].detail },
    { status: "missed", trigger: "schedule", startedAt: DAY1_0900, finishedAt: DAY4_1030, detail: "The app wasn't running at the scheduled time." },
  );
  assert.equal(automation.nextRunAt, DAY5_0900);
  assert.ok(automation.nextRunAt! > DAY4_1030, "its next run is in the future");
  assert.equal(automation.lastRunAt, null, "a missed run does not count as a run");
  assert.deepEqual(changed, ["a1"]);
});

test("an automation one hour overdue still fires", () => {
  const now = DAY1_0900 + 3_600_000;
  const { store, scheduler, fired } = setup(now);
  scheduler.tick();
  assert.equal(fired(), 1);
  const [automation] = store.listAutomations();
  assert.equal(automation.runs[0].status, "ok");
  assert.equal(automation.runs[0].finishedAt, now, "from the scheduler's clock");
  assert.equal(automation.lastRunAt, now);
  assert.equal(automation.nextRunAt, new Date(2026, 0, 2, 9, 0).getTime(), "its next run moves on");
});

test("an hourly automation fires up to half an hour late, and is missed a millisecond after", () => {
  const onTime = setup(DAY1_0900 + 1_800_000, undefined, "0 * * * *");
  onTime.scheduler.tick();
  assert.equal(onTime.fired(), 1);
  const late = setup(DAY1_0900 + 1_800_001, undefined, "0 * * * *");
  late.scheduler.tick();
  assert.equal(late.fired(), 0);
  assert.equal(late.store.listAutomations()[0].runs[0].status, "missed");
});

test("before the box has its configuration nothing fires and nothing is missed; once it has, due runs are handled then", () => {
  const { store, scheduler, fired, clock } = setup(DAY1_0900 + 60_000, true);
  clock.ready = false;
  scheduler.tick();
  assert.equal(fired(), 0);
  assert.equal(store.listAutomations()[0].runs.length, 0);
  assert.equal(store.listAutomations()[0].nextRunAt, DAY1_0900, "still due");
  scheduler.reschedule();
  assert.equal(store.listAutomations()[0].nextRunAt, DAY1_0900, "a new time zone leaves a due run due");
  clock.ready = true;
  clock.now = DAY1_0900 + 120_000;
  scheduler.tick();
  assert.equal(fired(), 1);
  assert.equal(store.listAutomations()[0].runs[0].startedAt, DAY1_0900 + 120_000, "measured against when it was handled");

  // Not set to catch up, and long overdue by the time the configuration arrives: missed, at the time it was due.
  const overdue = setup(DAY4_1030);
  overdue.clock.ready = false;
  overdue.scheduler.tick();
  assert.equal(overdue.store.listAutomations()[0].runs.length, 0);
  overdue.clock.ready = true;
  overdue.scheduler.tick();
  assert.deepEqual([overdue.store.listAutomations()[0].runs[0].status, overdue.store.listAutomations()[0].runs[0].startedAt], ["missed", DAY1_0900]);
});

test("a run whose turn fails is recorded as an error, at once or later; one that goes through stays ok", () => {
  // The turn fails before fire() returns (no model configured).
  const now = DAY1_0900 + 60_000;
  const store = setup(now).store;
  const scheduler = new Scheduler(store, (_, settled) => (settled("No model is configured."), true), () => undefined, null, () => now);
  scheduler.tick();
  const [failedAtOnce] = store.listAutomations()[0].runs;
  assert.deepEqual([failedAtOnce.status, failedAtOnce.detail], ["error", "No model is configured."]);

  const later = setup(now);
  later.scheduler.tick();
  assert.equal(later.store.listAutomations()[0].runs[0].status, "ok");
  later.clock.now = now + 5_000;
  later.settles[0]("The model provider is busy.");
  const [failedLater] = later.store.listAutomations()[0].runs;
  assert.deepEqual([failedLater.status, failedLater.detail, failedLater.finishedAt], ["error", "The model provider is busy.", now + 5_000]);

  const fine = setup(now);
  fine.scheduler.tick();
  fine.settles[0](null);
  assert.equal(fine.store.listAutomations()[0].runs[0].status, "ok");
});

test("catchUp fires however late it is", () => {
  const { store, scheduler, fired } = setup(DAY4_1030, true);
  scheduler.tick();
  assert.equal(fired(), 1);
  const [automation] = store.listAutomations();
  assert.equal(automation.runs[0].status, "ok");
  assert.equal(automation.nextRunAt, DAY5_0900);
});

test("a scheduled skill is treated the same way", () => {
  const { store } = setup(DAY4_1030);
  store.putAutomation({ ...store.listAutomations()[0], isEnabled: false });
  const skill = store.putSkill({ ...buildSkill("a1", { name: "Standup", description: "Use for standup notes.", body: "STEPS", trigger: { isEnabled: true, schedule: DAILY } }, []), nextRunAt: DAY1_0900 });
  let fired = 0;
  const changed: string[] = [];
  const scheduler = new Scheduler(store, () => true, () => undefined, { fire: () => (fired++, true), onChanged: (agentId) => changed.push(agentId) }, () => DAY4_1030);
  scheduler.tick();
  scheduler.tick();
  assert.equal(fired, 0);
  const saved = store.getSkill("a1", skill.id)!;
  assert.equal(saved.runs.length, 1);
  assert.equal(saved.runs[0].status, "missed");
  assert.equal(saved.nextRunAt, DAY5_0900);
  assert.equal(saved.lastRunAt, null);
  assert.deepEqual(changed, ["a1"]);
});

test("a scheduled skill set to catch up fires however late it is", () => {
  const { store } = setup(DAY4_1030);
  store.putAutomation({ ...store.listAutomations()[0], isEnabled: false });
  const skill = store.putSkill({ ...buildSkill("a1", { name: "Standup", description: "Use for standup notes.", body: "STEPS", trigger: { isEnabled: true, schedule: DAILY, catchUp: true } }, []), nextRunAt: DAY1_0900 });
  let fired = 0;
  const scheduler = new Scheduler(store, () => true, () => undefined, { fire: () => (fired++, true), onChanged: () => undefined }, () => DAY4_1030);
  scheduler.tick();
  assert.equal(fired, 1);
  assert.equal(store.getSkill("a1", skill.id)!.runs[0].status, "ok");
});

test("a scheduled skill whose turn fails is recorded as an error", () => {
  const { store } = setup(DAY4_1030);
  store.putAutomation({ ...store.listAutomations()[0], isEnabled: false });
  const skill = store.putSkill({ ...buildSkill("a1", { name: "Standup", description: "Use for standup notes.", body: "STEPS", trigger: { isEnabled: true, schedule: DAILY, catchUp: true } }, []), nextRunAt: DAY1_0900 });
  let later: RunSettled | null = null;
  const scheduler = new Scheduler(store, () => true, () => undefined, { fire: (_, __, settled) => ((later = settled), true), onChanged: () => undefined }, () => DAY4_1030);
  scheduler.tick();
  assert.equal(store.getSkill("a1", skill.id)!.runs[0].status, "ok");
  later!("Stopped: the agent kept repeating a step that fails.");
  assert.deepEqual([store.getSkill("a1", skill.id)!.runs[0].status, store.getSkill("a1", skill.id)!.runs[0].detail], ["error", "Stopped: the agent kept repeating a step that fails."]);
});

test("buildAutomation keeps catchUp, and buildSkill keeps it on the trigger", () => {
  const spec = { name: "Briefing", prompt: "Brief me.", trigger: { type: "cron" as const, schedule: DAILY } };
  assert.equal(buildAutomation("a1", { ...spec, catchUp: true }).catchUp, true);
  assert.equal(buildAutomation("a1", { ...spec, catchUp: false }).catchUp, false);
  assert.equal(buildAutomation("a1", spec).catchUp, undefined);
  const skill = buildSkill("a1", { name: "Standup", description: "Use for standup notes.", body: "STEPS", trigger: { isEnabled: true, schedule: DAILY, catchUp: true } }, []);
  assert.equal(skill.trigger?.catchUp, true);
  assert.equal(buildSkill("a1", { name: "Standup", description: "d", body: "STEPS", trigger: { isEnabled: true, schedule: DAILY } }, []).trigger?.catchUp, undefined);
});

test("buildAutomation keeps deliver, through an edit without it and the enable toggle; buildSkill keeps it on the trigger", () => {
  const spec = { name: "Briefing", prompt: "Brief me.", trigger: { type: "cron" as const, schedule: DAILY } };
  const phone = buildAutomation("a1", { ...spec, deliver: "phone" });
  assert.equal(phone.deliver, "phone");
  assert.equal(buildAutomation("a1", { ...spec, deliver: "both" }).deliver, "both");
  assert.equal(buildAutomation("a1", spec).deliver, undefined);
  assert.equal(buildAutomation("a1", { ...spec, prompt: "Brief me again." }, phone).deliver, "phone", "an edit that leaves it out keeps it");
  assert.equal(buildAutomation("a1", { ...spec, deliver: "app" }, phone).deliver, "app", "an edit that sets it changes it");
  // As the host's enable toggle rebuilds it.
  assert.equal(buildAutomation("a1", { name: phone.name, prompt: phone.prompt, trigger: phone.trigger, isEnabled: false }, phone).deliver, "phone");
  const skill = buildSkill("a1", { name: "Standup", description: "Use for standup notes.", body: "STEPS", trigger: { isEnabled: true, schedule: DAILY, catchUp: true, deliver: "both" } }, []);
  assert.equal(skill.trigger?.deliver, "both");
  assert.equal(buildSkill("a1", { name: "Standup", description: "d", body: "STEPS", trigger: { isEnabled: true, schedule: DAILY } }, []).trigger?.deliver, undefined);
  // As the app's skill editor saves it: the trigger without deliver.
  const edited = buildSkill("a1", { name: "Standup", description: "Use for standup notes.", body: "OTHER STEPS", trigger: { isEnabled: true, schedule: DAILY, catchUp: false } }, [], skill);
  assert.equal(edited.trigger?.deliver, "both", "an edit that leaves it out keeps it");
  assert.equal(edited.trigger?.catchUp, false);
  assert.equal(buildSkill("a1", { name: "Standup", description: "d", body: "STEPS", trigger: { isEnabled: true, schedule: DAILY, deliver: "app" } }, [], skill).trigger?.deliver, "app", "an edit that sets it changes it");
  // As the app's enable toggle saves it: the whole trigger, turned off.
  assert.equal(buildSkill("a1", { name: "Standup", description: "d", body: "STEPS", trigger: { ...skill.trigger!, isEnabled: false } }, [], skill).trigger?.deliver, "both");
  assert.equal(buildSkill("a1", { name: "Standup", description: "d", body: "STEPS", trigger: null }, [], skill).trigger, null, "no schedule: nothing to deliver");
});

test("a skill's deliver survives a reload of the store", () => {
  const dir = mkdtempSync(join(tmpdir(), "wisp-scheduler-"));
  dirs.push(dir);
  const store = new BoxStore(dir);
  const skill = store.putSkill(buildSkill("a1", { name: "Standup", description: "Use for standup notes.", body: "STEPS", trigger: { isEnabled: true, schedule: DAILY, deliver: "phone" } }, []));
  const automation = store.putAutomation(buildAutomation("a1", { name: "Briefing", prompt: "Brief me.", trigger: { type: "cron", schedule: DAILY }, deliver: "both" }));
  store.close();
  const reloaded = new BoxStore(dir);
  stores.push(reloaded);
  assert.equal(reloaded.getSkill("a1", skill.id)?.trigger?.deliver, "phone");
  assert.equal(reloaded.listAutomations("a1").find((found) => found.id === automation.id)?.deliver, "both");
});

test("a skill's catchUp survives a reload of the store", () => {
  const dir = mkdtempSync(join(tmpdir(), "wisp-scheduler-"));
  dirs.push(dir);
  const store = new BoxStore(dir);
  const skill = store.putSkill(buildSkill("a1", { name: "Standup", description: "Use for standup notes.", body: "STEPS", trigger: { isEnabled: true, schedule: DAILY, catchUp: true } }, []));
  store.close();
  const reloaded = new BoxStore(dir);
  stores.push(reloaded);
  assert.equal(reloaded.getSkill("a1", skill.id)?.trigger?.catchUp, true);
});

// ---- the box on this PC: its model configuration arrives after it starts -------------------

function agentRow(id: string): AgentSummary {
  const now = Date.now();
  return {
    id, name: "Tester", description: "", path: "", origin: "user", isGroup: false, memberIds: [], isActive: false, createdAt: now, updatedAt: now,
    isRunning: false, isComposingMessage: false, awaitingUserResponse: null, hasUnread: false, lastMessageId: null, lastEntry: null,
    notificationsEnabled: true, notifyOnUpdatesEnabled: true, avatarDataUrl: null, instructions: "", model: null, isPinned: false,
  };
}

const MOCK_MODELS: BoxModelConfig = { defaultModel: { provider: "mock", model: "mock-1" }, reasoningEffort: "default", temperature: null, xai: null, openai: null, anthropic: null, custom: null, claudeCode: null };

/** A box started with no configuration over a folder holding an agent and an overdue automation set to catch up. */
async function bootWithOverdue() {
  const dir = mkdtempSync(join(tmpdir(), "wisp-scheduler-host-"));
  dirs.push(dir);
  const seed = new BoxStore(dir);
  seed.putAgent(agentRow("a1"));
  const automation = buildAutomation("a1", { name: "Briefing", prompt: "Brief me.", trigger: { type: "cron", schedule: DAILY }, catchUp: true });
  seed.putAutomation({ ...automation, nextRunAt: Date.now() - 3_600_000 });
  seed.close();
  const token = "t".repeat(40);
  const box = await startBoxHost({
    dataDir: dir,
    version: "test",
    token,
    host: "127.0.0.1",
    port: 0,
    bridgeListener: "shared",
    refreshChatGptToken: async () => {
      throw new Error("not used");
    },
    mcpAuth: { accessToken: async () => null, forget: async () => undefined },
    log: () => undefined,
  });
  const automations = async (): Promise<Automation[]> => {
    const response = await fetch(`http://127.0.0.1:${box.port}/api/listAgentAutomations`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ id: "a1" }) });
    return (await response.json()) as Automation[];
  };
  return { box, dir, automations };
}

test("a box waits for its model configuration before it runs what is overdue", async () => {
  const { box, dir, automations } = await bootWithOverdue();
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await automations())[0].runs.length, 0, "nothing fired before the configuration");
    box.configure({ models: MOCK_MODELS, workspaceRoot: join(dir, "workspaces"), cloud: null });
    await until(async () => (await automations())[0].runs.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await automations())[0].runs[0].status, "ok");
  } finally {
    box.close();
  }
});

test("a fired run whose turn can't use a model is recorded as an error", async () => {
  const { box, dir, automations } = await bootWithOverdue();
  try {
    // xAI is the default but isn't connected.
    box.configure({ models: { ...MOCK_MODELS, defaultModel: { provider: "xai", model: "grok-4.7" } }, workspaceRoot: join(dir, "workspaces"), cloud: null });
    await until(async () => (await automations())[0].runs[0]?.status === "error");
    assert.match((await automations())[0].runs[0].detail ?? "", /xAI isn't connected/);
  } finally {
    box.close();
  }
});

async function until(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("an automation's run is fired with its trigger: \"schedule\" when due, \"manual\" from Run now", () => {
  const dir = mkdtempSync(join(tmpdir(), "wisp-scheduler-"));
  dirs.push(dir);
  const store = new BoxStore(dir);
  stores.push(store);
  const automation = buildAutomation("a1", { name: "Briefing", prompt: "Brief me.", trigger: { type: "cron", schedule: DAILY } });
  store.putAutomation({ ...automation, nextRunAt: DAY1_0900 });
  const triggers: unknown[] = [];
  const scheduler = new Scheduler(store, (_automation, _settled, trigger) => (triggers.push(trigger), true), () => undefined, null, () => DAY1_0900 + 1_000, () => true);
  scheduler.tick();
  assert.equal(scheduler.runNow(automation.id), true);
  assert.deepEqual(triggers, ["schedule", "manual"]);
});
