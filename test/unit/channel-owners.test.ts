import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { IGNORED_SAVE_MS, Owners, PAIRING_TTL_MS } from "../../src/box/channels/owners";
import { readSealed, SealedNoKeyError, SealedUnreadableError, writeSealed } from "../../src/box/channels/sealed";

const PHONE = "15550001@s.whatsapp.net";
const PHONE_2 = "15550002@s.whatsapp.net";
const LINKED = "123456789012345@lid";
const SEAL_HEADER = Buffer.from([0x53, 0x45, 0x41, 0x4c, 0x01]);

let dir: string;
let file: string;
let now: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wisp-channel-owners-"));
  file = join(dir, "channels", "owners.json");
  now = 1_000_000;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const clock = () => now;
const fixed = (value: number) => () => value;

// ---- sealed files ----

test("sealed: round trip with a key, and the file is not readable JSON", () => {
  const key = randomBytes(32);
  writeSealed(file, key, { a: 1 });
  assert.deepEqual(readSealed(file, key), { a: 1 });
  const bytes = readFileSync(file);
  assert.deepEqual(bytes.subarray(0, 5), SEAL_HEADER);
  assert.throws(() => JSON.parse(readFileSync(file, "utf8")));
  assert.throws(() => readSealed(file, randomBytes(32)), SealedUnreadableError); // the wrong key
});
test("sealed: plain without a key; missing file is null", () => {
  writeSealed(file, null, { a: 1 });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 });
  assert.deepEqual(readSealed(file, null), { a: 1 });
  assert.equal(readSealed(join(dir, "nope.json"), null), null);
  assert.equal(readSealed(join(dir, "nope.json"), randomBytes(32)), null);
});
test("sealed: each write uses a fresh nonce", () => {
  const key = randomBytes(32);
  writeSealed(file, key, { a: 1 });
  const first = readFileSync(file);
  writeSealed(file, key, { a: 1 });
  assert.notDeepEqual(readFileSync(file), first);
  assert.deepEqual(readSealed(file, key), { a: 1 });
});
test("sealed: a sealed file without a key is neither read nor overwritten", () => {
  const key = randomBytes(32);
  writeSealed(file, key, { secret: "s" });
  const before = readFileSync(file);
  assert.throws(() => readSealed(file, null), SealedNoKeyError);
  assert.throws(() => writeSealed(file, null, { secret: "exposed" }), SealedNoKeyError);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readSealed(file, key), { secret: "s" });
});
test("sealed: a plain file read with a key is read as plain, and the next write seals it", () => {
  const key = randomBytes(32);
  writeSealed(file, null, { a: 1 });
  assert.deepEqual(readSealed(file, key), { a: 1 });
  writeSealed(file, key, { a: 2 });
  assert.deepEqual(readFileSync(file).subarray(0, 5), SEAL_HEADER);
  assert.deepEqual(readSealed(file, key), { a: 2 });
  assert.throws(() => readSealed(file, null), SealedNoKeyError);
});
test("sealed: a damaged file can't be read (it is not taken for no file) and may be overwritten", () => {
  const key = randomBytes(32);
  writeSealed(file, null, {});
  writeFileSync(file, "not json {");
  assert.throws(() => readSealed(file, null), SealedUnreadableError);
  assert.throws(() => readSealed(file, key), SealedUnreadableError);
  writeSealed(file, null, { a: 1 });
  assert.deepEqual(readSealed(file, null), { a: 1 });

  // A sealed file cut short, and one whose ciphertext was altered.
  writeSealed(file, key, { a: 1 });
  const sealed = readFileSync(file);
  writeFileSync(file, sealed.subarray(0, 20));
  assert.throws(() => readSealed(file, key), SealedUnreadableError);
  const altered = Buffer.from(sealed);
  altered[altered.length - 1] ^= 0xff;
  writeFileSync(file, altered);
  assert.throws(() => readSealed(file, key), SealedUnreadableError);
  writeSealed(file, key, { a: 3 });
  assert.deepEqual(readSealed(file, key), { a: 3 });
});
test("sealed: a key that is not 32 bytes throws", () => {
  assert.throws(() => writeSealed(file, randomBytes(16), { a: 1 }), /32 bytes/);
  writeSealed(file, null, { a: 1 });
  assert.throws(() => readSealed(file, randomBytes(31)), /32 bytes/);
});
test("sealed: the folder is created and no temporary file is left behind", () => {
  const nested = join(dir, "a", "b", "state.json");
  writeSealed(nested, randomBytes(32), [1, 2]);
  assert.deepEqual(readdirSync(join(dir, "a", "b")), ["state.json"]);
});

// ---- owners and pairing ----

test("the code pairs the sender once", () => {
  const owners = new Owners(file, null, clock, fixed(0.123456));
  const { code, expiresAt } = owners.startPairing();
  assert.equal(code, "123456");
  assert.equal(expiresAt, now + PAIRING_TTL_MS);
  assert.equal(PAIRING_TTL_MS, 600_000);
  assert.deepEqual(owners.pairing(), { code: "123456", expiresAt });
  assert.equal(owners.tryPair(PHONE, "000000"), false);
  assert.equal(owners.tryPair(PHONE, " 123 456 "), true); // spaces are fine
  assert.equal(owners.isOwner(PHONE), true);
  assert.deepEqual(owners.list(), [{ chat: PHONE, number: "15550001", pairedAt: now, label: "+15550001", approvals: false, pcApprovals: false }]);
  assert.equal(owners.pairing(), null);
  assert.equal(owners.tryPair(PHONE_2, "123456"), false); // used up
  assert.equal(owners.isOwner(PHONE_2), false);
});
test("a linked id pairs, is labelled by its last four digits, and is matched by the whole chat id", () => {
  const owners = new Owners(file, null, clock, fixed(0.654321));
  owners.startPairing();
  assert.equal(owners.tryPair(LINKED, "654-321"), true);
  assert.deepEqual(owners.list(), [{ chat: LINKED, number: "123456789012345", pairedAt: now, label: "Phone …2345", approvals: false, pcApprovals: false }]);
  assert.equal(owners.isOwner(LINKED), true);
  assert.equal(owners.isOwner("123456789012345@s.whatsapp.net"), false);
  assert.equal(owners.isOwner("123456789012345"), false);
});
test("a chat id with a device part keeps only the digits before it as the number", () => {
  const owners = new Owners(file, null, clock, fixed(0.111111));
  owners.startPairing();
  assert.equal(owners.tryPair("15550003:12@s.whatsapp.net", "111111"), true);
  assert.equal(owners.list()[0].number, "15550003");
  assert.equal(owners.list()[0].label, "+15550003");
});
test("an expired code pairs nobody", () => {
  const owners = new Owners(file, null, clock, fixed(0.5));
  const { code } = owners.startPairing();
  now += 600_001;
  assert.equal(owners.tryPair(PHONE, code), false);
  assert.equal(owners.pairing(), null);
  assert.equal(owners.isOwner(PHONE), false);
  assert.deepEqual(owners.list(), []);
});
test("a new code replaces the earlier one", () => {
  let next = 0.111111;
  const owners = new Owners(file, null, clock, () => next);
  owners.startPairing();
  next = 0.222222;
  assert.equal(owners.startPairing().code, "222222");
  assert.equal(owners.tryPair(PHONE, "111111"), false);
  assert.equal(owners.tryPair(PHONE, "222222"), true);
});
test("a low random number is zero-padded", () => {
  const owners = new Owners(file, null, clock, fixed(0.000042));
  assert.equal(owners.startPairing().code, "000042");
  assert.equal(new Owners(file, null, clock, fixed(0)).startPairing().code, "000000");
});
test("a random number at the top of its range never gives seven digits", () => {
  for (const value of [0.999999, 0.9999995, 0.9999999999, 1 - Number.EPSILON]) {
    assert.equal(new Owners(file, null, clock, fixed(value)).startPairing().code, "999999");
  }
});
test("the default code is six digits", () => {
  const owners = new Owners(file, null, clock);
  for (let i = 0; i < 50; i++) assert.match(owners.startPairing().code, /^\d{6}$/);
});
test("an owner's chat is never added twice and does not use up the code", () => {
  const owners = new Owners(file, null, clock, fixed(0.123456));
  owners.startPairing();
  assert.equal(owners.tryPair(PHONE, "123456"), true);
  const { code } = owners.startPairing();
  for (let i = 0; i < 6; i++) assert.equal(owners.tryPair(PHONE, "999999"), false); // an owner's wrong codes do not count
  assert.equal(owners.tryPair(PHONE, code), false);
  assert.equal(owners.list().length, 1);
  assert.equal(owners.pairingCancelled(), false);
  assert.deepEqual(owners.pairing()?.code, code);
  assert.equal(owners.tryPair(PHONE_2, code), true);
  assert.equal(owners.list().length, 2);
});
test("five wrong codes cancel the pairing", () => {
  const owners = new Owners(file, null, clock, fixed(0.123456));
  owners.startPairing();
  for (let i = 0; i < 4; i++) assert.equal(owners.tryPair(PHONE_2, `00000${i}`), false);
  assert.equal(owners.pairingCancelled(), false);
  assert.notEqual(owners.pairing(), null);
  assert.equal(owners.tryPair(LINKED, "000009"), false); // the fifth, from any chat that is not an owner
  assert.equal(owners.pairing(), null);
  assert.equal(owners.pairingCancelled(), true);
  assert.equal(owners.tryPair(PHONE, "123456"), false);
  assert.equal(owners.isOwner(PHONE), false);
  owners.startPairing();
  assert.equal(owners.pairingCancelled(), false);
  assert.equal(owners.tryPair(PHONE, "123456"), true);
});
test("four wrong codes, then the right one pairs", () => {
  const owners = new Owners(file, null, clock, fixed(0.123456));
  owners.startPairing();
  for (let i = 0; i < 4; i++) assert.equal(owners.tryPair(PHONE_2, "654321"), false);
  assert.equal(owners.tryPair(PHONE, "123456"), true);
  assert.equal(owners.pairingCancelled(), false);
});
test("text without exactly six digits is not an attempt", () => {
  const owners = new Owners(file, null, clock, fixed(0.123456));
  owners.startPairing();
  for (let i = 0; i < 4; i++) owners.tryPair(PHONE_2, "654321");
  for (const text of ["hello", "", "12345", "1234567", "123 456 7", "call me at 555-0100 ext 12", "١٢٣٤٥٦"]) {
    assert.equal(owners.tryPair(PHONE_2, text), false);
  }
  assert.equal(owners.pairingCancelled(), false);
  assert.equal(owners.tryPair(PHONE, "1234567"), false); // the code plus a digit does not pair
  assert.equal(owners.tryPair(PHONE, "code: 123456"), true);
});
test("the wrong-code count does not carry over to a new pairing", () => {
  const owners = new Owners(file, null, clock, fixed(0.123456));
  owners.startPairing();
  for (let i = 0; i < 4; i++) owners.tryPair(PHONE_2, "654321");
  owners.startPairing();
  for (let i = 0; i < 4; i++) owners.tryPair(PHONE_2, "654321");
  assert.equal(owners.pairingCancelled(), false);
  assert.equal(owners.tryPair(PHONE, "123456"), true);
});
test("wrong codes after expiry do not cancel anything", () => {
  const owners = new Owners(file, null, clock, fixed(0.123456));
  owners.startPairing();
  now += PAIRING_TTL_MS;
  assert.equal(owners.pairing(), null);
  for (let i = 0; i < 6; i++) assert.equal(owners.tryPair(PHONE_2, "654321"), false);
  assert.equal(owners.pairingCancelled(), false);
});
test("with no pairing started, a code pairs nobody", () => {
  const owners = new Owners(file, null, clock, fixed(0));
  assert.equal(owners.pairing(), null);
  assert.equal(owners.tryPair(PHONE, "000000"), false);
  assert.equal(owners.pairingCancelled(), false);
});

test("chat state has defaults and takes patches", () => {
  const owners = new Owners(file, null, clock);
  assert.deepEqual(owners.chat(PHONE), { agentId: null, quietUntil: 0, lastInboundAt: 0 });
  owners.setChat(PHONE, { agentId: "a1" });
  owners.setChat(PHONE, { quietUntil: 5, agentId: undefined });
  assert.deepEqual(owners.chat(PHONE), { agentId: "a1", quietUntil: 5, lastInboundAt: 0 });
  const copy = owners.chat(PHONE);
  copy.agentId = "changed";
  assert.equal(owners.chat(PHONE).agentId, "a1");
});
test("owners, chat state and the ignored count survive a restart; the code does not", () => {
  const owners = new Owners(file, null, clock, fixed(0.123456));
  owners.startPairing();
  assert.equal(owners.tryPair(PHONE, "123456"), true);
  owners.setChat("c1", { agentId: "a1" });
  owners.countIgnored();
  owners.countIgnored();
  assert.equal(owners.ignored(), 2);
  owners.startPairing();
  owners.flush();

  const again = new Owners(file, null, clock);
  assert.equal(again.isOwner(PHONE), true);
  assert.deepEqual(again.list(), owners.list());
  assert.equal(again.chat("c1").agentId, "a1");
  assert.equal(again.ignored(), 2);
  assert.equal(again.pairing(), null);
});
test("with a key, the owners file is sealed and reads back", () => {
  const key = randomBytes(32);
  const owners = new Owners(file, key, clock, fixed(0.123456));
  owners.startPairing();
  owners.tryPair(LINKED, "123456");
  assert.deepEqual(readFileSync(file).subarray(0, 5), SEAL_HEADER);
  assert.doesNotMatch(readFileSync(file, "latin1"), /123456789012345/);
  assert.equal(new Owners(file, key, clock).isOwner(LINKED), true);
});
test("a sealed owners file without a key throws instead of starting empty", () => {
  const key = randomBytes(32);
  const owners = new Owners(file, key, clock, fixed(0.123456));
  owners.startPairing();
  owners.tryPair(PHONE, "123456");
  const before = readFileSync(file);
  assert.throws(() => new Owners(file, null, clock), SealedNoKeyError);
  assert.deepEqual(readFileSync(file), before);
});
test("a missing owners file starts empty; one that can't be read throws and is left as it is", () => {
  assert.equal(existsSync(file), false);
  assert.deepEqual(new Owners(file, null, clock).list(), []);
  mkdirSync(join(dir, "channels"), { recursive: true });
  const good = { chat: PHONE, number: "15550001", pairedAt: 5, label: "+15550001" };
  const bad: Array<[string, () => void]> = [
    ["not JSON", () => writeFileSync(file, "{ not json")],
    ["an array", () => writeFileSync(file, "[1, 2, 3]")],
    ["an empty object", () => writeFileSync(file, "{}")],
    ["an owner of the wrong shape", () => writeFileSync(file, JSON.stringify({ owners: [good, { chat: 7 }], chats: {}, ignored: 0 }))],
    ["a chat state of the wrong shape", () => writeFileSync(file, JSON.stringify({ owners: [good], chats: { bad: { agentId: 3 } }, ignored: 0 }))],
    ["an ignored count that is not one", () => writeFileSync(file, JSON.stringify({ owners: [good], chats: {}, ignored: "many" }))],
    ["sealed with another key", () => writeSealed(file, randomBytes(32), { owners: [good], chats: {}, ignored: 0 })],
  ];
  for (const [what, write] of bad) {
    write();
    const before = readFileSync(file);
    assert.throws(() => new Owners(file, randomBytes(32), clock), SealedUnreadableError, what);
    assert.deepEqual(readFileSync(file), before, what);
  }
});
test("an owner listed twice on disk is kept once", () => {
  const good = { chat: PHONE, number: "15550001", pairedAt: 5, label: "+15550001" };
  writeSealed(file, null, { owners: [good, { ...good, label: "again" }], chats: { [PHONE]: { agentId: "a1", quietUntil: 1, lastInboundAt: 2 } }, ignored: 4 });
  const owners = new Owners(file, null, clock);
  assert.deepEqual(owners.list(), [{ ...good, approvals: false, pcApprovals: false }]);
  assert.deepEqual(owners.chat(PHONE), { agentId: "a1", quietUntil: 1, lastInboundAt: 2 });
  assert.equal(owners.ignored(), 4);
});
test("the ignored count is kept in memory and written at most once per IGNORED_SAVE_MS, with another change, or on flush", () => {
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const setTimer = (fn: () => void, ms: number) => {
    const timer = { fn, ms, cancelled: false };
    timers.push(timer);
    return () => (timer.cancelled = true);
  };
  const owners = new Owners(file, null, clock, fixed(0.123456), setTimer);
  assert.equal(owners.tryPair(PHONE, owners.startPairing().code), true);
  const written = () => readSealed<{ ignored: number }>(file, null)?.ignored;
  for (let i = 0; i < 100; i++) owners.countIgnored();
  assert.equal(owners.ignored(), 100);
  assert.equal(written(), 0, "not written yet");
  assert.equal(timers.length, 1, "one save scheduled for the whole burst");
  assert.equal(timers[0].ms, IGNORED_SAVE_MS);
  timers[0].fn();
  assert.equal(written(), 100);
  owners.countIgnored();
  owners.setChat(PHONE, { quietUntil: 9 });
  assert.equal(written(), 101, "another change writes the count with it");
  assert.equal(timers[1].cancelled, true, "and the scheduled save is dropped");
  owners.countIgnored();
  owners.flush();
  assert.equal(written(), 102);
  assert.equal(new Owners(file, null, clock).ignored(), 102);
});
test("remove", () => {
  let next = 0.111111;
  const owners = new Owners(file, null, clock, () => next);
  owners.startPairing();
  owners.tryPair(PHONE, "111111");
  next = 0.222222;
  owners.startPairing();
  owners.tryPair("15550001:3@s.whatsapp.net", "222222");
  next = 0.333333;
  owners.startPairing();
  owners.tryPair(LINKED, "333333");
  owners.setChat(PHONE, { agentId: "a1" });
  owners.setChat(LINKED, { agentId: "a2" });

  owners.remove("15550001");
  assert.equal(owners.isOwner(PHONE), false);
  assert.equal(owners.isOwner("15550001:3@s.whatsapp.net"), false);
  assert.deepEqual(owners.list().map((owner) => owner.chat), [LINKED]);
  assert.equal(owners.chat(PHONE).agentId, null);
  assert.equal(owners.chat(LINKED).agentId, "a2");

  owners.remove("123456789012345");
  assert.deepEqual(owners.list(), []);
  const again = new Owners(file, null, clock);
  assert.deepEqual(again.list(), []);
  assert.equal(again.chat(LINKED).agentId, null);
});

// ---- approvals from the phone ----

test("approvals from the phone are off for a new owner and for one saved before the setting existed, and the setting survives a restart", () => {
  // Saved by an older version: no `approvals` field.
  writeSealed(file, null, { owners: [{ chat: PHONE, number: "15550001", pairedAt: 5, label: "+15550001" }], chats: {}, ignored: 0 });
  const owners = new Owners(file, null, clock, fixed(0.123456));
  assert.equal(owners.list()[0].approvals, false);
  assert.equal(owners.approvesFromPhone(PHONE), false);
  owners.startPairing();
  assert.equal(owners.tryPair(PHONE_2, "123456"), true);
  assert.equal(owners.list()[1].approvals, false, "a new owner starts with it off");

  assert.equal(owners.setApprovals("15550002", true), true);
  assert.equal(owners.approvesFromPhone(PHONE_2), true);
  assert.equal(owners.approvesFromPhone(PHONE), false, "only that number's");
  assert.equal(owners.setApprovals("15559999", true), false, "no owner has that number");
  const again = new Owners(file, null, clock);
  assert.deepEqual(
    again.list().map((owner) => [owner.number, owner.approvals]),
    [
      ["15550001", false],
      ["15550002", true],
    ],
  );
  assert.equal(again.setApprovals("15550002", false), true);
  assert.equal(new Owners(file, null, clock).approvesFromPhone(PHONE_2), false);
});

test("approvals of commands and file edits on this PC are off for a new owner and an older file, need the first switch, survive a restart, and go off with the first switch", () => {
  writeSealed(file, null, { owners: [{ chat: PHONE, number: "15550001", pairedAt: 5, label: "+15550001", approvals: true }], chats: {}, ignored: 0 });
  const owners = new Owners(file, null, clock, fixed(0.123456));
  assert.equal(owners.list()[0].pcApprovals, false, "saved before the setting existed");
  assert.equal(owners.approvesPcFromPhone(PHONE), false);
  owners.startPairing();
  assert.equal(owners.tryPair(PHONE_2, "123456"), true);
  assert.equal(owners.list()[1].pcApprovals, false, "a new owner starts with it off");

  assert.equal(owners.setPcApprovals("15550002", true), true);
  assert.equal(owners.approvesPcFromPhone(PHONE_2), false, "not without the first switch");
  assert.equal(owners.setApprovals("15550002", true), true);
  assert.equal(owners.approvesPcFromPhone(PHONE_2), true);
  assert.equal(owners.setPcApprovals("15559999", true), false, "no owner has that number");
  assert.equal(new Owners(file, null, clock).approvesPcFromPhone(PHONE_2), true, "after a restart");

  assert.equal(owners.setApprovals("15550002", false), true);
  assert.equal(owners.list()[1].pcApprovals, false, "the first switch off turns the second off");
  assert.equal(owners.setApprovals("15550002", true), true);
  assert.equal(owners.approvesPcFromPhone(PHONE_2), false, "and turning the first back on leaves it off");
  assert.equal(owners.approvesPcFromPhone(PHONE), false);
});

test("an owners file whose approvals field isn't true or false can't be read", () => {
  writeSealed(file, null, { owners: [{ chat: PHONE, number: "15550001", pairedAt: 5, label: "+15550001", approvals: "yes" }], chats: {}, ignored: 0 });
  assert.throws(() => new Owners(file, null, clock), SealedUnreadableError);
});
