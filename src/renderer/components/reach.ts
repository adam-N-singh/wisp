// What Settings → Reach shows for a state of the phone channel, what the automation editor puts
// in a spec for where a result goes, and how a permission card says how it was settled (from a
// phone too): plain functions, apart from the components, so unit tests reach them.
import type { ChannelOwner, ChannelsState, ChannelStatus } from "../../shared/channels";
import type { LocalToolPermissionAsk, ResultDelivery } from "../../shared/model";

type WhatsApp = ChannelsState["whatsapp"];

export const INTRO = "Message your bots from WhatsApp on your phone.";
export const NOTICE =
  "This uses WhatsApp's linked-devices feature through an unofficial library. WhatsApp can restrict accounts that use unofficial clients, and an update on their side can break it. A separate number for your bots limits the risk.";
export const MODES: Array<{ id: WhatsApp["mode"]; label: string }> = [
  { id: "dedicated", label: "A separate number for my bots (recommended)" },
  { id: "self", label: "My own number: I'll message myself" },
];
export const SELF_HINT = "Only your chat with yourself reaches your bots. Everything else is dropped and never stored.";
export const UNLINK_QUESTION = "Unlink WhatsApp? Your bots will stop answering there.";
/** Added to the Unlink question while the saved link is not connected: it can't log the device out then. */
export const UNLINK_OFFLINE = "If WhatsApp still lists this device under Linked devices, remove it there.";
export const RESET_QUESTION = "Reset the phone link? This forgets the linked WhatsApp account and every paired phone here. If WhatsApp still lists this device under Linked devices, remove it there.";
/** Under a saved file that can't be read, where Reset is the way on. */
export const RESET_HINT = "Reset to start over.";
export const REMOVE_QUESTION = "Remove this phone? It will stop reaching your bots.";
export const PAIRING_CANCELLED = "Pairing was cancelled after too many wrong codes.";
/** The per-phone switch for answering approvals from it, and the sentence under it. */
export const APPROVALS_LABEL = "Approve from this phone";
export const APPROVALS_SENTENCE =
  "Lets this phone allow once or refuse a bot's request to use a tool of an app it reaches over the internet, or to act on the cloud computer, by replying with the code the request's message gives. Vault fills, high-risk actions, MCP servers run as programs and anything on this PC still need the PC.";
/** Under the paired phones while WhatsApp is not linked. */
export const LINK_FOR_PHONES = "Link WhatsApp to reach your bots from these phones.";
export const QR_ALT = "WhatsApp linking code";
export const QR_FAILED = "The code couldn't be drawn. Cancel and link again.";

/** A saved link starting, or retrying after its connection was lost: it can only be waited for or unlinked. */
const savedLinkComing = (status: ChannelStatus) => status.reason === "connecting" || status.reason === "reconnecting";

/** The line under the WhatsApp heading; `error` lines are drawn in the error colour. */
export function statusLine(status: ChannelStatus): { text: string; error: boolean } {
  const detail = status.detail != null && status.detail !== "" ? status.detail : null;
  switch (status.state) {
    case "off":
      // Connecting, unlinked by WhatsApp, or a code not scanned in time: said as it is, not as an error.
      return { text: detail ?? "Not linked.", error: false };
    case "pairing":
      return { text: "Scan this code with WhatsApp on your phone: Settings → Linked devices → Link a device.", error: false };
    case "connected":
      return { text: status.number != null && status.number !== "" ? `Linked to +${status.number}.` : "Linked.", error: false };
    case "error":
      if (status.reason === "reconnecting") return { text: detail ?? "Reconnecting to WhatsApp…", error: false };
      return { text: detail ?? "WhatsApp isn't working.", error: true };
  }
}

/**
 * What the page offers for the link's state: the controls (`resetMain`: Reset is the way on, as the main
 * button, with RESET_HINT before it) and the notice. A saved link that is connecting or reconnecting
 * offers only Unlink; a saved file that can't be read offers only Reset.
 */
export function reachControls(status: ChannelStatus) {
  const { state } = status;
  const coming = savedLinkComing(status);
  const unreadable = state === "error" && status.reason === "unreadable";
  const notLinked = (state === "off" || state === "error") && !coming && !unreadable;
  return {
    link: notLinked,
    cancel: state === "pairing",
    unlink: state === "connected" || coming,
    reset: (state === "error" && !coming) || unreadable,
    resetMain: unreadable,
    /** Which number the bots use: chosen before linking. */
    modeChoice: notLinked,
    notice: state !== "connected",
    /** "Add my phone" and its code: only while linked. */
    addPhone: state === "connected",
  };
}

/** The Unlink question: while the saved link is not connected it can't log out, so it says where to remove the device. */
export function unlinkQuestion(status: ChannelStatus): string {
  return savedLinkComing(status) ? `${UNLINK_QUESTION} ${UNLINK_OFFLINE}` : UNLINK_QUESTION;
}

/**
 * The "Your phone" section: shown while linked (to add a phone) and whenever phones are paired, so a lost
 * phone can be removed while the link is down or after Unlink. The ignored count goes with the list.
 */
export function phoneSection(state: ChannelsState): { shown: boolean; add: boolean; list: boolean; linkHint: boolean; ignored: string | null } {
  const add = state.whatsapp.state === "connected";
  const list = state.owners.length > 0;
  return { shown: add || list, add, list, linkHint: list && !add, ignored: list ? ignoredLine(state.ignored) : null };
}

/** The QR is drawn only while pairing and once the worker has one. */
export function qrToDraw(status: ChannelStatus): string | null {
  return status.state === "pairing" && status.qr != null && status.qr !== "" ? status.qr : null;
}

/** A six-digit pairing code, grouped "123 456". */
export function groupCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

/** Whole seconds until `expiresAt` by this clock, never below zero. */
export function secondsLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1000));
}

/** The countdown under a pairing code ("9:05 left"); null once it has run out. */
export function countdownText(expiresAt: number, now: number): string | null {
  const left = secondsLeft(expiresAt, now);
  if (left === 0) return null;
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} left`;
}

/**
 * The pairing code to show, and its countdown. A code that runs out by this clock goes; one that had
 * already run out by this clock when it arrived (this PC's clock ahead of a remote box's) is shown without
 * a countdown, until the box's state drops it.
 */
export function codeShown(pairing: ChannelsState["pairing"], now: number, pastOnArrival: boolean): { code: string; countdown: string | null } | null {
  if (pairing == null) return null;
  const countdown = countdownText(pairing.expiresAt, now);
  if (countdown == null && !pastOnArrival) return null;
  return { code: pairing.code, countdown };
}

/** The words under a pairing code: where the phone sends it depends on the number the bots use. */
export function pairingSentence(mode: WhatsApp["mode"]): string {
  return `${mode === "self" ? "Send this code in your chat with yourself." : "Send this code to your bot's WhatsApp number from your phone."} It works for 10 minutes.`;
}

/** "Messages ignored: <n>", only when some were. */
export function ignoredLine(ignored: number): string | null {
  return ignored > 0 ? `Messages ignored: ${ignored}` : null;
}

/**
 * Where an automation's result goes. "This app and my phone" is stored as "both"; a stored "phone" (an
 * earlier choice) is shown as it and behaves the same: the app always gets the result.
 */
export const DELIVERIES: Array<{ id: ResultDelivery; label: string }> = [
  { id: "app", label: "This app" },
  { id: "both", label: "This app and my phone" },
];
/** Under the choice when it shows for a stored value while no phone is paired. */
export const NO_PHONE = "No phone is paired, so nothing is sent to a phone.";

/** The choice is offered when a phone is paired, and also when the stored value sends to one, so it is never hidden. */
export function deliveryOffered(phonePaired: boolean, stored: ResultDelivery | undefined): boolean {
  return phonePaired || stored === "phone" || stored === "both";
}

/** The choice the automation editor shows: the user's pick, else the stored value, else "This app". */
export function deliveryShown(stored: ResultDelivery | undefined, picked: ResultDelivery | null): ResultDelivery {
  const value = picked ?? stored ?? "app";
  return value === "phone" ? "both" : value;
}

/**
 * What a spec carries for where the result goes: only a value the user picked while the choice was
 * shown. Otherwise nothing, so an edit keeps the stored value (and none is sent as a default).
 */
export function deliverField(shown: boolean, picked: ResultDelivery | null): { deliver?: ResultDelivery } {
  return shown && picked != null ? { deliver: picked } : {};
}

/** A settled permission card's status line; one answered from a paired phone says so. Empty while pending. */
export function permissionStatusText(ask: Pick<LocalToolPermissionAsk, "status" | "answeredFrom">): string {
  const text = { allowed: "Allowed once", always: "Always allowed", denied: "Denied", never: "Denied — won’t ask again", expired: "Expired", pending: "" }[ask.status];
  return ask.answeredFrom != null && (ask.status === "allowed" || ask.status === "denied") ? `${text} from your phone (${ask.answeredFrom.label})` : text;
}

/** The second switch under a paired phone: shown only while the box runs on this PC. */
export const PC_APPROVALS_LABEL = "Also approve commands and file edits on this PC";
export const PC_APPROVALS_SENTENCE =
  "Lets this phone also allow once or refuse a bot's command on this PC, unless it is high-risk or can't be rated, and a file it writes in the agent's own folder. Whoever has this phone unlocked, or its WhatsApp account, can then run commands on this PC. Only the box on this PC allows it.";

/** Whether the second switch shows (the box runs on this PC) and can be changed (the first switch is on). */
export function pcApprovalsSwitch(state: Pick<ChannelsState, "onThisPc">, owner: Pick<ChannelOwner, "approvals">): { shown: boolean; enabled: boolean } {
  const shown = state.onThisPc === true;
  return { shown, enabled: shown && owner.approvals === true };
}
