// The channel router: who is heard (owners, and the pairing code), how a phone's messages become
// turns on a bot, the phone's commands, and that nothing a phone sends can answer an approval at the
// PC; then what goes back: replies, questions, approval notices, automations' results, and how
// sending behaves (the link down, owners removed, typing, stop). A real Harness runs behind it, on
// the scripted model.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  ALLOWED_ONCE,
  APPROVAL_ELSEWHERE_LINE,
  ChannelRouter,
  ANSWER_LIKE_DROPPED,
  CODES_CLOSED,
  CODES_CLOSED_ELSEWHERE,
  HELP,
  NO_BOTS,
  NO_TRANSCRIBER,
  NOT_WAITING,
  PAIRED,
  PHONE_CODE_TTL_MS,
  QUIET_USAGE,
  REFUSED,
  type RouterDeps,
  THREAD_LINE,
  TOO_LONG_LINE,
  transcribeFailed,
  UNKNOWN_COMMAND,
} from "../../src/box/channels/router";
import { STALE_MS } from "../../src/box/channels/whatsapp-linked/filters";
import { MAX_PHONE_ACTION_CHARS } from "../../src/box/phone-approvals";
import { permissionStatusText } from "../../src/renderer/components/reach";
import { toWhatsAppText } from "../../src/box/channels/format";
import { Owners } from "../../src/box/channels/owners";
import type { ActivityPayload, HarnessDeps, TurnOutcome } from "../../src/box/harness";
import { routerApprovals } from "../../src/box/host";
import { CommandError } from "../../src/box/http";
import { buildSkill } from "../../src/box/skills";
import { VoiceError } from "../../src/box/voice";
import type { ChannelAdapter, ChannelContext, ChannelStatus, ChatRef, InboundMessage, Outbound } from "../../src/shared/channels";
import { COMPACT_BUSY } from "../../src/shared/compact";
import type { CompactResult } from "../../src/shared/edges";
import { IssuedApprovals, offeredToPhones } from "../../src/local-exec/approvals";
import { ToolApprovals } from "../../src/main/tool-approvals";
import type { LocalToolDescriptor, PermissionAsk, ToolResult } from "../../src/shared/gateway-protocol";
import { pcPhoneText } from "../../src/shared/phone-pc-approvals";
import { MAIN_SESSION, type MessageEntry, type Risk, type NoticeEntry, type ResultDelivery, type SendMessageEntry, type UserAttachmentEntry, type VoiceTranscription } from "../../src/shared/model";
import { agent, setup, tempDir } from "./harness-fixture";
import { type ScriptedReply, type ScriptedRequest, startScriptedModel, until } from "./scripted-model";

const CHANNEL = "whatsapp-linked" as const;
const SENDER = "15550001";
const CHAT = `${SENDER}@c`;
const NOW = 1_700_000_000_000;

const from = (sender: string, text: string, id: string = randomUUID()): InboundMessage => ({ chat: `${sender}@c`, sender, fromMe: false, id, timestampMs: NOW, text });

class FakeAdapter implements ChannelAdapter {
  readonly id = CHANNEL;
  readonly capabilities: ChannelAdapter["capabilities"] = { maxText: 4_096, buttons: "none", voiceNotes: true, windowHours: null };
  sent: Array<{ chat: string; text: string }> = [];
  /** When each message in `sent` was sent (performance.now()). */
  sentAt: number[] = [];
  typing: Array<{ chat: string; on: boolean }> = [];
  context: ChannelContext | null = null;
  state: ChannelStatus["state"] = "connected";
  failing = false;
  /** "throw": setTyping throws; "reject": it returns a rejected promise. */
  typingFails: "throw" | "reject" | null = null;
  stopped = false;

  async start(context: ChannelContext): Promise<void> {
    this.context = context;
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
  status(): ChannelStatus {
    return { state: this.state };
  }
  async send(chat: ChatRef, out: Outbound): Promise<void> {
    if (this.failing) throw new Error(`link down for ${chat.chat}`);
    this.sent.push({ chat: chat.chat, text: out.text ?? "" });
    this.sentAt.push(performance.now());
  }
  setTyping(chat: ChatRef, on: boolean): void | Promise<void> {
    if (this.typingFails === "throw") throw new Error(`no presence for ${chat.chat}`);
    if (this.typingFails === "reject") return Promise.reject(new Error(`no presence for ${chat.chat}`));
    this.typing.push({ chat: chat.chat, on });
  }
}

interface WorldOptions {
  script?: (request: ScriptedRequest) => ScriptedReply;
  /** The bots, oldest first unless createdAt says otherwise; [] for none. Default: Wisp (a1). */
  bots?: Array<{ id: string; name: string; createdAt?: number; isGroup?: boolean }>;
  debounceMs?: number;
  /** CHAT is paired before the test. Default true. */
  paired?: boolean;
  skills?: string[];
  localTools?: LocalToolDescriptor[];
  extra?: Partial<HarnessDeps>;
  harness?: (real: RouterDeps["harness"]) => RouterDeps["harness"];
  /** Default: the host's routerApprovals over the real harness. */
  approvals?: (real: RouterDeps["approvals"]) => RouterDeps["approvals"];
  /** The router's clock. Default: NOW. */
  now?: () => number;
  typingEveryMs?: number;
  typingMaxMs?: number;
  /** The adapter has no setTyping. */
  noTyping?: boolean;
  transcribe?: RouterDeps["transcribe"];
  transcribeTimeoutMs?: number;
  /** Where the router's codes come from. Default: node:crypto. */
  randomCode?: () => number;
  /** Telling of a permission request throws, after the router heard it. */
  emitThrows?: boolean;
}

async function world(options: WorldOptions = {}) {
  const scripted = await startScriptedModel(options.script ?? (() => ({ text: "On it." })));
  // The harness's main-session activity goes to the router, as the host will send it.
  let tapped: ChannelRouter | null = null;
  const emit = (channel: string, payload: unknown) => {
    if (channel === "activity") tapped?.activity(payload as ActivityPayload);
    if (channel === "activity" && options.emitThrows === true && (payload as ActivityPayload)?.kind === "needs-approval") throw new Error("telling of the activity failed");
  };
  const fixture = setup(scripted.models, null, null, { dir: tempDir("wisp-router-"), localTools: options.localTools ?? [] }, { retryDelaysMs: [], ...options.extra, emit });
  const { dir, store, harness } = fixture;
  const bots = options.bots ?? [{ id: "a1", name: "Wisp" }];
  bots.forEach((bot, index) => store.putAgent({ ...agent(bot.id), name: bot.name, createdAt: bot.createdAt ?? 1_000 + index, isGroup: bot.isGroup ?? false }));
  const owners = new Owners(join(dir, "channels", "owners.json"), null, () => NOW);
  if (options.paired ?? true) assert.equal(owners.tryPair(CHAT, owners.startPairing().code), true);
  const adapter = new FakeAdapter();
  if (options.noTyping) Object.assign(adapter, { setTyping: undefined });
  const logged: string[] = [];
  const state = { changes: 0, summarising: false };
  const router = new ChannelRouter({
    store,
    harness: options.harness != null ? options.harness(harness) : harness,
    approvals: options.approvals != null ? options.approvals(routerApprovals(harness)) : routerApprovals(harness),
    owners,
    adapters: [adapter],
    skillCommands: () => options.skills ?? [],
    summarising: () => state.summarising,
    changed: () => state.changes++,
    now: options.now ?? (() => NOW),
    debounceMs: options.debounceMs ?? 0,
    ...(options.typingEveryMs != null ? { typingEveryMs: options.typingEveryMs } : {}),
    ...(options.typingMaxMs != null ? { typingMaxMs: options.typingMaxMs } : {}),
    ...(options.transcribe != null ? { transcribe: options.transcribe } : {}),
    ...(options.transcribeTimeoutMs != null ? { transcribeTimeoutMs: options.transcribeTimeoutMs } : {}),
    ...(options.randomCode != null ? { randomCode: options.randomCode } : {}),
    log: (line) => logged.push(line),
  });
  tapped = router;
  await router.start();
  const last = () => adapter.sent.at(-1)?.text;
  /** What a chat was sent, in order. */
  const texts = (chat = CHAT) => adapter.sent.filter((message) => message.chat === chat).map((message) => message.text);
  /** Sends a message from the owner and waits for the router's reply to it. */
  const command = async (text: string, sender = SENDER) => {
    const before = adapter.sent.length;
    router.inbound(CHANNEL, from(sender, text));
    await until(() => adapter.sent.length > before, 5_000, `a reply to ${text}`);
  };
  const users = (agentId = "a1") => store.entries(agentId).filter((e): e is MessageEntry => e.kind === "message" && e.role === "user");
  /** Pairs another phone. */
  const pair = (sender: string) => assert.equal(owners.tryPair(`${sender}@c`, owners.startPairing().code), true);
  /** The adapter's link comes up, as the adapter reports it. */
  const connect = () => {
    adapter.state = "connected";
    adapter.context!.onStatus({ state: "connected" });
  };
  /** A prompt sent from the PC (or, with `source` "automation", by the scheduler); `settled` hears how its turn ends. */
  const fromPc = (prompt: string, settled?: (outcome: TurnOutcome) => void, source: MessageEntry["source"] = "user") =>
    harness.submitPrompt("a1", { prompt, attachmentPaths: [], attachmentNames: [], clientNonce: randomUUID(), source }, settled);
  /** Runs an automation's prompt and hands its outcome to the router as the host will. */
  const automation = (deliver: ResultDelivery | undefined, prompt = "[Automation “Morning brief”] Brief me.") =>
    new Promise<TurnOutcome>((resolve) => {
      fromPc(
        prompt,
        (outcome) => {
          router.automationSettled("a1", deliver, outcome);
          resolve(outcome);
        },
        "automation",
      );
    });
  const done = async () => {
    await router.stop();
    // As the host does on stop: a count not yet saved is written now, not by a timer after the folder is gone.
    owners.flush();
    for (const bot of bots) if (!bot.isGroup) harness.interrupt(bot.id);
    await until(() => bots.every((bot) => bot.isGroup || !harness.isRunning(bot.id)), 5_000, "the bots to stop");
    await scripted.close();
  };
  /** A file the adapter downloaded for a message: <dir>/attachments/<folder>/<name>. */
  const file = (name: string, content = "bytes") => {
    const folder = join(dir, "attachments", randomUUID());
    mkdirSync(folder, { recursive: true });
    const path = join(folder, name);
    writeFileSync(path, content);
    return path;
  };
  return { ...fixture, dir, scripted, owners, adapter, router, logged, state, last, texts, command, users, pair, connect, fromPc, automation, file, done };
}

/** Lets the timers and promises the router started run. */
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- who is heard ------------------------------------------------------------------------

test("a stranger gets nothing, and is counted", async () => {
  const w = await world();
  try {
    w.router.inbound(CHANNEL, from("19990000", "hello"));
    w.router.inbound(CHANNEL, from("19990000", "/help"));
    w.router.inbound(CHANNEL, from("19990000", "123456"));
    await settle();
    assert.deepEqual(w.adapter.sent, []);
    assert.equal(w.store.entries("a1").length, 0);
    assert.equal(w.owners.ignored(), 3);
    assert.equal(w.state.changes, 3);
    assert.deepEqual(w.logged, []);
    assert.equal(w.owners.isOwner("19990000@c"), false);
    assert.deepEqual(w.owners.chat("19990000@c"), { agentId: null, quietUntil: 0, lastInboundAt: 0 }, "no state kept for the stranger");
  } finally {
    await w.done();
  }
});

test("the pairing code makes the sender an owner", async () => {
  const w = await world({ paired: false });
  try {
    const { code } = w.owners.startPairing();
    // The adapter reaches the router through the context start() gave it.
    w.adapter.context!.onInbound(from(SENDER, `my code is ${code}`));
    await until(() => w.adapter.sent.length === 1);
    assert.deepEqual(w.adapter.sent[0], { chat: CHAT, text: PAIRED });
    assert.equal(w.owners.isOwner(CHAT), true);
    assert.equal(w.state.changes, 1);
    assert.equal(w.store.entries("a1").length, 0, "the code is not sent to a bot");
    assert.deepEqual(w.logged, []);
  } finally {
    await w.done();
  }
});

// ---- messages become turns -----------------------------------------------------------------

test("an owner's message becomes a turn on the oldest bot that is not a group", async () => {
  const w = await world({ bots: [{ id: "a1", name: "Wisp", createdAt: 1_000 }, { id: "a2", name: "Scout", createdAt: 2_000 }, { id: "g1", name: "Team", createdAt: 500, isGroup: true }] });
  try {
    const message = from(SENDER, "What's on today?");
    w.router.inbound(CHANNEL, message);
    await until(() => w.scripted.requests.length === 1);
    const user = w.users()[0];
    assert.equal(user.content, "What's on today?");
    assert.equal(user.via, "whatsapp-linked");
    assert.equal(user.source, "channel");
    assert.equal(user.clientNonce, `wa-${message.id}`);
    assert.equal(w.owners.chat(CHAT).agentId, "a1", "the choice is stored for the chat");
    assert.equal(w.owners.chat(CHAT).lastInboundAt, NOW);
    await until(() => w.adapter.sent.length === 1, 5_000, "the reply");
    assert.deepEqual(w.adapter.sent, [{ chat: CHAT, text: "*Wisp*\n\nOn it." }], "two bots (the group chat isn't one): the reply names its bot");
  } finally {
    await w.done();
  }
});

test("messages sent in a burst are one prompt", async () => {
  const w = await world({ debounceMs: 30 });
  try {
    const first = from(SENDER, "first");
    w.router.inbound(CHANNEL, first);
    await settle(5);
    w.router.inbound(CHANNEL, from(SENDER, "second"));
    await until(() => w.scripted.requests.length === 1);
    await settle(60);
    assert.equal(w.users().length, 1);
    assert.equal(w.users()[0].content, "first\nsecond");
    assert.equal(w.users()[0].clientNonce, `wa-${first.id}`);
  } finally {
    await w.done();
  }
});

test("the same WhatsApp message delivered twice is one turn", async () => {
  const w = await world({ script: () => ({ text: "On it.", delayMs: 150 }) });
  try {
    const message = from(SENDER, "Book the table");
    w.router.inbound(CHANNEL, message);
    await until(() => w.scripted.requests.length === 1, 5_000, "the first turn to start");
    w.router.inbound(CHANNEL, { ...message });
    await until(() => !w.harness.isRunning("a1"));
    await settle();
    assert.equal(w.users().length, 1);
    assert.equal(w.users()[0].content, "Book the table");
    assert.equal(w.scripted.requests.length, 1);

    // Delivered again after the box restarted (a router that never saw it): the harness's nonce check drops it.
    const restarted = new ChannelRouter({ store: w.store, harness: w.harness, approvals: routerApprovals(w.harness), owners: w.owners, adapters: [w.adapter], skillCommands: () => [], summarising: () => false, changed: () => undefined, now: () => NOW, debounceMs: 0, log: () => undefined });
    restarted.inbound(CHANNEL, { ...message });
    await settle(60);
    assert.equal(w.users().length, 1);
    assert.equal(w.users()[0].content, "Book the table");
    await restarted.stop();
  } finally {
    await w.done();
  }
});

test("with no bots it says so", async () => {
  const w = await world({ bots: [] });
  try {
    await w.command("hello");
    assert.equal(w.last(), NO_BOTS);
    for (const text of ["/bots", "/bot wisp", "/status", "/stop", "/new", "/compact"]) {
      await w.command(text);
      assert.equal(w.last(), NO_BOTS, text);
    }
    await w.command("/help");
    assert.equal(w.last(), HELP);
  } finally {
    await w.done();
  }
});

test("a group chat is never a phone's bot", async () => {
  const w = await world({ bots: [{ id: "g1", name: "Team", isGroup: true }] });
  try {
    await w.command("hello");
    assert.equal(w.last(), NO_BOTS);
    await w.command("/bot team");
    assert.equal(w.last(), NO_BOTS);
    assert.equal(w.store.entries("g1").length, 0);
  } finally {
    await w.done();
  }
});

// ---- commands --------------------------------------------------------------------------------

test("/help lists the commands, /compact after /new", async () => {
  const w = await world();
  try {
    await w.command("/help");
    assert.equal(
      w.last(),
      [
        "/bots — list your bots",
        "/bot <name> — switch bot",
        "/status — what the current bot is doing",
        "/stop — stop it",
        "/new — start a fresh conversation",
        "/compact — summarise earlier messages",
        "/quiet 2h — no unasked messages for a while",
      ].join("\n"),
    );
    await w.command("/HELP");
    assert.equal(w.last(), HELP, "matched case-insensitively");
    await w.command("   /Help me");
    assert.equal(w.last(), HELP, "leading spaces and words after it");
  } finally {
    await w.done();
  }
});

test("/bots and /bot", async () => {
  const w = await world({ bots: [{ id: "a1", name: "Wisp" }, { id: "a2", name: "Scout" }, { id: "a3", name: "Wispy" }, { id: "g1", name: "Team", isGroup: true }] });
  try {
    await w.command("/bots");
    assert.equal(w.last(), "Your bots:\n• Wisp (current)\n• Scout\n• Wispy");
    await w.command("/bot sc");
    assert.equal(w.last(), "Now talking to Scout.");
    assert.equal(w.owners.chat(CHAT).agentId, "a2");
    await w.command("/bots");
    assert.equal(w.last(), "Your bots:\n• Wisp\n• Scout (current)\n• Wispy");
    await w.command("/bot nobody");
    assert.equal(w.last(), 'No bot named "nobody". Send /bots to list them.');
    await w.command("/bot wi");
    assert.equal(w.last(), 'More than one bot starts with "wi": Wisp, Wispy.');
    await w.command("/bot team");
    assert.equal(w.last(), 'No bot named "team". Send /bots to list them.', "a group chat isn't a bot to switch to");
    await w.command("/bot");
    assert.equal(w.last(), "Send /bot and a bot's name. Send /bots to list them.");
    await w.command(`/bot ${"x".repeat(100_000)}`);
    assert.equal(w.last(), `No bot named "${"x".repeat(60)}…". Send /bots to list them.`, "a huge name is not echoed whole");
    assert.equal(w.owners.chat(CHAT).agentId, "a2");

    // The next plain message goes to Scout.
    w.router.inbound(CHANNEL, from(SENDER, "hi Scout"));
    await until(() => w.users("a2").length === 1);
    assert.equal(w.users("a2")[0].content, "hi Scout");
    assert.equal(w.users("a1").length, 0);
    await until(() => w.last() === "*Scout*\n\nOn it.", 5_000, "Scout's reply");

    await w.command("/BOT WISP");
    assert.equal(w.last(), "Now talking to Wisp.", "an exact name wins over a longer one it starts");
  } finally {
    await w.done();
  }
});

test("a bot the chat chose that is gone falls back to the oldest", async () => {
  const w = await world({ bots: [{ id: "a1", name: "Wisp" }, { id: "a2", name: "Scout" }] });
  try {
    await w.command("/bot scout");
    w.store.deleteAgent("a2");
    await w.command("/status");
    assert.equal(w.last(), "Wisp is idle.");
  } finally {
    await w.done();
  }
});

test("/status says idle, working or summarising", async () => {
  const w = await world({ script: () => ({ hang: true }) });
  try {
    await w.command("/status");
    assert.equal(w.last(), "Wisp is idle.");
    w.router.inbound(CHANNEL, from(SENDER, "think hard"));
    await until(() => w.scripted.requests.length === 1);
    await w.command("/status");
    assert.equal(w.last(), "Wisp is working.");
    w.state.summarising = true;
    await w.command("/status");
    assert.equal(w.last(), "Wisp is summarising earlier messages.");
  } finally {
    await w.done();
  }
});

test("/stop interrupts the running turn", async () => {
  const w = await world({ script: () => ({ hang: true }) });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "take your time"));
    await until(() => w.scripted.requests.length === 1);
    await w.command("/stop");
    assert.equal(w.last(), "Stopped.");
    await until(() => !w.harness.isRunning("a1"));
    assert.equal(w.store.getAgent("a1")!.lastTurnSettlement?.outcome, "cancelled");
    await w.command("/stop");
    assert.equal(w.last(), "Wisp wasn't doing anything.");
    await settle(50);
    assert.deepEqual(w.texts(), ["Stopped.", "Wisp wasn't doing anything."], "stopped from the phone: not \"Stopped at the PC.\"");
  } finally {
    await w.done();
  }
});

test("/stop and /new drop what was buffered; another command submits it first", async () => {
  const w = await world({ debounceMs: 10_000 });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "never sent"));
    await w.command("/stop");
    w.router.inbound(CHANNEL, from(SENDER, "nor this"));
    await w.command("/new");
    assert.equal(w.users().length, 0);

    w.router.inbound(CHANNEL, from(SENDER, "sent before the status"));
    await w.command("/status");
    assert.deepEqual(w.users().map((user) => user.content), ["sent before the status"]);
    assert.ok(w.texts().some((text) => /^Wisp is (working|idle)\.$/.test(text)));
  } finally {
    await w.done();
  }
});

test("/new starts a fresh conversation", async () => {
  const w = await world();
  try {
    w.router.inbound(CHANNEL, from(SENDER, "remember this"));
    await until(() => !w.harness.isRunning("a1") && w.store.entries("a1").some((e) => e.kind === "message" && e.role === "assistant"));
    await until(() => w.last() === "On it.", 5_000, "the reply");
    await w.command("/new");
    assert.equal(w.last(), "Started a fresh conversation with Wisp.");
    assert.equal(w.store.entries("a1").length, 0);
  } finally {
    await w.done();
  }
});

test("/quiet", async () => {
  const w = await world();
  try {
    await w.command("/quiet 2h");
    assert.equal(w.last(), "Quiet for 2 hours.");
    assert.equal(w.owners.chat(CHAT).quietUntil, NOW + 7_200_000);
    await w.command("/quiet off");
    assert.equal(w.last(), "Quiet is off.");
    assert.equal(w.owners.chat(CHAT).quietUntil, 0);
    await w.command("/quiet soon");
    assert.equal(w.last(), QUIET_USAGE);
    assert.equal(QUIET_USAGE, "Use /quiet 2h, /quiet 30m or /quiet off.");

    await w.command("/quiet 30m");
    assert.equal(w.last(), "Quiet for 30 minutes.");
    assert.equal(w.owners.chat(CHAT).quietUntil, NOW + 1_800_000);
    await w.command("/QUIET 1H");
    assert.equal(w.last(), "Quiet for 1 hour.");
    await w.command("/quiet 1m");
    assert.equal(w.last(), "Quiet for 1 minute.");
    await w.command("/quiet 8760h");
    assert.equal(w.last(), "Quiet for 8760 hours.", "a year is allowed");
    assert.equal(w.owners.chat(CHAT).quietUntil, NOW + 8_760 * 3_600_000);
    for (const odd of ["0h", "-1h", "1.5h", "2", "h", "", "2d", "1e3h", "0x10m"]) {
      await w.command(`/quiet ${odd}`);
      assert.equal(w.last(), QUIET_USAGE, odd);
    }
    for (const long of ["8761h", "99999999h", "525601m"]) {
      await w.command(`/quiet ${long}`);
      assert.equal(w.last(), "Quiet can last a year at most.", long);
    }
    assert.equal(w.owners.chat(CHAT).quietUntil, NOW + 8_760 * 3_600_000, "a refused /quiet changes nothing");
  } finally {
    await w.done();
  }
});

test("an unknown command", async () => {
  const w = await world();
  try {
    for (const text of ["/approve", "/yes", "/", "/ help", "//", "/etc/hosts is broken"]) {
      await w.command(text);
      assert.equal(w.last(), UNKNOWN_COMMAND, text);
    }
    assert.equal(w.users().length, 0, "none of it reaches the bot");
  } finally {
    await w.done();
  }
});

test("a message of only spaces is dropped", async () => {
  const w = await world();
  try {
    w.router.inbound(CHANNEL, from(SENDER, "   \n\t "));
    await settle();
    assert.deepEqual(w.adapter.sent, []);
    assert.equal(w.users().length, 0);
    assert.equal(w.owners.chat(CHAT).lastInboundAt, NOW, "it still counts as the chat's last message");
  } finally {
    await w.done();
  }
});

test("a /name that is one of the bot's skills goes to the bot as a prompt", async () => {
  const w = await world({ skills: ["/daily-report", "/notes:summarize"] });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "/Daily-Report for today"));
    await until(() => w.users().length === 1);
    assert.equal(w.users()[0].content, "/Daily-Report for today");
    await until(() => !w.harness.isRunning("a1"));
    w.router.inbound(CHANNEL, from(SENDER, "/notes:summarize"));
    await until(() => w.users().length === 2);
    w.router.inbound(CHANNEL, from(SENDER, "/notes:other"));
    await until(() => w.texts().includes(UNKNOWN_COMMAND), 5_000, "the unknown command's reply");
    await until(() => !w.harness.isRunning("a1"));
    await settle(50);
    assert.equal(w.users().length, 2, "the unknown one never reached the bot");
    assert.deepEqual(w.texts().filter((text) => text !== "On it."), [UNKNOWN_COMMAND], "only the unknown one was answered with a command's reply");
  } finally {
    await w.done();
  }
});

test("/compact answers in the composer's words", async () => {
  let answer: () => Promise<CompactResult> = async () => ({ compacted: true });
  const calls: Array<[string, string | undefined]> = [];
  const w = await world({
    harness: (real) => ({
      submitPrompt: real.submitPrompt.bind(real),
      interrupt: real.interrupt.bind(real),
      isRunning: real.isRunning.bind(real),
      isAwaiting: real.isAwaiting.bind(real),
      appPromptInTurn: real.appPromptInTurn.bind(real),
      startFresh: real.startFresh.bind(real),
      compactNow: (agentId: string, sessionId?: string) => {
        calls.push([agentId, sessionId]);
        return answer();
      },
    }),
  });
  try {
    await w.command("/compact");
    assert.equal(w.last(), "Earlier messages summarised.");
    assert.deepEqual(calls, [["a1", MAIN_SESSION]]);
    answer = async () => ({ compacted: false, reason: "nothing-yet" });
    await w.command("/compact");
    assert.equal(w.last(), "Nothing to compact yet.");
    answer = async () => ({ compacted: false, reason: "nothing-new" });
    await w.command("/compact");
    assert.equal(w.last(), "Nothing new to compact.");
    answer = async () => ({ compacted: false, reason: "claude-code" });
    await w.command("/compact");
    assert.equal(w.last(), "Claude Code keeps its own context, so there’s nothing to compact.");
    answer = async () => {
      throw new CommandError(409, "Wait until the agent has finished.", "compact.busy");
    };
    await w.command("/compact");
    assert.equal(w.last(), COMPACT_BUSY);
    answer = async () => {
      throw new Error("disk full at C:\\secret");
    };
    await w.command("/compact");
    assert.equal(w.last(), "Earlier messages could not be summarised.");
    // Stopped: nothing to say.
    answer = async () => ({ compacted: false, reason: "stopped" });
    const before = w.adapter.sent.length;
    w.router.inbound(CHANNEL, from(SENDER, "/compact"));
    await settle();
    assert.equal(w.adapter.sent.length, before);
    assert.equal(calls.length, 7);
  } finally {
    await w.done();
  }
});

test("/compact with a real harness: nothing yet on an empty conversation, and busy during a turn", async () => {
  const w = await world({ script: () => ({ hang: true }) });
  try {
    await w.command("/compact");
    assert.equal(w.last(), "Nothing to compact yet.");
    w.router.inbound(CHANNEL, from(SENDER, "go"));
    await until(() => w.scripted.requests.length === 1);
    await w.command("/compact");
    assert.equal(w.last(), COMPACT_BUSY);
  } finally {
    await w.done();
  }
});

// ---- robustness ----------------------------------------------------------------------------------

test("a reply that can't be sent is caught and logged without the chat or its text", async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  const w = await world();
  try {
    w.adapter.failing = true;
    w.router.inbound(CHANNEL, from(SENDER, "/help"));
    w.router.inbound(CHANNEL, from(SENDER, "/bot nobody-secret"));
    await until(() => w.logged.length === 2);
    w.adapter.failing = false;
    await w.command("/status");
    assert.equal(w.last(), "Wisp is idle.", "later replies still go");
    await settle();
    assert.deepEqual(rejections, []);
    for (const line of w.logged) {
      assert.equal(line.includes(SENDER), false);
      assert.equal(line.includes("nobody-secret"), false);
      assert.equal(line.includes("@"), false);
    }
  } finally {
    process.off("unhandledRejection", onRejection);
    await w.done();
  }
});

test("after stop() nothing waiting is submitted, and nothing new is heard", async () => {
  const w = await world({ debounceMs: 40 });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "waiting in the burst"));
    await w.router.stop();
    assert.equal(w.adapter.stopped, true);
    w.router.inbound(CHANNEL, from(SENDER, "after stop"));
    w.router.inbound(CHANNEL, from(SENDER, "/help"));
    await settle(100);
    assert.equal(w.users().length, 0);
    assert.deepEqual(w.adapter.sent, []);
    assert.equal(w.scripted.requests.length, 0);
  } finally {
    await w.done();
  }
});

test("a message unpaired while it waits in a burst never reaches a bot", async () => {
  const w = await world({ debounceMs: 40 });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "about to be unpaired"));
    w.owners.remove(SENDER);
    await settle(100);
    assert.equal(w.users().length, 0);
  } finally {
    await w.done();
  }
});

// ---- nothing from a phone answers an approval ------------------------------------------------------

const SHELL: LocalToolDescriptor = { name: "run_shell", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] }, permissionId: "shell", readOnly: false };

/** A bot whose first step asks to run a command; `ran` counts the runs that were approved. */
const approvalWorld = () => approvalWorldWith(() => undefined);

/** approvalWorld, with `prepare` run before the phone's message is sent. */
async function approvalWorldWith(prepare: (w: Awaited<ReturnType<typeof world>>) => void) {
  const ran = { count: 0 };
  let n = 0;
  const w = await world({
    script: () => (n++ === 0 ? { toolCalls: [{ id: "call_1", name: "run_shell", args: { command: "rm -rf build" } }] } : { text: "Done." }),
    localTools: [SHELL],
    extra: {
      callLocalTool: async (call) => {
        if (call.approval == null) return { kind: "needs-approval", ask: { action: "run-command", target: String(call.args.command), title: "Run a command", machineLabel: "Test PC", risk: "mutating", reasons: ["Runs on your PC."], standingGrant: null } };
        ran.count++;
        return { kind: "ok", output: "done" };
      },
    },
  });
  const card = () => w.store.entries("a1").find((e): e is SendMessageEntry => e.kind === "send-message" && e.message.type === "local-tool-permission");
  const status = () => {
    const found = card();
    return found?.message.type === "local-tool-permission" ? found.message.ask.status : null;
  };
  /** Still pending, still waited on, and the command never ran. */
  const untouched = (what: string) => {
    assert.equal(status(), "pending", `${what}: the card is still pending`);
    assert.equal(w.harness.isAwaiting("a1", MAIN_SESSION), true, `${what}: the run still waits for the PC`);
    assert.equal(w.harness.isRunning("a1", MAIN_SESSION), true, `${what}: the turn is still running`);
    assert.equal(ran.count, 0, `${what}: the command never ran`);
    assert.equal(w.scripted.requests.length, 1, `${what}: no model step was taken`);
  };
  prepare(w);
  w.router.inbound(CHANNEL, from(SENDER, "clean up the build folder"));
  await until(() => status() === "pending", 5_000, "the permission card");
  await until(() => w.texts().includes(APPROVAL), 5_000, "the approval notice");
  return { ...w, ran, card, status, untouched };
}

const APPROVAL_LINE = "Open the app to approve. Reply /stop to cancel.";
const APPROVAL = `⏸ Wisp needs your OK on your PC to run: rm -rf build (on Test PC)\n${APPROVAL_LINE}`;

test("no phone message and no phone command answers a pending approval; /stop ends the turn without the tool running", async () => {
  const w = await approvalWorld();
  try {
    w.untouched("before anything");
    assert.deepEqual(w.texts(), [APPROVAL], "the approval is announced, from the card: what it would run and where");
    // What submitPrompt does with a prompt while a permission (not a question) is pending: the
    // prompt is stored and folded into the running turn (to be read at its next step), and the
    // permission waiter is left alone. Only a question card is answered by the next prompt, and a
    // number is an option only for a question.
    const plain = ["yes", "Yes!", "approve", "allow", "allow-once", "always", "ok, go ahead", "1", "2", APPROVAL, APPROVAL_LINE, "/approve", "/yes", "/allow"];
    for (const text of plain) {
      const before = w.users().length;
      const sent = w.adapter.sent.length;
      w.router.inbound(CHANNEL, from(SENDER, text));
      if (text.startsWith("/")) await until(() => w.adapter.sent.length > sent, 5_000, `the reply to ${text}`);
      else await until(() => w.users().length === before + 1, 5_000, `${text} to be stored`);
      await settle(20);
      w.untouched(text);
    }
    assert.deepEqual(
      w.users().map((user) => user.content),
      ["clean up the build folder", "yes", "Yes!", "approve", "allow", "allow-once", "always", "ok, go ahead", "1", "2", APPROVAL, APPROVAL_LINE],
      "the plain messages are stored as user messages of the running turn",
    );
    assert.deepEqual(w.texts(), [APPROVAL, UNKNOWN_COMMAND, UNKNOWN_COMMAND, UNKNOWN_COMMAND], "/approve, /yes and /allow are unknown commands");

    const replies: Record<string, string | RegExp> = {
      "/help": HELP,
      "/bots": "Your bots:\n• Wisp (current)",
      "/status": "Wisp is waiting for you. Waiting for: Run a command",
      "/quiet 1h": "Quiet for 1 hour.",
      "/compact": COMPACT_BUSY,
      "/bot wisp": "Now talking to Wisp.",
    };
    for (const [text, reply] of Object.entries(replies)) {
      await w.command(text);
      await settle(20);
      if (typeof reply === "string") assert.equal(w.last(), reply, text);
      w.untouched(text);
    }

    await w.command("/stop");
    assert.equal(w.last(), "Stopped.");
    await until(() => !w.harness.isRunning("a1"));
    assert.equal(w.status(), "expired");
    assert.equal(w.ran.count, 0, "the command never ran");
    assert.equal(w.harness.isAwaiting("a1"), false);
    assert.equal(w.store.getAgent("a1")!.lastTurnSettlement?.outcome, "cancelled");
    await settle(50);
    assert.equal(w.last(), "Stopped.", "stopped from the phone: nothing more is said");
  } finally {
    await w.done();
  }
});

test("channel code reaches neither the host nor the harness's answers; it settles a permission only through the one function the host hands it", () => {
  const folder = join(process.cwd(), "src", "box", "channels");
  const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => /\.tsx?$/.test(name));
  assert.ok(files.some((name) => name.endsWith("router.ts")));
  const harnessAnswers = "resolvePermission|answerCard|closeCard|answerPermissionFromPhone";
  /** A value import of the harness, static, dynamic or required (a type-only import is fine). */
  const importsHarness = (source: string) =>
    /^import\s+(?!type\b)[^;]*from\s+["'](?:\.\.\/)+harness["']/m.test(source) || /\b(?:import|require)\s*\(\s*["'`](?:\.\.?\/)+(?:[^"'`]*\/)?harness(?:\.[jt]s)?["'`]\s*\)/.test(source);
  for (const sample of ['import { Harness } from "../harness";', 'const h = await import("../../harness");', 'const h = require("../harness");', "import(`../harness`)"]) {
    assert.equal(importsHarness(sample), true, sample);
  }
  assert.equal(importsHarness('import type { Harness } from "../harness";'), false);
  let settles = 0;
  for (const name of files) {
    const source = readFileSync(join(folder, name), "utf8");
    assert.doesNotMatch(source, /(from|import)\s*\(?\s*["'](?:[^"']*\/)?host["']/, `${name} imports the host`);
    assert.equal(importsHarness(source), false, `${name} imports the harness as a value`);
    assert.doesNotMatch(source, new RegExp(`\\.(${harnessAnswers})\\b|\\[\\s*["'](${harnessAnswers})["']\\s*\\]`), `${name} answers a card through the harness`);
    // The only call that settles anything: the router's, through what host.ts's routerApprovals gives it.
    const calls = [...source.matchAll(/\.\s*answerPermission\s*\(|\[\s*["']answerPermission["']\s*\]\s*\(/g)].length;
    const through = [...source.matchAll(/this\.deps\.approvals\.answerPermission\(/g)].length;
    assert.equal(calls, through, `${name} calls answerPermission other than through deps.approvals`);
    settles += through;
  }
  assert.equal(settles, 1, "one call settles a permission, in the router");
});

test("the host hands the router exactly two approval functions, frozen, and passes on nothing but the request, allow or not, and the phone", () => {
  const calls: unknown[] = [];
  const harness = {
    phoneAction: (...args: unknown[]) => (calls.push(["action", ...args]), null),
    answerPermissionFromPhone: (answer: unknown) => (calls.push(["answer", answer]), "allowed"),
  } as unknown as Parameters<typeof routerApprovals>[0];
  const approvals = routerApprovals(harness);
  assert.deepEqual(Object.keys(approvals).sort(), ["answerPermission", "phoneAction"]);
  assert.ok(Object.isFrozen(approvals));
  approvals.phoneAction({ agentId: "a1", sessionId: MAIN_SESSION, requestId: "r1" });
  const sneaky = { agentId: "a1", sessionId: MAIN_SESSION, requestId: "r1", allow: "always", resolution: "always", kind: "pc-daemon", phone: { via: CHANNEL, number: "15550001", label: "+15550001", extra: 1 } };
  approvals.answerPermission(sneaky as unknown as Parameters<RouterDeps["approvals"]["answerPermission"]>[0]);
  assert.deepEqual(calls, [
    ["action", "a1", MAIN_SESSION, "r1"],
    ["answer", { agentId: "a1", sessionId: MAIN_SESSION, requestId: "r1", allow: false, phone: { via: CHANNEL, number: "15550001", label: "+15550001" } }],
  ]);
});

test("only the WhatsApp worker imports Baileys, anywhere under src", () => {
  const src = join(process.cwd(), "src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((name) => /\.(c|m)?[jt]sx?$/.test(name));
  assert.ok(files.length > 100, "the sources are read");
  const importers = files.filter((name) => /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']baileys(?:\/[^"']*)?["']/.test(readFileSync(join(src, name), "utf8")));
  assert.deepEqual(
    importers.map((name) => name.split(/[\\/]/).join("/")),
    ["box/channels/whatsapp-linked/worker.ts"],
  );
});

test("/new with an approval pending ends the turn without the tool running", async () => {
  const w = await approvalWorld();
  try {
    await w.command("/new");
    assert.equal(w.last(), "Started a fresh conversation with Wisp.");
    await until(() => !w.harness.isRunning("a1"));
    assert.equal(w.ran.count, 0);
    assert.equal(w.harness.isAwaiting("a1"), false);
    assert.equal(w.store.entries("a1").length, 0);
    await settle(50);
    assert.equal(w.ran.count, 0);
    assert.deepEqual(w.texts(), [APPROVAL, "Started a fresh conversation with Wisp."], "started fresh from the phone: nothing more is said");
  } finally {
    await w.done();
  }
});

// ---- replies ------------------------------------------------------------------------------------

test("the reply to a phone message goes back to that chat, in WhatsApp's format", async () => {
  const w = await world({ script: () => ({ text: "**Two** meetings today." }), bots: [{ id: "a1", name: "Wisp" }, { id: "g1", name: "Team", isGroup: true }] });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "What's on today?"));
    await until(() => w.adapter.sent.length === 1);
    assert.deepEqual(w.adapter.sent[0], { chat: CHAT, text: "*Two* meetings today." }, "one bot (a group chat isn't one): no name line");
    await settle(50);
    assert.equal(w.adapter.sent.length, 1);
    assert.deepEqual(w.logged, []);
  } finally {
    await w.done();
  }
});

test("a turn started at the PC sends nothing to the phone", async () => {
  const w = await world();
  try {
    w.fromPc("What's on today?");
    await until(() => !w.harness.isRunning("a1") && w.store.entries("a1").some((e) => e.kind === "message" && e.role === "assistant"));
    await settle(50);
    assert.deepEqual(w.adapter.sent, []);
  } finally {
    await w.done();
  }
});

test("a turn started in the app sends the phone nothing: no question, no approval notice, no typing, no reply, no failure", async () => {
  const w = await world({
    script: (request) => {
      if (answered(request)) return { text: "Thanks." };
      if (request.lastUser.includes("ask me")) return ASK;
      if (request.lastUser.includes("clean up")) return { toolCalls: [{ id: "call_1", name: "run_shell", args: { command: "rm -rf build" } }] };
      if (request.lastUser.includes("fail")) return { error: { status: 400, message: "Bad request: the prompt is malformed" } };
      return { text: "Hello." };
    },
    localTools: [SHELL],
    extra: { callLocalTool: async () => ({ kind: "needs-approval", ask: { action: "run-command", target: "rm -rf build", title: "Run a command", machineLabel: "Test PC", risk: "mutating", reasons: [], standingGrant: null } }) },
    typingEveryMs: 20,
  });
  const pending = () => w.store.entries("a1").find((e): e is SendMessageEntry => e.kind === "send-message" && e.message.type === "local-tool-permission" && e.message.ask.status === "pending");
  try {
    // Two owners, neither quiet: before, a question or approval no phone asked for went to both.
    w.pair("15550002");
    w.fromPc("ask me something");
    await until(() => w.harness.isAwaiting("a1"), 5_000, "the question");
    await settle(60);
    w.fromPc("Red");
    await until(() => !w.harness.isRunning("a1"));
    w.fromPc("clean up the build folder");
    await until(() => pending() != null, 5_000, "the permission card");
    await settle(60);
    const card = pending()!;
    w.harness.resolvePermission("a1", card.id, card.requestId!, "deny");
    await until(() => !w.harness.isRunning("a1"));
    w.fromPc("fail now");
    await until(() => !w.harness.isRunning("a1") && w.store.entries("a1").some((e) => e.kind === "notice" && e.tone === "error"));
    await settle(60);
    assert.deepEqual(w.adapter.sent, []);
    assert.deepEqual(w.adapter.typing, []);
  } finally {
    await w.done();
  }
});

test("a turn that takes in a phone's prompt is the phone's: it hears the turn's question and its reply", async () => {
  let n = 0;
  const w = await world({ script: () => (n++ === 0 ? { ...ASK, delayMs: 150 } : { text: "Blue it is." }) });
  try {
    w.pair("15550002");
    w.fromPc("pick a colour");
    await until(() => w.scripted.requests.length === 1);
    w.router.inbound(CHANNEL, from(SENDER, "and tell me"));
    await until(() => w.texts().includes(QUESTION), 5_000, "the question");
    w.router.inbound(CHANNEL, from(SENDER, "2"));
    await until(() => w.texts().length === 2, 5_000, "the reply");
    await settle(60);
    assert.deepEqual(w.texts(), [QUESTION, "Blue it is."]);
    assert.deepEqual(w.texts("15550002@c"), [], "the other phone sent nothing in it");
  } finally {
    await w.done();
  }
});

test("the harness says a run took an app prompt for the app's sources only, from its first prompt or one folded in, and nothing once it ends", async () => {
  const w = await world({ script: () => ({ text: "Done.", delayMs: 80 }) });
  try {
    assert.equal(w.harness.appPromptInTurn("a1"), false, "no run");
    for (const [source, app] of [["automation", false], ["channel", false], ["desktop-mount", true], ["user", true]] as const) {
      w.fromPc(`from ${source}`, undefined, source);
      assert.equal(w.harness.appPromptInTurn("a1"), app, source);
      await until(() => !w.harness.isRunning("a1"));
      assert.equal(w.harness.appPromptInTurn("a1"), false, `${source}: ended`);
    }
    w.fromPc("an automation's", undefined, "automation");
    w.harness.notifyQuietly("a1", "a background command ended", true);
    assert.equal(w.harness.appPromptInTurn("a1"), false, "a quiet note isn't the app's");
    w.fromPc("and the app's");
    assert.equal(w.harness.appPromptInTurn("a1"), true, "folded in");
    await until(() => !w.harness.isRunning("a1"));
  } finally {
    await w.done();
  }
});

test("/status says a turn started in the app waits for an answer there, without what it waits for", async () => {
  const w = await world({
    script: () => ({ toolCalls: [{ id: "call_1", name: "run_shell", args: { command: "rm -rf build" } }] }),
    localTools: [SHELL],
    extra: { callLocalTool: async () => ({ kind: "needs-approval", ask: { action: "run-command", target: "rm -rf build", title: "Run a command", machineLabel: "Test PC", risk: "mutating", reasons: [], standingGrant: null } }) },
  });
  try {
    w.fromPc("clean up the build folder");
    await until(() => w.harness.isAwaiting("a1"), 5_000, "the permission card");
    await w.command("/status");
    assert.equal(w.last(), "Wisp is waiting for an answer in the app.");
    assert.deepEqual(w.texts(), ["Wisp is waiting for an answer in the app."]);
    w.harness.interrupt("a1");
  } finally {
    await w.done();
  }
});

test("with two bots the reply names the bot, without its formatting marks", async () => {
  const w = await world({ script: () => ({ text: "Two meetings today." }), bots: [{ id: "a1", name: "Wisp" }, { id: "a2", name: "_Sc*o~u`t_" }] });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "What's on today?"));
    await until(() => w.adapter.sent.length === 1);
    assert.equal(w.last(), "*Wisp*\n\nTwo meetings today.");
    await w.command("/bot _sc");
    w.router.inbound(CHANNEL, from(SENDER, "And you?"));
    await until(() => w.adapter.sent.length === 3);
    assert.equal(w.last(), "*Scout*\n\nTwo meetings today.");
  } finally {
    await w.done();
  }
});

/** About 9,500 characters in paragraphs, nothing WhatsApp would format. */
const LONG_REPLY = Array.from({ length: 90 }, (_, i) => `Paragraph ${i + 1}: ${"words ".repeat(15).trim()}.`).join("\n\n");

test("a long reply arrives as chunks in order", async () => {
  const w = await world({ script: () => ({ text: LONG_REPLY }) });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "Tell me everything"));
    await until(() => w.adapter.sent.length === 3);
    await settle(50);
    assert.equal(w.adapter.sent.length, 3);
    assert.equal(w.texts().join("\n\n"), toWhatsAppText(LONG_REPLY));
    for (const text of w.texts()) assert.ok(text.length <= 4_096);
  } finally {
    await w.done();
  }
});

test("with two bots a long reply's first chunk carries the name and still fits, and chunks are a debounce apart", async () => {
  const w = await world({ script: () => ({ text: LONG_REPLY }), bots: [{ id: "a1", name: "Wisp" }, { id: "a2", name: "Scout" }], debounceMs: 60 });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "Tell me everything"));
    await until(() => w.adapter.sent.length === 3);
    const [first, ...rest] = w.texts();
    assert.ok(first.startsWith("*Wisp*\n\nParagraph 1:"));
    assert.ok(rest.every((text) => text.startsWith("Paragraph")), "only the first chunk is named");
    for (const text of w.texts()) assert.ok(text.length <= 4_096, `${text.length} characters`);
    assert.equal([first.slice("*Wisp*\n\n".length), ...rest].join("\n\n"), toWhatsAppText(LONG_REPLY));
    for (let i = 1; i < w.adapter.sentAt.length; i++) assert.ok(w.adapter.sentAt[i] - w.adapter.sentAt[i - 1] >= 50, `the gap before chunk ${i + 1}`);
  } finally {
    await w.done();
  }
});

test("a message from the same chat during the turn folds into it, and the chat gets the result once", async () => {
  let n = 0;
  const w = await world({ script: () => (n++ === 0 ? { text: "First.", delayMs: 150 } : { text: "Both done." }) });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "one"));
    await until(() => w.scripted.requests.length === 1);
    w.router.inbound(CHANNEL, from(SENDER, "two"));
    await until(() => w.scripted.requests.length === 2 && !w.harness.isRunning("a1"));
    await settle(60);
    assert.equal(w.users().length, 2);
    assert.deepEqual(w.adapter.sent, [{ chat: CHAT, text: "Both done." }]);
  } finally {
    await w.done();
  }
});

test("two owners whose messages are in the same turn each get its result once", async () => {
  let n = 0;
  const w = await world({ script: () => (n++ === 0 ? { text: "First.", delayMs: 150 } : { text: "Both done." }) });
  try {
    w.pair("15550002");
    w.router.inbound(CHANNEL, from(SENDER, "one"));
    await until(() => w.scripted.requests.length === 1);
    w.router.inbound(CHANNEL, from("15550002", "two"));
    await until(() => w.scripted.requests.length === 2 && !w.harness.isRunning("a1"));
    await settle(60);
    assert.deepEqual(w.texts(), ["Both done."]);
    assert.deepEqual(w.texts("15550002@c"), ["Both done."]);
    assert.equal(w.adapter.sent.length, 2);
  } finally {
    await w.done();
  }
});

test("a failed turn says so, in the transcript's words", async () => {
  const w = await world({ script: () => ({ error: { status: 400, message: "Bad request: the prompt is malformed" } }) });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "go"));
    await until(() => w.adapter.sent.length === 1);
    const notice = w.store.entries("a1").findLast((e): e is NoticeEntry => e.kind === "notice" && e.tone === "error");
    assert.ok(notice != null);
    assert.equal(w.last(), `⚠ Wisp couldn't finish: ${notice.text}`);
    assert.doesNotMatch(w.last()!, /Stopped:/);
    await settle(50);
    assert.equal(w.adapter.sent.length, 1);
  } finally {
    await w.done();
  }
});

test("a turn stopped at the PC says so; one stopped from the phone doesn't", async () => {
  const w = await world({ script: () => ({ hang: true }) });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "take your time"));
    await until(() => w.scripted.requests.length === 1);
    w.harness.interrupt("a1", MAIN_SESSION);
    await until(() => w.adapter.sent.length === 1);
    assert.equal(w.last(), "Stopped at the PC.");
    await settle(50);
    assert.equal(w.adapter.sent.length, 1);
  } finally {
    await w.done();
  }
});

const READ_FILE: LocalToolDescriptor = { name: "read_file", description: "Read a file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, permissionId: "read", readOnly: true };

test("a turn the loop guard stops sends its reply, then the notice as the transcript words it", async () => {
  let n = 0;
  const w = await world({
    script: () => ({ text: "Trying again.", toolCalls: [{ id: `call_${++n}`, name: "read_file", args: { path: "missing.txt" } }] }),
    localTools: [READ_FILE],
    extra: { callLocalTool: async () => ({ kind: "error", message: "no such file" }) },
  });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "read it"));
    await until(() => w.adapter.sent.length === 2);
    assert.deepEqual(w.texts(), ["Trying again.", "Stopped: the agent kept repeating a step that fails."]);
    assert.equal(w.store.getAgent("a1")!.lastTurnSettlement?.errorCode, "loop-guard");
    await settle(50);
    assert.equal(w.adapter.sent.length, 2);
  } finally {
    await w.done();
  }
});

test("a turn that ends at the step limit sends its reply, then the notice", async () => {
  let n = 0;
  const w = await world({
    script: () => ({ text: "Still going.", toolCalls: [{ id: `call_${++n}`, name: "read_file", args: { path: `file-${n}.txt` } }] }),
    localTools: [READ_FILE],
    extra: { callLocalTool: async () => ({ kind: "ok", output: "contents" }) },
  });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "read them all"));
    await until(() => w.adapter.sent.length === 2, 30_000, "the reply and the notice");
    assert.deepEqual(w.texts(), ["Still going.", "Stopped after 40 steps. Send a message to continue."]);
  } finally {
    await w.done();
  }
});

// ---- questions and approvals ----------------------------------------------------------------------

const ASK = { toolCalls: [{ id: "q1", name: "ask_user", args: { question: "Which one?", options: ["Red", "Blue"] } }] };
/** The request after the user answered a question: the tool's result, then (folded in) the answer's own message. */
const answered = (request: ScriptedRequest) => request.afterTools || request.messages.at(-2)?.role === "tool";
const QUESTION = "❓ Wisp asks: Which one?\n1. Red\n2. Blue\nReply with a number or your own answer.";

test("a question is sent with numbered options and a number answers it; the chat gets the result once", async () => {
  const w = await world({ script: (request) => (answered(request) ? { text: "Blue it is." } : ASK), typingEveryMs: 20 });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "Pick a colour"));
    await until(() => w.texts().some((text) => text.startsWith("❓")));
    assert.equal(w.last(), QUESTION);
    await until(() => w.adapter.typing.at(-1)?.on === false, 2_000, "typing to stop while it waits");
    const whileWaiting = w.adapter.typing.length;
    await settle(80);
    assert.equal(w.adapter.typing.length, whileWaiting, "no typing while it waits for the answer");
    w.router.inbound(CHANNEL, from(SENDER, "2"));
    await until(() => w.scripted.requests.length === 2);
    assert.match(JSON.stringify(w.scripted.requests[1].body), /The user answered: Blue/);
    assert.equal(w.users().at(-1)!.content, "Blue");
    await until(() => w.adapter.sent.length === 2);
    await settle(60);
    assert.deepEqual(w.texts(), [QUESTION, "Blue it is."], "the answer is in the same turn: one result");
    assert.ok(w.adapter.typing.slice(whileWaiting).some((typing) => typing.on), "typing again once answered");
    assert.deepEqual(w.adapter.typing.at(-1), { chat: CHAT, on: false });
  } finally {
    await w.done();
  }
});

test("a question without options asks for a reply; a number that is no option, or with no question, is a message", async () => {
  let asked = 0;
  const w = await world({
    script: (request) => {
      if (answered(request)) return { text: "Thanks." };
      if (request.lastUser.includes("free")) return { toolCalls: [{ id: `q${++asked}`, name: "ask_user", args: { question: "What colour?" } }] };
      if (request.lastUser.includes("pick")) return { toolCalls: [{ id: `q${++asked}`, name: "ask_user", args: { question: "Which one?", options: ["Red", "Blue"] } }] };
      return { text: "Noted." };
    },
  });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "free choice"));
    await until(() => w.texts().length === 1);
    assert.equal(w.last(), "❓ Wisp asks: What colour?\nReply to answer.");
    w.router.inbound(CHANNEL, from(SENDER, "1"));
    await until(() => w.texts().length === 2);
    assert.match(JSON.stringify(w.scripted.requests.at(-1)!.body), /The user answered: 1/, "no options: the number is the answer as typed");

    w.router.inbound(CHANNEL, from(SENDER, "pick one"));
    await until(() => w.texts().length === 3);
    w.router.inbound(CHANNEL, from(SENDER, "3"));
    await until(() => w.texts().length === 4);
    assert.match(JSON.stringify(w.scripted.requests.at(-1)!.body), /The user answered: 3/, "not an option: as typed");

    w.router.inbound(CHANNEL, from(SENDER, "2"));
    await until(() => w.texts().length === 5);
    assert.equal(w.users().at(-1)!.content, "2", "no question pending: an ordinary message");
    assert.equal(w.last(), "Noted.");
  } finally {
    await w.done();
  }
});

test("thread notices say to answer in the app, and nothing from a thread is answerable from the phone", async () => {
  const w = await world({ script: () => ({ text: "Noted." }) });
  try {
    w.pair("15550002");
    await w.command("/quiet 2h", "15550002");
    w.router.activity({ agentId: "a1", name: "Wisp", kind: "question", preview: "Pick one" }, "thread");
    w.router.activity({ agentId: "a1", name: "Wisp", kind: "needs-approval", preview: "Run a command" }, "thread");
    w.router.activity({ agentId: "a1", name: "Wisp", kind: "finished", preview: "Done." });
    w.router.activity({ agentId: "a1", name: "Wisp", kind: "error", preview: "The run failed." });
    await until(() => w.texts().length === 2);
    await settle(30);
    assert.deepEqual(w.texts(), [
      "❓ Wisp asks: Pick one\nThis is in a task thread: answer it in the app.",
      "⏸ Wisp needs your OK on your PC to run: Run a command\nThis is in a task thread: answer it in the app.",
    ]);
    assert.deepEqual(w.texts("15550002@c"), ["Quiet for 2 hours."], "a quiet chat didn't start it: dropped");
    w.router.inbound(CHANNEL, from(SENDER, "1"));
    await until(() => w.users().length === 1);
    assert.equal(w.users()[0].content, "1", "a number is never a thread's answer");
  } finally {
    await w.done();
  }
});

test("a thread's notice whose in-flight chat is quiet goes to the owners who are not quiet", async () => {
  const w = await approvalWorld();
  try {
    w.pair("15550002");
    w.pair("15550003");
    await w.command("/quiet 1h");
    await w.command("/quiet 1h", "15550003");
    w.router.activity({ agentId: "a1", name: "Wisp", kind: "needs-approval", preview: "Run a command" }, "thread");
    const notice = `⏸ Wisp needs your OK on your PC to run: Run a command\n${THREAD_LINE}`;
    await until(() => w.texts("15550002@c").includes(notice), 5_000, "the notice to the owner who is not quiet");
    await settle(30);
    assert.deepEqual(w.texts("15550002@c"), [notice]);
    assert.ok(!w.texts().includes(notice), "the quiet in-flight chat is not told");
    assert.deepEqual(w.texts("15550003@c"), ["Quiet for 1 hour."], "another quiet owner is not told");
    await w.command("/stop");
  } finally {
    await w.done();
  }
});

test("an approval notice carries at most the first 80 characters of its target, on one line", async () => {
  const command = `curl -H "Authorization: Bearer ${"t".repeat(120)}"\n  https://example.com/api`;
  let n = 0;
  const w = await world({
    script: () => (n++ === 0 ? { toolCalls: [{ id: "call_1", name: "run_shell", args: { command } }] } : { text: "Done." }),
    localTools: [SHELL],
    extra: {
      callLocalTool: async () => ({ kind: "needs-approval", ask: { action: "run-command", target: command, title: "Run a command", machineLabel: "Test PC", risk: "mutating", reasons: [], standingGrant: null } }),
    },
  });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "call the api"));
    await until(() => w.texts().some((text) => text.startsWith("⏸")), 5_000, "the approval notice");
    const clipped = `${command.replace(/\s+/g, " ").slice(0, 80)}…`;
    assert.equal(w.texts().find((text) => text.startsWith("⏸")), `⏸ Wisp needs your OK on your PC to run: ${clipped} (on Test PC)\n${APPROVAL_LINE}`);
    // A thread's notice, from its preview: the same.
    w.router.activity({ agentId: "a1", name: "Wisp", kind: "needs-approval", preview: command }, "thread");
    await until(() => w.texts().some((text) => text.endsWith(THREAD_LINE)), 5_000, "the thread's notice");
    assert.equal(w.texts().find((text) => text.endsWith(THREAD_LINE)), `⏸ Wisp needs your OK on your PC to run: ${clipped}\n${THREAD_LINE}`);
    assert.ok(w.texts().every((text) => !text.includes("t".repeat(81))), "the token never lands whole");
    await w.command("/stop");
  } finally {
    await w.done();
  }
});

// ---- automations, [SILENT] and quiet ------------------------------------------------------------

test("an automation's result goes to every owner only when asked", async () => {
  const w = await world({ script: () => ({ text: "Your brief." }) });
  try {
    w.pair("15550002");
    await w.automation(undefined);
    await w.automation("app");
    await settle(50);
    assert.deepEqual(w.adapter.sent, []);
    await w.automation("phone");
    await until(() => w.adapter.sent.length === 2);
    assert.deepEqual(w.texts(), ["Your brief."]);
    assert.deepEqual(w.texts("15550002@c"), ["Your brief."]);
    await w.automation("both");
    await until(() => w.adapter.sent.length === 4);
    // A scheduled skill's run has no automation prefix: it is delivered by the run, not by its prompt.
    await w.automation("phone", "/standup");
    await until(() => w.adapter.sent.length === 6);
    await settle(50);
    assert.equal(w.adapter.sent.length, 6);
  } finally {
    await w.done();
  }
});

test("an automation's failure goes to the phone too", async () => {
  const w = await world({ script: () => ({ error: { status: 400, message: "Bad request: no such model" } }) });
  try {
    const outcome = await w.automation("phone");
    assert.equal(outcome.outcome, "error");
    await until(() => w.adapter.sent.length === 1);
    assert.match(w.last()!, /^⚠ Wisp couldn't finish: /);
  } finally {
    await w.done();
  }
});

test("a chat that got a turn's result as its own reply doesn't get it again as the automation's", async () => {
  let n = 0;
  const w = await world({ script: () => (n++ === 0 ? { text: "First.", delayMs: 150 } : { text: "Done." }) });
  try {
    w.pair("15550002");
    const finished = w.automation("phone");
    await until(() => w.scripted.requests.length === 1);
    w.router.inbound(CHANNEL, from(SENDER, "also this"));
    await finished;
    await until(() => w.adapter.sent.length === 2);
    await settle(60);
    assert.deepEqual(w.texts(), ["Done."]);
    assert.deepEqual(w.texts("15550002@c"), ["Done."]);
  } finally {
    await w.done();
  }
});

test("[SILENT] sends nothing", async () => {
  const w = await world({ script: () => ({ text: " [SILENT]\n" }) });
  try {
    await w.automation("phone");
    w.router.inbound(CHANNEL, from(SENDER, "anything to say?"));
    await until(() => w.users().length === 2 && !w.harness.isRunning("a1"));
    await settle(60);
    assert.deepEqual(w.adapter.sent, []);
  } finally {
    await w.done();
  }
});

test("quiet drops what a chat didn't ask for, but not what is about its own turn", async () => {
  const w = await world({
    script: (request) => (answered(request) ? { text: "Thanks." } : request.lastUser.includes("ask me") ? ASK : { text: "Hello." }),
  });
  const OTHER = "15550002@c";
  try {
    w.pair("15550002");
    await w.command("/quiet 2h");
    // An automation's result: not to the quiet chat.
    await w.automation("phone");
    await until(() => w.texts(OTHER).length === 1);
    // A question from an automation's turn: not to the quiet chat.
    w.fromPc("ask me", undefined, "automation");
    await until(() => w.texts(OTHER).length === 2);
    w.fromPc("Red");
    await until(() => !w.harness.isRunning("a1"));
    // A question from a turn started in the app: to no phone at all.
    w.fromPc("ask me again");
    await until(() => w.harness.isAwaiting("a1"), 5_000, "the app's question");
    await settle(60);
    w.fromPc("Blue");
    await until(() => !w.harness.isRunning("a1"));
    // Its own turn: the quiet chat gets the question and the reply, and only it does.
    w.router.inbound(CHANNEL, from(SENDER, "ask me something"));
    await until(() => w.texts().length === 2);
    w.router.inbound(CHANNEL, from(SENDER, "1"));
    await until(() => w.texts().length === 3);
    await settle(60);
    assert.deepEqual(w.texts(), ["Quiet for 2 hours.", QUESTION, "Thanks."]);
    assert.deepEqual(w.texts(OTHER), ["Hello.", QUESTION]);
  } finally {
    await w.done();
  }
});

test("an approval from a turn the phone started goes to that chat even when it is quiet, and only there", async () => {
  const w = await approvalWorldWith((w) => {
    w.pair("15550002");
    w.owners.setChat(CHAT, { quietUntil: NOW + 3_600_000 });
  });
  try {
    await settle(50);
    assert.deepEqual(w.texts(), [APPROVAL]);
    assert.deepEqual(w.texts("15550002@c"), [], "the turn is the other chat's: only it is told");
  } finally {
    await w.done();
  }
});

// ---- sending: the link, owners, typing, stop -----------------------------------------------------

test("while the link is down replies wait, then go in order once it is up", async () => {
  const w = await world();
  try {
    w.adapter.state = "pairing";
    w.router.inbound(CHANNEL, from(SENDER, "/help"));
    w.router.inbound(CHANNEL, from(SENDER, "/bots"));
    w.router.inbound(CHANNEL, from(SENDER, "/status"));
    await settle();
    assert.deepEqual(w.adapter.sent, []);
    w.connect();
    await until(() => w.adapter.sent.length === 3);
    assert.deepEqual(w.texts(), [HELP, "Your bots:\n• Wisp (current)", "Wisp is idle."]);
  } finally {
    await w.done();
  }
});

test("at most 20 messages wait for a chat, the oldest dropped first", async () => {
  const w = await world();
  try {
    w.adapter.state = "pairing";
    for (let minutes = 1; minutes <= 25; minutes++) w.router.inbound(CHANNEL, from(SENDER, `/quiet ${minutes}m`));
    await settle();
    w.connect();
    await until(() => w.adapter.sent.length === 20);
    await settle();
    assert.equal(w.adapter.sent.length, 20);
    assert.equal(w.texts()[0], "Quiet for 6 minutes.");
    assert.equal(w.last(), "Quiet for 25 minutes.");
  } finally {
    await w.done();
  }
});

test("a message that waited more than 10 minutes is dropped", async () => {
  let clock = NOW;
  const w = await world({ now: () => clock });
  try {
    w.adapter.state = "pairing";
    w.router.inbound(CHANNEL, from(SENDER, "/help"));
    await settle();
    clock += 10 * 60_000 + 1;
    w.router.inbound(CHANNEL, from(SENDER, "/status"));
    await settle();
    w.connect();
    await until(() => w.adapter.sent.length === 1);
    await settle();
    assert.deepEqual(w.texts(), ["Wisp is idle."]);
  } finally {
    await w.done();
  }
});

test("waiting messages are dropped when the link is logged out, or when the owner is removed", async () => {
  const w = await world();
  try {
    w.pair("15550002");
    w.adapter.state = "pairing";
    w.router.inbound(CHANNEL, from(SENDER, "/help"));
    await settle();
    w.adapter.context!.onStatus({ state: "off" });
    w.connect();
    await settle();
    assert.deepEqual(w.adapter.sent, [], "dropped on logout or unlink");

    w.adapter.state = "pairing";
    w.router.inbound(CHANNEL, from(SENDER, "/help"));
    w.router.inbound(CHANNEL, from("15550002", "/help"));
    await settle();
    w.owners.remove(SENDER);
    w.connect();
    await until(() => w.adapter.sent.length === 1);
    await settle();
    assert.deepEqual(w.adapter.sent, [{ chat: "15550002@c", text: HELP }], "the removed owner's are dropped, the other's go");
  } finally {
    await w.done();
  }
});

test("a send that fails while the link is up waits and goes once the link reports up again", async () => {
  const w = await world();
  try {
    w.adapter.failing = true;
    w.router.inbound(CHANNEL, from(SENDER, "/help"));
    await until(() => w.logged.length === 1);
    w.adapter.failing = false;
    w.connect();
    await until(() => w.adapter.sent.length === 1);
    assert.deepEqual(w.texts(), [HELP]);
    for (const line of w.logged) assert.equal(line.includes(SENDER), false);
  } finally {
    await w.done();
  }
});

test("an owner removed while a reply is being sent gets no more of it", async () => {
  const w = await world({ script: () => ({ text: LONG_REPLY }), debounceMs: 80 });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "Tell me everything"));
    await until(() => w.adapter.sent.length === 1);
    w.owners.remove(SENDER);
    await settle(300);
    assert.equal(w.adapter.sent.length, 1);
  } finally {
    await w.done();
  }
});

test("typing shows while a phone's turn runs, refreshed, and stops when it ends; never for a PC's turn", async () => {
  const w = await world({ script: () => ({ text: "Done.", delayMs: 120 }), typingEveryMs: 20 });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "hi"));
    await until(() => w.adapter.sent.length === 1);
    await settle(30);
    const typing = [...w.adapter.typing];
    assert.deepEqual(typing[0], { chat: CHAT, on: true });
    assert.ok(typing.filter((t) => t.on).length >= 3, "refreshed while it runs");
    assert.deepEqual(typing.at(-1), { chat: CHAT, on: false });
    await settle(80);
    assert.equal(w.adapter.typing.length, typing.length, "nothing after the turn ended");
    w.fromPc("and from the PC");
    await until(() => !w.harness.isRunning("a1"));
    await settle(60);
    assert.equal(w.adapter.typing.length, typing.length);
  } finally {
    await w.done();
  }
});

test("typing stops at its cap, and a failing or missing setTyping changes nothing", async () => {
  const w = await world({ script: () => ({ hang: true }), typingEveryMs: 20, typingMaxMs: 60 });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "think hard"));
    await until(() => w.adapter.typing.at(-1)?.on === false, 2_000, "typing to stop at its cap");
    await settle(100);
    assert.equal(w.adapter.typing.filter((t) => t.on).length, 3);
    assert.deepEqual(w.adapter.typing.at(-1), { chat: CHAT, on: false });
  } finally {
    await w.done();
  }

  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    for (const fails of ["throw", "reject"] as const) {
      const failing = await world({ script: () => ({ text: "Done.", delayMs: 60 }), typingEveryMs: 20 });
      try {
        failing.adapter.typingFails = fails;
        failing.router.inbound(CHANNEL, from(SENDER, "hi"));
        await until(() => failing.adapter.sent.length === 1);
        assert.equal(failing.last(), "Done.", fails);
      } finally {
        await failing.done();
      }
    }
    const missing = await world({ script: () => ({ text: "Done." }), noTyping: true, typingEveryMs: 20 });
    try {
      missing.router.inbound(CHANNEL, from(SENDER, "hi"));
      await until(() => missing.adapter.sent.length === 1);
      assert.equal(missing.last(), "Done.");
    } finally {
      await missing.done();
    }
    await settle(30);
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("a turn that ends before its prompt is even taken leaves no typing behind, and the chat's next turn shows it", async () => {
  // With no model the harness ends the turn inside submitPrompt, so `settled` comes before it returns.
  const models: { now: ReturnType<HarnessDeps["models"]> } = { now: null };
  const w = await world({ script: () => ({ text: "Done.", delayMs: 60 }), extra: { models: () => models.now }, typingEveryMs: 20, typingMaxMs: 60 });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "hi"));
    await until(() => w.adapter.sent.length === 1);
    assert.match(w.last() ?? "", /^⚠ Wisp couldn't finish: /);
    assert.equal(w.harness.isRunning("a1"), false);
    await settle(120);
    const after = w.adapter.typing.length;
    assert.deepEqual(w.adapter.typing, [], "no typing for a turn that had already ended");
    await settle(80);
    assert.equal(w.adapter.typing.length, after, "and is not refreshed after the turn ended");

    models.now = w.scripted.models;
    w.router.inbound(CHANNEL, from(SENDER, "again", "m-2"));
    await until(() => w.adapter.sent.length === 2);
    const next = w.adapter.typing.slice(after);
    assert.deepEqual(next[0], { chat: CHAT, on: true }, "the next turn shows typing");
    assert.deepEqual(next.at(-1), { chat: CHAT, on: false });
    assert.equal(w.last(), "Done.");
  } finally {
    await w.done();
  }
});

test("after stop() nothing more is sent: not the rest of a reply, not typing, not what waited for the link", async () => {
  const w = await world({ script: () => ({ text: LONG_REPLY }), debounceMs: 80, typingEveryMs: 20 });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "Tell me everything"));
    await until(() => w.adapter.sent.length === 1);
    await w.router.stop();
    const typed = w.adapter.typing.length;
    await settle(300);
    assert.equal(w.adapter.sent.length, 1);
    assert.equal(w.adapter.typing.length, typed);
  } finally {
    await w.done();
  }

  const queued = await world();
  try {
    queued.adapter.state = "pairing";
    queued.router.inbound(CHANNEL, from(SENDER, "/help"));
    await settle();
    await queued.router.stop();
    queued.connect();
    await settle(50);
    assert.deepEqual(queued.adapter.sent, []);
  } finally {
    await queued.done();
  }
});

test("a skill command after buffered text starts a prompt of its own, so it runs the skill", async () => {
  const w = await world({ debounceMs: 10_000, skills: ["/daily-report"] });
  try {
    w.store.putSkill(buildSkill("a1", { name: "Daily report", description: "Use for the daily report.", body: "DAILY-STEPS", trigger: null }, []));
    w.router.inbound(CHANNEL, from(SENDER, "first this"));
    w.router.inbound(CHANNEL, from(SENDER, "/daily-report for today"));
    await until(() => w.users().length === 1);
    assert.equal(w.users()[0].content, "first this");
    // The skill command waits for the rest of its own burst; a command submits it.
    await w.command("/status");
    await until(() => w.users().length === 2);
    assert.equal(w.users()[1].content, "/daily-report for today");
    assert.equal(w.users()[1].skill?.name, "Daily report");
  } finally {
    await w.done();
  }
});

// ---- media and voice notes --------------------------------------------------------------------

type Media = NonNullable<InboundMessage["media"]>;
const withMedia = (text: string, media: Media, id: string = randomUUID()): InboundMessage => ({ ...from(SENDER, text, id), media });
const heard = (text: string, extra: Partial<VoiceTranscription> = {}): VoiceTranscription => ({ text, provider: "openai", transcriptionTimeMs: 1, ...extra });
const attachmentsOf = (w: Awaited<ReturnType<typeof world>>) => w.store.entries("a1").filter((e): e is UserAttachmentEntry => e.kind === "user-attachment");

/** Transcriptions the test settles by hand, in the order they were asked for. */
function heldTranscriptions() {
  const calls: Array<{ bytes: string; mime: string; agentId: string | null; signal: AbortSignal; resolve(result: VoiceTranscription): void; reject(error: unknown): void }> = [];
  const transcribe: NonNullable<RouterDeps["transcribe"]> = (audio, options) =>
    new Promise((resolve, reject) => calls.push({ bytes: Buffer.from(audio.bytes).toString("utf8"), mime: audio.mime, agentId: options.agentId, signal: options.signal, resolve, reject }));
  return { calls, transcribe };
}

test("an image from the phone is attached to the message", async () => {
  const w = await world();
  try {
    const path = w.file("photo.jpg");
    w.router.inbound(CHANNEL, withMedia("what is this?", { kind: "image", path, name: "photo.jpg", mime: "image/jpeg", bytes: 10 }));
    await until(() => w.scripted.requests.length === 1);
    const attachment = w.store.entries("a1").find((e) => e.kind === "user-attachment")!;
    assert.equal((attachment as UserAttachmentEntry).file_name, "photo.jpg");
    assert.equal((attachment as UserAttachmentEntry).file_path, path);
    assert.equal(w.users()[0].content, "what is this?");
    assert.equal(w.users()[0].source, "channel");
    assert.equal(w.users()[0].voiceMemo, undefined);
  } finally {
    await w.done();
  }
});

test("a file alone is an empty prompt; files and texts of one burst are one prompt, in the order they came", async () => {
  const w = await world({ debounceMs: 10_000 });
  try {
    const photo = w.file("photo.jpg");
    w.router.inbound(CHANNEL, withMedia("", { kind: "image", path: photo, name: "photo.jpg", mime: "image/jpeg", bytes: 5 }));
    await w.command("/status");
    await until(() => w.users().length === 1);
    assert.equal(w.users()[0].content, "", "as the app sends an attachment alone");
    assert.deepEqual(attachmentsOf(w).map((a) => a.file_name), ["photo.jpg"]);

    const report = w.file("report.pdf");
    const chart = w.file("chart.png");
    w.router.inbound(CHANNEL, from(SENDER, "look at these"));
    w.router.inbound(CHANNEL, withMedia("the report", { kind: "document", path: report, name: "Q3 report.pdf", mime: "application/pdf", bytes: 5 }));
    w.router.inbound(CHANNEL, withMedia("", { kind: "image", path: chart, name: "chart.png", mime: "image/png", bytes: 5 }));
    await w.command("/status");
    await until(() => w.users().length === 2);
    assert.equal(w.users()[1].content, "look at these\nthe report");
    assert.deepEqual(
      attachmentsOf(w)
        .filter((a) => a.turn === w.users()[1].turn)
        .map((a) => [a.file_name, a.file_path]),
      [
        ["Q3 report.pdf", report],
        ["chart.png", chart],
      ],
    );
  } finally {
    await w.done();
  }
});

test("a file's caption is not a command, and /stop drops a buffered file with its folder", async () => {
  const w = await world({ debounceMs: 10_000 });
  try {
    const dropped = w.file("drop.jpg");
    w.router.inbound(CHANNEL, withMedia("", { kind: "image", path: dropped, name: "drop.jpg", mime: "image/jpeg", bytes: 5 }));
    await w.command("/stop");
    assert.equal(existsSync(dropped), false);
    assert.equal(existsSync(join(dropped, "..")), false, "its folder too, now empty");

    const kept = w.file("kept.jpg");
    w.router.inbound(CHANNEL, withMedia("/help", { kind: "image", path: kept, name: "kept.jpg", mime: "image/jpeg", bytes: 5 }));
    await w.command("/status");
    await until(() => w.users().length === 1);
    assert.equal(w.users()[0].content, "/help");
    assert.equal(w.texts().includes(toWhatsAppText(HELP)), false);
    assert.deepEqual(attachmentsOf(w).map((a) => a.file_path), [kept]);
  } finally {
    await w.done();
  }
});

test("a voice note is transcribed and sent as a voice memo", async () => {
  const asked: Array<{ bytes: string; mime: string; agentId: string | null }> = [];
  const w = await world({
    transcribe: async (audio, options) => {
      asked.push({ bytes: Buffer.from(audio.bytes).toString("utf8"), mime: audio.mime, agentId: options.agentId });
      return { text: "buy milk", provider: "openai", transcriptionTimeMs: 1, durationMs: 2_000, words: [{ text: "buy", startMs: 0, endMs: 400 }] };
    },
  });
  try {
    const path = w.file("voice.ogg", "OGG-AUDIO");
    const message = withMedia("", { kind: "voice", path, name: "voice.ogg", mime: "audio/ogg; codecs=opus", bytes: 9, durationMs: 1_500 });
    w.router.inbound(CHANNEL, message);
    await until(() => w.users().length === 1);
    const user = w.store.entries("a1").find((e): e is MessageEntry => e.kind === "message" && e.role === "user")!;
    assert.equal(user.content, "buy milk");
    assert.equal(user.voiceMemo?.durationMs, 2_000, "the transcription's duration wins over the message's");
    assert.equal(user.voiceMemo?.provider, "openai");
    assert.equal(user.voiceMemo?.path, path);
    assert.equal(user.voiceMemo?.name, "voice.ogg");
    assert.deepEqual(user.voiceMemo?.words, [{ text: "buy", startMs: 0, endMs: 400 }]);
    assert.equal(user.clientNonce, `wa-${message.id}`);
    assert.equal(attachmentsOf(w).length, 0, "the recording rides on its message, as the app's memos do");
    assert.deepEqual(asked, [{ bytes: "OGG-AUDIO", mime: "audio/ogg; codecs=opus", agentId: "a1" }]);
    assert.equal(existsSync(path), true, "a sent memo keeps its recording");
  } finally {
    await w.done();
  }
});

test("a voice memo's duration is the message's when the transcription has none, else 0", async () => {
  const w = await world({ transcribe: async () => heard("first") });
  try {
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: w.file("a.ogg"), name: "a.ogg", mime: "audio/ogg", bytes: 5, durationMs: 3_000 }));
    await until(() => w.users().length === 1);
    assert.equal(w.users()[0].voiceMemo?.durationMs, 3_000);
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: w.file("b.ogg"), name: "b.ogg", mime: "audio/ogg", bytes: 5 }));
    await until(() => w.users().length === 2);
    assert.equal(w.users()[1].voiceMemo?.durationMs, 0);
  } finally {
    await w.done();
  }
});

test("a voice note's transcript is a prompt as said: never a command, never a question's option by number", async () => {
  const said = ["/stop", "2"];
  const w = await world({ transcribe: async () => heard(said.shift()!), script: (request) => (answered(request) ? { text: "Noted." } : ASK) });
  try {
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: w.file("v.ogg"), name: "v.ogg", mime: "audio/ogg", bytes: 5 }));
    await until(() => w.users().length === 1);
    assert.equal(w.users()[0].content, "/stop", "taken as said");
    assert.equal(w.users()[0].skill, undefined);
    await until(() => w.texts().some((text) => text.startsWith("❓")), 5_000, "the question");
    assert.equal(w.texts().some((text) => text === "Stopped." || text.endsWith("wasn't doing anything.")), false, "not the /stop command");

    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: w.file("w.ogg"), name: "w.ogg", mime: "audio/ogg", bytes: 5 }));
    await until(() => w.users().length === 2);
    assert.equal(w.users()[1].content, "2", "a number said is not an option picked");
    const card = w.store.entries("a1").find((e): e is SendMessageEntry => e.kind === "send-message" && e.message.type === "widget")!;
    assert.equal(card.respondedValue, "2", "it answers the question as typed, as the app's own memo would");
    await until(() => w.last() === "Noted.");
  } finally {
    await w.done();
  }
});

test("a voice note that can't be transcribed says so and starts no turn", async () => {
  const w = await world({
    transcribe: async () => {
      throw new VoiceError("unavailable", "No connected provider can transcribe speech.");
    },
  });
  try {
    const path = w.file("voice.ogg");
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path, name: "voice.ogg", mime: "audio/ogg", bytes: 5 }));
    await until(() => w.adapter.sent.length === 1);
    assert.equal(w.last(), "I couldn't transcribe that voice note: No connected provider can transcribe speech.");
    assert.equal(w.store.entries("a1").length, 0);
    assert.equal(existsSync(path), false, "the recording is deleted");
    assert.equal(existsSync(join(path, "..")), false, "and its folder");
    assert.deepEqual(readdirSync(join(w.dir, "attachments")), []);
  } finally {
    await w.done();
  }
});

test("with no way to transcribe, an empty transcript, or a failure that isn't the provider's, a voice note says so", async () => {
  const none = await world();
  try {
    none.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: none.file("v.ogg"), name: "v.ogg", mime: "audio/ogg", bytes: 5 }));
    await until(() => none.adapter.sent.length === 1);
    assert.equal(none.last(), transcribeFailed(NO_TRANSCRIBER));
  } finally {
    await none.done();
  }
  let call = 0;
  const w = await world({
    transcribe: async () => {
      if (call++ === 0) return heard("  ");
      throw new Error("socket hang up at 10.0.0.1");
    },
  });
  try {
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: w.file("a.ogg"), name: "a.ogg", mime: "audio/ogg", bytes: 5 }));
    await until(() => w.adapter.sent.length === 1);
    assert.equal(w.last(), transcribeFailed("No speech was heard."));
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: w.file("b.ogg"), name: "b.ogg", mime: "audio/ogg", bytes: 5 }));
    await until(() => w.adapter.sent.length === 2);
    assert.equal(w.last(), transcribeFailed("The transcription failed."), "an unexpected error's own words are not passed on");
    assert.equal(w.store.entries("a1").length, 0);
    assert.deepEqual(readdirSync(join(w.dir, "attachments")), []);
  } finally {
    await w.done();
  }
});

test("text buffered before a voice note goes first; a voice note and text sent while one is transcribed wait their turn", async () => {
  const held = heldTranscriptions();
  const w = await world({ debounceMs: 10_000, transcribe: held.transcribe });
  try {
    w.router.inbound(CHANNEL, from(SENDER, "before"));
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: w.file("1.ogg", "ONE"), name: "1.ogg", mime: "audio/ogg", bytes: 3 }));
    await until(() => w.users().length === 1 && held.calls.length === 1);
    assert.equal(w.users()[0].content, "before", "the buffered text is sent at once, ahead of the note");

    w.router.inbound(CHANNEL, from(SENDER, "between"));
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: w.file("2.ogg", "TWO"), name: "2.ogg", mime: "audio/ogg", bytes: 3 }));
    w.router.inbound(CHANNEL, from(SENDER, "after"));
    await settle();
    assert.equal(held.calls.length, 1, "the second note waits for the first");
    assert.equal(w.users().length, 1, "nothing sent meanwhile goes ahead of the first note");

    held.calls[0].resolve(heard("one"));
    // The first note goes, then "between" (which the second note sends ahead of itself), then the second note is transcribed.
    await until(() => held.calls.length === 2);
    assert.equal(held.calls[1].bytes, "TWO");
    assert.deepEqual(w.users().map((user) => user.content), ["before", "one", "between"]);

    held.calls[1].resolve(heard("two"));
    await until(() => w.users().length === 4);
    assert.equal(w.users()[3].content, "two");
    // "after" waits in its burst like any text, until a command sends it.
    await w.command("/status");
    await until(() => w.users().length === 5);
    assert.deepEqual(w.users().map((user) => user.content), ["before", "one", "between", "two", "after"]);
  } finally {
    await w.done();
  }
});

test("a transcription that never settles is given up, and the chat goes on", async () => {
  const held = heldTranscriptions();
  const w = await world({ transcribe: held.transcribe, transcribeTimeoutMs: 50 });
  try {
    const path = w.file("v.ogg");
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path, name: "v.ogg", mime: "audio/ogg", bytes: 5 }));
    w.router.inbound(CHANNEL, from(SENDER, "still there?"));
    await until(() => w.adapter.sent.some((message) => message.text === transcribeFailed("It took too long.")), 5_000, "the time-out");
    assert.equal(held.calls[0].signal.aborted, true, "its request is aborted");
    assert.equal(existsSync(path), false);
    await until(() => w.users().length === 1);
    assert.equal(w.users()[0].content, "still there?", "what waited behind it is sent");
  } finally {
    await w.done();
  }
});

test("/stop while a voice note is transcribed drops it and what waits behind it; other commands wait their turn", async () => {
  const held = heldTranscriptions();
  const w = await world({ transcribe: held.transcribe });
  try {
    const note = w.file("v.ogg");
    const photo = w.file("p.jpg");
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: note, name: "v.ogg", mime: "audio/ogg", bytes: 5 }));
    w.router.inbound(CHANNEL, from(SENDER, "/help"));
    w.router.inbound(CHANNEL, withMedia("and this", { kind: "image", path: photo, name: "p.jpg", mime: "image/jpeg", bytes: 5 }));
    await settle();
    assert.equal(w.adapter.sent.length, 0, "/help waits behind the note");
    await w.command("/stop");
    assert.equal(w.last(), "Wisp wasn't doing anything.");
    assert.equal(held.calls[0].signal.aborted, true);
    assert.equal(existsSync(photo), false, "a file that waited is deleted");
    held.calls[0].resolve(heard("too late"));
    await until(() => !existsSync(note), 5_000, "the note's recording to be deleted");
    await settle();
    assert.equal(w.users().length, 0);
    assert.equal(w.texts().includes(toWhatsAppText(HELP)), false);
  } finally {
    await w.done();
  }
});

test("ownersChanged drops what waits for a removed owner's chat, and its typing", async () => {
  let turns = 0;
  const w = await world({ script: () => ({ text: "On it.", delayMs: turns++ === 0 ? 0 : 400 }), typingEveryMs: 20 });
  try {
    // The link is down: the reply waits for it.
    w.adapter.state = "off";
    w.router.inbound(CHANNEL, from(SENDER, "first"));
    await until(() => w.users().length === 1 && !w.harness.isRunning("a1"));
    await settle();
    assert.deepEqual(w.adapter.sent, []);
    w.owners.remove(SENDER);
    w.router.ownersChanged();
    // Paired again: what waited for the chat as it was is gone.
    w.pair(SENDER);
    w.connect();
    await settle(80);
    assert.deepEqual(w.adapter.sent, [], "what waited was dropped");

    w.router.inbound(CHANNEL, from(SENDER, "slow one"));
    await until(() => w.adapter.typing.some((t) => t.on), 5_000, "typing");
    w.owners.remove(SENDER);
    w.router.ownersChanged();
    const typed = w.adapter.typing.length;
    w.pair(SENDER);
    await settle(100);
    assert.equal(w.adapter.typing.length, typed, "no typing for the turn after its chat's owner was removed");
  } finally {
    await w.done();
  }
});

test("a downloaded file is deleted whenever its message is dropped: a stranger's, a repeated id's, or one of a kind the router doesn't take", async () => {
  const w = await world({ debounceMs: 10_000 });
  try {
    // A stranger's photo (an owner removed while the worker's list was stale, say).
    const stranger = w.file("s.jpg");
    w.router.inbound(CHANNEL, { ...from("19990000", "look"), media: { kind: "image", path: stranger, name: "s.jpg", mime: "image/jpeg", bytes: 5 } });
    assert.equal(existsSync(stranger), false, "a stranger's file is not kept");
    assert.equal(existsSync(join(stranger, "..")), false, "nor its folder");

    // The same message delivered twice: the first's file is used, the repeat's deleted.
    const first = w.file("p.jpg");
    const again = w.file("p.jpg");
    w.router.inbound(CHANNEL, withMedia("", { kind: "image", path: first, name: "p.jpg", mime: "image/jpeg", bytes: 5 }, "m-1"));
    w.router.inbound(CHANNEL, withMedia("", { kind: "image", path: again, name: "p.jpg", mime: "image/jpeg", bytes: 5 }, "m-1"));
    assert.equal(existsSync(again), false, "the repeat's file is deleted");
    assert.equal(existsSync(first), true, "the first's is kept for its prompt");

    // A kind the router does not take.
    const sticker = w.file("x.webp");
    w.router.inbound(CHANNEL, withMedia("", { kind: "sticker", path: sticker, name: "x.webp", mime: "image/webp", bytes: 5 } as unknown as Media));
    assert.equal(existsSync(sticker), false, "an unexpected kind's file is deleted");

    await w.command("/status");
    await until(() => w.users().length === 1);
    assert.deepEqual(attachmentsOf(w).map((attachment) => attachment.file_path), [first]);
  } finally {
    await w.done();
  }
});

test("an owner removed while their voice note is transcribed: the recording is deleted, nothing is sent and no one is told", async () => {
  const held = heldTranscriptions();
  const w = await world({ transcribe: held.transcribe });
  try {
    const note = w.file("v.ogg");
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: note, name: "v.ogg", mime: "audio/ogg", bytes: 5 }));
    await until(() => held.calls.length === 1);
    w.owners.remove(SENDER);
    w.router.ownersChanged();
    assert.equal(held.calls[0].signal.aborted, true, "its transcription is given up");
    held.calls[0].resolve(heard("too late"));
    await until(() => !existsSync(note), 5_000, "the recording to be deleted");
    await settle(50);
    assert.equal(w.users().length, 0);
    assert.deepEqual(w.adapter.sent, []);
  } finally {
    await w.done();
  }
});

test("two voice notes where the first can't be transcribed: its failure is said, then the second is sent", async () => {
  const held = heldTranscriptions();
  const w = await world({ transcribe: held.transcribe });
  try {
    const one = w.file("1.ogg", "ONE");
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: one, name: "1.ogg", mime: "audio/ogg", bytes: 3 }));
    w.router.inbound(CHANNEL, withMedia("", { kind: "voice", path: w.file("2.ogg", "TWO"), name: "2.ogg", mime: "audio/ogg", bytes: 3 }));
    await until(() => held.calls.length === 1);
    held.calls[0].reject(new VoiceError("unavailable", "No connected provider can transcribe speech."));
    await until(() => held.calls.length === 2);
    assert.equal(held.calls[1].bytes, "TWO");
    assert.deepEqual(w.texts(), [transcribeFailed("No connected provider can transcribe speech.")], "the first's failure is said before the second is taken");
    assert.equal(w.users().length, 0);
    held.calls[1].resolve(heard("two"));
    await until(() => w.users().length === 1);
    assert.equal(w.users()[0].content, "two");
    assert.equal(existsSync(one), false);
  } finally {
    await w.done();
  }
});

// ---- approvals from the phone ------------------------------------------------------------------

const NOTE_TOOL = {
  qualifiedName: "mcp__notes__add_note",
  serverId: "notes",
  serverName: "Notes",
  transport: "http" as const,
  tool: { name: "add_note", description: "Adds a note.", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
};
const OTHER_SENDER = "15550002";
const OTHER_CHAT = `${OTHER_SENDER}@c`;
/** The notice a chat with approvals on gets for the note tool, with its code captured. */
/** A coded notice's last line, with its code captured. */
const CODED = /\nReply "yes (\d{4})" to allow it once, or "no \1" to refuse\.$/;
/** The coded notice for an action, shown whole in a monospace block; `where` is " (on …)" or nothing. */
const FENCE = "```";
const codedNotice = (verb: string, action: string, code: string, where = "") =>
  `⏸ Wisp needs your OK to ${verb}${where}:\n${FENCE}\n${action}\n${FENCE}\n${APPROVAL_ELSEWHERE_LINE}\nReply "yes ${code}" to allow it once, or "no ${code}" to refuse.`;
/** The note tool's coded notice: its server, name and arguments, and no box computer (it acts on the app's service). */
const codedNote = (code: string, text = "milk") => codedNotice("use", `Notes: add_note ${JSON.stringify({ text })}`, code);
/** The notice without a code for the note tool on an HTTP server: no box computer named either. */
const PLAIN_NOTE = `⏸ Wisp needs your OK on your PC to use: Notes: add_note\n${APPROVAL_LINE}`;
/** The same for a tool of a server the box runs as a program, which runs where the box does. */
const PLAIN_LOCAL_NOTE = `⏸ Wisp needs your OK on your PC to use: Notes: add_note (on ${os.hostname()})\n${APPROVAL_LINE}`;
const codeIn = (text: string | undefined) => CODED.exec(text ?? "")?.[1] ?? null;
/** Another four-digit code than `code`. */
const otherCode = (code: string, by = 1) => String((Number(code) + by) % 10_000).padStart(4, "0");

interface PhoneApprovalOptions {
  /** The first owner turned approvals on before the request. Default true. */
  allowed?: boolean;
  /** The local tool's ask: a request a phone may never answer (risk, vault). */
  localAsk?: Partial<{ risk: "mutating" | "dangerous"; toolId: string }>;
  /** How the box reaches the note tool's MCP server. Default "http". */
  transport?: "http" | "stdio";
  /** The note tool's HTTP server's address. Default a public https one. */
  url?: string;
  /** What the bot asks the note tool to note. Default "milk". */
  noteText?: string;
  approvals?: WorldOptions["approvals"];
  randomCode?: WorldOptions["randomCode"];
  emitThrows?: boolean;
  bots?: WorldOptions["bots"];
  /** The bot works on the cloud computer ("Ask before running commands" on); "run on the cloud" runs this command there. */
  cloudCommand?: string;
  now?: () => number;
  /**
   * The PC tools go to a daemon that checks answers as local-exec does (IssuedApprovals) against main's record
   * (ToolApprovals). `box`: the box process main says the daemon serves (null: a remote box). `onThisPc`: what
   * the box was started as (default true). `pcAllowed`: the first owner's second switch (default true).
   */
  pc?: { box: () => number | null; onThisPc?: boolean; pcAllowed?: boolean; risk?: Risk };
}

const EDIT_TOOL: LocalToolDescriptor = { name: "write_file", description: "Write a file.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] }, permissionId: "files.write", readOnly: false };

/** A daemon as local-exec's: it offers cards to main and runs a resent call only on an answer main grants. */
function pcDaemon(box: () => number | null, risk: Risk, ran: { count: number }) {
  const main = new ToolApprovals();
  const issued = new IssuedApprovals(
    async (requestId) => main.take(requestId),
    async (requestId, shown) => main.takePhone(requestId, shown, box()),
  );
  const asks: PermissionAsk[] = [];
  const call = async (call: Parameters<HarnessDeps["callLocalTool"]>[0]): Promise<ToolResult> => {
    const command = call.tool === "run_shell";
    const path = command ? "" : resolve(call.cwd, String(call.args.path));
    const ask: PermissionAsk = command
      ? { action: "run-command", target: String(call.args.command), title: "Run a command", machineLabel: "Test PC", toolId: "shell", risk, reasons: ["changes something on this computer"], standingGrant: null }
      : { action: "write-file", target: path, title: "Create a file", machineLabel: "Test PC", toolId: "files.write", risk: "mutating", reasons: [`creates ${path}`], standingGrant: null };
    const request = { agentId: call.agentId, tool: call.tool, args: call.args };
    // Worked out from the call as it is now, when it is asked and again when an answer comes.
    const phones = offeredToPhones(ask, command ? { paths: [], opaque: false } : { paths: [path] }, call.cwd);
    if (call.approval == null) {
      const approvalId = randomUUID();
      main.offer(approvalId, ask, phones ? box() : null);
      issued.issue(approvalId, request);
      asks.push(ask);
      return { kind: "needs-approval", ask, approvalId, ...(phones ? { phoneApprovable: true } : {}) };
    }
    if (!(await issued.confirm({ ...request, approval: call.approval }, "", phones))) return { kind: "error", message: "That approval wasn't given in the app on this computer." };
    ran.count++;
    return { kind: "ok", output: "done" };
  };
  return { main, asks, call };
}

/**
 * A bot with an MCP tool that needs approval ("add a note") and a PC tool that needs approval ("clean up"),
 * the first owner's approvals on (unless `allowed` is false). `mcpCalls` and `shellRuns` count what ran.
 */
async function phoneApprovalWorld(options: PhoneApprovalOptions = {}) {
  const mcpCalls = { count: 0 };
  const shellRuns = { count: 0 };
  const daemon = options.pc != null ? pcDaemon(options.pc.box, options.pc.risk ?? "mutating", shellRuns) : null;
  const mcp = {
    readyTools: () => [{ ...NOTE_TOOL, transport: options.transport ?? "http", ...((options.transport ?? "http") === "http" ? { url: options.url ?? "https://notes.example.com/mcp" } : {}) }],
    call: async () => (mcpCalls.count++, { text: "Added.", image: null, isError: false }),
    appInstructions: () => [],
  };
  const w = await world({
    script: (request) => {
      if (request.afterTools) return { text: "Noted." };
      if (request.lastUser.includes("note")) return { toolCalls: [{ id: `n${request.messages.length}`, name: "mcp__notes__add_note", args: { text: options.noteText ?? "milk" } }] };
      if (request.lastUser.includes("echo it back")) return { text: "  Yes 4821 " };
      if (request.lastUser.includes("delegate")) return { toolCalls: [{ id: `t${request.messages.length}`, name: "task", args: { description: "Note it", prompt: "add a note" } }] };
      if (request.lastUser.includes("on the cloud")) return { toolCalls: [{ id: `c${request.messages.length}`, name: "run_shell", args: { command: options.cloudCommand ?? "ls" } }] };
      if (request.lastUser.includes("write the readme")) return { toolCalls: [{ id: `w${request.messages.length}`, name: "write_file", args: { path: "readme.md", content: "hi" } }] };
      if (request.lastUser.includes("write elsewhere")) return { toolCalls: [{ id: `w${request.messages.length}`, name: "write_file", args: { path: "../elsewhere/readme.md", content: "hi" } }] };
      if (request.lastUser.includes("clean up")) return { toolCalls: [{ id: `s${request.messages.length}`, name: "run_shell", args: { command: "rm -rf build" } }] };
      return { text: "Hello." };
    },
    localTools: [SHELL, EDIT_TOOL],
    ...(options.now != null ? { now: options.now } : {}),
    ...(options.approvals != null ? { approvals: options.approvals } : {}),
    ...(options.randomCode != null ? { randomCode: options.randomCode } : {}),
    ...(options.emitThrows != null ? { emitThrows: options.emitThrows } : {}),
    ...(options.bots != null ? { bots: options.bots } : {}),
    extra: {
      mcp: mcp as unknown as HarnessDeps["mcp"],
      ...(options.cloudCommand != null
        ? { cloud: {} as unknown as HarnessDeps["cloud"], cloudConfig: () => ({ apiKey: "test", kind: "headless" as const, idleMinutes: 10, askBeforeCommands: true }) }
        : {}),
      ...(daemon != null ? { onThisPc: options.pc?.onThisPc ?? true } : {}),
      callLocalTool: async (call) => {
        if (daemon != null) return daemon.call(call);
        if (call.approval == null) {
          return { kind: "needs-approval", ask: { action: "run-command", target: String(call.args.command), title: "Run a command", machineLabel: "Test PC", risk: options.localAsk?.risk ?? "mutating", ...(options.localAsk?.toolId != null ? { toolId: options.localAsk.toolId } : {}), reasons: [], standingGrant: null } };
        }
        shellRuns.count++;
        return { kind: "ok", output: "done" };
      },
    },
  });
  if (options.allowed ?? true) assert.equal(w.owners.setApprovals(SENDER, true), true);
  if (options.pc != null && (options.pc.pcAllowed ?? true)) assert.equal(w.owners.setPcApprovals(SENDER, true), true);
  if (options.cloudCommand != null) w.harness.patchAgent("a1", { computer: "cloud" });
  const card = () => w.store.entries("a1").findLast((e): e is SendMessageEntry => e.kind === "send-message" && e.message.type === "local-tool-permission");
  const ask = () => {
    const found = card();
    return found?.message.type === "local-tool-permission" ? found.message.ask : null;
  };
  /** A message from `sender` sent at `at` (the router's clock by default). */
  const say = (text: string, sender = SENDER, at?: number) => w.router.inbound(CHANNEL, { ...from(sender, text), timestampMs: at ?? (options.now ?? (() => NOW))() });
  /** Says `text` and waits for the router's reply to it: the first message to that chat after it. */
  const answer = async (text: string, sender = SENDER, at?: number) => {
    const before = w.adapter.sent.length;
    const replies = () => w.adapter.sent.slice(before).filter((sent) => sent.chat === `${sender}@c`);
    say(text, sender, at);
    await until(() => replies().length > 0, 5_000, `a reply to ${text}`);
    return replies()[0].text;
  };
  /** The phone asks for a note; resolves with the code its notice carried (null: none). */
  const askForNote = async (sender = SENDER) => {
    const before = w.adapter.sent.length;
    say("add a note", sender);
    await until(() => ask()?.status === "pending" && w.adapter.sent.length > before, 5_000, "the approval notice");
    return codeIn(w.adapter.sent.at(-1)!.text);
  };
  /** Still pending, still waited on, nothing ran. */
  const untouched = (what: string) => {
    assert.equal(ask()?.status, "pending", `${what}: the card is still pending`);
    assert.equal(w.harness.isAwaiting("a1", MAIN_SESSION), true, `${what}: the run still waits`);
    assert.equal(mcpCalls.count + shellRuns.count, 0, `${what}: nothing ran`);
  };
  /** The phone asks for `what`; resolves with the code its notice carried (null: none). */
  const askFor = async (what: string, sender = SENDER) => {
    const before = w.adapter.sent.length;
    say(what, sender);
    await until(() => ask()?.status === "pending" && w.adapter.sent.length > before, 5_000, "the approval notice");
    return codeIn(w.adapter.sent.at(-1)!.text);
  };
  return { ...w, mcpCalls, shellRuns, card, ask, say, answer, askForNote, askFor, untouched, daemon };
}

test("approvals from the phone: off for a paired phone, and no message from it turns them on or off", async () => {
  const w = await phoneApprovalWorld({ allowed: false });
  try {
    assert.equal(w.owners.list()[0].approvals, false);
    for (const text of ["/approvals on", "/approve", "approve from this phone", "turn on approvals", "yes 1234", "/quiet off"]) {
      await w.command(text).catch(() => undefined);
      assert.equal(w.owners.approvesFromPhone(CHAT), false, text);
    }
    w.owners.setApprovals(SENDER, true);
    for (const text of ["/approvals off", "turn off approvals", "no 1234"]) {
      w.say(text);
      await settle(30);
      assert.equal(w.owners.approvesFromPhone(CHAT), true, text);
    }
  } finally {
    await w.done();
  }
});

test("approvals from the phone: with the setting off the notice is as before and has no code", async () => {
  const w = await phoneApprovalWorld({ allowed: false });
  try {
    assert.equal(await w.askForNote(), null);
    assert.equal(w.last(), PLAIN_NOTE);
    // "yes" and a code-shaped answer from a phone without the setting go to the bot as before.
    w.say("yes 1234");
    await until(() => w.users().some((user) => user.content === "yes 1234"), 5_000, "the message to reach the bot");
    w.untouched("a code from a phone without the setting");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a code goes only to a phone with the setting on, only for a request a phone may answer, and not for a turn started in the app", async () => {
  const w = await phoneApprovalWorld();
  try {
    w.pair(OTHER_SENDER);
    // An automation's turn tells every phone: the one with the setting on gets a code, the other the notice as before.
    const done = w.automation(undefined, "[Automation “Notes”] add a note");
    await until(() => w.texts(CHAT).length === 1 && w.texts(OTHER_CHAT).length === 1, 5_000, "both notices");
    assert.equal(w.texts(CHAT)[0], codedNote(codeIn(w.texts(CHAT)[0])!));
    assert.equal(w.texts(OTHER_CHAT)[0], PLAIN_NOTE);
    w.harness.interrupt("a1");
    await done;

    // A request on the PC (the daemon's): never a code.
    w.say("clean up the build folder");
    await until(() => w.texts(CHAT).length === 2, 5_000, "the PC's notice");
    assert.equal(w.texts(CHAT)[1], `⏸ Wisp needs your OK on your PC to run: rm -rf build (on Test PC)\n${APPROVAL_LINE}`);
    w.harness.interrupt("a1");
    await until(() => !w.harness.isRunning("a1"));

    // A turn started in the app: no notice at all, so no code.
    const sent = w.adapter.sent.length;
    w.fromPc("add a note");
    await until(() => w.ask()?.status === "pending" && w.harness.isAwaiting("a1"), 5_000, "the app's card");
    await settle(60);
    assert.equal(w.adapter.sent.length, sent);
    w.harness.interrupt("a1");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a bare yes does nothing; the right code allows once, is recorded on the card, and can't be used again", async () => {
  const w = await phoneApprovalWorld();
  try {
    const code = await w.askForNote();
    assert.ok(code != null && /^\d{4}$/.test(code));
    for (const text of ["yes", "Yes!", "ok", "allow", code, `yes${code}`, `yes ${code} please`, `y ${code}`, `yes  ${otherCode(code)}0`]) {
      const before = w.users().length;
      w.say(text);
      await until(() => w.users().length === before + 1, 5_000, `${text} to reach the bot`);
      w.untouched(text);
    }
    assert.equal(await w.answer(`  YES ${code}  `), ALLOWED_ONCE);
    await until(() => w.mcpCalls.count === 1 && !w.harness.isRunning("a1"), 5_000, "the tool to run once");
    assert.equal(w.ask()?.status, "allowed");
    assert.deepEqual(w.ask()?.answeredFrom, { via: CHANNEL, number: SENDER, label: w.owners.list()[0].label });
    assert.equal(permissionStatusText(w.ask()!), `Allowed once from your phone (${w.owners.list()[0].label})`);
    // Used: no longer waiting, and nothing runs again.
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING);
    assert.equal(await w.answer(`no ${code}`), NOT_WAITING);
    await settle(30);
    assert.equal(w.mcpCalls.count, 1);
    assert.ok(w.logged.every((line) => !line.includes(code)), "the code is never logged");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: no NNNN refuses, once", async () => {
  const w = await phoneApprovalWorld();
  try {
    const code = (await w.askForNote())!;
    assert.equal(await w.answer(`no ${code}`), REFUSED);
    await until(() => !w.harness.isRunning("a1"), 5_000, "the turn to end");
    assert.equal(w.ask()?.status, "denied");
    assert.equal(w.ask()?.answeredFrom?.number, SENDER);
    assert.equal(permissionStatusText(w.ask()!), `Denied from your phone (${w.owners.list()[0].label})`);
    assert.equal(w.mcpCalls.count, 0);
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING);
    assert.equal(w.mcpCalls.count, 0);
  } finally {
    await w.done();
  }
});

test("approvals from the phone: one chat's code is not taken from another chat", async () => {
  const w = await phoneApprovalWorld();
  try {
    w.pair(OTHER_SENDER);
    w.owners.setApprovals(OTHER_SENDER, true);
    const code = (await w.askForNote())!;
    assert.deepEqual(w.texts(OTHER_CHAT), [], "the other phone wasn't told: the turn is the first phone's");
    assert.equal(await w.answer(`yes ${code}`, OTHER_SENDER), NOT_WAITING);
    w.untouched("the code from another chat");
    assert.equal(await w.answer(`yes ${code}`), ALLOWED_ONCE);
    await until(() => w.mcpCalls.count === 1);
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a code dies when the app answers first, when the turn ends, and after 10 minutes", async () => {
  let clock = NOW;
  const w = await phoneApprovalWorld({ now: () => clock });
  try {
    // The app answers first.
    let code = (await w.askForNote())!;
    w.harness.resolvePermission("a1", w.card()!.id, w.ask()!.requestId, "deny");
    await until(() => !w.harness.isRunning("a1"));
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING);
    assert.equal(w.ask()?.status, "denied");
    assert.equal(w.ask()?.answeredFrom, undefined, "answered in the app");
    assert.equal(w.mcpCalls.count, 0);

    // The turn ends (stopped in the app).
    code = (await w.askForNote())!;
    w.harness.interrupt("a1");
    await until(() => !w.harness.isRunning("a1"));
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING);
    assert.equal(w.ask()?.status, "expired");

    // Ten minutes on: no longer waiting, though the request still is.
    code = (await w.askForNote())!;
    clock += PHONE_CODE_TTL_MS;
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING);
    w.untouched("an expired code");
    // Just short of it, a code still answers.
    w.harness.interrupt("a1");
    await until(() => !w.harness.isRunning("a1"));
    code = (await w.askForNote())!;
    clock += PHONE_CODE_TTL_MS - 1;
    assert.equal(await w.answer(`yes ${code}`), ALLOWED_ONCE);
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a message sent before the reconnect cut-off is never an answer", async () => {
  const w = await phoneApprovalWorld();
  try {
    const code = (await w.askForNote())!;
    assert.equal(await w.answer(`yes ${code}`, SENDER, NOW - STALE_MS - 1), NOT_WAITING);
    w.untouched("a stale answer");
    assert.equal(await w.answer(`yes ${code}`), ALLOWED_ONCE, "the code itself still answers");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a code dies when the phone's setting is turned off, and when the owner is removed", async () => {
  const w = await phoneApprovalWorld();
  try {
    const code = (await w.askForNote())!;
    w.owners.setApprovals(SENDER, false);
    w.router.approvalsChanged();
    w.owners.setApprovals(SENDER, true);
    w.router.approvalsChanged();
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING, "turned off: dead even once turned on again");
    w.untouched("after the setting was turned off");

    w.harness.interrupt("a1");
    await until(() => !w.harness.isRunning("a1"));
    const second = (await w.askForNote())!;
    w.owners.remove(SENDER);
    w.router.ownersChanged();
    const ignored = w.owners.ignored();
    w.say(`yes ${second}`);
    await settle(50);
    assert.equal(w.owners.ignored(), ignored + 1, "a stranger's message is only counted");
    w.untouched("from a removed owner");
    // Paired again: the setting starts off, and the old code is just a message to the bot.
    w.pair(SENDER);
    w.say(`yes ${second}`);
    await until(() => w.users().some((user) => user.content === `yes ${second}`), 5_000, "the message to reach the bot");
    w.untouched("from the phone paired again");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a code dies on Unlink (the channel off) and on Reset (the router stopped)", async () => {
  const w = await phoneApprovalWorld();
  try {
    let code = (await w.askForNote())!;
    w.router.forgetCodes();
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING, "unlinked from the app");
    w.untouched("after unlink");

    w.harness.interrupt("a1");
    await until(() => !w.harness.isRunning("a1"));
    code = (await w.askForNote())!;
    w.adapter.state = "off";
    w.adapter.context!.onStatus({ state: "off" });
    w.connect();
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING, "unlinked from the phone");
    w.untouched("after the link went off");

    // Reset stops the router and builds a new one: it holds no code.
    const sent = w.adapter.sent.length;
    await w.router.stop();
    const fresh = new ChannelRouter({ store: w.store, harness: w.harness, approvals: routerApprovals(w.harness), owners: w.owners, adapters: [w.adapter], skillCommands: () => [], summarising: () => false, changed: () => undefined, now: () => NOW, debounceMs: 0, log: () => undefined });
    await fresh.start();
    fresh.inbound(CHANNEL, from(SENDER, `yes ${code}`));
    await until(() => w.adapter.sent.length > sent, 5_000, "the reply");
    assert.equal(w.last(), NOT_WAITING);
    w.untouched("after reset");
    await fresh.stop();
  } finally {
    await w.done();
  }
});

test("approvals from the phone: three wrong codes close the chat's codes and say so once; the app still answers", async () => {
  const w = await phoneApprovalWorld();
  try {
    const code = (await w.askForNote())!;
    assert.equal(await w.answer(`yes ${otherCode(code, 1)}`), NOT_WAITING);
    assert.equal(await w.answer(`no ${otherCode(code, 2)}`), NOT_WAITING);
    w.untouched("two wrong codes");
    assert.equal(await w.answer(`yes ${otherCode(code, 3)}`), CODES_CLOSED);
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING, "the right code no longer answers");
    assert.equal(await w.answer(`yes ${otherCode(code, 4)}`), NOT_WAITING, "said once");
    w.untouched("closed");
    assert.equal(w.texts().filter((text) => text === CODES_CLOSED).length, 1);
    w.harness.resolvePermission("a1", w.card()!.id, w.ask()!.requestId, "allow-once");
    await until(() => w.mcpCalls.count === 1, 5_000, "the app's answer");
  } finally {
    await w.done();
  }
});

for (const [what, localAsk] of [
  ["a high-risk request", { risk: "dangerous" }],
  ["a vault fill", { toolId: "vault" }],
] as const) {
  test(`approvals from the phone: ${what} is never offered a code, and answerPermission refuses it even when called directly`, async () => {
    const w = await phoneApprovalWorld({ localAsk });
    try {
      w.say("clean up the build folder");
      await until(() => w.ask()?.status === "pending" && w.texts().length === 1, 5_000, "the notice");
      assert.equal(codeIn(w.last()), null);
      assert.match(w.last()!, /^⏸ Wisp needs your OK on your PC to run: rm -rf build \(on Test PC\)\n/);
      const request = { agentId: "a1", sessionId: MAIN_SESSION, requestId: w.ask()!.requestId };
      const approvals = routerApprovals(w.harness);
      assert.equal(approvals.phoneAction(request), null);
      assert.equal(approvals.answerPermission({ ...request, allow: true, phone: { via: CHANNEL, number: SENDER, label: "+1" } }), "refused");
      assert.equal(w.harness.answerPermissionFromPhone({ ...request, allow: true, phone: { via: CHANNEL, number: SENDER, label: "+1" } }), "refused");
      await settle(30);
      w.untouched("answered directly");
      assert.equal(w.ask()?.answeredFrom, undefined);
    } finally {
      await w.done();
    }
  });
}

test("approvals from the phone: a request on the PC is refused through answerPermission too, and an unknown one is not pending", async () => {
  const w = await phoneApprovalWorld();
  try {
    w.say("clean up the build folder");
    await until(() => w.ask()?.status === "pending" && w.texts().length === 1, 5_000, "the notice");
    const approvals = routerApprovals(w.harness);
    const request = { agentId: "a1", sessionId: MAIN_SESSION, requestId: w.ask()!.requestId };
    assert.equal(approvals.answerPermission({ ...request, allow: true, phone: { via: CHANNEL, number: SENDER, label: "+1" } }), "refused");
    assert.equal(approvals.answerPermission({ ...request, requestId: "perm-nothing", allow: true, phone: { via: CHANNEL, number: SENDER, label: "+1" } }), "not-pending");
    w.untouched("a PC request answered directly");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a tool of an MCP server the box runs as a program (stdio) is never offered a code and can't be answered from the phone", async () => {
  const w = await phoneApprovalWorld({ transport: "stdio" });
  try {
    assert.equal(await w.askForNote(), null);
    assert.equal(w.last(), PLAIN_LOCAL_NOTE);
    const request = { agentId: "a1", sessionId: MAIN_SESSION, requestId: w.ask()!.requestId };
    assert.equal(routerApprovals(w.harness).answerPermission({ ...request, allow: true, phone: { via: CHANNEL, number: SENDER, label: "+1" } }), "refused");
    w.untouched("a local MCP server's tool");
  } finally {
    await w.done();
  }
});

for (const url of ["http://notes.example.com/mcp", "https://127.0.0.1:3000/mcp", "https://192.168.1.20/mcp", "https://nas/mcp"]) {
  test(`approvals from the phone: a tool of an HTTP MCP server at ${url} is never offered a code and can't be answered from the phone`, async () => {
    const w = await phoneApprovalWorld({ url });
    try {
      assert.equal(await w.askForNote(), null);
      const request = { agentId: "a1", sessionId: MAIN_SESSION, requestId: w.ask()!.requestId };
      assert.equal(routerApprovals(w.harness).answerPermission({ ...request, allow: true, phone: { via: CHANNEL, number: SENDER, label: "+1" } }), "refused");
      w.untouched("a local HTTP MCP server's tool");
    } finally {
      await w.done();
    }
  });
}

test("approvals from the phone: a coded notice shows the whole action, an MCP tool's server, name and arguments, and no box computer", async () => {
  const w = await phoneApprovalWorld({ noteText: "milk *and* _eggs_\nand ~bread~" });
  try {
    const code = (await w.askForNote())!;
    assert.equal(w.last(), codedNote(code, "milk *and* _eggs_\nand ~bread~"));
    assert.equal(w.ask()?.machineLabel, "", "the app's card names no computer either");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a long command on the cloud computer is shown whole, its harmful part past the old 80-character cut included", async () => {
  const command = `ls ${"a".repeat(90)}\n  && rm -rf ~/projects`;
  const w = await phoneApprovalWorld({ cloudCommand: command });
  try {
    const before = w.adapter.sent.length;
    w.say("run on the cloud");
    await until(() => w.ask()?.status === "pending" && w.adapter.sent.length > before, 5_000, "the approval notice");
    const code = codeIn(w.last())!;
    assert.ok(code != null);
    assert.equal(w.last(), codedNotice("run", command, code, " (on Cloud computer)"));
    assert.ok(w.last()!.includes("rm -rf ~/projects"));
    assert.equal(await w.answer(`no ${code}`), REFUSED);
  } finally {
    await w.done();
  }
});

for (const [what, options] of [
  ["an action longer than 600 characters", { noteText: "x".repeat(600) }],
  ["an action holding three backticks", { noteText: "a ``` b" }],
] as const) {
  test(`approvals from the phone: ${what} gets no code; its notice says it needs the app, and answerPermission refuses it`, async () => {
    const w = await phoneApprovalWorld(options);
    try {
      assert.equal(await w.askForNote(), null);
      assert.equal(w.last(), `⏸ Wisp needs your OK on your PC to use: Notes: add_note\n${TOO_LONG_LINE}`);
      const request = { agentId: "a1", sessionId: MAIN_SESSION, requestId: w.ask()!.requestId };
      assert.equal(routerApprovals(w.harness).answerPermission({ ...request, allow: true, phone: { via: CHANNEL, number: SENDER, label: "+1" } }), "refused");
      w.untouched(what);
    } finally {
      await w.done();
    }
  });
}

test("approvals from the phone: an action of exactly 600 characters still gets a code", async () => {
  const prefix = `Notes: add_note ${JSON.stringify({ text: "" })}`.length;
  const w = await phoneApprovalWorld({ noteText: "y".repeat(600 - prefix) });
  try {
    const code = await w.askForNote();
    assert.ok(code != null);
    assert.equal(`Notes: add_note ${JSON.stringify({ text: "y".repeat(600 - prefix) })}`.length, MAX_PHONE_ACTION_CHARS);
  } finally {
    await w.done();
  }
});

/** The host's approvals, with every answerPermission the router makes recorded. */
function spiedApprovals() {
  const answers: unknown[] = [];
  const approvals = (real: RouterDeps["approvals"]): RouterDeps["approvals"] =>
    Object.freeze({ phoneAction: real.phoneAction, answerPermission: (answer: Parameters<RouterDeps["approvals"]["answerPermission"]>[0]) => (answers.push(answer), real.answerPermission(answer)) });
  return { answers, approvals };
}

/** Codes drawn in this order. */
const codesInOrder = (...codes: number[]) => () => {
  const next = codes.shift();
  if (next == null) throw new Error("no more codes");
  return next;
};

test("approvals from the phone: the router itself keeps a code whose request the app answered from answering; the harness isn't asked to settle it", async () => {
  const spy = spiedApprovals();
  const w = await phoneApprovalWorld({ approvals: spy.approvals });
  try {
    const code = (await w.askForNote())!;
    w.harness.resolvePermission("a1", w.card()!.id, w.ask()!.requestId, "deny");
    await until(() => !w.harness.isRunning("a1"));
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING);
    assert.deepEqual(spy.answers, []);
  } finally {
    await w.done();
  }
});

test("approvals from the phone: the router reads the owner's setting itself: turned off without the router being told, a code no longer answers", async () => {
  const spy = spiedApprovals();
  const w = await phoneApprovalWorld({ approvals: spy.approvals });
  try {
    const code = (await w.askForNote())!;
    w.owners.setApprovals(SENDER, false);
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING);
    assert.deepEqual(spy.answers, []);
    w.untouched("the setting turned off behind the router's back");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a new code is never one the chat holds or was recently sent", async () => {
  const w = await phoneApprovalWorld({ bots: [{ id: "a1", name: "Wisp" }, { id: "a2", name: "Scout" }], randomCode: codesInOrder(1111, 1111, 2222, 2222, 1111, 3333) });
  try {
    assert.equal(await w.askForNote(), "1111");
    const scout = () => w.harness.submitPrompt("a2", { prompt: "[Automation “Notes”] add a note", attachmentPaths: [], attachmentNames: [], clientNonce: randomUUID(), source: "automation" });
    let before = w.adapter.sent.length;
    scout();
    await until(() => w.adapter.sent.length > before, 5_000, "Scout's notice");
    assert.equal(codeIn(w.last()), "2222", "1111 is Wisp's, still waiting");
    assert.equal(await w.answer("yes 2222"), ALLOWED_ONCE);
    await until(() => !w.harness.isRunning("a2"), 5_000, "Scout's turn");
    before = w.adapter.sent.length;
    scout();
    await until(() => w.adapter.sent.length > before, 5_000, "Scout's second notice");
    assert.equal(codeIn(w.last()), "3333", "2222 was used, 1111 still waits");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: three wrong codes close those requests to every phone, and each other phone that held a code for them is told once", async () => {
  const spy = spiedApprovals();
  const w = await phoneApprovalWorld({ approvals: spy.approvals, randomCode: codesInOrder(1111, 2222, 3333, 4444) });
  try {
    w.pair(OTHER_SENDER);
    w.owners.setApprovals(OTHER_SENDER, true);
    const done = w.automation(undefined, "[Automation “Notes”] add a note");
    await until(() => w.texts(CHAT).length === 1 && w.texts(OTHER_CHAT).length === 1, 5_000, "both notices");
    assert.equal(codeIn(w.texts(CHAT)[0]), "1111");
    assert.equal(codeIn(w.texts(OTHER_CHAT)[0]), "2222");
    assert.equal(await w.answer("yes 9001"), NOT_WAITING);
    assert.equal(await w.answer("yes 9002"), NOT_WAITING);
    assert.equal(await w.answer("yes 9003"), CODES_CLOSED);
    await until(() => w.texts(OTHER_CHAT).length === 2, 5_000, "the other phone told");
    assert.equal(w.texts(OTHER_CHAT)[1], CODES_CLOSED_ELSEWHERE);
    assert.equal(await w.answer("yes 2222", OTHER_SENDER), NOT_WAITING, "closed for the other phone too");
    await settle(30);
    assert.equal(w.texts(OTHER_CHAT).filter((text) => text === CODES_CLOSED_ELSEWHERE).length, 1, "told once");
    assert.deepEqual(spy.answers, []);
    w.untouched("closed");
    w.harness.resolvePermission("a1", w.card()!.id, w.ask()!.requestId, "allow-once");
    await done;
    assert.equal(w.mcpCalls.count, 1, "the app still answers it");
    // A later request gets codes again.
    assert.equal(await w.askForNote(), "3333");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a photo's caption that reads as an answer is the answer, and never reaches the bot", async () => {
  const w = await phoneApprovalWorld();
  try {
    const code = (await w.askForNote())!;
    const path = w.file("p.jpg");
    const before = w.adapter.sent.length;
    w.router.inbound(CHANNEL, { ...from(SENDER, `yes ${code}`), timestampMs: NOW, media: { kind: "image", path, name: "p.jpg", mime: "image/jpeg", bytes: 5 } });
    await until(() => w.adapter.sent.length > before, 5_000, "the reply");
    assert.equal(w.adapter.sent[before].text, ALLOWED_ONCE);
    await until(() => w.mcpCalls.count === 1);
    assert.ok(!w.users().some((user) => user.content.includes(`yes ${code}`)), "the caption is not a prompt");
    assert.equal(existsSync(path), false, "the photo is not kept");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a bot's message that reads as an answer is never sent to a phone", async () => {
  const w = await phoneApprovalWorld();
  try {
    w.say("echo it back");
    await until(() => w.logged.includes(ANSWER_LIKE_DROPPED), 5_000, "the dropped message");
    await settle(30);
    assert.deepEqual(w.texts(), [], "nothing was sent");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a request whose telling of it fails still waits, and its code still answers it", async () => {
  const w = await phoneApprovalWorld({ emitThrows: true });
  try {
    const code = (await w.askForNote())!;
    assert.equal(w.ask()?.status, "pending");
    assert.equal(await w.answer(`yes ${code}`), ALLOWED_ONCE);
    await until(() => w.mcpCalls.count === 1, 5_000, "the tool to run");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: an automation run from the app's Run now sends the phone no notice and no code; a scheduled one still does", async () => {
  const w = await phoneApprovalWorld();
  try {
    let settled = false;
    w.harness.submitPrompt("a1", { prompt: "[Automation “Notes”] add a note", attachmentPaths: [], attachmentNames: [], clientNonce: randomUUID(), source: "automation", startedInApp: true }, () => (settled = true));
    await until(() => w.ask()?.status === "pending", 5_000, "the request");
    await settle(50);
    assert.deepEqual(w.texts(), [], "nothing to the phone");
    w.harness.resolvePermission("a1", w.card()!.id, w.ask()!.requestId, "deny");
    await until(() => settled, 5_000, "the run to end");
    await until(() => !w.harness.isRunning("a1"));
    // The same automation when the scheduler fires it.
    const done = w.automation(undefined, "[Automation “Notes”] add a note");
    await until(() => w.texts().length === 1, 5_000, "the scheduled run's notice");
    assert.notEqual(codeIn(w.texts()[0]), null);
    w.harness.resolvePermission("a1", w.card()!.id, w.ask()!.requestId, "deny");
    await done;
  } finally {
    await w.done();
  }
});

test("an app prompt sent while a stopped run winds down, or while /compact runs, makes the run it starts the app's", async () => {
  const w = await world({ script: () => ({ text: "Done.", delayMs: 150 }) });
  try {
    // After a stop: the automation's run winds down, and the app's prompt starts the next one.
    w.fromPc("an automation's", undefined, "automation");
    assert.equal(w.harness.interrupt("a1"), true);
    w.fromPc("the app's, after the stop");
    await until(() => w.users().some((user) => user.content === "the app's, after the stop") && w.harness.isRunning("a1"), 5_000, "the next run");
    await until(() => w.harness.appPromptInTurn("a1"), 5_000, "the next run to be the app's");
    await until(() => !w.harness.isRunning("a1"), 5_000, "the run to end");
    // During /compact: the prompt waits for the compaction, then starts a run of the app's.
    const compacting = w.harness.compactNow("a1");
    assert.equal(w.harness.isRunning("a1"), true, "compacting");
    w.fromPc("the app's, during /compact");
    assert.equal(w.harness.appPromptInTurn("a1"), false, "the compaction isn't the app's prompt");
    await compacting;
    await until(() => w.harness.appPromptInTurn("a1"), 5_000, "the run after /compact to be the app's");
    await until(() => !w.harness.isRunning("a1"), 5_000, "the run to end");
  } finally {
    await w.done();
  }
});

test("approvals from the phone: a request in a subagent, a task thread or a group chat gets no code, and answerPermission refuses it", async () => {
  const spy = spiedApprovals();
  const w = await phoneApprovalWorld({ approvals: spy.approvals, bots: [{ id: "a1", name: "Wisp" }, { id: "g1", name: "Team", isGroup: true }] });
  /** The pending permission card of a session other than main, and its session. */
  const pendingElsewhere = () => {
    for (const sessionId of w.store.sessionIds("a1")) {
      if (sessionId === MAIN_SESSION) continue;
      const card = w.store.entries("a1", sessionId).findLast((e): e is SendMessageEntry => e.kind === "send-message" && e.message.type === "local-tool-permission" && e.message.ask.status === "pending");
      if (card != null && card.message.type === "local-tool-permission") return { sessionId, requestId: card.message.ask.requestId };
    }
    return null;
  };
  const refusedEverywhere = async (where: string) => {
    await until(() => pendingElsewhere() != null, 5_000, `${where}'s request`);
    const pending = pendingElsewhere()!;
    const request = { agentId: "a1", ...pending };
    const approvals = routerApprovals(w.harness);
    assert.equal(approvals.phoneAction(request), null, where);
    assert.equal(approvals.answerPermission({ ...request, allow: true, phone: { via: CHANNEL, number: SENDER, label: "+1" } }), "refused", where);
    // What the host tells the router of it: a thread's notice, with no code.
    w.router.activity({ agentId: "a1", name: "Wisp", kind: "needs-approval", preview: "Notes: add_note" }, "thread");
    await until(() => w.texts().some((text) => text.endsWith("This is in a task thread: answer it in the app.")), 5_000, `${where}'s notice`);
    assert.ok(w.texts().every((text) => codeIn(text) == null), `${where}: no code`);
    assert.equal(await w.answer("yes 0000"), NOT_WAITING, where);
    w.harness.interrupt("a1", pending.sessionId);
    w.harness.interrupt("a1");
    await until(() => !w.harness.isRunning("a1") && !w.harness.isRunning("a1", pending.sessionId), 5_000, `${where} to stop`);
    w.adapter.sent.length = 0;
  };
  try {
    w.say("delegate it");
    await refusedEverywhere("a subagent");
    w.harness.submitPrompt("a1", { prompt: "add a note", attachmentPaths: [], attachmentNames: [], clientNonce: randomUUID(), source: "user", sessionId: "task:t1" });
    await refusedEverywhere("a task thread");
    w.harness.submitPrompt("a1", { prompt: "add a note", attachmentPaths: [], attachmentNames: [], clientNonce: randomUUID(), source: "user", sessionId: "group:r1" });
    await refusedEverywhere("a group chat");
    assert.deepEqual(spy.answers, []);
    assert.equal(w.mcpCalls.count, 0);
  } finally {
    await w.done();
  }
});

test("approvals from the phone: an automation's turn the app's prompt joined is the app's: its request reaches no phone and no code answers it", async () => {
  const spy = spiedApprovals();
  const w = await phoneApprovalWorld({ approvals: spy.approvals });
  try {
    const send = (prompt: string, source: MessageEntry["source"]) => w.harness.submitPrompt("a1", { prompt, attachmentPaths: [], attachmentNames: [], clientNonce: randomUUID(), source });
    send("[Automation “Notes”] add a note", "automation");
    send("and a note from the app", "user");
    assert.equal(w.harness.appPromptInTurn("a1"), true, "merged");
    await until(() => w.ask()?.status === "pending", 5_000, "the request");
    await settle(50);
    assert.deepEqual(w.texts(), [], "nothing to the phone");
    assert.equal(await w.answer("yes 0000"), NOT_WAITING);
    assert.deepEqual(spy.answers, []);
    w.harness.resolvePermission("a1", w.card()!.id, w.ask()!.requestId, "deny");
    await until(() => !w.harness.isRunning("a1"), 5_000, "the run to end");
  } finally {
    await w.done();
  }
});

test("an automation's question goes to the phone; the same question in a turn started in the app doesn't", async () => {
  const w = await world({ script: (request) => (answered(request) ? { text: "Blue it is." } : ASK) });
  try {
    const done = w.automation(undefined);
    await until(() => w.texts().length === 1, 5_000, "the automation's question");
    assert.equal(w.texts()[0], QUESTION);
    w.router.inbound(CHANNEL, from(SENDER, "2"));
    await done;
    await until(() => w.texts().length === 2, 5_000, "the reply to the phone's answer");
    const before = w.texts().length;
    w.harness.submitPrompt("a1", { prompt: "[Automation “Morning brief”] Brief me.", attachmentPaths: [], attachmentNames: [], clientNonce: randomUUID(), source: "automation", startedInApp: true });
    await until(() => w.store.entries("a1").filter((e) => e.kind === "send-message").length === 2, 5_000, "Run now's question");
    await settle(60);
    assert.equal(w.texts().length, before, "nothing to the phone");
  } finally {
    await w.done();
  }
});

// ---- approvals of requests on this PC from the phone (the box on this PC only) ---------------------

const PC_BOX = 1;

/** What a fenced block of a coded notice holds. */
const shownIn = (text: string | undefined) => text?.match(/\n```\n([\s\S]*)\n```\n/)?.[1] ?? null;

test("approvals on this PC from the phone: a command allowed once from the phone runs through the daemon's check, and one refused doesn't run", async () => {
  const w = await phoneApprovalWorld({ pc: { box: () => PC_BOX } });
  try {
    const code = (await w.askFor("clean up"))!;
    assert.notEqual(code, null);
    assert.equal(w.last(), codedNotice("run", "rm -rf build", code, " (on Test PC)"));
    assert.equal(shownIn(w.last()), pcPhoneText(w.daemon!.asks[0]), "the daemon's own text");
    assert.equal(await w.answer(`yes ${code}`), ALLOWED_ONCE);
    await until(() => w.shellRuns.count === 1, 5_000, "the command to run");
    assert.equal(w.ask()?.status, "allowed");
    assert.deepEqual(w.ask()?.answeredFrom, { via: CHANNEL, number: SENDER, label: w.owners.list()[0].label });
    await until(() => !w.harness.isRunning("a1"));
    const second = (await w.askFor("clean up"))!;
    assert.equal(await w.answer(`no ${second}`), REFUSED);
    await until(() => !w.harness.isRunning("a1"));
    assert.equal(w.shellRuns.count, 1, "the refused one didn't run");
  } finally {
    await w.done();
  }
});

test("approvals on this PC from the phone: a command whose telling of it fails still waits, and its code still answers it through the daemon", async () => {
  const w = await phoneApprovalWorld({ emitThrows: true, pc: { box: () => PC_BOX } });
  try {
    const code = (await w.askFor("clean up"))!;
    assert.notEqual(code, null);
    assert.equal(w.ask()?.status, "pending");
    assert.equal(await w.answer(`yes ${code}`), ALLOWED_ONCE);
    await until(() => w.shellRuns.count === 1, 5_000, "the command to run");
    assert.equal(w.ask()?.status, "allowed");
  } finally {
    await w.done();
  }
});

test("approvals on this PC from the phone: a file write in the agent's workspace, allowed once and refused; one outside it gets no code", async () => {
  const w = await phoneApprovalWorld({ pc: { box: () => PC_BOX } });
  try {
    const code = (await w.askFor("write the readme"))!;
    assert.notEqual(code, null);
    assert.equal(shownIn(w.last()), pcPhoneText(w.daemon!.asks[0]));
    assert.match(w.last()!, /needs your OK to write \(on Test PC\):/);
    assert.equal(await w.answer(`yes ${code}`), ALLOWED_ONCE);
    await until(() => w.shellRuns.count === 1, 5_000, "the write to run");
    await until(() => !w.harness.isRunning("a1"));
    const second = (await w.askFor("write the readme"))!;
    assert.equal(await w.answer(`no ${second}`), REFUSED);
    await until(() => !w.harness.isRunning("a1"));
    assert.equal(w.shellRuns.count, 1);
    // Outside the workspace: the daemon doesn't offer it to phones, so the box sends no code.
    assert.equal(await w.askFor("write elsewhere"), null);
    assert.match(w.last()!, /^⏸ Wisp needs your OK on your PC to write: /);
    const request = { agentId: "a1", sessionId: MAIN_SESSION, requestId: w.ask()!.requestId };
    assert.equal(routerApprovals(w.harness).answerPermission({ ...request, allow: true, phone: { via: CHANNEL, number: SENDER, label: "+1" } }), "refused");
    assert.equal(w.shellRuns.count, 1);
  } finally {
    await w.done();
  }
});

test("approvals on this PC from the phone: a remote box's \"phone approved\" claim is refused by main, and the call doesn't run", async () => {
  // A box that says it is on this PC (onThisPc) and offers a code, while main knows the daemon serves a remote box.
  const w = await phoneApprovalWorld({ pc: { box: () => null } });
  try {
    const code = (await w.askFor("clean up"))!;
    assert.equal(await w.answer(`yes ${code}`), ALLOWED_ONCE);
    await until(() => !w.harness.isRunning("a1"), 5_000, "the turn to end");
    assert.equal(w.shellRuns.count, 0, "main refused: nothing ran");
    const tool = w.store.entries("a1").findLast((e) => e.kind === "tool-call");
    assert.match(JSON.stringify(tool), /That approval wasn't given in the app on this computer\./);
  } finally {
    await w.done();
  }
});

test("approvals on this PC from the phone: a box server (not on this PC) offers no code for them", async () => {
  const w = await phoneApprovalWorld({ pc: { box: () => PC_BOX, onThisPc: false } });
  try {
    assert.equal(await w.askFor("clean up"), null);
    assert.match(w.last()!, /^⏸ Wisp needs your OK on your PC to run: rm -rf build/);
    assert.equal(routerApprovals(w.harness).phoneAction({ agentId: "a1", sessionId: MAIN_SESSION, requestId: w.ask()!.requestId }), null);
  } finally {
    await w.done();
  }
});

for (const risk of ["dangerous", "unknown"] as const) {
  test(`approvals on this PC from the phone: a ${risk} command is never offered a code, and answerPermission refuses it`, async () => {
    const w = await phoneApprovalWorld({ pc: { box: () => PC_BOX, risk } });
    try {
      assert.equal(await w.askFor("clean up"), null);
      const request = { agentId: "a1", sessionId: MAIN_SESSION, requestId: w.ask()!.requestId };
      assert.equal(routerApprovals(w.harness).phoneAction(request), null);
      assert.equal(routerApprovals(w.harness).answerPermission({ ...request, allow: true, phone: { via: CHANNEL, number: SENDER, label: "+1" } }), "refused");
      w.untouched(risk);
    } finally {
      await w.done();
    }
  });
}

test("approvals on this PC from the phone: with the second switch off a request on the PC gets no code, while an MCP tool's still does", async () => {
  const w = await phoneApprovalWorld({ pc: { box: () => PC_BOX, pcAllowed: false } });
  try {
    assert.equal(await w.askFor("clean up"), null);
    assert.match(w.last()!, /^⏸ Wisp needs your OK on your PC to run: rm -rf build/);
    assert.equal(await w.answer("yes 0000"), NOT_WAITING);
    w.harness.resolvePermission("a1", w.card()!.id, w.ask()!.requestId, "deny");
    await until(() => !w.harness.isRunning("a1"));
    assert.notEqual(await w.askForNote(), null, "the MCP tool still gets a code");
  } finally {
    await w.done();
  }
});

test("approvals on this PC from the phone: turning the second switch off kills its codes, which stay dead when it goes back on", async () => {
  const w = await phoneApprovalWorld({ pc: { box: () => PC_BOX } });
  try {
    const code = (await w.askFor("clean up"))!;
    w.owners.setPcApprovals(SENDER, false);
    w.router.approvalsChanged();
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING);
    w.untouched("the second switch off");
    w.owners.setPcApprovals(SENDER, true);
    assert.equal(await w.answer(`yes ${code}`), NOT_WAITING, "a dead code stays dead");
    w.untouched("the switch back on");
  } finally {
    await w.done();
  }
});

test("approvals on this PC from the phone: a code from before the box process changed (restarted, or the box moved) runs nothing", async () => {
  let box: number | null = PC_BOX;
  const w = await phoneApprovalWorld({ pc: { box: () => box } });
  try {
    const code = (await w.askFor("clean up"))!;
    box = PC_BOX + 1;
    assert.equal(await w.answer(`yes ${code}`), ALLOWED_ONCE);
    await until(() => !w.harness.isRunning("a1"), 5_000, "the turn to end");
    assert.equal(w.shellRuns.count, 0, "main refused it");
  } finally {
    await w.done();
  }
});
