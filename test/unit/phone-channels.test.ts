// The phone channel as the box runs it (src/box/channels/service.ts), the WhatsApp worker as a
// child process (worker-process.ts), and the box host's wiring of both: what the router may reach,
// when a worker is started, the key that seals the channel's files, and what a thread tells a phone.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test, type TestContext } from "node:test";
import type { ChildProcess } from "node:child_process";
import { ChannelRouter, type RouterDeps } from "../../src/box/channels/router";
import { IGNORED_SAVE_MS } from "../../src/box/channels/owners";
import { readSealed, SealedNoKeyError, writeSealed } from "../../src/box/channels/sealed";
import { IGNORED_BROADCAST_MS, LINK_REFUSED, MODE_UNSAVED, NO_KEY, PhoneChannels, phoneTaps, RESET_INCOMPLETE, SESSION_UNREADABLE } from "../../src/box/channels/service";
import { DETAILS, PAIRING_TIMEOUT_MS, type WhatsAppLinked, type WorkerHandle } from "../../src/box/channels/whatsapp-linked/adapter";
import type { ToWorker } from "../../src/box/channels/whatsapp-linked/protocol";
import { LOG_LINE_CHARS, outsideAsar, workerHandle, workerScriptPath } from "../../src/box/channels/worker-process";
import type { ActivityPayload, Harness } from "../../src/box/harness";
import { type BoxHost, routerApprovals, routerHarness, routerStore, startBoxHost } from "../../src/box/host";
import { CommandError } from "../../src/box/http";
import { BoxStore } from "../../src/box/store";
import type { ChannelsState } from "../../src/shared/channels";
import { type BoxModelConfig, boxAdminEdge, boxControlEdge } from "../../src/shared/edges";
import { startScriptedModel } from "./scripted-model";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wisp-phone-channels-"));
  dirs.push(dir);
  return dir;
}

const HARNESS_KEYS = ["appPromptInTurn", "compactNow", "interrupt", "isAwaiting", "isRunning", "startFresh", "submitPrompt"];
const STORE_KEYS = ["entries", "getAgent", "rosterAgents"];

/** A harness with the router's seven methods and others it must never reach. */
function fakeHarness(): Harness {
  const none = () => undefined;
  return {
    submitPrompt: none,
    interrupt: none,
    isRunning: () => false,
    isAwaiting: () => false,
    appPromptInTurn: () => false,
    startFresh: none,
    compactNow: none,
    isSummarising: () => false,
    resolvePermission: () => assert.fail("the channel reached resolvePermission"),
    answerCard: () => assert.fail("the channel reached answerCard"),
    closeCard: () => assert.fail("the channel reached closeCard"),
  } as unknown as Harness;
}

class FakeWorker implements WorkerHandle {
  received: ToWorker[] = [];
  killed = false;
  exited = false;
  /** How long it takes to save the session and exit after "stop" (as the real worker does, briefly). */
  stopMs = 0;
  private messageFns: Array<(message: unknown) => void> = [];
  private exitFns: Array<(code: number | null) => void> = [];
  send(message: ToWorker): void {
    this.received.push(message);
    // WhatsApp took it: the adapter waits for this before the router sends the chat's next message.
    if (message.type === "send") queueMicrotask(() => this.emit({ type: "sent", id: message.id, ok: true }));
    if (message.type === "stop" || message.type === "logout") {
      if (this.stopMs > 0) setTimeout(() => this.exit(0), this.stopMs);
      else queueMicrotask(() => this.exit(0));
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
    this.exit(null);
  }
  emit(message: unknown): void {
    for (const fn of this.messageFns) fn(message);
  }
  private exit(code: number | null): void {
    this.exited = true;
    for (const fn of this.exitFns.splice(0)) fn(code);
  }
}

type ServiceOptions = {
  createRouter?: (deps: RouterDeps) => ChannelRouter;
  onThisPc?: boolean;
  setTimer?: (fn: () => void, ms: number) => () => void;
  remove?: (path: string) => void;
  writeFile?: (path: string, data: string) => void;
  readFile?: (path: string) => Buffer;
  now?: () => number;
  log?: (line: string) => void;
};

function service(dir: string, options: ServiceOptions = {}) {
  const store = new BoxStore(dir);
  const states: ChannelsState[] = [];
  const workers: FakeWorker[] = [];
  const channels = new PhoneChannels({
    dataDir: dir,
    attachmentsDir: join(dir, "attachments"),
    store: routerStore(store),
    harness: routerHarness(fakeHarness()),
    approvals: routerApprovals(fakeHarness()),
    skillCommands: () => [],
    summarising: () => false,
    spawnWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    transcribe: undefined,
    changed: (state) => states.push(state),
    log: () => undefined,
    ...options,
  });
  after(async () => {
    await channels.stop();
    store.close();
  });
  return { channels, store, states, workers };
}

const ALICE = { chat: "15550001@s.whatsapp.net", number: "15550001", pairedAt: 1, label: "Alice" };
const BOB = { chat: "15550002@s.whatsapp.net", number: "15550002", pairedAt: 2, label: "Bob" };
/** Two owners saved before the box starts, sealed with `key`. */
const seedOwners = (dir: string, key: Buffer | null) => writeSealed(join(dir, "channels", "owners.json"), key, { owners: [ALICE, BOB], chats: {}, ignored: 2 });
const savedOwners = (dir: string, key: Buffer | null) => readSealed<{ owners: Array<{ number: string }> }>(join(dir, "channels", "owners.json"), key)?.owners.map((owner) => owner.number);

const refused = (fn: () => unknown, detail: RegExp | string) =>
  assert.throws(fn, (error: unknown) => error instanceof CommandError && error.status === 409 && (typeof detail === "string" ? error.message === detail : detail.test(error.message)));

test("the router gets the harness and the store only as objects holding the methods it names", async () => {
  const dir = tempDir();
  let given: RouterDeps | null = null;
  const { channels } = service(dir, { createRouter: (deps) => ((given = deps), new ChannelRouter(deps)) });
  channels.start(null);
  assert.ok(given != null);
  const deps = given as RouterDeps;
  assert.deepEqual(Object.keys(deps.harness).sort(), HARNESS_KEYS);
  assert.deepEqual(Object.keys(deps.store).sort(), STORE_KEYS);
  assert.deepEqual(Object.keys(deps.approvals).sort(), ["answerPermission", "phoneAction"]);
  assert.ok(Object.isFrozen(deps.harness) && Object.isFrozen(deps.store) && Object.isFrozen(deps.approvals));
  assert.equal((deps.harness as unknown as Record<string, unknown>).resolvePermission, undefined);
  // The helpers on their own give the same shapes.
  assert.deepEqual(Object.keys(routerHarness(fakeHarness())).sort(), HARNESS_KEYS);
  const store = new BoxStore(tempDir());
  assert.deepEqual(Object.keys(routerStore(store)).sort(), STORE_KEYS);
  store.close();
});

test("approvals from the phone change only through changeApprovals: off until then, in the state, saved, a number no owner has refused, and the router told", async () => {
  const dir = tempDir();
  const key = randomBytes(32);
  seedOwners(dir, key);
  let told = 0;
  const { channels, states } = service(dir, {
    createRouter: (deps) => {
      const router = new ChannelRouter(deps);
      const approvalsChanged = router.approvalsChanged.bind(router);
      router.approvalsChanged = () => (told++, approvalsChanged());
      return router;
    },
  });
  channels.start(key);
  assert.deepEqual(channels.state().owners.map((owner) => owner.approvals), [false, false], "an owner saved before the setting existed reads as off");
  const before = states.length;
  channels.changeApprovals("15550002", true);
  assert.equal(told, 1);
  assert.ok(states.length > before, "the state went out");
  assert.deepEqual(states.at(-1)!.owners.map((owner) => [owner.number, owner.approvals]), [["15550001", false], ["15550002", true]]);
  assert.deepEqual(readSealed<{ owners: Array<{ number: string; approvals?: boolean }> }>(join(dir, "channels", "owners.json"), key)?.owners.map((owner) => owner.approvals === true), [false, true]);
  assert.throws(() => channels.changeApprovals("15559999", true), (error: unknown) => error instanceof CommandError && error.status === 404);
  channels.changeApprovals("15550002", false);
  assert.equal(told, 2);
  assert.equal(channels.state().owners[1].approvals, false);
});

test("approvals of commands and file edits on this PC change only through changePcApprovals, only on a box on this PC: off until then, in the state, saved, a number no owner has refused, and the router told", () => {
  const dir = tempDir();
  const key = randomBytes(32);
  seedOwners(dir, key);
  let told = 0;
  const { channels, states } = service(dir, {
    onThisPc: true,
    createRouter: (deps) => {
      const router = new ChannelRouter(deps);
      const approvalsChanged = router.approvalsChanged.bind(router);
      router.approvalsChanged = () => (told++, approvalsChanged());
      return router;
    },
  });
  channels.start(key);
  assert.equal(channels.state().onThisPc, true);
  assert.deepEqual(channels.state().owners.map((owner) => owner.pcApprovals), [false, false], "an owner saved before the setting existed reads as off");
  channels.changeApprovals("15550002", true);
  const before = states.length;
  channels.changePcApprovals("15550002", true);
  assert.equal(told, 2);
  assert.ok(states.length > before, "the state went out");
  assert.deepEqual(states.at(-1)!.owners.map((owner) => [owner.number, owner.pcApprovals]), [["15550001", false], ["15550002", true]]);
  assert.deepEqual(readSealed<{ owners: Array<{ pcApprovals?: boolean }> }>(join(dir, "channels", "owners.json"), key)?.owners.map((owner) => owner.pcApprovals === true), [false, true]);
  assert.throws(() => channels.changePcApprovals("15559999", true), (error: unknown) => error instanceof CommandError && error.status === 404);
  channels.changeApprovals("15550002", false);
  assert.equal(channels.state().owners[1].pcApprovals, false, "the first switch off turns it off");

  // A box that isn't on this PC (a box server) refuses it and changes nothing.
  const other = tempDir();
  seedOwners(other, key);
  const server = service(other).channels;
  server.start(key);
  assert.equal(server.state().onThisPc, false);
  assert.throws(() => server.changePcApprovals("15550002", true), (error: unknown) => error instanceof CommandError && error.status === 409);
  assert.deepEqual(server.state().owners.map((owner) => owner.pcApprovals), [false, false]);
});

test("before it is built the channel is off and every method that would change it refuses", () => {
  const { channels, workers } = service(tempDir());
  assert.deepEqual(channels.state(), { whatsapp: { state: "off", mode: "dedicated" }, onThisPc: false, owners: [], pairing: null, ignored: 0, pairingCancelled: false });
  refused(() => channels.link("self"), /isn't ready/);
  refused(() => channels.startPairing(), /isn't ready/);
  refused(() => channels.removeOwner("15550001"), /isn't ready/);
  refused(() => channels.changeApprovals("15550001", true), /isn't ready/);
  refused(() => channels.changePcApprovals("15550001", true), /isn't ready/);
  assert.equal(workers.length, 0);
});

test("a sealed owners file and no key: the channel shows an error, refuses changes and writes nothing over the file", async () => {
  const dir = tempDir();
  const file = join(dir, "channels", "owners.json");
  writeSealed(file, randomBytes(32), { owners: [], chats: {}, ignored: 0 });
  const before = readFileSync(file);
  const { channels, states, workers } = service(dir);
  channels.start(null);
  assert.deepEqual(channels.state().whatsapp, { state: "error", detail: NO_KEY, reason: "unreadable", mode: "dedicated" });
  assert.equal(states.at(-1)?.whatsapp.state, "error", "the state went out");
  refused(() => channels.link("dedicated"), NO_KEY);
  refused(() => channels.startPairing(), NO_KEY);
  refused(() => channels.removeOwner("15550001"), NO_KEY);
  await assert.rejects(channels.unlink(), (error: unknown) => error instanceof CommandError && error.message === NO_KEY);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(workers.length, 0);
  await channels.stop();
});

test("pairing and reading the state start no worker; linking saves the mode and starts one; unlinking while pairing stops it without logging out and puts the earlier mode back", async () => {
  const dir = tempDir();
  const key = randomBytes(32);
  seedOwners(dir, key);
  const { channels, workers } = service(dir);
  channels.start(key);
  assert.deepEqual(channels.state().owners.map((owner) => owner.number), ["15550001", "15550002"], "read with the key");
  assert.equal(channels.state().ignored, 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pairing = channels.startPairing();
  assert.match(pairing.code, /^\d{6}$/);
  assert.equal(channels.state().pairing?.code, pairing.code);
  channels.state();
  assert.equal(workers.length, 0, "no worker without a link or a saved session");
  channels.removeOwner("15550001");
  assert.deepEqual(channels.state().owners.map((owner) => owner.number), ["15550002"]);
  // What the owners file holds is still sealed with the key.
  assert.throws(() => readSealed(join(dir, "channels", "owners.json"), null), SealedNoKeyError);
  assert.deepEqual(savedOwners(dir, key), ["15550002"]);

  channels.link("self");
  assert.equal(JSON.parse(readFileSync(join(dir, "channels", "settings.json"), "utf8")).whatsappMode, "self");
  assert.equal(workers.length, 1);
  assert.equal(channels.state().whatsapp.mode, "self");
  await channels.unlink();
  assert.ok(workers[0].killed);
  assert.equal(workers[0].received.filter((message) => message.type === "logout").length, 0);
  assert.equal(channels.state().whatsapp.state, "off");
  assert.equal(channels.state().whatsapp.mode, "dedicated");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "channels", "settings.json"), "utf8")), { whatsappMode: "dedicated" });
});

test("a thread's approval and question reach the router as thread notices; its other activity and broadcast's other events do not", () => {
  const dir = tempDir();
  const heard: Array<[string, string]> = [];
  const { channels } = service(dir, {
    createRouter: (deps) => {
      const router = new ChannelRouter(deps);
      const activity = router.activity.bind(router);
      router.activity = (payload: ActivityPayload, from: "main" | "thread" = "main") => {
        heard.push([payload.kind, from]);
        activity(payload, from);
      };
      return router;
    },
  });
  channels.start(null);
  const tap = phoneTaps(() => channels);
  const activity = (kind: string): ActivityPayload => ({ agentId: "a1", name: "Wisp", kind, preview: "Run a command" }) as ActivityPayload;
  tap.thread("activity", activity("needs-approval"));
  tap.thread("activity", activity("question"));
  tap.thread("activity", activity("reply"));
  tap.thread("thread-changed", activity("needs-approval"));
  tap.main("activity", activity("reply"));
  tap.main("agents", activity("reply"));
  assert.deepEqual(heard, [
    ["needs-approval", "thread"],
    ["question", "thread"],
    ["reply", "main"],
  ]);
  // Nothing is heard before the channel exists.
  phoneTaps(() => null).thread("activity", activity("needs-approval"));
});

// ---- the worker as a child process ----------------------------------------------------------

class FakeChild extends EventEmitter {
  connected = true;
  killed = 0;
  sent: unknown[] = [];
  readonly stderr = new PassThrough();
  sendError: Error | null = null;
  send(message: unknown, callback: (error: Error | null) => void): boolean {
    this.sent.push(message);
    queueMicrotask(() => callback(this.sendError));
    return true;
  }
  kill(): boolean {
    this.killed += 1;
    return true;
  }
}

const handleOf = (child: FakeChild, log: (line: string) => void = () => undefined) => workerHandle(child as unknown as ChildProcess, log);

test("the worker process: an 'error' is its exit, reported once, and a send to a dead child does nothing", async () => {
  const child = new FakeChild();
  const handle = handleOf(child);
  const exits: Array<number | null> = [];
  handle.onExit((code) => exits.push(code));
  handle.send({ type: "stop" });
  assert.equal(child.sent.length, 1);
  child.emit("error", new Error("channel closed"));
  assert.deepEqual(exits, [null]);
  assert.equal(child.killed, 1);
  child.emit("exit", 1);
  assert.deepEqual(exits, [null], "reported once");
  handle.send({ type: "stop" });
  assert.equal(child.sent.length, 1, "nothing sent after the exit");
  // A listener added after the exit still hears it.
  const late = await new Promise<number | null>((resolve) => handle.onExit(resolve));
  assert.equal(late, null);

  const disconnected = new FakeChild();
  disconnected.connected = false;
  handleOf(disconnected).send({ type: "stop" });
  assert.equal(disconnected.sent.length, 0);

  const failing = new FakeChild();
  failing.sendError = new Error("EPIPE");
  const failingHandle = handleOf(failing);
  const failed = new Promise<number | null>((resolve) => failingHandle.onExit(resolve));
  failingHandle.send({ type: "stop" });
  assert.equal(await failed, null, "a failed send is an exit");
});

test("the worker process: its stderr goes to the log a line at a time, prefixed, capped and with numbers and chat ids masked", async () => {
  const child = new FakeChild();
  const lines: string[] = [];
  handleOf(child, (line) => lines.push(line));
  child.stderr.write("first line\r\nsecond ");
  child.stderr.write("half\n");
  child.stderr.write("from 15550001234@s.whatsapp.net and 987654321098765@lid, code 123456\n");
  child.stderr.write(`${"x".repeat(LOG_LINE_CHARS + 50)}\n`);
  child.stderr.write("\n");
  child.stderr.end("no newline at the end");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(lines.slice(0, 3), ["[whatsapp] first line", "[whatsapp] second half", "[whatsapp] from … and …, code …"]);
  assert.equal(lines[3], `[whatsapp] ${"x".repeat(LOG_LINE_CHARS)}…`);
  assert.equal(lines[4], "[whatsapp] no newline at the end");
  assert.equal(lines.length, 5, "blank lines are not logged");
  assert.ok(lines.every((line) => !/\d{5,}/.test(line)));
});

test("the worker's path: beside the box's bundle, and run from app.asar.unpacked when the bundle is inside app.asar", () => {
  // A packaged app on Windows and on Linux or macOS.
  assert.equal(outsideAsar("C:\\Program Files\\Wisp\\resources\\app.asar\\dist\\whatsapp-worker\\main.mjs"), "C:\\Program Files\\Wisp\\resources\\app.asar.unpacked\\dist\\whatsapp-worker\\main.mjs");
  assert.equal(outsideAsar("/opt/Wisp/resources/app.asar/dist/whatsapp-worker/main.mjs"), "/opt/Wisp/resources/app.asar.unpacked/dist/whatsapp-worker/main.mjs");
  // Already unpacked, a development tree, and folders whose names only contain "app.asar": unchanged.
  for (const path of [
    "/opt/app/resources/app.asar.unpacked/dist/whatsapp-worker/main.mjs",
    "C:\\Users\\me\\projects\\app\\dist\\whatsapp-worker\\main.mjs",
    "/home/me/app/dist/whatsapp-worker/main.mjs",
    "/home/me/my-app.asar/dist/whatsapp-worker/main.mjs",
    "/home/me/app.asar.d/dist/whatsapp-worker/main.mjs",
  ]) {
    assert.equal(outsideAsar(path), path);
  }
  // The whole path, as the host builds it from the box's own folder.
  const dev = join("C:\\", "Users", "me", "projects", "app", "dist", "box");
  assert.equal(workerScriptPath(dev), join("C:\\", "Users", "me", "projects", "app", "dist", "whatsapp-worker", "main.mjs"));
  const packaged = join("C:\\", "Program Files", "Wisp", "resources", "app.asar", "dist", "box");
  assert.equal(workerScriptPath(packaged), join("C:\\", "Program Files", "Wisp", "resources", "app.asar.unpacked", "dist", "whatsapp-worker", "main.mjs"));
});

// ---- the box host -----------------------------------------------------------------------------

const MOCK_MODELS: BoxModelConfig = { defaultModel: { provider: "mock", model: "mock-1" }, reasoningEffort: "default", temperature: null, xai: null, openai: null, anthropic: null, custom: null, claudeCode: null };
const TOKEN = "t".repeat(40);

async function bootHost(): Promise<{
  box: BoxHost;
  dir: string;
  spawned: () => number;
  workers: FakeWorker[];
  envs: NodeJS.ProcessEnv[];
  logs: string[];
  call: <T>(method: string, args?: unknown) => Promise<T>;
}> {
  const dir = tempDir();
  const workers: FakeWorker[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const logs: string[] = [];
  const box = await startBoxHost({
    dataDir: dir,
    version: "test",
    token: TOKEN,
    host: "127.0.0.1",
    port: 0,
    bridgeListener: "shared",
    refreshChatGptToken: async () => {
      throw new Error("not used");
    },
    mcpAuth: { accessToken: async () => null, forget: async () => undefined },
    spawnWhatsAppWorker: (env) => {
      envs.push(env);
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    log: (line) => logs.push(line),
  });
  after(() => box.close());
  const call = async <T>(method: string, args: unknown = {}): Promise<T> => {
    const response = await fetch(`http://127.0.0.1:${box.port}/api/${method}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(args) });
    const body = await response.json();
    if (response.status !== 200) throw new Error(`${response.status}: ${JSON.stringify(body)}`);
    return body as T;
  };
  return { box, dir, spawned: () => workers.length, workers, envs, logs, call };
}

test("the box on this PC builds the phone channel at its first configure, sealed with the key it is given, which it never hands back", async () => {
  const { box, dir, spawned, logs, call } = await bootHost();
  const key = randomBytes(32);
  seedOwners(dir, key);
  await assert.rejects(call("startPhonePairing"), /409/, "refused until the box is configured");
  assert.equal((await call<ChannelsState>("channelsState")).whatsapp.state, "off");

  box.configure({ models: MOCK_MODELS, workspaceRoot: join(dir, "workspaces"), cloud: null, channelsKey: key.toString("base64") });
  assert.equal("channelsKey" in (box.config() ?? {}), false, "the key is not kept with the configuration");
  const pairing = await call<{ code: string; expiresAt: number }>("startPhonePairing");
  assert.match(pairing.code, /^\d{6}$/);
  const state = await call<ChannelsState>("channelsState");
  assert.equal(state.pairing?.code, pairing.code);
  assert.deepEqual(state.owners.map((owner) => owner.number), ["15550001", "15550002"], "the owners were read with the key");
  await call("removePhoneOwner", { number: "15550001" });
  assert.equal(spawned(), 0, "no worker for the state, a pairing code or a removal");
  assert.throws(() => readSealed(join(dir, "channels", "owners.json"), null), SealedNoKeyError);
  assert.deepEqual(savedOwners(dir, key), ["15550002"]);
  assert.ok(logs.every((line) => !line.includes(pairing.code) && !line.includes(key.toString("base64")) && !line.includes("15550001")));

  await call("linkWhatsApp", { mode: "dedicated" });
  assert.equal(spawned(), 1);
  await call("unlinkWhatsApp");
  await box.close();
  assert.ok(!existsSync(join(dir, "channels", "whatsapp", "session.bin")));
});

test("a key that isn't 32 bytes is no key: sealed owners then show an error, are not written over, and the log names no key", async () => {
  const { box, dir, logs, call, spawned } = await bootHost();
  const key = randomBytes(32);
  seedOwners(dir, key);
  const before = readFileSync(join(dir, "channels", "owners.json"));
  box.configure({ models: MOCK_MODELS, workspaceRoot: join(dir, "workspaces"), cloud: null, channelsKey: "c2hvcnQ=" });
  assert.deepEqual((await call<ChannelsState>("channelsState")).whatsapp, { state: "error", detail: NO_KEY, reason: "unreadable", mode: "dedicated" });
  await assert.rejects(call("startPhonePairing"), /409/);
  await assert.rejects(call("removePhoneOwner", { number: "15550001" }), /409/);
  await assert.rejects(call("linkWhatsApp", { mode: "self" }), /409/);
  assert.deepEqual(readFileSync(join(dir, "channels", "owners.json")), before);
  assert.equal(spawned(), 0);
  assert.ok(logs.some((line) => /not 32 bytes/.test(line)));
  assert.ok(logs.every((line) => !line.includes("c2hvcnQ=")));
});

test("the key crosses only the box-control edge: the admin edge's configure drops it", () => {
  const config = { models: MOCK_MODELS, workspaceRoot: "/w", cloud: null, channelsKey: randomBytes(32).toString("base64") };
  const admin = boxAdminEdge.methods.configure.schema!.parse(config) as Record<string, unknown>;
  assert.equal("channelsKey" in admin, false);
  const control = boxControlEdge.methods.configure.schema!.parse(config) as Record<string, unknown>;
  assert.equal(control.channelsKey, config.channelsKey);
});

// ---- fix round 1 ------------------------------------------------------------------------------

/** Every .ts file under a folder, recursively. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
}

test("no file under src/box/channels holds the harness or the store: no value import, no field, no construction", () => {
  const files = sources(join(process.cwd(), "src", "box", "channels"));
  assert.ok(files.some((file) => file.endsWith("service.ts")) && files.some((file) => file.endsWith("router.ts")), "the channel sources are read");
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/^import\s+([^;]*?)\s+from\s+"((?:\.\.\/)+)(harness|store)";/gm)) {
      assert.match(match[1], /^type\s/, `${file} imports ${match[3]} as a value`);
    }
    assert.doesNotMatch(source, /:\s*(Harness|BoxStore)\b/, `${file} declares a Harness or a BoxStore`);
    assert.doesNotMatch(source, /new\s+(Harness|BoxStore)\b/, `${file} makes a Harness or a BoxStore`);
  }
});

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000, what = "the condition"): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await settle(20);
  }
}

const OWNER = "15550001@s.whatsapp.net";
const OPEN = { type: "open", number: "15559999", ownIds: ["15559999@s.whatsapp.net"] };
const sentTexts = (worker: FakeWorker) => worker.received.flatMap((message) => (message.type === "send" && message.to === OWNER && message.text != null ? [message.text] : []));

test("close() called twice: the second call waits for the same stop, which lets the worker save its session", async () => {
  const { box, dir, workers, call } = await bootHost();
  box.configure({ models: MOCK_MODELS, workspaceRoot: join(dir, "workspaces"), cloud: null });
  await call("linkWhatsApp", { mode: "dedicated" });
  workers[0].stopMs = 200;
  const first = box.close();
  let secondDone = false;
  const second = box.close().then(() => (secondDone = true));
  await settle(60);
  assert.equal(secondDone, false, "the second call did not resolve at once");
  await second;
  assert.ok(workers[0].received.some((message) => message.type === "stop"), "the worker was asked to save and stop");
  assert.equal(workers[0].exited, true, "and had exited when the second call resolved");
  await first;
});

test("the local box's worker runs without the model and cloud secrets of the box's environment", async () => {
  const saved = { XAI_API_KEY: process.env.XAI_API_KEY, E2B_API_KEY: process.env.E2B_API_KEY, WISP_PHONE_TEST_KEEP: process.env.WISP_PHONE_TEST_KEEP };
  process.env.XAI_API_KEY = "xai-from-the-shell";
  process.env.E2B_API_KEY = "e2b-from-the-shell";
  process.env.WISP_PHONE_TEST_KEEP = "1";
  try {
    const { box, dir, envs, call } = await bootHost();
    box.configure({ models: MOCK_MODELS, workspaceRoot: join(dir, "workspaces"), cloud: null });
    await call("linkWhatsApp", { mode: "dedicated" });
    assert.equal(envs.length, 1);
    assert.equal(envs[0].XAI_API_KEY, undefined);
    assert.equal(envs[0].E2B_API_KEY, undefined);
    assert.equal(envs[0].WISP_PHONE_TEST_KEEP, "1", "the rest of the environment is kept");
    assert.equal(process.env.XAI_API_KEY, "xai-from-the-shell", "the box's own environment is left alone");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("through the real box: a task thread's question reaches a paired owner's phone; one asked in the app, or in an automation run from Run now, doesn't", async () => {
  const model = await startScriptedModel((request) => {
    if (request.afterTools) return { text: "Done." };
    if (request.lastUser.includes("ask")) return { toolCalls: [{ id: `q${request.messages.length}`, name: "ask_user", args: { question: "Which one?", options: ["Red", "Blue"] } }] };
    return { text: "Answer." };
  });
  after(() => model.close());
  const { box, dir, workers, call } = await bootHost();
  writeSealed(join(dir, "channels", "owners.json"), null, { owners: [ALICE], chats: {}, ignored: 0 });
  box.configure({ models: model.models, workspaceRoot: join(dir, "workspaces"), cloud: null });
  const { agent } = await call<{ agent: { id: string } }>("addAgent", { name: "Wisp", description: "" });
  await call("linkWhatsApp", { mode: "dedicated" });
  workers[0].emit(OPEN);
  await until(async () => (await call<ChannelsState>("channelsState")).whatsapp.state === "connected", 5_000, "the link");

  type Entry = { id: string; kind: string; role?: string; content?: string; isStreaming?: boolean };
  const entries = async (sessionId?: string) => (await call<{ entries: Entry[] }>("readTranscriptEnd", { id: agent.id, limit: 50, ...(sessionId != null ? { sessionId } : {}) })).entries;
  await call("deliverMessage", { agentId: agent.id, prompt: "hello", clientNonce: "n1" });
  await until(async () => (await entries()).some((entry) => entry.kind === "message" && entry.role === "assistant" && entry.content === "Answer." && entry.isStreaming !== true), 5_000, "the reply");
  const reply = (await entries()).find((entry) => entry.kind === "message" && entry.role === "assistant" && entry.content === "Answer.")!;
  assert.deepEqual(sentTexts(workers[0]), [], "a PC's ordinary turn tells the phone nothing");

  // A question in a turn started in the app: the user is there, so the phone hears nothing.
  await call("deliverMessage", { agentId: agent.id, prompt: "ask me", clientNonce: "n2" });
  await until(async () => (await entries()).some((entry) => entry.kind === "send-message"), 5_000, "the app's question");
  await settle(100);
  assert.deepEqual(sentTexts(workers[0]), [], "a question asked in the app's turn isn't sent to the phone");
  await call("deliverMessage", { agentId: agent.id, prompt: "Red", clientNonce: "n2b" });
  await until(async () => (await entries()).filter((entry) => entry.kind === "message" && entry.role === "assistant" && entry.content === "Answer." && entry.isStreaming !== true).length === 2, 5_000, "the answer's reply");

  // An automation's Run now is clicked in the app: its turn is the app's, and its question isn't sent to the phone
  // either. (A scheduled run's question reaching the phone is tested on the router, channel-router.test.ts.)
  const [automation] = await call<Array<{ id: string }>>("addAgentAutomation", { id: agent.id, spec: { name: "Check", prompt: "ask me again", trigger: { type: "cron", schedule: "0 9 * * *" } } });
  await call("runAutomationNow", { id: agent.id, automationId: automation.id });
  await until(async () => (await entries()).filter((entry) => entry.kind === "send-message").length === 2, 5_000, "Run now's question");
  await settle(100);
  assert.deepEqual(sentTexts(workers[0]), [], "a question in Run now's turn isn't sent to the phone");
  await call("deliverMessage", { agentId: agent.id, prompt: "Blue", clientNonce: "n2c" });
  await until(async () => (await entries()).filter((entry) => entry.kind === "message" && entry.role === "assistant" && entry.content === "Answer." && entry.isStreaming !== true).length === 3, 5_000, "Run now's reply");

  // A task thread's question: the Threads emit tells the phone, as a thread notice.
  const task = await call<{ sessionId: string }>("makeThreadFromMessage", { agentId: agent.id, entryId: reply.id });
  await call("deliverMessage", { agentId: agent.id, sessionId: task.sessionId, prompt: "ask in the thread", clientNonce: "n3" });
  await until(() => sentTexts(workers[0]).length === 1, 5_000, "the thread's question on the phone");
  assert.match(sentTexts(workers[0])[0], /Wisp asks:/);
  assert.match(sentTexts(workers[0])[0], /This is in a task thread: answer it in the app\./);
});

test("through the real box: changePhoneApprovals turns a phone's approvals on and off, and no message from the phone does", async () => {
  const { box, dir, workers, call } = await bootHost();
  writeSealed(join(dir, "channels", "owners.json"), null, { owners: [ALICE], chats: {}, ignored: 0 });
  box.configure({ models: MOCK_MODELS, workspaceRoot: join(dir, "workspaces"), cloud: null });
  await call("linkWhatsApp", { mode: "dedicated" });
  workers[0].emit(OPEN);
  await until(async () => (await call<ChannelsState>("channelsState")).whatsapp.state === "connected", 5_000, "the link");
  const approvals = async () => (await call<ChannelsState>("channelsState")).owners.map((owner) => owner.approvals);
  assert.deepEqual(await approvals(), [false]);
  ["/approvals on", "/approve", "approve from this phone", "yes 1234"].forEach((text, i) =>
    workers[0].emit({ type: "message", message: { chat: OWNER, sender: "15550001", fromMe: false, id: `A${i}`, timestampMs: Date.now(), text } }),
  );
  await until(() => sentTexts(workers[0]).length >= 3, 5_000, "the replies");
  assert.deepEqual(await approvals(), [false], "no message turns them on");
  await call("changePhoneApprovals", { number: "15550001", allowed: true });
  assert.deepEqual(await approvals(), [true]);
  await assert.rejects(call("changePhoneApprovals", { number: "15559999", allowed: true }), /404/);
  await assert.rejects(call("changePhoneApprovals", { number: "15550001", allowed: "yes" }), /400/);
  workers[0].emit({ type: "message", message: { chat: OWNER, sender: "15550001", fromMe: false, id: "A9", timestampMs: Date.now(), text: "/approvals off" } });
  await settle(100);
  assert.deepEqual(await approvals(), [true], "nor off");
  await call("changePhoneApprovals", { number: "15550001", allowed: false });
  assert.deepEqual(await approvals(), [false]);
  // The second switch: the box the app starts on this PC takes it through the gateway only.
  assert.equal((await call<ChannelsState>("channelsState")).onThisPc, true);
  await call("changePhoneApprovals", { number: "15550001", allowed: true });
  await call("changePhonePcApprovals", { number: "15550001", allowed: true });
  assert.deepEqual((await call<ChannelsState>("channelsState")).owners.map((owner) => owner.pcApprovals), [true]);
  await assert.rejects(call("changePhonePcApprovals", { number: "15550001", allowed: "yes" }), /400/);
  await call("changePhonePcApprovals", { number: "15550001", allowed: false });
  assert.deepEqual((await call<ChannelsState>("channelsState")).owners.map((owner) => owner.pcApprovals), [false]);
});

test("resetPhoneLink is the way out of a saved pairing this PC can't open: the channel is off and empty, and pairing and linking work again", async () => {
  const { box, dir, workers, logs, call } = await bootHost();
  seedOwners(dir, randomBytes(32));
  writeFileSync(join(dir, "channels", "settings.json"), JSON.stringify({ whatsappMode: "self" }));
  box.configure({ models: MOCK_MODELS, workspaceRoot: join(dir, "workspaces"), cloud: null });
  assert.equal((await call<ChannelsState>("channelsState")).whatsapp.state, "error");
  await assert.rejects(call("startPhonePairing"), /409/);

  assert.equal(await call("resetPhoneLink"), null);
  assert.deepEqual(await call<ChannelsState>("channelsState"), { whatsapp: { state: "off", mode: "dedicated" }, onThisPc: true, owners: [], pairing: null, ignored: 0, pairingCancelled: false });
  assert.equal(existsSync(join(dir, "channels", "owners.json")), false);
  assert.equal(existsSync(join(dir, "channels", "settings.json")), false);
  assert.match((await call<{ code: string }>("startPhonePairing")).code, /^\d{6}$/);
  await call("linkWhatsApp", { mode: "self" });
  assert.equal(workers.length, 1);
  assert.equal((await call<ChannelsState>("channelsState")).whatsapp.mode, "self");
  assert.ok(logs.some((line) => line === "channels: the phone channel was reset."));
});

test("resetPhoneLink from a linked channel stops the worker without logging out and clears the owners, the session and the mode", async () => {
  const { box, dir, workers, call } = await bootHost();
  writeSealed(join(dir, "channels", "owners.json"), null, { owners: [ALICE, BOB], chats: {}, ignored: 3 });
  box.configure({ models: MOCK_MODELS, workspaceRoot: join(dir, "workspaces"), cloud: null });
  await call("linkWhatsApp", { mode: "self" });
  workers[0].emit(OPEN);
  workers[0].emit({ type: "auth", auth: "SESSION" });
  await until(async () => (await call<ChannelsState>("channelsState")).whatsapp.state === "connected", 5_000, "the link");
  assert.equal(existsSync(join(dir, "channels", "whatsapp", "session.bin")), true);

  await call("resetPhoneLink");
  assert.equal(workers[0].exited, true, "the worker stopped");
  assert.equal(workers[0].received.some((message) => message.type === "logout"), false, "no logout on WhatsApp's side");
  const state = await call<ChannelsState>("channelsState");
  assert.deepEqual(state, { whatsapp: { state: "off", mode: "dedicated" }, onThisPc: true, owners: [], pairing: null, ignored: 0, pairingCancelled: false });
  assert.equal(existsSync(join(dir, "channels", "whatsapp")), false);
  assert.equal(existsSync(join(dir, "channels", "owners.json")), false);
  assert.equal(existsSync(join(dir, "channels", "settings.json")), false);
  assert.equal(workers.length, 1, "no new worker: nothing is saved to start one with");
});

test("the worker process: a line that never ends is logged in capped pieces, not kept growing", async () => {
  const child = new FakeChild();
  const lines: string[] = [];
  handleOf(child, (line) => lines.push(line));
  child.stderr.write("y".repeat(LOG_LINE_CHARS + 20));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lines.length, 1, "logged before the line ends");
  assert.equal(lines[0], `[whatsapp] ${"y".repeat(LOG_LINE_CHARS)}…`);
  child.stderr.write("z".repeat(10));
  child.stderr.end();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(lines.slice(1), [`[whatsapp] ${"z".repeat(10)}`], "what follows starts afresh");
});

// ---- final review: the link's state, files that can't be read, strangers ------------------------

const sessionPath = (dir: string) => join(dir, "channels", "whatsapp", "session.bin");
const ownersPath = (dir: string) => join(dir, "channels", "owners.json");

test("link is refused while a saved link is connecting or reconnecting, while linking and while linked", async () => {
  const dir = tempDir();
  const key = randomBytes(32);
  writeSealed(sessionPath(dir), key, { auth: "SESSION" });
  const { channels, workers } = service(dir);
  channels.start(key);
  assert.equal(channels.state().whatsapp.reason, "connecting");
  refused(() => channels.link("self"), LINK_REFUSED.connecting);
  workers[0].emit(OPEN);
  assert.equal(channels.state().whatsapp.state, "connected");
  refused(() => channels.link("self"), LINK_REFUSED.connected);
  workers[0].emit({ type: "close", reason: "lost", detail: "" });
  assert.equal(channels.state().whatsapp.reason, "reconnecting");
  refused(() => channels.link("self"), LINK_REFUSED.connecting);
  assert.equal(workers.length, 1, "no link attempt retired the session's worker");
  assert.ok(existsSync(sessionPath(dir)));
  assert.equal(existsSync(join(dir, "channels", "settings.json")), false, "a refused link keeps no mode");

  await channels.unlink();
  channels.link("dedicated");
  assert.equal(channels.state().whatsapp.state, "pairing");
  refused(() => channels.link("self"), LINK_REFUSED.pairing);
  assert.equal(channels.state().whatsapp.mode, "dedicated");
});

const settingsPath = (dir: string) => join(dir, "channels", "settings.json");
const savedSettings = (dir: string) => JSON.parse(readFileSync(settingsPath(dir), "utf8")) as Record<string, unknown>;
const startOf = (worker: FakeWorker) => worker.received.find((message) => message.type === "start");

test("the mode is saved before the link attempt starts, and put back in memory and on disk when the attempt does not start", () => {
  const dir = tempDir();
  mkdirSync(join(dir, "channels"), { recursive: true });
  writeFileSync(settingsPath(dir), JSON.stringify({ whatsappMode: "self" }));
  const savedAtLink: Array<Record<string, unknown>> = [];
  const { channels } = service(dir, {
    createRouter: (deps) => {
      (deps.adapters[0] as WhatsAppLinked).link = () => {
        savedAtLink.push(savedSettings(dir));
        throw new Error("no worker");
      };
      return new ChannelRouter(deps);
    },
  });
  channels.start(null);
  assert.throws(() => channels.link("dedicated"), /no worker/);
  assert.equal(savedAtLink[0]?.whatsappMode, "dedicated", "saved before the adapter was asked to link");
  assert.deepEqual(savedSettings(dir), { whatsappMode: "self" });
  assert.equal(channels.state().whatsapp.mode, "self");
});

test("a mode that can't be saved stops the link before it starts: a CommandError, no attempt, and the earlier mode", async () => {
  const dir = tempDir();
  const key = randomBytes(32);
  let links = 0;
  const { channels, workers } = service(dir, {
    createRouter: (deps) => {
      const adapter = deps.adapters[0] as WhatsAppLinked;
      const link = adapter.link.bind(adapter);
      adapter.link = () => {
        links += 1;
        link();
      };
      return new ChannelRouter(deps);
    },
  });
  channels.start(key);
  // Linked in "self", then WhatsApp opened the account elsewhere: a new link is allowed.
  channels.link("self");
  workers[0].emit({ type: "auth", auth: "SESSION" });
  workers[0].emit(OPEN);
  workers[0].emit({ type: "close", reason: "replaced", detail: "" });
  assert.equal(channels.state().whatsapp.reason, "replaced");
  assert.equal(links, 1);
  // settings.json can't be written: a folder stands where it goes.
  rmSync(settingsPath(dir));
  mkdirSync(settingsPath(dir));
  assert.throws(
    () => channels.link("dedicated"),
    (error: unknown) => error instanceof CommandError && error.status === 500 && error.failureCode === "channels.mode-unsaved" && error.message === MODE_UNSAVED,
  );
  assert.equal(links, 1, "the adapter was not asked to link");
  assert.equal(workers.length, 1);
  assert.equal(channels.state().whatsapp.mode, "self");
  assert.equal(channels.state().whatsapp.reason, "replaced");
});

/**
 * A session stored in "self" mode, connected and then closed as "replaced", and a new link attempt in
 * "dedicated" mode under way.
 */
async function linkingOverSelfSession(t: TestContext | null = null, options: ServiceOptions = {}) {
  const dir = tempDir();
  const key = randomBytes(32);
  writeSealed(sessionPath(dir), key, { auth: "SESSION" });
  mkdirSync(join(dir, "channels"), { recursive: true });
  writeFileSync(settingsPath(dir), JSON.stringify({ whatsappMode: "self" }));
  t?.mock.timers.enable({ apis: ["setTimeout"] });
  const env = service(dir, options);
  env.channels.start(key);
  const first = startOf(env.workers[0]);
  assert.ok(first?.type === "start" && first.mode === "self");
  env.workers[0].emit(OPEN);
  env.workers[0].emit({ type: "close", reason: "replaced", detail: "" });
  env.channels.link("dedicated");
  assert.equal(env.channels.state().whatsapp.state, "pairing");
  assert.equal(env.channels.state().whatsapp.mode, "dedicated");
  assert.equal(savedSettings(dir).whatsappMode, "dedicated", "saved before the attempt");
  const attempt = startOf(env.workers[1]);
  assert.ok(attempt?.type === "start" && attempt.auth === null && attempt.mode === "dedicated");
  return { ...env, dir, key };
}

/** The session stored before the attempt is back in service, with its own mode in memory, on disk and in the worker. */
function selfSessionBack(env: Awaited<ReturnType<typeof linkingOverSelfSession>>) {
  assert.equal(env.channels.state().whatsapp.reason, "connecting");
  assert.equal(env.channels.state().whatsapp.mode, "self");
  assert.deepEqual(savedSettings(env.dir), { whatsappMode: "self" });
  const resumed = startOf(env.workers[2]);
  assert.ok(resumed?.type === "start" && resumed.auth === "SESSION" && resumed.mode === "self", "the worker runs the stored session in its mode");
  env.workers[2].emit(OPEN);
  assert.deepEqual(env.channels.state().whatsapp, { state: "connected", number: "15559999", mode: "self" });
}

test("a link attempt that is cancelled puts back the stored session's mode with the session", async () => {
  const env = await linkingOverSelfSession();
  await env.channels.unlink();
  selfSessionBack(env);
});

test("a link attempt whose code is not scanned in time puts back the stored session's mode with the session", async (t) => {
  const env = await linkingOverSelfSession(t);
  t.mock.timers.tick(PAIRING_TIMEOUT_MS);
  selfSessionBack(env);
});

test("a link attempt WhatsApp refuses leaves the stored session's mode, which a restart then runs it in", async () => {
  const env = await linkingOverSelfSession();
  env.workers[1].emit({ type: "close", reason: "refused", detail: "" });
  assert.equal(env.channels.state().whatsapp.reason, "refused");
  assert.equal(env.channels.state().whatsapp.mode, "self");
  assert.deepEqual(savedSettings(env.dir), { whatsappMode: "self" });
  await env.channels.stop();
  const again = service(env.dir);
  again.channels.start(env.key);
  const resumed = startOf(again.workers[0]);
  assert.ok(resumed?.type === "start" && resumed.auth === "SESSION" && resumed.mode === "self");
});

/** Writes a file as the channel would, except that while `failing` it writes half and fails, as a full disk does. */
function flakyWrite() {
  const state = { failing: false, tries: 0 };
  const writeFile = (path: string, data: string) => {
    state.tries += 1;
    if (state.failing) {
      writeFileSync(path, data.slice(0, Math.floor(data.length / 2)));
      throw new Error("ENOSPC: no space left on device");
    }
    writeFileSync(path, data);
  };
  return { state, writeFile };
}
const leftovers = (dir: string) => readdirSync(join(dir, "channels")).filter((name) => name.endsWith(".tmp"));

test("a settings write that fails part-way leaves the earlier file as it was, and no temporary file", () => {
  const dir = tempDir();
  mkdirSync(join(dir, "channels"), { recursive: true });
  writeFileSync(settingsPath(dir), JSON.stringify({ whatsappMode: "self" }));
  const before = readFileSync(settingsPath(dir));
  const flaky = flakyWrite();
  const { channels, workers } = service(dir, { writeFile: flaky.writeFile });
  channels.start(null);
  flaky.state.failing = true;
  assert.throws(() => channels.link("dedicated"), (error: unknown) => error instanceof CommandError && error.message === MODE_UNSAVED);
  assert.deepEqual(readFileSync(settingsPath(dir)), before);
  assert.deepEqual(leftovers(dir), []);
  assert.equal(workers.length, 0);
  assert.equal(channels.state().whatsapp.mode, "self");
});

test("a stored session that is there but can't be read stops the link before it starts", async () => {
  const dir = tempDir();
  const key = randomBytes(32);
  writeSealed(sessionPath(dir), key, { auth: "SESSION" });
  mkdirSync(join(dir, "channels"), { recursive: true });
  writeFileSync(settingsPath(dir), JSON.stringify({ whatsappMode: "self" }));
  const { channels, workers } = service(dir);
  channels.start(key);
  workers[0].emit(OPEN);
  workers[0].emit({ type: "close", reason: "replaced", detail: "" });
  // Something stands where the session is, so its digest can't be taken.
  rmSync(sessionPath(dir));
  mkdirSync(sessionPath(dir));
  assert.throws(
    () => channels.link("dedicated"),
    (error: unknown) => error instanceof CommandError && error.status === 500 && error.failureCode === "channels.session-unreadable" && error.message === SESSION_UNREADABLE,
  );
  assert.equal(workers.length, 1, "no attempt started");
  assert.equal(channels.state().whatsapp.mode, "self");
  assert.deepEqual(savedSettings(dir), { whatsappMode: "self" });
});

const MY_OWN_NUMBER_LOG = /^channels: the WhatsApp mode could not be read; "my own number" is used for this run\.$/;
const busy = (code: string) => Object.assign(new Error(`${code}: resource busy or locked`), { code });
/** Reads as the channel would, except that `failing(path)` throws for the paths and the number of reads it chooses. */
function flakyRead(failing: (path: string, read: number) => string | null) {
  const reads = new Map<string, number>();
  return (path: string): Buffer => {
    const read = (reads.get(path) ?? 0) + 1;
    reads.set(path, read);
    const code = failing(path, read);
    if (code != null) throw busy(code);
    return readFileSync(path);
  };
}
const isSession = (path: string) => path.endsWith("session.bin");
const isSettings = (path: string) => path.endsWith("settings.json");
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

test("a box that ended during a link attempt and can't read the stored session runs in \"my own number\" for this start, files untouched", async () => {
  for (const [whatsappMode, before] of [["dedicated", "self"], ["self", "dedicated"]] as const) {
    const dir = tempDir();
    mkdirSync(sessionPath(dir), { recursive: true });
    const record = { whatsappMode, linkingFrom: { mode: before, session: "0".repeat(64) } };
    writeFileSync(settingsPath(dir), JSON.stringify(record));
    const bytes = readFileSync(settingsPath(dir));
    const logs: string[] = [];
    const { channels } = service(dir, { log: (line) => logs.push(line) });
    assert.equal(channels.state().whatsapp.mode, "self", `attempt ${whatsappMode}, before it ${before}`);
    assert.equal(logs.filter((line) => MY_OWN_NUMBER_LOG.test(line)).length, 1);
    channels.start(null);
    await settle();
    channels.startPairing();
    assert.deepEqual(readFileSync(settingsPath(dir)), bytes, "the record stays for a later start");
  }
});

test("the attempt stored the session when none was stored before it: its mode, decided without reading the session", () => {
  // Linked in "self" over no session; the code was scanned and the session stored; the box ended before
  // the mode was settled on disk; at the restart the new session.bin is locked by a scanner.
  const dir = tempDir();
  const key = randomBytes(32);
  const first = service(dir);
  first.channels.start(key);
  first.channels.link("self");
  const duringAttempt = readFileSync(settingsPath(dir));
  assert.deepEqual(savedSettings(dir).linkingFrom, { mode: "dedicated", session: null });
  first.workers[0].emit({ type: "auth", auth: "SESSION-2" });
  first.workers[0].emit(OPEN);
  assert.ok(existsSync(sessionPath(dir)));
  writeFileSync(settingsPath(dir), duringAttempt);
  const again = service(dir, { readFile: flakyRead((path) => (isSession(path) ? "EBUSY" : null)) });
  assert.equal(again.channels.state().whatsapp.mode, "self");
  assert.deepEqual(savedSettings(dir), { whatsappMode: "self" }, "settled on disk");

  // The same rule decides "dedicated" when that was the attempt's mode: not a fail-closed guess.
  const other = tempDir();
  mkdirSync(join(other, "channels", "whatsapp"), { recursive: true });
  writeFileSync(sessionPath(other), "stored by the attempt");
  writeFileSync(settingsPath(other), JSON.stringify({ whatsappMode: "dedicated", linkingFrom: { mode: "self", session: null } }));
  const decided = service(other, { readFile: flakyRead((path) => (isSession(path) ? "EACCES" : null)) });
  assert.equal(decided.channels.state().whatsapp.mode, "dedicated");
  assert.deepEqual(savedSettings(other), { whatsappMode: "dedicated" });
});

test("a read that fails for a moment is tried again: the record settles to the right mode", () => {
  const dir = tempDir();
  mkdirSync(join(dir, "channels", "whatsapp"), { recursive: true });
  writeFileSync(sessionPath(dir), "the session stored before the attempt");
  writeFileSync(settingsPath(dir), JSON.stringify({ whatsappMode: "self", linkingFrom: { mode: "dedicated", session: digest(sessionPath(dir)) } }));
  const { channels } = service(dir, { readFile: flakyRead((path, read) => (read <= 2 ? "EBUSY" : null)) });
  assert.equal(channels.state().whatsapp.mode, "dedicated", "the session stored before the attempt is still stored");
  assert.deepEqual(savedSettings(dir), { whatsappMode: "dedicated" });
});

test("a settings.json that is there but can't be read or parsed gives \"my own number\" and is never written; none at all gives \"dedicated\"", async () => {
  for (const [what, options, content] of [
    ["locked", { readFile: flakyRead((path) => (isSettings(path) ? "EACCES" : null)) }, JSON.stringify({ whatsappMode: "dedicated" })],
    ["not JSON", {}, "{ not json"],
  ] as const) {
    const dir = tempDir();
    mkdirSync(join(dir, "channels"), { recursive: true });
    writeFileSync(settingsPath(dir), content);
    const bytes = readFileSync(settingsPath(dir));
    const logs: string[] = [];
    const { channels } = service(dir, { ...options, log: (line) => logs.push(line) });
    assert.equal(channels.state().whatsapp.mode, "self", what);
    assert.equal(logs.filter((line) => MY_OWN_NUMBER_LOG.test(line)).length, 1, what);
    channels.start(null);
    await settle();
    channels.startPairing();
    channels.removeOwner("15550001");
    assert.deepEqual(readFileSync(settingsPath(dir)), bytes, `${what}: byte for byte`);
  }
  const none = service(tempDir());
  assert.equal(none.channels.state().whatsapp.mode, "dedicated");
});

test("a mode put back whose save fails is saved at a change after the disk takes writes again, tried at most once every 5 seconds", async () => {
  let clock = 1_000_000;
  const flaky = flakyWrite();
  const env = await linkingOverSelfSession(null, { writeFile: flaky.writeFile, now: () => clock });
  flaky.state.failing = true;
  await env.channels.unlink();
  assert.equal(env.channels.state().whatsapp.mode, "self");
  assert.equal(savedSettings(env.dir).whatsappMode, "dedicated", "the attempt's record is still on disk");
  assert.deepEqual(leftovers(env.dir), []);
  // Changes within 5 seconds of the failed save don't try it again.
  const tries = flaky.state.tries;
  for (let i = 0; i < 5; i++) env.channels.startPairing();
  clock += 4_999;
  env.channels.startPairing();
  assert.equal(flaky.state.tries, tries);
  clock += 1;
  env.channels.startPairing();
  assert.equal(flaky.state.tries, tries + 1, "tried again once 5 seconds have passed");
  flaky.state.failing = false;
  env.workers[2].emit(OPEN);
  assert.equal(savedSettings(env.dir).whatsappMode, "dedicated", "not yet: the last try was just now");
  clock += 5_000;
  env.workers[2].emit({ type: "close", reason: "lost", detail: "" });
  assert.deepEqual(savedSettings(env.dir), { whatsappMode: "self" });
});

test("the box closing during a link attempt over a stored session leaves the session's mode on disk, with no record", async () => {
  const env = await linkingOverSelfSession();
  await env.channels.stop();
  assert.deepEqual(savedSettings(env.dir), { whatsappMode: "self" });
});

test("a box that ends during a link attempt starts again with the mode of the session stored then", async () => {
  // Ended before the code was scanned: the session stored before the attempt, in its mode.
  const unscanned = await linkingOverSelfSession();
  const again = service(unscanned.dir);
  assert.equal(again.channels.state().whatsapp.mode, "self");
  assert.deepEqual(savedSettings(unscanned.dir), { whatsappMode: "self" }, "settled on disk");
  again.channels.start(unscanned.key);
  const resumed = startOf(again.workers[0]);
  assert.ok(resumed?.type === "start" && resumed.auth === "SESSION" && resumed.mode === "self");

  // Ended after the new session was stored but before its mode was settled on disk: the attempt's mode.
  const linked = await linkingOverSelfSession();
  const duringAttempt = readFileSync(settingsPath(linked.dir));
  linked.workers[1].emit({ type: "auth", auth: "SESSION-2" });
  linked.workers[1].emit(OPEN);
  assert.deepEqual(linked.channels.state().whatsapp, { state: "connected", number: "15559999", mode: "dedicated" });
  assert.deepEqual(savedSettings(linked.dir), { whatsappMode: "dedicated" });
  writeFileSync(settingsPath(linked.dir), duringAttempt);
  const restarted = service(linked.dir);
  assert.equal(restarted.channels.state().whatsapp.mode, "dedicated");
  restarted.channels.start(linked.key);
  const next = startOf(restarted.workers[0]);
  assert.ok(next?.type === "start" && next.auth === "SESSION-2" && next.mode === "dedicated");
});

const GOOD_OWNERS = { owners: [ALICE], chats: {}, ignored: 0 };
/** Owners files that exist but can't be read with the key `key`. */
const badOwners = (key: Buffer): Array<[string, (file: string) => void]> => [
  ["not JSON", (file) => writeFileSync(file, "{ not json")],
  ["JSON of another shape", (file) => writeFileSync(file, JSON.stringify({ owners: "Alice" }))],
  ["sealed with another key", (file) => writeSealed(file, randomBytes(32), GOOD_OWNERS)],
  ["sealed, read with no key", (file) => writeSealed(file, key, GOOD_OWNERS)],
];

for (const [what, write] of badOwners(randomBytes(32))) {
  test(`an owners file that can't be read (${what}) is an "unreadable" error, untouched until Reset, which gives the off state`, async () => {
    const dir = tempDir();
    const key = what === "sealed, read with no key" ? null : randomBytes(32);
    mkdirSync(join(dir, "channels"), { recursive: true });
    write(ownersPath(dir));
    const before = readFileSync(ownersPath(dir));
    const logs: string[] = [];
    const { channels, workers } = service(dir, { log: (line) => logs.push(line) });
    channels.start(key);
    assert.deepEqual(channels.state().whatsapp, { state: "error", detail: NO_KEY, reason: "unreadable", mode: "dedicated" });
    assert.deepEqual(channels.state().owners, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^channels: the owners file .*; the phone channel is off\.$/);
    assert.deepEqual(readFileSync(ownersPath(dir)), before, "after start");
    refused(() => channels.startPairing(), NO_KEY);
    refused(() => channels.link("self"), NO_KEY);
    assert.deepEqual(readFileSync(ownersPath(dir)), before, "after calls that would write");
    assert.equal(workers.length, 0);

    await channels.reset();
    assert.deepEqual(channels.state(), { whatsapp: { state: "off", mode: "dedicated" }, onThisPc: false, owners: [], pairing: null, ignored: 0, pairingCancelled: false });
    assert.equal(existsSync(ownersPath(dir)), false);
  });
}

for (const [what, write] of [
  ["not JSON", (file: string) => writeFileSync(file, "{ not json")],
  ["JSON of another shape", (file: string) => writeFileSync(file, JSON.stringify({ session: "S" }))],
  ["sealed with another key", (file: string) => writeSealed(file, randomBytes(32), { auth: "S" })],
] as const) {
  test(`a session file that can't be read (${what}) is an "unreadable" error, untouched by a link, until Reset gives the off state`, async () => {
    const dir = tempDir();
    const key = randomBytes(32);
    writeSealed(ownersPath(dir), key, GOOD_OWNERS);
    mkdirSync(join(dir, "channels", "whatsapp"), { recursive: true });
    write(sessionPath(dir));
    const before = readFileSync(sessionPath(dir));
    const { channels, workers } = service(dir);
    channels.start(key);
    assert.deepEqual(channels.state().whatsapp, { state: "error", detail: DETAILS.noKey, reason: "unreadable", mode: "dedicated" });
    assert.deepEqual(channels.state().owners.map((owner) => owner.number), ["15550001"], "the owners are read: only the session is out");
    refused(() => channels.link("self"), LINK_REFUSED.unreadable);
    assert.equal(workers.length, 0);
    assert.deepEqual(readFileSync(sessionPath(dir)), before);

    await channels.reset();
    assert.deepEqual(channels.state().whatsapp, { state: "off", mode: "dedicated" });
    assert.equal(existsSync(sessionPath(dir)), false);
  });
}

/** Timers run by hand: `fire(ms)` runs every timer of that delay that is still set. */
function manualTimers() {
  let timers: Array<{ fn: () => void; ms: number }> = [];
  return {
    setTimer: (fn: () => void, ms: number) => {
      const timer = { fn, ms };
      timers.push(timer);
      return () => {
        timers = timers.filter((other) => other !== timer);
      };
    },
    pending: (ms: number) => timers.filter((timer) => timer.ms === ms).length,
    fire(ms: number) {
      const due = timers.filter((timer) => timer.ms === ms);
      timers = timers.filter((timer) => timer.ms !== ms);
      for (const timer of due) timer.fn();
    },
  };
}

const STRANGER = "19990000@s.whatsapp.net";
const strangerSays = (i: number) => ({ type: "message", message: { chat: STRANGER, sender: "19990000", fromMe: false, id: `S${i}`, timestampMs: Date.now(), text: "hello" } });

test("100 stranger messages: no write until the count's save, one or two broadcasts, nothing posted to the worker; the count survives a restart", async () => {
  const dir = tempDir();
  writeSealed(ownersPath(dir), null, { owners: [ALICE], chats: {}, ignored: 2 });
  const timers = manualTimers();
  const { channels, states, workers } = service(dir, { setTimer: timers.setTimer });
  channels.start(null);
  channels.link("dedicated");
  workers[0].emit(OPEN);
  await settle();
  const posted = workers[0].received.length;
  const broadcasts = states.length;
  const onDisk = readFileSync(ownersPath(dir));

  for (let i = 0; i < 100; i++) workers[0].emit(strangerSays(i));
  await settle();
  assert.equal(channels.state().ignored, 102);
  assert.equal(workers[0].received.length, posted, "nothing posted to the worker");
  assert.equal(states.length - broadcasts, 1, "one broadcast at once");
  assert.equal(states.at(-1)?.ignored, 3, "the first count went out at once");
  assert.deepEqual(readFileSync(ownersPath(dir)), onDisk, "not written yet");

  timers.fire(IGNORED_BROADCAST_MS);
  assert.equal(states.length - broadcasts, 2, "then one more for the rest of the burst");
  assert.equal(states.at(-1)?.ignored, 102);
  timers.fire(IGNORED_BROADCAST_MS);
  assert.equal(states.length - broadcasts, 2, "nothing new: nothing more goes out");
  assert.equal(timers.pending(IGNORED_SAVE_MS), 1, "one save for the whole burst");
  timers.fire(IGNORED_SAVE_MS);
  assert.equal(readSealed<{ ignored: number }>(ownersPath(dir), null)?.ignored, 102);

  workers[0].emit(strangerSays(100));
  await settle();
  assert.equal(readSealed<{ ignored: number }>(ownersPath(dir), null)?.ignored, 102, "the next count waits again");
  await channels.stop();
  assert.equal(readSealed<{ ignored: number }>(ownersPath(dir), null)?.ignored, 103, "stop writes it");
  const again = service(dir);
  again.channels.start(null);
  assert.equal(again.channels.state().ignored, 103);
});

test("a reset whose deletion fails builds the channel again from what is left and then says so", async () => {
  const dir = tempDir();
  writeSealed(ownersPath(dir), null, { owners: [ALICE], chats: {}, ignored: 0 });
  writeFileSync(join(dir, "channels", "settings.json"), JSON.stringify({ whatsappMode: "self" }));
  const { channels } = service(dir, {
    remove: (path) => {
      if (path.endsWith("owners.json")) throw new Error("EBUSY");
      rmSync(path, { recursive: true, force: true });
    },
  });
  channels.start(null);
  await assert.rejects(channels.reset(), (error: unknown) => error instanceof CommandError && error.status === 500 && error.message === RESET_INCOMPLETE);
  const state = channels.state();
  assert.equal(state.whatsapp.state, "off", "built again: not 'isn't ready'");
  assert.equal(state.whatsapp.mode, "dedicated");
  assert.deepEqual(state.owners.map((owner) => owner.number), ["15550001"], "what could not be deleted is what it shows");
  assert.match(channels.startPairing().code, /^\d{6}$/);
});

test("unlinking and resetting the link forget every approval code the router holds, before the worker stops", async () => {
  const dir = tempDir();
  const key = randomBytes(32);
  seedOwners(dir, key);
  /** Forgets heard while the newest worker still ran. */
  let forgotWhileRunning = 0;
  const { channels, workers } = service(dir, {
    createRouter: (deps) => {
      const router = new ChannelRouter(deps);
      const forgetCodes = router.forgetCodes.bind(router);
      router.forgetCodes = (channel) => {
        if (workers.length > 0 && !workers.at(-1)!.killed) forgotWhileRunning++;
        forgetCodes(channel);
      };
      return router;
    },
  });
  channels.start(key);
  channels.link("self");
  await channels.unlink();
  assert.equal(forgotWhileRunning, 1, "unlink");
  channels.link("self");
  await channels.reset();
  assert.equal(forgotWhileRunning, 2, "reset");
});
