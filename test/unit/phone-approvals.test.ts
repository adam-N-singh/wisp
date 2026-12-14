// The one list of permission requests a paired phone may answer (src/box/phone-approvals.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { PHONE_APPROVABLE, phoneApprovableMcpUrl, phoneMayAnswer } from "../../src/box/phone-approvals";
import { MAIN_SESSION } from "../../src/shared/model";
import { VAULT_PERMISSION_ID } from "../../src/shared/vault";

const PLAIN = { risk: "mutating" as const };

test("the list names every origin of a permission request: the cloud computer's and HTTP MCP servers', never the PC's, a local MCP server's or Claude Code's", () => {
  assert.deepEqual(PHONE_APPROVABLE, { "pc-daemon": false, "cloud-computer": true, "mcp-http": true, "mcp-local": false, "claude-code": false });
  assert.ok(Object.isFrozen(PHONE_APPROVABLE));
  assert.equal(phoneMayAnswer("cloud-computer", PLAIN, MAIN_SESSION, undefined), true);
  assert.equal(phoneMayAnswer("mcp-http", { risk: "unknown" }, MAIN_SESSION, undefined), true);
  assert.equal(phoneMayAnswer("mcp-local", { risk: "unknown" }, MAIN_SESSION, undefined), false);
  assert.equal(phoneMayAnswer("pc-daemon", PLAIN, MAIN_SESSION, undefined), false);
  assert.equal(phoneMayAnswer("claude-code", PLAIN, MAIN_SESSION, undefined), false);
});

test("never a dangerous request, a vault fill, a subagent's, one outside the main chat or one the daemon issued, whatever its origin", () => {
  for (const origin of ["cloud-computer", "mcp-http"] as const) {
    assert.equal(phoneMayAnswer(origin, { risk: "dangerous" }, MAIN_SESSION, undefined), false, `${origin}: dangerous`);
    assert.equal(phoneMayAnswer(origin, { ...PLAIN, toolId: VAULT_PERMISSION_ID }, MAIN_SESSION, undefined), false, `${origin}: vault`);
    assert.equal(phoneMayAnswer(origin, { ...PLAIN, subagent: { id: "s1", parentAgentId: "a1", title: "Helper", type: "general" } }, MAIN_SESSION, undefined), false, `${origin}: a subagent's`);
    assert.equal(phoneMayAnswer(origin, PLAIN, "task:t1", undefined), false, `${origin}: a thread's`);
    assert.equal(phoneMayAnswer(origin, PLAIN, "group:g1", undefined), false, `${origin}: a group's`);
    assert.equal(phoneMayAnswer(origin, PLAIN, MAIN_SESSION, "approval-1"), false, `${origin}: the daemon's`);
  }
  // An origin the list doesn't name is no.
  assert.equal(phoneMayAnswer("plugin-install" as never, PLAIN, MAIN_SESSION, undefined), false);
});

test("an HTTP MCP server is phone-approvable only over https to a public host name or address", () => {
  const yes = ["https://mcp.notion.com/mcp", "https://api.example.co.uk:8443/sse", "https://8.8.8.8/mcp", "https://[2606:4700::1111]/mcp", "HTTPS://Mcp.Example.COM/"];
  const no = [
    "http://mcp.notion.com/mcp", // not https
    "https://localhost/mcp",
    "https://localhost./mcp",
    "https://app.localhost/mcp",
    "https://127.0.0.1/mcp",
    "https://127.5.6.7:9000/mcp",
    "https://2130706433/mcp", // 127.0.0.1 written as one number
    "https://0.0.0.0/mcp",
    "https://[::1]/mcp",
    "https://[::ffff:127.0.0.1]/mcp",
    "https://[::ffff:192.168.1.2]/mcp",
    "https://10.1.2.3/mcp",
    "https://172.16.0.1/mcp",
    "https://172.31.255.255/mcp",
    "https://192.168.1.10/mcp",
    "https://169.254.169.254/mcp",
    "https://100.64.1.2/mcp", // shared address space (CGNAT, Tailscale)
    "https://[fc00::1]/mcp",
    "https://[fd12:3456::1]/mcp",
    "https://[fe80::1]/mcp",
    "https://nas/mcp", // a bare name without a dot
    "https://printer.local/mcp",
    "https://box.lan/mcp",
    "https://svc.internal/mcp",
    "https://router.home.arpa/mcp",
    "not a url",
    "",
  ];
  for (const url of yes) assert.equal(phoneApprovableMcpUrl(url), true, url);
  for (const url of no) assert.equal(phoneApprovableMcpUrl(url), false, url);
  // Just outside the private ranges.
  for (const url of ["https://172.15.255.255/", "https://172.32.0.1/", "https://11.0.0.1/", "https://100.128.0.1/", "https://169.255.0.1/"]) assert.equal(phoneApprovableMcpUrl(url), true, url);
});

test("the MCP address rule strips every trailing dot, refuses names that point back at this PC or the local network, and more reserved ranges", () => {
  const no = [
    "https://localhost../",
    "https://printer.local.../",
    "https://box.tail1234.ts.net/mcp",
    "https://10.0.0.1.nip.io/",
    "https://app.sslip.io/",
    "https://localtest.me/",
    "https://api.lvh.me/",
    "https://1.2.3.4.xip.io/",
    "https://[fec0::1]/",
    "https://[::ffff:0:7f00:1]/",
    "https://[64:ff9b::a00:1]/",
    "https://[2002:c0a8:101::1]/",
    "https://192.0.0.8/",
    "https://198.18.0.1/",
    "https://198.19.255.1/",
    "https://224.0.0.1/",
    "https://240.0.0.1/",
    "https://255.255.255.255/",
  ];
  const yes = ["https://mcp.example.com../", "https://[64:ff9b::808:808]/", "https://[2002:808:808::1]/", "https://198.20.0.1/", "https://192.0.1.1/", "https://223.255.255.1/", "https://notnip.io.example.com/"];
  for (const url of no) assert.equal(phoneApprovableMcpUrl(url), false, url);
  for (const url of yes) assert.equal(phoneApprovableMcpUrl(url), true, url);
});

test("the MCP address rule refuses more names that point back at this PC, and NAT64's local-use range", () => {
  for (const url of ["https://app.local.gd/", "https://local.gd/", "https://x.vcap.me/", "https://x.traefik.me/", "https://localhost.localdomain/", "https://box.localhost.localdomain/", "https://[64:ff9b:1::808:808]/", "https://[64:ff9b:1:ffff::1]/"]) {
    assert.equal(phoneApprovableMcpUrl(url), false, url);
  }
  for (const url of ["https://notlocal.gd.example.com/", "https://[64:ff9b::808:808]/"]) assert.equal(phoneApprovableMcpUrl(url), true, url);
});

test("the MCP address rule refuses the rebinding and loopback names localhost.direct, fuf.me, lacolhost.com, rbndr.us and 1u.ms", () => {
  for (const name of ["localhost.direct", "fuf.me", "lacolhost.com", "rbndr.us", "1u.ms"]) {
    for (const url of [`https://${name}/`, `https://app.${name}/`, `https://a.b.${name.toUpperCase()}./mcp`]) assert.equal(phoneApprovableMcpUrl(url), false, url);
  }
  for (const url of ["https://notfuf.me/", "https://rbndr.us.example.com/", "https://x1u.ms/"]) assert.equal(phoneApprovableMcpUrl(url), true, url);
});
