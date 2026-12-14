// Which of the local-exec daemon's requests a paired phone may approve, and what it is shown of one.
// Shared by the box (which offers a code: box/phone-approvals.ts), main (which alone grants the answer:
// main/tool-approvals.ts) and the daemon (which says whether a request qualifies when it offers it).
// Only a command the classifier rated read-only or mutating, and a file write or edit, qualify; the daemon
// further offers a write to phones only inside the agent's own workspace. Dangerous and unknown commands,
// reads, the agent browser, screenshots, the clipboard, the vault and a subagent's request never do.
import type { PermissionAsk } from "./gateway-protocol";

/** Whether a phone may approve this request on this PC (the rest of the rule is main's: the box must be this PC's). */
export function pcPhoneApprovable(ask: Pick<PermissionAsk, "action" | "toolId" | "risk" | "subagent">): boolean {
  if (ask.subagent != null) return false;
  if (ask.risk !== "read-only" && ask.risk !== "mutating") return false;
  return (ask.action === "run-command" && ask.toolId === "shell") || (ask.action === "write-file" && ask.toolId === "files.write");
}

/** What a phone is shown of it: the target on the daemon's own card (the whole command, or the file's path). */
export function pcPhoneText(ask: Pick<PermissionAsk, "target">): string {
  return ask.target;
}
