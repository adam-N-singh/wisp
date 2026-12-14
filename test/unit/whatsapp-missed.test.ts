// When the worker reports messages an owner sent while it was offline
// (missed.ts), driven with a hand-driven clock and a hand-run inbound queue.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FALLBACK_MS, MissedReporter, QUIET_MS } from "../../src/box/channels/whatsapp-linked/missed";

const A = "15550001@s.whatsapp.net";
const B = "15550002@s.whatsapp.net";

class Clock {
  time = 0;
  private timers: Array<{ at: number; seq: number; fn: () => void }> = [];
  private seq = 0;
  setTimer = (fn: () => void, ms: number): (() => void) => {
    const timer = { at: this.time + ms, seq: this.seq++, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((other) => other !== timer);
    };
  };
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.time = due.at;
      due.fn();
    }
    this.time = end;
  }
}

/** The worker's inbound queue: messages being handled and queued reports run in order, when the test says. */
class Queue {
  items: Array<() => void> = [];
  push = (fn: () => void): void => {
    this.items.push(fn);
  };
  runAll(): void {
    while (this.items.length > 0) this.items.shift()!();
  }
}

function setup(clock = new Clock(), queue = new Queue()) {
  const reports: Array<[string, number]> = [];
  const reporter = new MissedReporter({ setTimer: clock.setTimer, afterQueue: queue.push, report: (chat, count) => reports.push([chat, count]) });
  return { clock, queue, reports, reporter };
}

test("stale messages that arrive after the backlog signal but within the quiet period are in the first note's count", () => {
  const { clock, queue, reports, reporter } = setup();
  reporter.opened();
  reporter.count(A);
  reporter.backlogIn(); // Baileys sends this while it is still decrypting part of the backlog
  clock.advance(3_000);
  reporter.count(A);
  reporter.count(B);
  clock.advance(QUIET_MS - 1);
  queue.runAll();
  assert.deepEqual(reports, [], "the quiet period starts again with each stale message");
  clock.advance(1);
  assert.deepEqual(reports, [], "the report waits for the queue");
  queue.runAll();
  assert.deepEqual(reports, [
    [A, 2],
    [B, 1],
  ]);
});

test("a stale message after a report gives a further note, for the further count only", () => {
  const { clock, queue, reports, reporter } = setup();
  reporter.opened();
  reporter.backlogIn();
  reporter.count(A);
  reporter.count(A);
  clock.advance(QUIET_MS);
  queue.runAll();
  reporter.count(A);
  clock.advance(QUIET_MS);
  queue.runAll();
  assert.deepEqual(reports, [
    [A, 2],
    [A, 1],
  ]);
  clock.advance(60_000);
  queue.runAll();
  assert.equal(reports.length, 2, "nothing more to say");
});

test("the fallback path waits for the quiet period and for the queue, and counts what the queue still held", () => {
  const { clock, queue, reports, reporter } = setup();
  reporter.opened();
  reporter.count(A);
  clock.advance(FALLBACK_MS - 1);
  assert.deepEqual(reports, []);
  clock.advance(1); // no backlog signal: the quiet period starts at the fallback
  // A message still being handled (a download can take two minutes) sits ahead in the queue, and turns out stale.
  queue.push(() => reporter.count(A));
  clock.advance(QUIET_MS);
  assert.deepEqual(reports, []);
  queue.runAll();
  assert.deepEqual(reports, [], "the stale message handled first started a new quiet period");
  clock.advance(QUIET_MS);
  queue.runAll();
  assert.deepEqual(reports, [[A, 2]]);
});

test("a stale message counted while the report waits for the queue is not lost", () => {
  const { clock, queue, reports, reporter } = setup();
  reporter.opened();
  reporter.backlogIn();
  reporter.count(A);
  clock.advance(QUIET_MS); // the report is queued
  reporter.count(A); // handled before it reaches the front
  queue.runAll();
  assert.deepEqual(reports, []);
  clock.advance(QUIET_MS);
  queue.runAll();
  assert.deepEqual(reports, [[A, 2]]);
});

test("nothing is reported before the connection opens; the count is kept for it", () => {
  const { clock, queue, reports, reporter } = setup();
  reporter.backlogIn();
  reporter.count(A);
  clock.advance(QUIET_MS);
  queue.runAll();
  assert.deepEqual(reports, []);
  reporter.opened();
  clock.advance(QUIET_MS);
  queue.runAll();
  assert.deepEqual(reports, [[A, 1]]);
});

test("a report or signal left over from an old connection does nothing to the new one", () => {
  const clock = new Clock();
  const queue = new Queue();
  const old = setup(clock, queue);
  old.reporter.opened();
  old.reporter.backlogIn();
  old.reporter.count(A);
  clock.advance(QUIET_MS); // the old connection's report is queued
  old.reporter.close();

  const next = setup(clock, queue);
  next.reporter.opened();
  next.reporter.count(B);
  queue.runAll(); // the old report runs: it must not report, nor touch the new connection's fallback
  old.reporter.backlogIn();
  old.reporter.count(A);
  old.reporter.opened();
  clock.advance(FALLBACK_MS - 1);
  queue.runAll();
  assert.deepEqual(next.reports, [], "the new connection still waits for its own fallback");
  clock.advance(1 + QUIET_MS);
  queue.runAll();
  assert.deepEqual(old.reports, []);
  assert.deepEqual(next.reports, [[B, 1]]);
});

test("with nothing stale, nothing is reported", () => {
  const { clock, queue, reports, reporter } = setup();
  reporter.opened();
  reporter.backlogIn();
  clock.advance(FALLBACK_MS + QUIET_MS);
  queue.runAll();
  assert.deepEqual(reports, []);
});
