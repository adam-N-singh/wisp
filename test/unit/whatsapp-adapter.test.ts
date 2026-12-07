// The WhatsApp adapter, driven with a fake worker and a hand-driven clock.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { writeSealed } from "../../src/box/channels/sealed";
import {
  DETAILS,
  PAIRING_TIMEOUT_MS,
  RECONNECT_MS,
  SEND_TIMEOUT_MS,
  WhatsAppLinked,
  type WorkerHandle,
} from "../../src/box/channels/whatsapp-linked/adapter";
import type { ToWorker } from "../../src/box/channels/whatsapp-linked/protocol";
import type { ChannelStatus, ChatRef, InboundMessage } from "../../src/shared/channels";

const OWNER = "15550001@s.whatsapp.net";
const STRANGER = "19990000@s.whatsapp.net";
const SELF = "15551234@s.whatsapp.net";
const SELF_LID = "987654321098765@lid";
const owner: ChatRef = { channel: "whatsapp-linked", chat: OWNER };

class FakeWorker implements WorkerHandle {
  received: ToWorker[] = [];
  killed = false;
  /** On "stop" or "logout": emit this auth (stop only) and exit, as the real worker does. */
  autoExit = true;
  finalAuth: string | null = null;
  private messageFns: Array<(message: unknown) => void> = [];
  private exitFns: Array<(code: number | null) => void> = [];
  send(message: ToWorker): void {
    this.received.push(message);
    if (this.autoExit && (message.type === "stop" || message.type === "logout")) {
      queueMicrotask(() => {
        if (message.type === "stop" && this.finalAuth) this.emit({ type: "auth", auth: this.finalAuth });
        this.exit(0);
      });
    }
  }
  onMessage(fn: (message: unknown) => void): void {
    this.messageFns.push(fn);
  }
  onExit(fn: (code: number | null) => void): void {
    this.exitFns.push(fn);
  }
  kill(): void {
    this.killed = true;
  }
  emit(message: unknown): void {
    for (const fn of this.messageFns) fn(message);
  }
  exit(code: number | null): void {
    for (const fn of this.exitFns) fn(code);
  }
  sent(type: ToWorker["type"]): ToWorker[] {
    return this.received.filter((message) => message.type === type);
  }
}

class Clock {
  time = 1_000_000;
  private timers: Array<{ at: number; seq: number; fn: () => void }> = [];
  private seq = 0;
  now = (): number => this.time;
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

let dir: string;
let attachments: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wisp-wa-adapter-"));
  attachments = join(dir, "attachments");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function setup(options: { mode?: "dedicated" | "self"; owners?: string[]; key?: Buffer | null; onStatus?: (adapter: WhatsAppLinked, status: ChannelStatus) => void } = {}) {
  const workers: FakeWorker[] = [];
  const clock = new Clock();
  const statuses: ChannelStatus[] = [];
  const inbound: InboundMessage[] = [];
  const logs: string[] = [];
  const owners = [...(options.owners ?? [OWNER])];
  const key = options.key === undefined ? randomBytes(32) : options.key;
  const adapter = new WhatsAppLinked({
    dir,
    key,
    mode: () => options.mode ?? "dedicated",
    isOwner: (chat) => owners.includes(chat),
    owners: () => [...owners],
    spawnWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    attachmentsDir: attachments,
    now: clock.now,
    setTimer: clock.setTimer,
    log: (line) => logs.push(line),
  });
  const ctx = {
    onInbound: (message: InboundMessage) => inbound.push(message),
    onStatus: (status: ChannelStatus) => {
      statuses.push(status);
      options.onStatus?.(adapter, status);
    },
  };
  return { adapter, workers, clock, statuses, inbound, logs, owners, key, ctx };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const sessionFile = () => join(dir, "session.bin");
const start = (auth: string | null, mode: "dedicated" | "self" = "dedicated", owners = [OWNER]) => ({ type: "start", auth, mode, owners, pairingUntil: null });
const open = (number = "15551234", ownIds = [SELF, SELF_LID]) => ({ type: "open", number, ownIds });
const text = (chat: string, body: string, over: Partial<InboundMessage> = {}) => ({
  type: "message",
  message: { chat, sender: chat.split("@")[0], fromMe: false, id: `id-${body.length}-${chat.length}`, timestampMs: 1, text: body, ...over },
});

/** An adapter connected with a stored session "SESSION-1". */
async function connected(options: Parameters<typeof setup>[0] = {}) {
  const env = setup(options);
  writeSealed(sessionFile(), env.key, { auth: "SESSION-1" });
  await env.adapter.start(env.ctx);
  env.workers[0].emit(open());
  return env;
}

// ---- linking and the session ----

test("with no stored session it stays off until linked", async () => {
  const { adapter, workers, ctx } = setup();
  await adapter.start(ctx);
  assert.equal(adapter.status().state, "off");
  assert.equal(workers.length, 0);
  adapter.link();
  assert.deepEqual(workers[0].received[0], start(null));
  workers[0].emit({ type: "qr", qr: "QR1" });
  assert.deepEqual(adapter.status(), { state: "pairing", qr: "QR1" });
});

test("the session is sealed on disk and reused after a restart", async () => {
  const first = setup();
  await first.adapter.start(first.ctx);
  first.adapter.link();
  first.workers[0].emit({ type: "auth", auth: "SESSION-0" });
  assert.equal(existsSync(sessionFile()), false, "nothing is written before the link opens");
  first.workers[0].emit(open());
  assert.deepEqual(first.adapter.status(), { state: "connected", number: "15551234" });
  first.workers[0].finalAuth = "SESSION-1";
  await first.adapter.stop();
  assert.deepEqual(first.workers[0].sent("stop"), [{ type: "stop" }]);
  assert.ok(!readFileSync(sessionFile()).includes("SESSION-1"));

  const second = setup({ key: first.key });
  await second.adapter.start(second.ctx);
  assert.deepEqual(second.workers[0].received[0], start("SESSION-1"));
});

test("a sealed session this PC has no key for is left alone until linking again replaces it", async () => {
  writeSealed(sessionFile(), randomBytes(32), { auth: "OLD" });
  const before = readFileSync(sessionFile());
  const { adapter, workers, ctx } = setup({ key: null });
  await adapter.start(ctx);
  assert.deepEqual(adapter.status(), { state: "error", detail: DETAILS.noKey, reason: "unreadable" });
  assert.equal(workers.length, 0);
  assert.deepEqual(readFileSync(sessionFile()), before);
  adapter.link();
  assert.deepEqual(workers[0].received[0], start(null));
  workers[0].emit({ type: "auth", auth: "NEW-SESSION" });
  workers[0].emit(open());
  assert.equal(adapter.status().state, "connected");
  assert.deepEqual(JSON.parse(readFileSync(sessionFile(), "utf8")), { auth: "NEW-SESSION" });
});

/** Session files that exist but can't be read with the key `setup()` gives (written into `sessionFile()`). */
const BAD_SESSIONS: Array<[string, () => void]> = [
  ["sealed with another key", () => writeSealed(sessionFile(), randomBytes(32), { auth: "OTHER" })],
  ["not JSON", () => writeFileSync(sessionFile(), "{ not json")],
  ["JSON of another shape", () => writeFileSync(sessionFile(), JSON.stringify({ session: "S" }))],
  ["an empty session", () => writeFileSync(sessionFile(), JSON.stringify({ auth: "" }))],
  [
    "sealed and cut short",
    () => {
      writeSealed(sessionFile(), randomBytes(32), { auth: "S" });
      writeFileSync(sessionFile(), readFileSync(sessionFile()).subarray(0, 20));
    },
  ],
];

for (const [what, write] of BAD_SESSIONS) {
  test(`a session file that can't be read (${what}) is an "unreadable" error, logged once, and left as it is`, async () => {
    write();
    const before = readFileSync(sessionFile());
    const { adapter, workers, ctx, logs } = setup();
    await adapter.start(ctx);
    assert.deepEqual(adapter.status(), { state: "error", detail: DETAILS.noKey, reason: "unreadable" });
    assert.equal(workers.length, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^whatsapp: the saved session/);
    await adapter.stop();
    assert.deepEqual(readFileSync(sessionFile()), before, "not written over on start or stop");
  });
}

test("a stored session starts as \"connecting\" until its worker opens", async () => {
  const { adapter, workers, ctx, key } = setup();
  writeSealed(sessionFile(), key, { auth: "SESSION-1" });
  await adapter.start(ctx);
  assert.deepEqual(adapter.status(), { state: "off", detail: DETAILS.connecting, reason: "connecting" });
  workers[0].emit(open());
  assert.deepEqual(adapter.status(), { state: "connected", number: "15551234" });
});

/** Connected with a stored session, then closed as "replaced": the session is kept and the page offers Link again. */
async function replacedWithSession() {
  const env = await connected();
  env.workers[0].emit({ type: "close", reason: "replaced", detail: "" });
  assert.equal(env.adapter.status().reason, "replaced");
  return env;
}

test("a link attempt that is cancelled puts the session stored before it back in service", async () => {
  const { adapter, workers } = await replacedWithSession();
  const stored = readFileSync(sessionFile());
  adapter.link();
  assert.equal(adapter.status().state, "pairing");
  assert.deepEqual(workers[1].received[0], start(null));
  workers[1].emit({ type: "qr", qr: "QR1" });
  await adapter.unlink();
  assert.equal(workers[1].killed, true);
  assert.deepEqual(workers[1].sent("logout"), [], "a link attempt is not logged out");
  assert.deepEqual(readFileSync(sessionFile()), stored, "the stored session is kept");
  assert.deepEqual(adapter.status(), { state: "off", detail: DETAILS.connecting, reason: "connecting" });
  assert.deepEqual(workers[2].received[0], start("SESSION-1"));
  workers[2].emit(open());
  assert.deepEqual(adapter.status(), { state: "connected", number: "15551234" });
  // And Unlink then still deletes it.
  await adapter.unlink();
  assert.equal(existsSync(sessionFile()), false);
});

test("a link attempt whose code is not scanned in time puts the session stored before it back in service", async () => {
  const { adapter, workers, clock } = await replacedWithSession();
  adapter.link();
  workers[1].emit({ type: "qr", qr: "QR1" });
  clock.advance(PAIRING_TIMEOUT_MS);
  assert.equal(workers[1].killed, true);
  assert.ok(existsSync(sessionFile()));
  assert.deepEqual(adapter.status(), { state: "off", detail: DETAILS.connecting, reason: "connecting" });
  assert.deepEqual(workers[2].received[0], start("SESSION-1"));
  workers[2].emit(open());
  assert.equal(adapter.status().state, "connected");
  clock.advance(PAIRING_TIMEOUT_MS);
  assert.equal(workers.length, 3, "nothing else starts");
});

test("a link attempt cancelled with no session stored before it ends off, and nothing starts", async () => {
  const { adapter, workers, ctx, clock } = setup();
  await adapter.start(ctx);
  adapter.link();
  await adapter.unlink();
  assert.deepEqual(adapter.status(), { state: "off" });
  clock.advance(600_000);
  assert.equal(workers.length, 1);
});

test("every auth after the link opens rewrites the session", async () => {
  const { workers, key } = await connected();
  workers[0].emit({ type: "auth", auth: "SESSION-2" });
  const restarted = setup({ key });
  await restarted.adapter.start(restarted.ctx);
  assert.equal((restarted.workers[0].received[0] as { auth: string }).auth, "SESSION-2");
});

test("link() while already linking or connected does not spawn a second worker", async () => {
  const { adapter, workers, ctx } = setup();
  await adapter.start(ctx);
  adapter.link();
  adapter.link();
  assert.equal(workers.length, 1);
  workers[0].emit(open());
  adapter.link();
  assert.equal(workers.length, 1);
});

test("an unscanned code times out", async () => {
  const { adapter, workers, clock, ctx } = setup();
  await adapter.start(ctx);
  adapter.link();
  workers[0].emit({ type: "qr", qr: "QR1" });
  clock.advance(PAIRING_TIMEOUT_MS - 1);
  assert.equal(adapter.status().state, "pairing");
  clock.advance(1);
  assert.equal(workers[0].killed, true);
  assert.deepEqual(adapter.status(), { state: "off", detail: "The code wasn't scanned in time.", reason: "qr-timeout" });
  workers[0].emit(open());
  assert.equal(adapter.status().state, "off", "a late message from the killed worker changes nothing");
  clock.advance(600_000);
  assert.equal(workers.length, 1);
  assert.equal(existsSync(sessionFile()), false);
});

test("a lost connection while pairing keeps pairing with a new worker", async () => {
  const { adapter, workers, clock, ctx } = setup();
  await adapter.start(ctx);
  adapter.link();
  workers[0].emit({ type: "qr", qr: "QR1" });
  workers[0].emit({ type: "close", reason: "lost", detail: "QR refs ended" });
  assert.deepEqual(adapter.status(), { state: "pairing" });
  clock.advance(RECONNECT_MS[0]);
  assert.equal(workers.length, 2);
  assert.deepEqual(workers[1].received[0], start(null));
  clock.advance(PAIRING_TIMEOUT_MS);
  assert.equal(adapter.status().detail, DETAILS.notScanned);
});

test("unlink logs the device out, deletes the session and ends off", async () => {
  const { adapter, workers } = await connected();
  await adapter.unlink();
  assert.deepEqual(workers[0].sent("logout"), [{ type: "logout" }]);
  assert.equal(workers[0].killed, true);
  assert.equal(existsSync(sessionFile()), false);
  assert.deepEqual(adapter.status(), { state: "off" });
});

test("unlink with no worker running just deletes the session; while pairing it stops the worker without logging out", async () => {
  writeSealed(sessionFile(), null, { auth: "S" });
  const idle = setup();
  await idle.adapter.unlink();
  assert.equal(existsSync(sessionFile()), false);
  assert.deepEqual(idle.adapter.status(), { state: "off" });

  const pairing = setup();
  await pairing.adapter.start(pairing.ctx);
  pairing.adapter.link();
  await pairing.adapter.unlink();
  assert.deepEqual(pairing.workers[0].sent("logout"), []);
  assert.equal(pairing.workers[0].killed, true);
});

test("unlink kills a worker that does not exit in time", async () => {
  const { adapter, workers, clock } = await connected();
  workers[0].autoExit = false;
  const done = adapter.unlink();
  await flush();
  assert.equal(workers[0].killed, false);
  clock.advance(10_000);
  await done;
  assert.equal(workers[0].killed, true);
  assert.equal(adapter.status().state, "off");
});

// ---- closes and restarts ----

test("a lost connection restarts with back-off and never asks to pair again", async () => {
  const { adapter, workers, clock } = await connected();
  workers[0].emit({ type: "close", reason: "lost", detail: "stream errored" });
  // The worker's own words never reach the status: only the adapter's fixed text does.
  assert.deepEqual(adapter.status(), { state: "error", detail: DETAILS.lost, reason: "reconnecting" });
  clock.advance(1_999);
  assert.equal(workers.length, 1);
  clock.advance(1);
  assert.equal(workers.length, 2);
  assert.equal((workers[1].received[0] as { auth: string }).auth, "SESSION-1");
  workers[1].exit(1); // a crash counts the same
  assert.deepEqual(adapter.status(), { state: "error", detail: DETAILS.workerStopped, reason: "reconnecting" });
  clock.advance(5_000);
  assert.equal(workers.length, 3);
  workers[2].emit(open());
  workers[2].emit({ type: "close", reason: "lost", detail: "x" });
  clock.advance(2_000);
  assert.equal(workers.length, 4); // back to the first delay after a good connection
});

test("a link that stays down is retried every five minutes, without end", async () => {
  const { workers, clock } = await connected();
  workers[0].emit({ type: "close", reason: "lost", detail: "offline" });
  let expected = 1;
  for (const delay of [...RECONNECT_MS, 300_000, 300_000, 300_000]) {
    clock.advance(delay - 1);
    assert.equal(workers.length, expected);
    clock.advance(1);
    expected += 1;
    assert.equal(workers.length, expected);
    workers[expected - 1].emit({ type: "close", reason: "lost", detail: "offline" });
  }
});

test("close(lost) then exit(0) gives one restart", async () => {
  const { workers, clock } = await connected();
  workers[0].emit({ type: "close", reason: "lost", detail: "x" });
  assert.equal(workers[0].killed, true);
  workers[0].exit(0);
  clock.advance(RECONNECT_MS[0]);
  assert.equal(workers.length, 2);
  clock.advance(600_000);
  assert.equal(workers.length, 2);
});

test("a late message from a replaced worker is ignored", async () => {
  const { adapter, workers, clock, inbound } = await connected();
  workers[0].emit({ type: "close", reason: "lost", detail: "x" });
  clock.advance(RECONNECT_MS[0]);
  assert.equal(adapter.status().state, "error");
  workers[0].emit(open("15550000"));
  workers[0].emit(text(OWNER, "late"));
  workers[0].emit({ type: "auth", auth: "STALE" });
  workers[0].exit(1);
  assert.equal(adapter.status().state, "error");
  assert.equal(inbound.length, 0);
  clock.advance(600_000);
  assert.equal(workers.length, 2, "the stale exit starts nothing");
  workers[1].emit(open());
  assert.deepEqual(adapter.status(), { state: "connected", number: "15551234" });
});

test("logged out: the session is deleted and nothing restarts", async () => {
  const { adapter, workers, clock } = await connected();
  workers[0].emit({ type: "close", reason: "logged-out", detail: "" });
  assert.equal(existsSync(sessionFile()), false);
  assert.deepEqual(adapter.status(), { state: "off", detail: "WhatsApp unlinked this device. Link it again.", reason: "logged-out" });
  clock.advance(600_000);
  assert.equal(workers.length, 1);
});

test("a stored session that asks to pair again is treated as unlinked", async () => {
  const { adapter, workers, clock, ctx, key } = setup();
  writeSealed(sessionFile(), key, { auth: "HALF" });
  await adapter.start(ctx);
  workers[0].emit({ type: "qr", qr: "QR" });
  assert.deepEqual(adapter.status(), { state: "off", detail: DETAILS.loggedOut, reason: "logged-out" });
  assert.equal(workers[0].killed, true);
  assert.equal(existsSync(sessionFile()), false);
  clock.advance(600_000);
  assert.equal(workers.length, 1);
});

for (const [reason, detail] of [
  ["outdated", "WhatsApp refused this version of the app. Update the app."],
  ["replaced", "WhatsApp is open in another session with these keys."],
  ["refused", "WhatsApp refused this device. Link it again."],
] as const) {
  test(`a "${reason}" close is an error with no restart, and the session is kept`, async () => {
    const { adapter, workers, clock } = await connected();
    workers[0].emit({ type: "close", reason, detail: "anything" });
    assert.deepEqual(adapter.status(), { state: "error", detail, reason });
    assert.equal(workers[0].killed, true);
    clock.advance(3_600_000);
    assert.equal(workers.length, 1);
    assert.ok(existsSync(sessionFile()));
  });
}

test("status() already says what onStatus is told, for every state", async () => {
  const seen: Array<{ told: ChannelStatus; asked: ChannelStatus }> = [];
  const env = setup({ onStatus: (adapter, status) => seen.push({ told: status, asked: adapter.status() }) });
  writeSealed(sessionFile(), env.key, { auth: "S" });
  await env.adapter.start(env.ctx);
  env.workers[0].emit(open());
  env.workers[0].emit({ type: "close", reason: "lost", detail: "x" });
  env.clock.advance(RECONNECT_MS[0]);
  env.workers[1].emit({ type: "close", reason: "logged-out", detail: "" });
  env.adapter.link();
  env.workers[2].emit({ type: "qr", qr: "Q" });
  for (const { told, asked } of seen) assert.deepEqual(asked, told);
  const states = new Set(seen.map(({ told }) => told.state));
  assert.deepEqual([...states].sort(), ["connected", "error", "off", "pairing"]);
});

test("stop asks the worker to save and exit, and kills it if it does not", async () => {
  const { adapter, workers, clock } = await connected();
  workers[0].autoExit = false;
  const stopping = adapter.stop();
  workers[0].emit({ type: "auth", auth: "FINAL" });
  workers[0].emit(open("1"));
  assert.notEqual(adapter.status().number, "1", "only the final session is taken while stopping");
  clock.advance(5_000);
  await stopping;
  assert.equal(workers[0].killed, true);
  assert.deepEqual(adapter.status(), { state: "off" });
  clock.advance(600_000);
  assert.equal(workers.length, 1);
});

// ---- sending ----

test("it sends only to owners", async () => {
  const { adapter, workers } = await connected();
  await assert.rejects(adapter.send({ channel: "whatsapp-linked", chat: "19990000@c" }, { text: "hi" }), /not a paired owner/);
  await assert.rejects(adapter.send({ channel: "whatsapp-linked", chat: STRANGER }, { text: "hi" }), /not a paired owner/);
  assert.equal(workers[0].sent("send").length, 0);
});

test("it sends nothing while not connected", async () => {
  const { adapter, workers, ctx } = setup();
  await adapter.start(ctx);
  adapter.link();
  await assert.rejects(adapter.send(owner, { text: "hi" }), /not connected/);
  assert.equal(workers[0].sent("send").length, 0);
});

test("send resolves when the worker confirms and rejects when it fails", async () => {
  const { adapter, workers } = await connected();
  const ok = adapter.send(owner, { text: "one" });
  const failed = adapter.send(owner, { text: "two" });
  const [first, second] = workers[0].sent("send") as Array<Extract<ToWorker, { type: "send" }>>;
  assert.deepEqual(first, { type: "send", id: first.id, to: OWNER, text: "one" });
  assert.notEqual(first.id, second.id);
  workers[0].emit({ type: "sent", id: "unknown", ok: true, messageId: "W0" });
  workers[0].emit({ type: "sent", id: first.id, ok: true, messageId: "W1" });
  workers[0].emit({ type: "sent", id: second.id, ok: false, error: "x" });
  await ok;
  await assert.rejects(failed, /x/);
});

test("send rejects after 30 seconds without an answer", async () => {
  const { adapter, clock } = await connected();
  const waiting = adapter.send(owner, { text: "hello" });
  let settled = false;
  waiting.catch(() => (settled = true));
  clock.advance(SEND_TIMEOUT_MS - 1);
  await flush();
  assert.equal(settled, false);
  clock.advance(1);
  await assert.rejects(waiting, /in time/);
});

test("pending sends are rejected when the worker closes, exits or is stopped", async () => {
  const closed = await connected();
  const onClose = closed.adapter.send(owner, { text: "a" });
  closed.workers[0].emit({ type: "close", reason: "lost", detail: "x" });
  await assert.rejects(onClose, /closed/);

  const exited = await connected();
  const onExit = exited.adapter.send(owner, { text: "a" });
  exited.workers[0].exit(1);
  await assert.rejects(onExit, /closed/);

  const stopped = await connected();
  const onStop = stopped.adapter.send(owner, { text: "a" });
  await stopped.adapter.stop();
  await assert.rejects(onStop, /closed/);
});

test("setTyping goes only to an owner's chat, only while connected", async () => {
  const { adapter, workers, ctx } = setup();
  writeSealed(sessionFile(), null, { auth: "S" });
  await adapter.start(ctx);
  adapter.setTyping(owner, true);
  assert.equal(workers[0].sent("typing").length, 0, "not connected yet");
  workers[0].emit(open());
  adapter.setTyping({ channel: "whatsapp-linked", chat: STRANGER }, true);
  assert.equal(workers[0].sent("typing").length, 0);
  adapter.setTyping(owner, true);
  adapter.setTyping(owner, false);
  assert.deepEqual(workers[0].sent("typing"), [
    { type: "typing", chat: OWNER, on: true },
    { type: "typing", chat: OWNER, on: false },
  ]);
});

test("owners and the pairing window reach the worker in start and whenever they change", async () => {
  const { adapter, workers, owners, clock } = await connected();
  owners.push("15550002@s.whatsapp.net");
  adapter.ownersChanged();
  adapter.setPairing(5_000_000);
  adapter.setPairing(null);
  assert.deepEqual(workers[0].sent("owners"), [{ type: "owners", chats: [OWNER, "15550002@s.whatsapp.net"] }]);
  assert.deepEqual(workers[0].sent("pairing"), [
    { type: "pairing", until: 5_000_000 },
    { type: "pairing", until: null },
  ]);
  workers[0].emit({ type: "close", reason: "lost", detail: "x" });
  adapter.setPairing(7_000_000);
  assert.equal(workers[0].sent("pairing").length, 2, "a retired worker is told nothing");
  clock.advance(RECONNECT_MS[0]);
  assert.deepEqual(workers[1].received[0], { type: "start", auth: "SESSION-1", mode: "dedicated", owners: [OWNER, "15550002@s.whatsapp.net"], pairingUntil: 7_000_000 });
});

// ---- inbound ----

test("dedicated mode drops its own messages and group chats", async () => {
  const { workers, inbound } = await connected();
  workers[0].emit(text(OWNER, "mine", { fromMe: true }));
  workers[0].emit(text("120363000000000000@g.us", "group"));
  workers[0].emit(text("status@broadcast", "status"));
  assert.equal(inbound.length, 0);
  workers[0].emit(text(OWNER, "hello"));
  assert.deepEqual(inbound.map((message) => message.text), ["hello"]);
});

test("a stranger's message reaches the box as a bare marker, or its first 64 characters while a pairing is open", async () => {
  const { adapter, workers, inbound, clock } = await connected();
  const media = { kind: "image" as const, path: join(attachments, "f", "x.jpg"), name: "x.jpg", mime: "image/jpeg", bytes: 1 };
  const long = "1 2 3 4 5 6 ".repeat(10);
  workers[0].emit(text(STRANGER, long, { quotedId: "Q", media }));
  assert.deepEqual(inbound[0], { chat: STRANGER, sender: "19990000", fromMe: false, id: inbound[0].id, timestampMs: 1, text: "" });
  adapter.setPairing(clock.time + 600_000);
  workers[0].emit(text(STRANGER, long, { quotedId: "Q", media }));
  assert.deepEqual(inbound[1], { chat: STRANGER, sender: "19990000", fromMe: false, id: inbound[1].id, timestampMs: 1, text: long.slice(0, 64) });
  clock.advance(600_000);
  workers[0].emit(text(STRANGER, long));
  assert.equal(inbound[2].text, "", "the pairing window closed");
});

test("an owner's message passes in full; an attachment outside the attachments folder is dropped from it", async () => {
  const { workers, inbound } = await connected();
  const inside = { kind: "image" as const, path: join(attachments, "0b8f", "x.jpg"), name: "x.jpg", mime: "image/jpeg", bytes: 1, durationMs: 0 };
  workers[0].emit(text(OWNER, "look", { quotedId: "Q", media: inside }));
  assert.deepEqual(inbound[0].media, inside);
  assert.equal(inbound[0].quotedId, "Q");
  // Another drive: on Windows relative() returns it absolute ("D:\\evil.exe"), which split into two parts once passed.
  const otherDrive = `${attachments[0].toUpperCase() === "D" ? "E" : "D"}:\\evil.exe`;
  const outside = [
    join(dir, "elsewhere.jpg"),
    join(attachments, "x.jpg"),
    join(attachments, "a", "..", "..", "b", "x.jpg"),
    join(attachments, "..", "x.jpg"),
    join(attachments, "..", "attachments-2", "x.jpg"),
    "relative/a/x.jpg",
    otherDrive,
    `${otherDrive.slice(0, 2)}\\f\\evil.exe`,
  ];
  for (const [index, path] of outside.entries()) workers[0].emit(text(OWNER, `p${index}`, { id: `P${index}`, media: { ...inside, path } }));
  assert.equal(inbound.length, outside.length + 1);
  assert.ok(inbound.slice(1).every((message) => message.media === undefined));
});

test("message-yourself mode reads only the own chat and skips its own sends", async () => {
  const { adapter, workers, inbound } = await connected({ mode: "self", owners: [SELF] });
  workers[0].emit(text(OWNER, "another chat"));
  workers[0].emit(text(STRANGER, "another chat"));
  workers[0].emit(text(SELF, "note to self", { fromMe: true, id: "N1" }));
  const reply = adapter.send({ channel: "whatsapp-linked", chat: SELF }, { text: "reply" });
  const request = workers[0].sent("send")[0] as Extract<ToWorker, { type: "send" }>;
  workers[0].emit({ type: "sent", id: request.id, ok: true, messageId: "M-REPLY" });
  await reply;
  workers[0].emit(text(SELF, "reply", { fromMe: true, id: "M-REPLY" }));
  assert.equal(inbound.length, 1);
  assert.equal(inbound[0].text, "note to self");
  // The self-chat by its linked id is the same chat: the owner recorded under the phone-number id gets it in full, under that id.
  workers[0].emit(text(SELF_LID, "by lid", { fromMe: true, id: "N2" }));
  assert.equal(inbound.length, 2);
  assert.deepEqual(inbound[1], { chat: SELF, sender: SELF_LID.split("@")[0], fromMe: true, id: "N2", timestampMs: 1, text: "by lid" });
});

test("malformed messages from the worker are dropped and logged without their content", async () => {
  const { adapter, workers, inbound, logs } = await connected();
  const before = adapter.status();
  for (const bad of [
    null,
    "open",
    { type: "bogus" },
    { type: "qr" },
    { type: "open", number: 5, ownIds: [] },
    { type: "close", reason: "gone", detail: "" },
    { type: "message", message: { chat: OWNER, sender: "1", fromMe: false, id: "x", timestampMs: 1, text: "a".repeat(65_537) } },
    { type: "message", message: { chat: OWNER, sender: "1", fromMe: false, id: "x", timestampMs: 1, text: "SECRET", media: { kind: "exe" } } },
  ]) {
    workers[0].emit(bad);
  }
  assert.deepEqual(adapter.status(), before);
  assert.equal(inbound.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /did not parse/);
  assert.ok(!logs.some((line) => line.includes("SECRET") || line.includes(OWNER)));
});

// ---- owner ids in either form ----

const OWNER_LID = "123456789012345@lid";

test("an owner recorded by phone number whose message arrives under the linked id is passed on in full under the recorded id", async () => {
  const { workers, inbound } = await connected();
  const media = { kind: "image" as const, path: join(attachments, "f1", "x.jpg"), name: "x.jpg", mime: "image/jpeg", bytes: 1 };
  workers[0].emit(text(OWNER_LID, "by lid", { id: "L1", chatAlt: OWNER, quotedId: "Q", media } as Partial<InboundMessage>));
  assert.deepEqual(inbound, [{ chat: OWNER, sender: OWNER_LID.split("@")[0], fromMe: false, id: "L1", timestampMs: 1, text: "by lid", quotedId: "Q", media }]);
  assert.ok(!("chatAlt" in inbound[0]), "the other id form never reaches the router");
});

test("an owner recorded by linked id whose message arrives under the phone number is passed on under the linked id", async () => {
  const { workers, inbound } = await connected({ owners: [OWNER_LID] });
  workers[0].emit(text(OWNER, "by number", { id: "P1", chatAlt: OWNER_LID } as Partial<InboundMessage>));
  assert.equal(inbound.length, 1);
  assert.equal(inbound[0].chat, OWNER_LID);
  assert.equal(inbound[0].text, "by number");
  assert.ok(!("chatAlt" in inbound[0]));
});

test("a stranger does not become an owner through the other id form where the worker would not set it", async () => {
  const dedicated = await connected();
  // The worker sets chatAlt only on a message this account did not send; a fromMe message is dropped in dedicated mode anyway.
  dedicated.workers[0].emit(text(STRANGER, "mine", { fromMe: true, chatAlt: OWNER } as Partial<InboundMessage>));
  // An other form that is not a one-to-one chat id is never an owner's.
  dedicated.owners.push("120363000000000000@g.us");
  dedicated.workers[0].emit(text(STRANGER, "group alt", { id: "G1", chatAlt: "120363000000000000@g.us" } as Partial<InboundMessage>));
  // Not an owner's other form: a bare marker under the stranger's own chat, without the other form.
  dedicated.workers[0].emit(text(STRANGER, "other", { id: "S1", chatAlt: "19990001@s.whatsapp.net" } as Partial<InboundMessage>));
  assert.deepEqual(dedicated.inbound, [
    { chat: STRANGER, sender: "19990000", fromMe: false, id: "G1", timestampMs: 1, text: "" },
    { chat: STRANGER, sender: "19990000", fromMe: false, id: "S1", timestampMs: 1, text: "" },
  ]);

  // Message-yourself mode reads the self-chat only, and only the account's own ids make it an owner's: chatAlt is not consulted.
  const self = await connected({ mode: "self", owners: [OWNER] });
  self.workers[0].emit(text(SELF, "note", { fromMe: true, id: "N1", chatAlt: OWNER } as Partial<InboundMessage>));
  assert.deepEqual(self.inbound, [{ chat: SELF, sender: "15551234", fromMe: true, id: "N1", timestampMs: 1, text: "" }]);
});

test("message-yourself mode with the owner recorded under the linked id: messages under the phone number go on under it, and replies and typing reach it", async () => {
  const { adapter, workers, inbound } = await connected({ mode: "self", owners: [SELF_LID] });
  workers[0].emit(text(SELF, "note", { fromMe: true, id: "N1" }));
  workers[0].emit(text(SELF_LID, "note 2", { fromMe: true, id: "N2" }));
  assert.deepEqual(
    inbound.map((message) => [message.chat, message.text]),
    [
      [SELF_LID, "note"],
      [SELF_LID, "note 2"],
    ],
  );
  const reply = adapter.send({ channel: "whatsapp-linked", chat: SELF_LID }, { text: "reply" });
  const request = workers[0].sent("send")[0] as Extract<ToWorker, { type: "send" }>;
  assert.equal(request.to, SELF_LID);
  workers[0].emit({ type: "sent", id: request.id, ok: true, messageId: "R1" });
  await reply;
  adapter.setTyping({ channel: "whatsapp-linked", chat: SELF_LID }, true);
  assert.deepEqual(workers[0].sent("typing"), [{ type: "typing", chat: SELF_LID, on: true }]);
});

test("an owner's message with nothing in it goes on as a bare marker", async () => {
  const { workers, inbound } = await connected();
  workers[0].emit(text(OWNER, "", { id: "E1", quotedId: "Q" }));
  // Its only attachment was outside the attachments folder, so it is dropped and nothing is left.
  workers[0].emit(text(OWNER, "", { id: "E2", media: { kind: "image", path: join(dir, "x.jpg"), name: "x.jpg", mime: "image/jpeg", bytes: 1 } }));
  assert.deepEqual(inbound, [
    { chat: OWNER, sender: "15550001", fromMe: false, id: "E1", timestampMs: 1, text: "" },
    { chat: OWNER, sender: "15550001", fromMe: false, id: "E2", timestampMs: 1, text: "" },
  ]);
});

/** A file the worker downloaded, `attachments/<folder>/<name>`, on disk so a test sees whether it is deleted. */
function downloaded(folder: string) {
  mkdirSync(join(attachments, folder), { recursive: true });
  const path = join(attachments, folder, "x.jpg");
  writeFileSync(path, "data");
  return { kind: "image" as const, path, name: "x.jpg", mime: "image/jpeg", bytes: 4 };
}

test("a downloaded file the adapter does not pass on is deleted, and only one inside the attachments folder", async () => {
  const { adapter, workers, inbound, owners } = await connected();
  const kept = downloaded("k");
  workers[0].emit(text(OWNER, "look", { id: "K1", media: kept }));
  assert.deepEqual(inbound[0].media, kept);
  assert.equal(existsSync(kept.path), true, "a file passed on is the router's to keep or delete");
  // A stranger's message and a group's carry no media past the adapter.
  const stranger = downloaded("s");
  workers[0].emit(text(STRANGER, "hi", { id: "S1", media: stranger }));
  const group = downloaded("g");
  workers[0].emit(text("120363000000000000@g.us", "hi", { id: "G1", media: group }));
  // The worker's owner list lags a removal: the adapter's verdict strips the media.
  owners.splice(0);
  const lagging = downloaded("l");
  workers[0].emit(text(OWNER, "late", { id: "L1", media: lagging }));
  for (const media of [stranger, group, lagging]) assert.equal(existsSync(media.path), false, media.path);
  assert.equal(existsSync(join(attachments, "l")), false, "its folder goes with it");
  // A path outside the folder is never deleted, whether the message is passed on or not.
  const outside = join(dir, "elsewhere.jpg");
  writeFileSync(outside, "data");
  workers[0].emit(text(STRANGER, "out", { id: "O1", media: { ...kept, path: outside } }));
  owners.push(OWNER);
  workers[0].emit(text(OWNER, "out", { id: "O2", media: { ...kept, path: outside } }));
  assert.equal(existsSync(outside), true);
  // Received while stopping: not passed on, so deleted.
  workers[0].autoExit = false;
  const stopping = adapter.stop();
  const late = downloaded("t");
  workers[0].emit(text(OWNER, "while stopping", { id: "T1", media: late }));
  assert.equal(existsSync(late.path), false);
  assert.ok(inbound.every((message) => message.id !== "T1"));
  workers[0].exit(0);
  await stopping;
  assert.equal(existsSync(kept.path), true);
});

// ---- messages missed while offline ----

test("missed messages become one message to the owner, with the count", async () => {
  const { workers, inbound } = await connected();
  workers[0].emit({ type: "missed", chat: OWNER, count: 3 });
  workers[0].emit({ type: "missed", chat: OWNER_LID, count: 1 });
  const sends = workers[0].sent("send") as Array<Extract<ToWorker, { type: "send" }>>;
  assert.deepEqual(
    sends.map(({ to, text: body }) => ({ to, body })),
    [{ to: OWNER, body: "I was offline when you sent 3 messages, so I didn't act on them. Send them again if you still need to." }],
  );
  assert.equal(inbound.length, 0, "nothing reaches the router");
  for (const send of sends) workers[0].emit({ type: "sent", id: send.id, ok: true });
});

test("missed messages: one message reads in the singular; in message-yourself mode it goes to the recorded id", async () => {
  const { workers } = await connected({ mode: "self", owners: [SELF] });
  workers[0].emit({ type: "missed", chat: SELF_LID, count: 1 });
  const [send] = workers[0].sent("send") as Array<Extract<ToWorker, { type: "send" }>>;
  assert.deepEqual({ to: send.to, text: send.text }, { to: SELF, text: "I was offline when you sent 1 message, so I didn't act on it. Send it again if you still need to." });
});

test("missed messages are ignored for a chat that is not an owner's and while not connected", async () => {
  const { adapter, workers, ctx, key, logs } = setup();
  writeSealed(sessionFile(), key, { auth: "S" });
  await adapter.start(ctx);
  workers[0].emit({ type: "missed", chat: OWNER, count: 2 });
  workers[0].emit(open());
  workers[0].emit({ type: "missed", chat: STRANGER, count: 2 });
  await flush();
  assert.equal(workers[0].sent("send").length, 0);
  assert.equal(logs.length, 0, "not even tried");
  // A send that fails is logged without the chat or the count.
  workers[0].emit({ type: "missed", chat: OWNER, count: 2 });
  const [send] = workers[0].sent("send") as Array<Extract<ToWorker, { type: "send" }>>;
  workers[0].emit({ type: "sent", id: send.id, ok: false, error: "x" });
  await flush();
  assert.ok(logs.some((line) => /missed messages/.test(line)));
  assert.ok(!logs.some((line) => line.includes(OWNER) || line.includes("15550001")));
});

// ---- sending files ----

test("only a file on this PC is sent, and never with both text and a caption", async () => {
  const { adapter, workers } = await connected();
  const file = { path: join(dir, "report.pdf"), name: "report.pdf", mime: "application/pdf" };
  for (const path of ["https://example.com/x.pdf", "data:application/pdf;base64,AAAA", "file:///C:/x.pdf", "relative/x.pdf"]) {
    await assert.rejects(adapter.send(owner, { file: { ...file, path } }), /file on this PC/, path);
  }
  await assert.rejects(adapter.send(owner, { text: "here", file: { ...file, caption: "the report" } }), /both text and a caption/);
  assert.equal(workers[0].sent("send").length, 0);
  const sending = adapter.send(owner, { text: "here", file });
  const [request] = workers[0].sent("send") as Array<Extract<ToWorker, { type: "send" }>>;
  assert.deepEqual(request.file, file);
  workers[0].emit({ type: "sent", id: request.id, ok: true });
  await sending;
});

// ---- starting twice ----

test("start() again retires the worker it had: one worker runs, and the old one's sends and messages end", async () => {
  const { adapter, workers, ctx, inbound } = await connected();
  const pending = adapter.send(owner, { text: "a" });
  let rejected = false;
  pending.catch(() => (rejected = true));
  await adapter.start(ctx);
  await flush();
  assert.equal(rejected, true, "the old worker's send is failed, not left waiting");
  await assert.rejects(pending, /closed/);
  assert.equal(workers.length, 2);
  assert.equal(workers[0].killed, true);
  assert.deepEqual(workers[1].received[0], start("SESSION-1"));
  workers[0].emit(text(OWNER, "late"));
  workers[0].exit(1);
  assert.equal(inbound.length, 0);
  assert.deepEqual(adapter.status(), { state: "off", detail: DETAILS.connecting, reason: "connecting" });
  workers[1].emit(open());
  assert.equal(adapter.status().state, "connected");
});

test("the adapter sends at most three missed-message notes per chat per connection, whatever the worker says", async () => {
  const { workers, clock } = await connected();
  for (let i = 0; i < 5; i++) workers[0].emit({ type: "missed", chat: OWNER, count: 2 });
  assert.equal(workers[0].sent("send").length, 3);
  // A new connection starts the allowance again.
  workers[0].emit({ type: "close", reason: "lost", detail: "x" });
  clock.advance(RECONNECT_MS[0]);
  workers[1].emit(open());
  for (let i = 0; i < 5; i++) workers[1].emit({ type: "missed", chat: OWNER, count: 1 });
  assert.equal(workers[1].sent("send").length, 3);
});

test("a missed count over 999 is told as many messages", async () => {
  const { workers } = await connected();
  workers[0].emit({ type: "missed", chat: OWNER, count: 1_000_000 });
  const [send] = workers[0].sent("send") as Array<Extract<ToWorker, { type: "send" }>>;
  assert.equal(send.text, "I was offline when you sent many messages, so I didn't act on them. Send them again if you still need to.");
});

test("a network path is refused as a file to send", async () => {
  const { adapter, workers } = await connected();
  for (const path of ["\\\\server\\share\\a.pdf", "//server/share/a.pdf", "\\\\?\\UNC\\server\\share\\a.pdf"]) {
    const sending = adapter.send(owner, { file: { path, name: "a.pdf", mime: "application/pdf" } });
    let error: unknown = null;
    sending.catch((reason: unknown) => (error = reason));
    await flush();
    // Refused before anything reaches the worker (a send that did would wait for its answer).
    assert.equal(workers[0].sent("send").length, 0, path);
    assert.match(String(error), /file on this PC/, path);
  }
});
