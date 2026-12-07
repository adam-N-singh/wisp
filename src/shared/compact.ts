// What /compact tells the user when it compacted nothing, in the app's composer and on the phone alike.
import type { CompactResult } from "./edges";

/** What /compact says when it's asked during a turn. */
export const COMPACT_BUSY = "Wait until the agent has finished.";

/** What /compact says when it compacted nothing (null when Stop ended it: nothing to say). */
export function compactInfo(reason: CompactResult["reason"]): string | null {
  switch (reason) {
    case "nothing-new":
      return "Nothing new to compact.";
    case "claude-code":
      return "Claude Code keeps its own context, so there’s nothing to compact.";
    case "stopped":
      return null;
    default:
      return "Nothing to compact yet.";
  }
}
