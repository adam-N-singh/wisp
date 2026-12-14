import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelError } from "../../src/box/models/types";
import { watchdogFor, watched } from "../../src/box/models/watchdog";

async function* slow(gapsMs: number[]) {
  for (const [i, gap] of gapsMs.entries()) {
    await new Promise((r) => setTimeout(r, gap));
    yield i;
  }
}
async function* never() {
  await new Promise(() => undefined);
  yield 0;
}

test("events pass through when they keep coming", async () => {
  const seen: number[] = [];
  for await (const n of watched(slow([5, 5, 5]), { firstEventMs: 1_000, idleMs: 1_000 }, () => assert.fail("aborted"), "p")) seen.push(n);
  assert.deepEqual(seen, [0, 1, 2]);
});

test("a stream that never starts is aborted", async () => {
  let aborted = 0;
  await assert.rejects(
    async () => {
      for await (const _ of watched(never(), { firstEventMs: 30, idleMs: 1_000 }, () => aborted++, "p")) void _;
    },
    (e: any) => e instanceof ModelError && e.status === 408 && e.code === "first-event-timeout" && e.provider === "p",
  );
  assert.equal(aborted, 1);
});

test("a stream that goes silent part-way is aborted", async () => {
  let aborted = 0;
  await assert.rejects(
    async () => {
      for await (const _ of watched(slow([5, 600]), { firstEventMs: 1_000, idleMs: 100 }, () => aborted++, "p")) void _;
    },
    (e: any) => e instanceof ModelError && e.status === 408 && e.code === "stall",
  );
  assert.equal(aborted, 1);
});

test("the messages give each limit in whole seconds", async () => {
  async function* oneThenNever() {
    yield 0;
    await new Promise(() => undefined);
  }
  const drain = async (stream: AsyncGenerator<number>) => {
    for await (const _ of stream) void _;
  };
  await Promise.all([
    assert.rejects(drain(watched(never(), { firstEventMs: 2_000, idleMs: 100 }, () => undefined, "p")), (e: any) => e.body === "The model sent nothing for 2 seconds."),
    assert.rejects(drain(watched(oneThenNever(), { firstEventMs: 100, idleMs: 2_000 }, () => undefined, "p")), (e: any) => e.body === "The model went silent for 2 seconds."),
  ]);
});

test("an error from the stream passes through and nothing is aborted", async () => {
  async function* broken() {
    yield 1;
    throw new Error("broke");
  }
  const seen: number[] = [];
  await assert.rejects(
    async () => {
      for await (const n of watched(broken(), { firstEventMs: 1_000, idleMs: 1_000 }, () => assert.fail("aborted"), "p")) seen.push(n);
    },
    /broke/,
  );
  assert.deepEqual(seen, [1]);
});

test("leaving early ends the stream it watches", async () => {
  let ended = false;
  async function* endless() {
    try {
      for (let i = 0; ; i++) yield i;
    } finally {
      ended = true;
    }
  }
  for await (const n of watched(endless(), { firstEventMs: 1_000, idleMs: 1_000 }, () => assert.fail("aborted"), "p")) if (n === 2) break;
  assert.equal(ended, true);
});

test("the time the consumer takes with an event is not counted", async () => {
  const seen: number[] = [];
  for await (const n of watched(slow([0, 0]), { firstEventMs: 1_000, idleMs: 100 }, () => assert.fail("aborted"), "p")) {
    seen.push(n);
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.deepEqual(seen, [0, 1]);
});

test("watchdogFor allows longer silence, before the first event and between events, at high effort", () => {
  assert.equal(watchdogFor({ kind: "mock", ref: { provider: "mock", model: "m" } }).idleMs, 120_000);
  assert.equal(watchdogFor({ kind: "mock", ref: { provider: "mock", model: "m" } }).firstEventMs, 90_000);
  assert.equal(watchdogFor({ kind: "anthropic", ref: { provider: "anthropic", model: "m" }, apiKey: "", effort: "high" }).idleMs, 300_000);
  assert.equal(watchdogFor({ kind: "anthropic", ref: { provider: "anthropic", model: "m" }, apiKey: "", effort: "high" }).firstEventMs, 300_000);
  assert.equal(watchdogFor({ kind: "anthropic", ref: { provider: "anthropic", model: "m" }, apiKey: "", effort: "medium" }).idleMs, 120_000);
  assert.equal(watchdogFor({ kind: "anthropic", ref: { provider: "anthropic", model: "m" }, apiKey: "", effort: "medium" }).firstEventMs, 90_000);
});
