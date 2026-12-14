// The cards the local-exec daemon offered for its requests, and the answers given to them. The daemon
// honours an approval the box relays only if main hands it the answer here (local-exec/approvals.ts):
//   - given in the app on this PC (the coordinator notes it: note), taken once (take); or
//   - given from a paired phone (takePhone), only when the daemon offered the request to phones while it
//     served the box this app started on this PC (`phoneBox`, that box process's number), that same box
//     is still the one now, the request qualifies (shared/phone-pc-approvals.ts), no answer was given in
//     the app, and what the box says the phone was shown is the daemon's own text. Allow once only.
// Nothing the box sends decides where the box is: main's own record does. A remote box gains nothing.
import type { PermissionAsk } from "../shared/gateway-protocol";
import { pcPhoneApprovable, pcPhoneText } from "../shared/phone-pc-approvals";
import { phoneShowable } from "../shared/phone-showable";

type Resolution = "allow-once" | "always" | "deny" | "never";

const TTL_MS = 24 * 60 * 60_000;
const MAX_ENTRIES = 500;

export interface ToolApprovalEntry {
  ask: PermissionAsk;
  resolution: Resolution | null;
  used: boolean;
  at: number;
  vaultSpent?: boolean;
  /** The box process (main's number for it) the daemon served when it offered the request to phones; null: phones can't answer it. */
  phoneBox: number | null;
}

export class ToolApprovals {
  private readonly entries = new Map<string, ToolApprovalEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  /** A card is about to be shown for `requestId`. `phoneBox`: see ToolApprovalEntry. */
  offer(requestId: string, ask: PermissionAsk, phoneBox: number | null = null): void {
    for (const [id, entry] of this.entries) if (this.now() - entry.at > TTL_MS || this.entries.size > MAX_ENTRIES) this.entries.delete(id);
    this.entries.set(requestId, { ask, resolution: null, used: false, at: this.now(), phoneBox });
  }

  get(requestId: string): ToolApprovalEntry | undefined {
    return this.entries.get(requestId);
  }

  /** The user answered the card in the app on this PC (the first answer counts). */
  note(requestId: string, resolution: Resolution): void {
    const approval = this.entries.get(requestId);
    if (approval != null && approval.resolution == null) approval.resolution = resolution;
  }

  /** The app's answer, once; null for none, a denial, or one already used. The entry stays so the card keeps showing what was asked. */
  take(requestId: string): "allow-once" | "always" | "never" | null {
    const approval = this.entries.get(requestId);
    if (approval == null || approval.used || approval.resolution == null || approval.resolution === "deny") return null;
    approval.used = true;
    return approval.resolution;
  }

  /**
   * A paired phone's allow-once, relayed by the box with what it says the phone was shown. `boxNow`: the
   * box process the daemon serves now, when it is the one this app started on this PC (null otherwise).
   */
  takePhone(requestId: string, shown: string, boxNow: number | null): "allow-once" | null {
    const approval = this.entries.get(requestId);
    if (approval == null || approval.used || approval.resolution != null) return null;
    if (approval.phoneBox == null || boxNow == null || approval.phoneBox !== boxNow) return null;
    if (!pcPhoneApprovable(approval.ask) || shown !== pcPhoneText(approval.ask) || !phoneShowable(shown)) return null;
    approval.used = true;
    approval.resolution = "allow-once";
    return "allow-once";
  }
}
