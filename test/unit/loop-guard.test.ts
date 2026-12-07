import assert from "node:assert/strict";
import { test } from "node:test";
import { LoopGuard } from "../../src/box/loop-guard";

const fail = (g: LoopGuard, error = "ENOENT: no such file") => g.record("read_file", { path: "a.txt" }, { ok: false, error, mutating: false });

test("the second identical failure carries a warning", () => {
  const g = new LoopGuard();
  assert.equal(fail(g), null);
  assert.equal(fail(g), "\n\nThis exact call has now failed 2 times with the same error. Change the approach instead of repeating it.");
});

test("after four failures the call is blocked", () => {
  const g = new LoopGuard();
  for (let i = 0; i < 3; i++) {
    fail(g);
    assert.equal(g.blocked("read_file", { path: "a.txt" }), false);
  }
  fail(g);
  assert.equal(g.blocked("read_file", { path: "a.txt" }), true);
  assert.equal(g.blockedCalls, 1);
});

test("argument key order does not matter", () => {
  const g = new LoopGuard();
  g.record("t", { a: 1, b: 2 }, { ok: false, error: "x", mutating: false });
  assert.notEqual(g.record("t", { b: 2, a: 1 }, { ok: false, error: "x", mutating: false }), null);
});

test("nested argument key order does not matter either", () => {
  const g = new LoopGuard();
  g.record("t", { o: { a: 1, b: [{ c: 1, d: 2 }] } }, { ok: false, error: "x", mutating: false });
  assert.notEqual(g.record("t", { o: { b: [{ d: 2, c: 1 }], a: 1 } }, { ok: false, error: "x", mutating: false }), null);
});

test("different arguments or a different tool are another call", () => {
  const g = new LoopGuard();
  fail(g);
  assert.equal(g.record("read_file", { path: "b.txt" }, { ok: false, error: "ENOENT: no such file", mutating: false }), null);
  assert.equal(g.record("list_dir", { path: "a.txt" }, { ok: false, error: "ENOENT: no such file", mutating: false }), null);
});

test("a different error starts the count again", () => {
  const g = new LoopGuard();
  fail(g);
  fail(g);
  assert.equal(fail(g, "EACCES: permission denied"), null);
});

test("errors that differ only after their first 300 characters are the same error", () => {
  const g = new LoopGuard();
  const head = "e".repeat(300);
  fail(g, `${head}one`);
  assert.notEqual(fail(g, `${head}two`), null);
});

test("a success clears that call's count", () => {
  const g = new LoopGuard();
  for (let i = 0; i < 4; i++) fail(g);
  g.record("read_file", { path: "a.txt" }, { ok: true, error: null, mutating: false });
  assert.equal(g.blocked("read_file", { path: "a.txt" }), false);
  assert.equal(fail(g), null, "counting starts again");
});

test("a success that changes nothing leaves other calls' counts", () => {
  const g = new LoopGuard();
  for (let i = 0; i < 4; i++) fail(g);
  g.record("read_file", { path: "b.txt" }, { ok: true, error: null, mutating: false });
  assert.equal(g.blocked("read_file", { path: "a.txt" }), true);
});

test("a successful change clears everything", () => {
  const g = new LoopGuard();
  for (let i = 0; i < 4; i++) fail(g);
  g.record("write_file", { path: "a.txt" }, { ok: true, error: null, mutating: true });
  assert.equal(g.blocked("read_file", { path: "a.txt" }), false);
});

test("a failed change clears nothing", () => {
  const g = new LoopGuard();
  for (let i = 0; i < 4; i++) fail(g);
  g.record("write_file", { path: "a.txt" }, { ok: false, error: "EACCES", mutating: true });
  assert.equal(g.blocked("read_file", { path: "a.txt" }), true);
});

test("newTurn zeroes the blocked count but keeps the failures", () => {
  const g = new LoopGuard();
  for (let i = 0; i < 4; i++) fail(g);
  g.blocked("read_file", { path: "a.txt" });
  g.newTurn();
  assert.equal(g.blockedCalls, 0);
  assert.equal(g.blocked("read_file", { path: "a.txt" }), true);
});
