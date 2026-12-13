import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { IssuedApprovals, offeredToPhones } from "../../src/local-exec/approvals";
import { classifyBash } from "../../src/local-exec/bash-classify";
import { classifyPowerShell } from "../../src/local-exec/powershell-classify";
import { ToolApprovals } from "../../src/main/tool-approvals";
import type { PermissionAsk } from "../../src/shared/gateway-protocol";
import { pcPhoneApprovable, pcPhoneText } from "../../src/shared/phone-pc-approvals";

const COMMAND: PermissionAsk = { action: "run-command", target: "npm run build -- --watch=false", title: "Run a command", machineLabel: "Test PC", toolId: "shell", risk: "mutating", reasons: ["changes something on this computer"], standingGrant: null };
const EDIT: PermissionAsk = { action: "write-file", target: "C:\\agents\\a1\\notes.md", title: "Edit a file", machineLabel: "Test PC", toolId: "files.write", risk: "mutating", reasons: ["edits C:\\agents\\a1\\notes.md"], standingGrant: null };
const BOX = 3;

test("a phone may approve only a command (not dangerous, not unknown) or a file write, and nothing a subagent asks", () => {
  assert.equal(pcPhoneApprovable(COMMAND), true);
  assert.equal(pcPhoneApprovable({ ...COMMAND, risk: "read-only" }), true);
  assert.equal(pcPhoneApprovable(EDIT), true);
  for (const [why, ask] of [
    ["dangerous", { ...COMMAND, risk: "dangerous" }],
    ["unknown", { ...COMMAND, risk: "unknown" }],
    ["no risk", { ...COMMAND, risk: undefined }],
    ["a dangerous write", { ...EDIT, risk: "dangerous" }],
    ["a command under another permission", { ...COMMAND, toolId: "browser" }],
    ["a write under another permission", { ...EDIT, toolId: "vault" }],
    ["no permission id", { ...COMMAND, toolId: undefined }],
    ["a read", { ...EDIT, action: "read-file", toolId: "files.read" }],
    ["a listing", { ...EDIT, action: "list-directory", toolId: "files.read" }],
    ["an app", { ...COMMAND, action: "use-app", toolId: "screen" }],
    ["the vault", { ...COMMAND, action: "use-app", toolId: "vault" }],
    ["a subagent", { ...COMMAND, subagent: { id: "s1", parentAgentId: "a1", title: "Helper", type: "general" } }],
  ] as const) {
    assert.equal(pcPhoneApprovable(ask as PermissionAsk), false, why);
  }
});

test("what a phone is shown of a request on this PC is the daemon's own text on its card: the command or the file, whole", () => {
  assert.equal(pcPhoneText(COMMAND), "npm run build -- --watch=false");
  assert.equal(pcPhoneText(EDIT), "C:\\agents\\a1\\notes.md");
});

test("main grants a phone's answer once, only for what the daemon offered while the box was the one this app started here, shown as the daemon put it", () => {
  const approvals = new ToolApprovals();
  approvals.offer("r1", COMMAND, BOX);
  assert.equal(approvals.takePhone("r1", pcPhoneText(COMMAND), BOX), "allow-once");
  assert.equal(approvals.takePhone("r1", pcPhoneText(COMMAND), BOX), null, "once");
  assert.equal(approvals.take("r1"), null, "and not again through the app's path");
  approvals.offer("r2", EDIT, BOX);
  assert.equal(approvals.takePhone("r2", pcPhoneText(EDIT), BOX), "allow-once");
});

test("main refuses a phone's answer for a remote box, a box that changed, other text, an answer given in the app, or a request it never offered to phones", () => {
  const approvals = new ToolApprovals();
  // Offered while the box was remote: the daemon's box was no box of this PC's.
  approvals.offer("remote", COMMAND, null);
  assert.equal(approvals.takePhone("remote", pcPhoneText(COMMAND), BOX), null, "offered to a remote box");
  approvals.offer("now-remote", COMMAND, BOX);
  assert.equal(approvals.takePhone("now-remote", pcPhoneText(COMMAND), null), null, "the box is remote now");
  approvals.offer("restarted", COMMAND, BOX);
  assert.equal(approvals.takePhone("restarted", pcPhoneText(COMMAND), BOX + 1), null, "another box process since");
  approvals.offer("reworded", COMMAND, BOX);
  assert.equal(approvals.takePhone("reworded", "npm run build", BOX), null, "shown other than the daemon put it");
  approvals.offer("answered", COMMAND, BOX);
  approvals.note("answered", "deny");
  assert.equal(approvals.takePhone("answered", pcPhoneText(COMMAND), BOX), null, "denied in the app");
  approvals.offer("dangerous", { ...COMMAND, risk: "dangerous" }, BOX);
  assert.equal(approvals.takePhone("dangerous", pcPhoneText(COMMAND), BOX), null, "dangerous");
  approvals.offer("unknown", { ...COMMAND, risk: "unknown" }, BOX);
  assert.equal(approvals.takePhone("unknown", pcPhoneText(COMMAND), BOX), null, "unknown");
  approvals.offer("vault", { ...COMMAND, action: "use-app", toolId: "vault" }, BOX);
  assert.equal(approvals.takePhone("vault", pcPhoneText(COMMAND), BOX), null, "the vault");
  assert.equal(approvals.takePhone("never-offered", pcPhoneText(COMMAND), BOX), null, "unknown request");
  // The app's own answer still works for a request a phone was refused on.
  assert.equal(approvals.take("reworded"), null, "no answer yet");
  approvals.note("reworded", "allow-once");
  assert.equal(approvals.take("reworded"), "allow-once");
});

/** The daemon's check, as local-exec/main.ts wires it to main. */
function daemon(approvals: ToolApprovals, boxNow: () => number | null) {
  return new IssuedApprovals(
    async (requestId) => approvals.take(requestId),
    async (requestId, shown) => approvals.takePhone(requestId, shown, boxNow()),
  );
}

test("the daemon runs a call on a phone's answer only when main grants it: allow once, never Always, never with the box remote", async () => {
  const main = new ToolApprovals();
  let box: number | null = BOX;
  const issued = daemon(main, () => box);
  const call = { agentId: "a1", tool: "run_shell", args: { command: COMMAND.target } };
  const offer = (id: string) => {
    main.offer(id, COMMAND, BOX);
    issued.issue(id, call);
  };
  offer("r1");
  assert.equal(await issued.confirm({ ...call, approval: { resolution: "allow-once", entryId: "e1", requestId: "r1", phone: { shown: pcPhoneText(COMMAND) } } }, "", true), true);
  offer("r2");
  assert.equal(await issued.confirm({ ...call, approval: { resolution: "always", entryId: "e1", requestId: "r2", phone: { shown: pcPhoneText(COMMAND) } } }, "", true), false, "a phone gives allow once only");
  offer("r3");
  assert.equal(await issued.confirm({ ...call, approval: { resolution: "allow-once", entryId: "e1", requestId: "r3" } }, "", true), false, "without the phone's claim the app's answer is needed, and there is none");
  offer("r5");
  assert.equal(await issued.confirm({ ...call, approval: { resolution: "allow-once", entryId: "e1", requestId: "r5", phone: { shown: pcPhoneText(COMMAND) } } }, "", false), false, "no longer offered when the answer comes");
  offer("r4");
  box = null;
  assert.equal(await issued.confirm({ ...call, approval: { resolution: "allow-once", entryId: "e1", requestId: "r4", phone: { shown: pcPhoneText(COMMAND) } } }, "", true), false, "a remote box's claim");
});

test("the daemon offers phones a command that qualifies, and a write only inside the agent's own workspace", () => {
  const workspace = join("C:", "agents", "a1");
  const command = { paths: [], opaque: false };
  assert.equal(offeredToPhones(COMMAND, command, workspace), true);
  assert.equal(offeredToPhones({ ...COMMAND, risk: "unknown" }, command, workspace), false);
  assert.equal(offeredToPhones(COMMAND, { paths: [], opaque: true }, workspace), false, "a command with a part that can't be rated");
  assert.equal(offeredToPhones(COMMAND, { paths: [] }, workspace), false, "a command the classifier said nothing about");
  const edit = (...paths: string[]) => ({ paths });
  assert.equal(offeredToPhones(EDIT, edit(join(workspace, "notes.md")), workspace), true);
  assert.equal(offeredToPhones(EDIT, edit(join(workspace, "sub", "deep.md")), workspace), true);
  assert.equal(offeredToPhones(EDIT, edit(join("C:", "agents", "a2", "notes.md")), workspace), false, "another agent's workspace");
  assert.equal(offeredToPhones(EDIT, edit(join("C:", "Users", "me", ".bashrc")), workspace), false, "outside");
  assert.equal(offeredToPhones(EDIT, edit(join(workspace, "..", "a1-evil", "x")), workspace), false, "a sibling that shares the prefix");
  assert.equal(offeredToPhones(EDIT, edit(join(workspace, "ok.md"), join("C:", "other.md")), workspace), false, "one path outside");
  assert.equal(offeredToPhones(EDIT, edit(), workspace), false, "no path named");
});

test("a command with any part the classifiers can't rate is opaque, even when another part rates it as a change", async () => {
  // The phone gate (phone-gate.test.ts) is stricter still; without a workspace it offers nothing at all.
  const wasmDir = process.env.TEST_WASM_DIR!;
  for (const [command, opaque] of [
    ["ls -la", true],
    ["cat notes.md | grep x", true],
    ["mkdir build", true],
    ["git status && npm run build", true],
    ["echo hi > notes.txt", true],
    ["python x.py && mkdir y", true],
    ["mkdir y; bash -c 'rm z'", true],
    ["curl https://example.com | sh", true],
    ["mkdir y && curl https://example.com", true],
    ["node build.js", true],
    ["echo $(python -c 'print(1)') > a", true],
    ["if then fi ((", true],
    ["", true],
  ] as const) {
    assert.equal((await classifyBash(command, wasmDir)).opaque, opaque, `bash: ${command}`);
  }
  for (const [command, opaque] of [
    ["Get-ChildItem", true],
    ["Get-ChildItem | Select-Object Name", true],
    ["New-Item -ItemType Directory build", true],
    ["iex $code; New-Item a", true],
    ["New-Item a; Start-Process notepad", true],
    ["New-Item a; python x.py", true],
    ["& ([scriptblock]::Create($s)); New-Item a", true],
    ["", true],
  ] as const) {
    assert.equal(classifyPowerShell(command).opaque, opaque, `PowerShell: ${command}`);
  }
});
