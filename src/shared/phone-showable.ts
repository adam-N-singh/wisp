// Whether an action can be shown to a paired phone with a code: the one rule, used by the box when it offers
// a code (box/phone-approvals.ts) and again by main before it grants a phone's answer to a request on this PC
// (main/tool-approvals.ts), so main refuses even if the box doesn't check.

/** The longest action a phone is shown with a code, in characters: a longer one is answered in the app only. */
export const MAX_PHONE_ACTION_CHARS = 600;
/** The most line breaks an action shown to a phone may have. */
export const MAX_PHONE_ACTION_LINES = 20;
/** The longest run of spaces and tabs it may have: a longer one can push the rest of a line out of sight. */
export const MAX_PHONE_ACTION_BLANKS = 40;

/** Any character but printable ASCII, a line break and a tab: what can't hide, reorder or pass for another. */
const NOT_PLAIN = /[^\x20-\x7E\n\t]/;

/**
 * Whether an action can be shown to a phone whole and as it reads, in the coded notice's monospace block:
 * at most MAX_PHONE_ACTION_CHARS characters; no "```" that would end the block early; only printable ASCII,
 * line breaks and tabs (other characters can hide or reorder text, or look like another); at most MAX_PHONE_ACTION_LINES
 * line breaks; and no run of more than MAX_PHONE_ACTION_BLANKS spaces and tabs. A phone is never offered a
 * code for something it can't see in full.
 */
export function phoneShowable(action: string): boolean {
  if ([...action].length > MAX_PHONE_ACTION_CHARS || action.includes("```")) return false;
  if (NOT_PLAIN.test(action)) return false;
  if ((action.match(/\n/g) ?? []).length > MAX_PHONE_ACTION_LINES) return false;
  return !new RegExp(`[ \\t]{${MAX_PHONE_ACTION_BLANKS + 1},}`).test(action);
}
