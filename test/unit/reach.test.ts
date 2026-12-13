// Settings → Reach and the automation editor's "Send the result to", in plain functions
// (components/reach.ts): the status line and which controls each state of the phone channel shows,
// the pairing code and its countdown, and what a spec carries for where a result goes. The renderer's
// store of the channel's state against a fake gateway, and the list of phone commands the page and
// the router's /help share.
import { deferred, fake } from "./fake-desktop";
import assert from "node:assert/strict";
import { test } from "node:test";
import { HELP } from "../../src/box/channels/router";
import { type ChannelsState, PHONE_COMMANDS } from "../../src/shared/channels";
import { DETAILS } from "../../src/box/channels/whatsapp-linked/adapter";
import { NO_KEY } from "../../src/box/channels/service";
import type { ChannelStatus } from "../../src/shared/channels";
import {
  APPROVALS_LABEL,
  APPROVALS_SENTENCE,
  PC_APPROVALS_LABEL,
  PC_APPROVALS_SENTENCE,
  pcApprovalsSwitch,
  codeShown,
  countdownText,
  DELIVERIES,
  permissionStatusText,
  deliverField,
  deliveryOffered,
  deliveryShown,
  groupCode,
  ignoredLine,
  LINK_FOR_PHONES,
  pairingSentence,
  phoneSection,
  qrToDraw,
  reachControls,
  secondsLeft,
  statusLine,
  UNLINK_OFFLINE,
  UNLINK_QUESTION,
  unlinkQuestion,
} from "../../src/renderer/components/reach";
import { channels, hasPairedPhone, refreshChannels, startChannels } from "../../src/renderer/store/channels";

const state = (patch: Partial<ChannelsState> = {}): ChannelsState => ({ whatsapp: { state: "off", mode: "dedicated" }, onThisPc: true, owners: [], pairing: null, ignored: 0, pairingCancelled: false, ...patch });

test("the status line says what the link is doing, the error's own words in the error colour", () => {
  assert.deepEqual(statusLine({ state: "off" }), { text: "Not linked.", error: false });
  assert.deepEqual(statusLine({ state: "pairing", qr: "q" }), { text: "Scan this code with WhatsApp on your phone: Settings → Linked devices → Link a device.", error: false });
  assert.deepEqual(statusLine({ state: "connected", number: "15550001" }), { text: "Linked to +15550001.", error: false });
  assert.deepEqual(statusLine({ state: "connected" }), { text: "Linked.", error: false }, "no number yet");
  assert.deepEqual(statusLine({ state: "error", detail: "The saved phone pairing can't be opened on this PC." }), { text: "The saved phone pairing can't be opened on this PC.", error: true });
});

test("each state shows its own buttons: Link while off or broken (and Reset when broken), Cancel while pairing, Unlink once linked", () => {
  const shown = (status: ChannelStatus) =>
    Object.entries(reachControls(status))
      .filter(([, on]) => on)
      .map(([name]) => name)
      .sort();
  assert.deepEqual(shown({ state: "off" }), ["link", "modeChoice", "notice"]);
  assert.deepEqual(shown({ state: "error" }), ["link", "modeChoice", "notice", "reset"], "an error with no reason, as before");
  assert.deepEqual(shown({ state: "pairing" }), ["cancel", "notice"], "the notice stays until it is linked; the number can't change mid-link");
  assert.deepEqual(shown({ state: "connected" }), ["addPhone", "unlink"], "Add my phone only once linked");
});

/** Every state and reason the adapter and the service give, with what the page must show for it. */
const CASES: Array<{ status: ChannelStatus; line: { text: string; error: boolean }; controls: string[] }> = [
  { status: { state: "off", detail: DETAILS.connecting, reason: "connecting" }, line: { text: "Connecting to WhatsApp…", error: false }, controls: ["notice", "unlink"] },
  { status: { state: "error", detail: DETAILS.lost, reason: "reconnecting" }, line: { text: DETAILS.lost, error: false }, controls: ["notice", "unlink"] },
  { status: { state: "error", detail: DETAILS.workerStopped, reason: "reconnecting" }, line: { text: DETAILS.workerStopped, error: false }, controls: ["notice", "unlink"] },
  { status: { state: "off", detail: DETAILS.loggedOut, reason: "logged-out" }, line: { text: DETAILS.loggedOut, error: false }, controls: ["link", "modeChoice", "notice"] },
  { status: { state: "off", detail: DETAILS.notScanned, reason: "qr-timeout" }, line: { text: DETAILS.notScanned, error: false }, controls: ["link", "modeChoice", "notice"] },
  { status: { state: "off" }, line: { text: "Not linked.", error: false }, controls: ["link", "modeChoice", "notice"] },
  { status: { state: "error", detail: NO_KEY, reason: "unreadable" }, line: { text: NO_KEY, error: true }, controls: ["notice", "reset", "resetMain"] },
  { status: { state: "error", detail: DETAILS.noKey, reason: "unreadable" }, line: { text: DETAILS.noKey, error: true }, controls: ["notice", "reset", "resetMain"] },
  { status: { state: "error", detail: DETAILS.replaced, reason: "replaced" }, line: { text: DETAILS.replaced, error: true }, controls: ["link", "modeChoice", "notice", "reset"] },
  { status: { state: "error", detail: DETAILS.refused, reason: "refused" }, line: { text: DETAILS.refused, error: true }, controls: ["link", "modeChoice", "notice", "reset"] },
  { status: { state: "error", detail: DETAILS.outdated, reason: "outdated" }, line: { text: DETAILS.outdated, error: true }, controls: ["link", "modeChoice", "notice", "reset"] },
  { status: { state: "error", detail: "Something else." }, line: { text: "Something else.", error: true }, controls: ["link", "modeChoice", "notice", "reset"] },
];

for (const { status, line, controls } of CASES) {
  test(`the page for ${status.state}${status.reason != null ? ` (${status.reason})` : ""}: its line, its colour and its controls`, () => {
    assert.deepEqual(statusLine(status), line);
    const shown = Object.entries(reachControls(status))
      .filter(([, on]) => on)
      .map(([name]) => name)
      .sort();
    assert.deepEqual(shown, controls);
  });
}

test("Unlink, offered while a saved link connects or reconnects, says where to remove the device, since it can't log out then", () => {
  assert.equal(unlinkQuestion({ state: "connected", number: "1" }), UNLINK_QUESTION);
  assert.equal(unlinkQuestion({ state: "off", detail: DETAILS.connecting, reason: "connecting" }), `${UNLINK_QUESTION} ${UNLINK_OFFLINE}`);
  assert.equal(unlinkQuestion({ state: "error", detail: DETAILS.lost, reason: "reconnecting" }), `${UNLINK_QUESTION} ${UNLINK_OFFLINE}`);
  assert.equal(UNLINK_OFFLINE, "If WhatsApp still lists this device under Linked devices, remove it there.");
});

test("paired phones are listed, each removable, whether or not WhatsApp is linked; Add my phone only while linked", () => {
  const owner = { chat: "15550002@s.whatsapp.net", number: "15550002", pairedAt: 1, label: "Pixel", approvals: false, pcApprovals: false };
  const linked = { state: "connected" as const, number: "15550001", mode: "dedicated" as const };
  assert.deepEqual(phoneSection(state({ whatsapp: linked })), { shown: true, add: true, list: false, linkHint: false, ignored: null });
  assert.deepEqual(phoneSection(state({ whatsapp: linked, owners: [owner], ignored: 4 })), { shown: true, add: true, list: true, linkHint: false, ignored: "Messages ignored: 4" });
  for (const whatsapp of [
    { state: "off" as const, mode: "dedicated" as const },
    { state: "off" as const, detail: DETAILS.connecting, reason: "connecting" as const, mode: "dedicated" as const },
    { state: "error" as const, detail: DETAILS.lost, reason: "reconnecting" as const, mode: "dedicated" as const },
    { state: "pairing" as const, mode: "self" as const },
  ]) {
    assert.deepEqual(phoneSection(state({ whatsapp, owners: [owner], ignored: 4 })), { shown: true, add: false, list: true, linkHint: true, ignored: "Messages ignored: 4" }, whatsapp.state);
    assert.deepEqual(phoneSection(state({ whatsapp, ignored: 4 })), { shown: false, add: false, list: false, linkHint: false, ignored: null }, `${whatsapp.state}: no phones, no section`);
  }
  assert.equal(LINK_FOR_PHONES, "Link WhatsApp to reach your bots from these phones.");
});

test("a pairing code shows with its countdown, goes when it runs out, and one already past when it arrived shows without a countdown", () => {
  const now = 1_000_000;
  const pairing = { code: "123456", expiresAt: now + 65_000 };
  assert.deepEqual(codeShown(pairing, now, false), { code: "123456", countdown: "1:05 left" });
  assert.equal(codeShown({ ...pairing, expiresAt: now }, now, false), null, "ran out while shown");
  assert.deepEqual(codeShown({ ...pairing, expiresAt: now - 30_000 }, now, true), { code: "123456", countdown: null }, "past on arrival: shown until the box drops it");
  assert.equal(codeShown(null, now, true), null, "the box dropped it");
});

test("the QR is drawn only while pairing and once there is one", () => {
  assert.equal(qrToDraw({ state: "pairing", qr: "2@abc" }), "2@abc");
  assert.equal(qrToDraw({ state: "pairing" }), null, "the worker has no QR yet");
  assert.equal(qrToDraw({ state: "pairing", qr: "" }), null);
  assert.equal(qrToDraw({ state: "connected", qr: "2@abc" }), null, "a leftover QR after linking is not drawn");
  assert.equal(qrToDraw({ state: "off", qr: "2@abc" }), null);
});

test("the pairing code is grouped in threes, and its countdown never goes below zero and ends with the code", () => {
  assert.equal(groupCode("123456"), "123 456");
  assert.equal(groupCode("042017"), "042 017", "leading zeros kept");
  const now = 1_000_000;
  assert.equal(countdownText(now + 600_000, now), "10:00 left");
  assert.equal(countdownText(now + 65_000, now), "1:05 left");
  assert.equal(countdownText(now + 59_001, now), "1:00 left", "a part second counts as a second");
  assert.equal(countdownText(now + 1, now), "0:01 left");
  assert.equal(countdownText(now, now), null, "run out: no countdown, and the code goes");
  assert.equal(countdownText(now - 5_000, now), null, "a clock past the end shows nothing, never a negative time");
  assert.equal(secondsLeft(now - 5_000, now), 0);
  assert.equal(secondsLeft(now + 1_500, now), 2);
});

test("where the code is sent depends on the number the bots use; the ignored count shows only when there were some", () => {
  assert.equal(pairingSentence("dedicated"), "Send this code to your bot's WhatsApp number from your phone. It works for 10 minutes.");
  assert.equal(pairingSentence("self"), "Send this code in your chat with yourself. It works for 10 minutes.");
  assert.equal(ignoredLine(0), null);
  assert.equal(ignoredLine(3), "Messages ignored: 3");
});

test("the result goes to This app, or This app and my phone; the choice shows when a phone is paired or the stored value sends to one", () => {
  assert.deepEqual(DELIVERIES, [
    { id: "app", label: "This app" },
    { id: "both", label: "This app and my phone" },
  ]);
  assert.equal(deliveryOffered(true, undefined), true);
  assert.equal(deliveryOffered(false, undefined), false);
  assert.equal(deliveryOffered(false, "app"), false);
  assert.equal(deliveryOffered(false, "both"), true, "never hidden while it sends to a phone");
  assert.equal(deliveryOffered(false, "phone"), true);
  assert.equal(deliveryShown("phone", null), "both", "an earlier My phone shows as This app and my phone");
});

test("a spec carries deliver only when the choice is shown and the user picked one, so a stored value survives", () => {
  assert.deepEqual(deliverField(false, null), {}, "no phone paired: left out, never a default");
  assert.deepEqual(deliverField(false, "phone"), {}, "not shown: a pick from before the phone was removed is not sent");
  assert.deepEqual(deliverField(true, null), {}, "shown but untouched: left out");
  assert.deepEqual(deliverField(true, "both"), { deliver: "both" });
  assert.deepEqual(deliverField(true, "app"), { deliver: "app" });
  assert.equal(deliveryShown(undefined, null), "app", "nothing stored shows This app");
  assert.equal(deliveryShown("both", null), "both", "the stored value");
  assert.equal(deliveryShown("both", "app"), "app", "the user's pick");
});

test("the router's /help reply and Settings → Reach list the same commands", () => {
  const lines = HELP.split("\n");
  for (const line of PHONE_COMMANDS) assert.ok(lines.includes(line), `/help has ${line}`);
  assert.equal(lines.length, PHONE_COMMANDS.length);
});

test("the store reads the state when it starts and on every reconnect, takes each event whole, and drops a read an event overtook", async () => {
  fake.answer.channelsState = async () => state();
  startChannels();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(channels.get(), state());
  assert.equal(hasPairedPhone(channels.get()), false);

  const owner = { chat: "15550002@s.whatsapp.net", number: "15550002", pairedAt: 1, label: "Pixel", approvals: false, pcApprovals: false };
  fake.emit("channels", state({ whatsapp: { state: "connected", number: "15550001", mode: "dedicated" }, owners: [owner] }));
  assert.equal(channels.get()?.whatsapp.state, "connected");
  assert.equal(hasPairedPhone(channels.get()), true);

  // A read still on its way when an event comes is older than the event: it is dropped.
  const late = deferred<ChannelsState>();
  fake.answer.channelsState = () => late.promise;
  const reading = refreshChannels();
  fake.emit("channels", state({ whatsapp: { state: "pairing", qr: "2@new", mode: "self" } }));
  late.resolve(state());
  await reading;
  assert.equal(channels.get()?.whatsapp.qr, "2@new");

  // Reconnected: read again (events may have been missed).
  const before = fake.calls.filter((call) => call.method === "channelsState").length;
  fake.answer.channelsState = async () => state({ whatsapp: { state: "off", mode: "self" } });
  fake.emit("gateway-link", { state: "connected" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fake.calls.filter((call) => call.method === "channelsState").length, before + 1);
  assert.deepEqual(channels.get(), state({ whatsapp: { state: "off", mode: "self" } }));
  fake.emit("gateway-link", { state: "down" });
  assert.equal(fake.calls.filter((call) => call.method === "channelsState").length, before + 1, "not while down");

  // A read that fails leaves the state as it was.
  fake.answer.channelsState = async () => Promise.reject(new Error("offline"));
  await refreshChannels();
  assert.deepEqual(channels.get(), state({ whatsapp: { state: "off", mode: "self" } }));
});

test("a settled permission card says when a paired phone answered it, and which", () => {
  const phone = { via: "whatsapp-linked" as const, number: "15550001", label: "+15550001" };
  assert.equal(permissionStatusText({ status: "allowed" }), "Allowed once");
  assert.equal(permissionStatusText({ status: "allowed", answeredFrom: phone }), "Allowed once from your phone (+15550001)");
  assert.equal(permissionStatusText({ status: "denied", answeredFrom: phone }), "Denied from your phone (+15550001)");
  assert.equal(permissionStatusText({ status: "denied" }), "Denied");
  assert.equal(permissionStatusText({ status: "always" }), "Always allowed");
  assert.equal(permissionStatusText({ status: "pending" }), "");
});

test("the approvals switch's sentence says what it allows and what still needs the PC", () => {
  assert.equal(APPROVALS_LABEL, "Approve from this phone");
  assert.match(APPROVALS_SENTENCE, /allow once or refuse/);
  assert.match(APPROVALS_SENTENCE, /Vault fills, high-risk actions, MCP servers run as programs and anything on this PC still need the PC\.$/);
});

test("the second switch shows only while the box runs on this PC, works only with the first on, and its sentence says what it allows and the risk", () => {
  assert.deepEqual(pcApprovalsSwitch({ onThisPc: true }, { approvals: true }), { shown: true, enabled: true });
  assert.deepEqual(pcApprovalsSwitch({ onThisPc: true }, { approvals: false }), { shown: true, enabled: false });
  assert.deepEqual(pcApprovalsSwitch({ onThisPc: false }, { approvals: true }), { shown: false, enabled: false });
  assert.equal(PC_APPROVALS_LABEL, "Also approve commands and file edits on this PC");
  assert.match(PC_APPROVALS_SENTENCE, /commands/);
  assert.match(PC_APPROVALS_SENTENCE, /agent's own folder/);
  assert.match(PC_APPROVALS_SENTENCE, /high-risk/);
  assert.match(PC_APPROVALS_SENTENCE, /whoever has this phone/i);
});
