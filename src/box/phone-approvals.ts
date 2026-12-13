// Which permission requests a paired phone may answer, for an owner who turned "Approve from this
// phone" on in Settings → Reach. This is the one list: the harness checks a request against it when
// the request is made (to offer the phone a code) and again when a phone's answer comes in, and the
// phone channel can neither pass a kind nor ask for a grant that lasts beyond the one call.
//
// Every request the harness raises comes from one of the places below. Questions (ask_user, and the
// agent browser handing the user the page) are not permission requests: a phone answers a question
// with a message, as before. Plugin and marketplace installs, MCP server sign-ins and a web page's own
// permission prompts are not requests of the harness's at all: they are answered in the app only.
import { type LocalToolPermissionAsk, MAIN_SESSION } from "../shared/model";
import { pcPhoneApprovable } from "../shared/phone-pc-approvals";
import { VAULT_PERMISSION_ID } from "../shared/vault";

/** Where a permission request comes from: the code that raised it, never anything the request itself says. */
export type PermissionOrigin = "pc-daemon" | "cloud-computer" | "mcp-http" | "mcp-local" | "claude-code";

/** Whether a phone may answer a request from each origin (allow once or refuse; never Always or Never). */
export const PHONE_APPROVABLE: Readonly<Record<PermissionOrigin, boolean>> = Object.freeze({
  // A tool on the user's PC, run by the local-exec daemon: commands, files, folders, screenshots, the
  // clipboard, links, processes, the agent browser and vault fills. Not by kind: only through
  // phoneMayAnswerOnPc, for the box on this PC, a request the daemon itself offered to phones (a command
  // rated read-only or mutating, or a write in the agent's workspace: shared/phone-pc-approvals.ts), and
  // only an owner with the second switch on. The daemon then still runs it only if main grants the
  // answer (main/tool-approvals.ts), which a box elsewhere can't get.
  "pc-daemon": false,
  // A cloud computer action that changes something (a command, a file, the desktop), asked only with
  // "Ask before commands" on. It runs on the user's E2B sandbox, not the PC, and the box settles it.
  "cloud-computer": true,
  // A tool of an MCP server the box reaches over https at a public address (phoneApprovableMcpUrl): a
  // connected app such as a hosted service, not yet set to Always allow. It acts on that service, and
  // the box settles it; a phone can allow it once, never Always. Its risk can't be rated ("unknown"):
  // the phone is shown the tool's name and its arguments in full instead.
  "mcp-http": true,
  // A tool of an MCP server the box starts as a process (stdio), plugin servers included, or reaches
  // over plain http or at an address on this PC or the local network. With the box on the PC such a
  // process runs on the PC, outside the daemon, and can do whatever its command does there; a local
  // address is a server on the PC or the network. PC-only.
  "mcp-local": false,
  // Claude Code's own permission prompts (its Bash, PowerShell, Write, Edit and other tools). Its
  // commands aren't rated by the command classifiers, and with the box on the PC it acts on the PC
  // outside the daemon. PC-only.
  "claude-code": false,
});

/**
 * Whether a phone may answer this request: an approvable origin, in the bot's main chat, not one the
 * daemon issued, not a subagent's, not a vault fill or credential request, and not rated dangerous.
 * A daemon's request goes by phoneMayAnswerOnPc instead.
 */
export function phoneMayAnswer(origin: PermissionOrigin, ask: Pick<LocalToolPermissionAsk, "risk" | "toolId" | "subagent">, sessionId: string, daemonApprovalId: string | undefined): boolean {
  return (
    PHONE_APPROVABLE[origin] === true &&
    sessionId === MAIN_SESSION &&
    daemonApprovalId == null &&
    ask.subagent == null &&
    ask.toolId !== VAULT_PERMISSION_ID &&
    ask.risk !== "dangerous"
  );
}

/**
 * Host names that only mean something on this PC or the local network, or that public DNS points back at one:
 * Tailscale's .ts.net, the wildcard services that answer with the address in the name (nip.io, sslip.io,
 * xip.io) or with loopback (localtest.me, lvh.me, local.gd, vcap.me, traefik.me, localhost.direct, fuf.me,
 * lacolhost.com), the rebinding services that answer with an address they are told to (rbndr.us, 1u.ms), and
 * localhost.localdomain.
 */
const LOCAL_SUFFIXES = [
  ".localhost", ".local", ".lan", ".internal", ".home.arpa", ".ts.net", ".nip.io", ".sslip.io", ".xip.io", ".localtest.me", ".lvh.me", ".local.gd", ".vcap.me",
  ".traefik.me", ".localhost.direct", ".fuf.me", ".lacolhost.com", ".rbndr.us", ".1u.ms", ".localhost.localdomain",
];

/**
 * Whether an HTTP MCP server's address is one a phone may approve a tool of: https, to a host that is
 * not this PC or the local network. Refused: loopback (localhost, 127.0.0.0/8, ::1), unspecified,
 * private (10/8, 172.16/12, 192.168/16, fc00::/7, the old site-local fec0::/10), link-local (169.254/16,
 * fe80::/10), shared (100.64/10, which VPNs such as Tailscale use), the IETF block 192.0.0.0/24, the
 * benchmarking block 198.18.0.0/15, multicast and reserved (224.0.0.0 and up), IPv6 forms that carry one of
 * these IPv4 addresses (mapped, translated ::ffff:0:0/96, NAT64 64:ff9b::/96, 6to4 2002::/16), local-use NAT64 64:ff9b:1::/48, a bare name
 * with no dot, and the names in LOCAL_SUFFIXES. Every trailing dot is ignored. A public name is taken as
 * written: what it resolves to is not looked up.
 */
export function phoneApprovableMcpUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  // The URL parser lower-cases the host and writes every IPv4 form (one number, hex) as a.b.c.d.
  const host = parsed.hostname.replace(/\.+$/, "");
  if (host.startsWith("[")) return publicIpv6(host.slice(1, -1));
  const ipv4 = ipv4Bytes(host);
  if (ipv4 != null) return publicIpv4(ipv4);
  if (!host.includes(".") || host === "localhost") return false;
  return !LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix) || host === suffix.slice(1));
}

function ipv4Bytes(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) return null;
  const bytes = parts.map(Number);
  return bytes.every((byte) => byte <= 255) ? bytes : null;
}

function publicIpv4([a, b, c]: number[]): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  return true;
}

function publicIpv6(address: string): boolean {
  const groups = ipv6Groups(address);
  if (groups == null) return false;
  // ::, ::1 and the old IPv4-compatible forms: the first 96 bits are zero.
  if (groups.slice(0, 6).every((group) => group === 0)) return false;
  const embedded = (high: number, low: number) => publicIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-translated (::ffff:0:a.b.c.d): judged as the IPv4 address.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) return embedded(groups[6], groups[7]);
  if (groups.slice(0, 4).every((group) => group === 0) && groups[4] === 0xffff && groups[5] === 0) return embedded(groups[6], groups[7]);
  // NAT64 (64:ff9b::a.b.c.d) and 6to4 (2002:aabb:ccdd::): judged as the IPv4 address they carry.
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return embedded(groups[6], groups[7]);
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return false; // 64:ff9b:1::/48, NAT64 for local use
  if (groups[0] === 0x2002) return embedded(groups[1], groups[2]);
  if ((groups[0] & 0xfe00) === 0xfc00) return false; // fc00::/7
  if ((groups[0] & 0xffc0) === 0xfe80) return false; // fe80::/10
  if ((groups[0] & 0xffc0) === 0xfec0) return false; // fec0::/10
  return true;
}

/** The eight 16-bit groups of an IPv6 address as the URL parser writes it (hex groups, at most one "::"). */
function ipv6Groups(address: string): number[] | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const read = (part: string) => (part === "" ? [] : part.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN)));
  const head = read(halves[0]);
  const tail = halves.length === 2 ? read(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  return groups.some(Number.isNaN) ? null : groups;
}

// What a phone can be shown whole (shared/phone-showable.ts): main applies the same rule.
export { MAX_PHONE_ACTION_CHARS, phoneShowable } from "../shared/phone-showable";

/**
 * Whether a phone may answer a request of the local-exec daemon's: the box runs on this PC (`onThisPc`,
 * what the box was started as; main checks it again, by its own record), the daemon offered it to phones
 * with an approval id of its own, it qualifies (shared/phone-pc-approvals.ts: a command rated read-only
 * or mutating, or a file write), and it is in the bot's main chat. Which phones get a code is the second
 * switch's (Owners.approvesPcFromPhone).
 */
export function phoneMayAnswerOnPc(ask: Pick<LocalToolPermissionAsk, "action" | "risk" | "toolId" | "subagent">, sessionId: string, daemon: { approvalId: string | undefined; offered: boolean; onThisPc: boolean }): boolean {
  return daemon.onThisPc && daemon.offered && daemon.approvalId != null && sessionId === MAIN_SESSION && ask.toolId !== VAULT_PERMISSION_ID && pcPhoneApprovable(ask);
}
