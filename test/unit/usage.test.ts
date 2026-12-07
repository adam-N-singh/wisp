import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { UsageLog } from "../../src/box/usage";
import type { UsageKind, UsageRow } from "../../src/shared/model";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wisp-usage-test-"));
  dirs.push(dir);
  return join(dir, "usage");
}

const row = (at: number, agentId: string, kind: UsageKind, input: number, cached: number, tools: string[] = []): UsageRow => ({
  at,
  agentId,
  sessionId: "",
  kind,
  provider: "custom",
  model: "m",
  input,
  output: 10,
  cached,
  tools,
});

/** Three rows across November and December 2026. */
function threeRows(dir: string): UsageLog {
  const log = new UsageLog(dir);
  log.append(row(Date.UTC(2026, 10, 30, 12), "a1", "chat", 1_000, 800, ["read_file", "read_file"]));
  log.append(row(Date.UTC(2026, 11, 1, 12), "a1", "automation", 500, 0, ["web_fetch"]));
  log.append(row(Date.UTC(2026, 11, 1, 13), "a2", "chat", 200, 100));
  return log;
}

test("rows are summed by agent, day, kind and model", () => {
  const dir = freshDir();
  const log = threeRows(dir);
  const s = log.summary(Date.UTC(2026, 10, 1), Date.UTC(2026, 11, 31));
  assert.deepEqual(s.totals, { steps: 3, input: 1_700, output: 30, cached: 900 });
  assert.deepEqual(
    s.byAgent.find((a) => a.agentId === "a1"),
    { agentId: "a1", steps: 2, input: 1_500, output: 20, cached: 800 },
  );
  assert.deepEqual(s.byKind.map((k) => k.kind).sort(), ["automation", "chat"]);
  assert.deepEqual(s.byModel, [{ model: "custom:m", steps: 3, input: 1_700, output: 30, cached: 900 }]);
  assert.deepEqual(s.tools[0], { name: "read_file", calls: 2 });
  assert.deepEqual(s.tools, [
    { name: "read_file", calls: 2 },
    { name: "web_fetch", calls: 1 },
  ]);
  assert.equal(readdirSync(dir).sort().join(), "2026-11.jsonl,2026-12.jsonl");
});

test("rows are summed by the day of the box's time zone, oldest first", () => {
  // Built from local times, so the days are the same wherever the test runs.
  const log = new UsageLog(freshDir());
  log.append(row(new Date(2026, 10, 30, 23, 30).getTime(), "a1", "chat", 100, 0));
  log.append(row(new Date(2026, 11, 1, 0, 30).getTime(), "a1", "chat", 200, 0));
  log.append(row(new Date(2026, 11, 1, 22, 0).getTime(), "a1", "chat", 300, 0));
  const s = log.summary(new Date(2026, 10, 1).getTime(), new Date(2026, 11, 31).getTime());
  assert.deepEqual(s.byDay, [
    { day: "2026-11-30", steps: 1, input: 100, output: 10, cached: 0 },
    { day: "2026-12-01", steps: 2, input: 500, output: 20, cached: 0 },
  ]);
});

test("a row appended after a line cut off mid-write starts a line of its own", () => {
  const dir = freshDir();
  const log = new UsageLog(dir);
  const at = Date.UTC(2026, 11, 4, 12);
  log.append(row(at, "a1", "chat", 100, 0));
  appendFileSync(join(dir, "2026-12.jsonl"), '{"at":1,"agentId":"a1","ki');
  log.append(row(at + 1, "a1", "chat", 200, 0));
  const s = log.summary(at, at + 2);
  assert.deepEqual(s.totals, { steps: 2, input: 300, output: 20, cached: 0 }, "only the cut-off line is lost");
});

test("a range leaves out rows outside it", () => {
  const log = threeRows(freshDir());
  const s = log.summary(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 31));
  assert.equal(s.totals.steps, 2);
  assert.deepEqual(s.totals, { steps: 2, input: 700, output: 20, cached: 100 });
  // The end is left out: a row exactly at it isn't counted.
  assert.equal(log.summary(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 1, 13)).totals.steps, 1);
});

test("a damaged line is skipped", () => {
  const dir = freshDir();
  const log = threeRows(dir);
  appendFileSync(join(dir, "2026-12.jsonl"), "not json\n");
  appendFileSync(join(dir, "2026-12.jsonl"), `${JSON.stringify({ at: "soon" })}\n`);
  const s = log.summary(Date.UTC(2026, 10, 1), Date.UTC(2026, 11, 31));
  assert.equal(s.totals.steps, 3);
});

test("an empty log sums to nothing", () => {
  const s = new UsageLog(freshDir()).summary(0, Date.now() + 1);
  assert.deepEqual(s, { totals: { steps: 0, input: 0, output: 0, cached: 0 }, byAgent: [], byDay: [], byKind: [], byModel: [], tools: [] });
});
