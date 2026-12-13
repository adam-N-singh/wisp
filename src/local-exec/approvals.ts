// Approvals for tools on this PC. When a call needs consent the daemon issues
// an approval id for exactly that call; the box shows the card and resends the
// call with the user's answer. The answer counts only if it is for that same
// call and the user gave it in the app on this PC (main records it as the
// coordinator relays it), so a box elsewhere can't approve on the user's behalf
// or reuse one approval for another command. The card also keeps what the call
// would act on (its plan's subject): a click on a ref the user approved isn't
// run once the page has put something else behind that ref.
//
// A paired phone's answer comes with what the box says the phone was shown (approval.phone): it counts
// only if main grants it (main/tool-approvals.ts: the box this app started here, the daemon's own text,
// allow once), so a box on another machine still can't approve anything on this PC.
//
// A call that runs on an approval and then asks the user something in the chat
// ("ask-user": browser_wait_for_user) comes back with their answer. The approval
// carries over to that resend once, for the same call with the same subject; a
// resend that differs gets no approval and goes through the policy again.
import type { PermissionAsk, ToolApproval } from "../shared/gateway-protocol";
import { phoneWritablePath } from "./phone-gate";
import { pcPhoneApprovable } from "../shared/phone-pc-approvals";

const TTL_MS = 24 * 60 * 60_000;

export interface ApprovableCall {
  agentId: string;
  tool: string;
  args: Record<string, unknown>;
  approval: ToolApproval | null;
}

type Issued = { agentId: string; tool: string; args: string; subject: string; at: number };

export class IssuedApprovals {
  private issued = new Map<string, Issued>();
  /** Approvals whose call asked the user something, waiting for the resend with the answer. */
  private carried = new Map<string, Issued>();

  /** `take` returns the user's answer to a card on this PC, once; `takePhone`, main's grant of a phone's allow-once, once. */
  constructor(
    private readonly take: (requestId: string) => Promise<"allow-once" | "always" | "never" | null>,
    private readonly takePhone: (requestId: string, shown: string) => Promise<"allow-once" | null> = async () => null,
  ) {}

  issue(approvalId: string, call: Omit<ApprovableCall, "approval">, subject = ""): void {
    for (const [id, entry] of this.issued) if (Date.now() - entry.at > TTL_MS) this.issued.delete(id);
    this.issued.set(approvalId, { agentId: call.agentId, tool: call.tool, args: JSON.stringify(call.args), subject, at: Date.now() });
  }

  /** The card was issued for something else than what the call would act on now. */
  changed(approvalId: string, subject: string): boolean {
    const card = this.issued.get(approvalId);
    return card != null && card.subject !== subject;
  }

  /**
   * True when the call is the one the card was issued for and carries the answer the user gave here. A phone's
   * answer counts only when the call would still be offered to a phone now (`offeredToPhone`, worked out from
   * the fresh plan: offeredToPhones) and main grants it.
   */
  async confirm(call: ApprovableCall, subject = "", offeredToPhone = false): Promise<boolean> {
    const approval = call.approval;
    if (approval?.requestId == null) return false;
    const card = this.issued.get(approval.requestId);
    if (card == null || card.agentId !== call.agentId || card.tool !== call.tool || card.args !== JSON.stringify(call.args)) return false;
    this.issued.delete(approval.requestId);
    if (card.subject !== subject) return false;
    if (approval.phone != null) return offeredToPhone && approval.resolution === "allow-once" && typeof approval.phone.shown === "string" && (await this.takePhone(approval.requestId, approval.phone.shown)) === "allow-once";
    return (await this.take(approval.requestId)) === approval.resolution;
  }

  /** The call `approvalId` approved ran and asked the user something: its resend with the answer may use it once more. */
  carryOver(approvalId: string, call: Omit<ApprovableCall, "approval">, subject: string): void {
    for (const [id, entry] of this.carried) if (Date.now() - entry.at > TTL_MS) this.carried.delete(id);
    this.carried.set(approvalId, { agentId: call.agentId, tool: call.tool, args: JSON.stringify(call.args), subject, at: Date.now() });
  }

  /** True, once, when the resend is the same call on the same subject as the one the approval carried over from. */
  resume(call: ApprovableCall, subject: string): boolean {
    const id = call.approval?.requestId;
    const carried = id != null ? this.carried.get(id) : undefined;
    if (id == null || carried == null) return false;
    this.carried.delete(id);
    return carried.agentId === call.agentId && carried.tool === call.tool && carried.args === JSON.stringify(call.args) && carried.subject === subject;
  }
}

/**
 * Whether the daemon offers this request to paired phones: one that qualifies (shared/phone-pc-approvals.ts);
 * for a command, only when the phone gate recognised every part of it and where it runs (`opaque` false:
 * phone-gate.ts); for a write, only when every path it writes is a document or a note inside the agent's own
 * workspace, also once links are followed (phoneWritablePath). The daemon works it out again from the fresh plan
 * when a phone's answer comes (IssuedApprovals.confirm). Main grants a phone's answer only for a
 * request offered so, and only through the box this app started here.
 */
export function offeredToPhones(ask: PermissionAsk, plan: { paths: string[]; opaque?: boolean }, workspace: string): boolean {
  if (!pcPhoneApprovable(ask)) return false;
  if (ask.action === "run-command") return plan.opaque === false;
  return plan.paths.length > 0 && plan.paths.every((path) => phoneWritablePath(path, workspace));
}


/**
 * How the daemon takes the approval a call comes with (main.ts handleTool), from its plan as it is now (`plan`,
 * `ask` and `subject`, or null and "" for a call with no plan). A resend the approval carried over to runs on it
 * (`resumed`); a resend with the user's answer to the call's question and nothing carried has none; otherwise
 * confirm checks it, a phone's answer only while the fresh plan would still be offered to phones
 * (`offeredNow`), so a file that gained a second link after the offer is refused. `changed`: the card was issued
 * for something else than what the call would act on now.
 */
export async function approvalNow(
  approvals: IssuedApprovals,
  request: ApprovableCall & { answer?: string | null },
  plan: { paths: string[]; opaque?: boolean } | null,
  ask: PermissionAsk | null,
  subject: string,
  workspace: string,
  resumed: boolean,
): Promise<{ offeredNow: boolean; approval: ToolApproval | null; approved: boolean; changed: boolean }> {
  const offeredNow = plan != null && ask != null && offeredToPhones(ask, plan, workspace);
  const approval = request.answer == null || resumed ? request.approval : null;
  const changed = !resumed && approval?.requestId != null && approvals.changed(approval.requestId, subject);
  const approved = resumed || (approval != null && (await approvals.confirm({ ...request, approval }, subject, offeredNow)));
  return { offeredNow, approval, approved, changed };
}
