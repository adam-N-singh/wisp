// The transcript's rows (Transcript.tsx), worked out apart from React: timestamp rows, a step's tool
// calls as one group, and where compaction draws its dividers.
// - "Earlier messages summarised" sits right above the first message the model still reads in full
//   (the entry's `keptFromSeq`), or above the tool group that message is in, so a group isn't split.
//   There's one per cut: the newest entry with that cut (a repaired summary's) is the one drawn, and
//   it opens to that entry's summary. Two cuts on one row draw the newest entry's divider.
// - "Older tool output trimmed" is drawn once, for the newest entry, above its stub line
//   (`stubBeforeSeq`), unless a summary's divider is already there.
// - A thread's copies of the chat (and so the chat's compactions it inherited) aren't drawn, and no
//   divider is drawn for a cut whose message isn't loaded, or is one of those copies.
import type { CompactionEntry, ToolCallEntry, TranscriptEntry } from "../../shared/model";
import type { PendingSend } from "../store/transcripts";
import { startOfDay } from "./time";

export type Row =
  | { kind: "time"; id: string; at: number }
  | { kind: "entry"; entry: TranscriptEntry }
  | { kind: "tools"; id: string; calls: ToolCallEntry[] }
  | { kind: "pending"; send: PendingSend }
  /** A compaction's divider: "summary" opens to its summary; "stubs" is a plain line. */
  | { kind: "divider"; id: string; entry: CompactionEntry; variant: "summary" | "stubs" };

/** A gap this long between rows starts a new timestamp row, as a new day does. */
export const TIMESTAMP_GAP_MS = 15 * 60_000;

export function toRows(entries: TranscriptEntry[], pending: PendingSend[]): Row[] {
  const rows: Row[] = [];
  let previous: number | null = null;
  const stamp = (at: number, key: string) => {
    if (previous == null || at - previous >= TIMESTAMP_GAP_MS || startOfDay(at) !== startOfDay(previous)) rows.push({ kind: "time", id: `time-${key}`, at });
    previous = at;
  };
  for (const entry of entries) {
    // A thread's copy of the chat it was made from is its context, not its conversation.
    if (entry.inherited === true) continue;
    // Drawn where its cut is, below.
    if (entry.kind === "compaction") continue;
    if (entry.kind === "tool-call") {
      const last = rows[rows.length - 1];
      if (last?.kind === "tools") {
        last.calls.push(entry);
        previous = entry.timestampMs;
      } else {
        stamp(entry.timestampMs, entry.id);
        rows.push({ kind: "tools", id: `tools-${entry.id}`, calls: [entry] });
      }
      continue;
    }
    if (entry.kind === "message" && entry.role === "assistant" && entry.content.length === 0 && (entry.reasoning ?? "").length === 0) continue;
    // What the box told the agent (a background task's end, a thread finishing) isn't part of the chat.
    if (entry.kind === "message" && entry.suppressed != null) continue;
    stamp(entry.timestampMs, entry.id);
    rows.push({ kind: "entry", entry });
  }
  for (const send of pending) {
    stamp(send.createdAt, send.clientNonce);
    rows.push({ kind: "pending", send });
  }
  return withDividers(rows, entries);
}

/** The entries a row shows (none for a timestamp or a message not sent yet). */
const rowEntries = (row: Row): TranscriptEntry[] => (row.kind === "entry" ? [row.entry] : row.kind === "tools" ? row.calls : []);

function withDividers(rows: Row[], entries: TranscriptEntry[]): Row[] {
  const own = entries.filter((entry): entry is CompactionEntry => entry.kind === "compaction" && entry.inherited !== true);
  if (own.length === 0) return rows;
  const loadedFrom = Math.min(...entries.map((entry) => entry.seq));
  /** Where a divider above the entry at `seq` goes: before the row holding the first entry from it on (and that row's timestamp). */
  const indexFor = (seq: number): number | null => {
    if (seq < loadedFrom) return null;
    const first = entries.filter((entry) => entry.seq >= seq).reduce<TranscriptEntry | null>((low, entry) => (low == null || entry.seq < low.seq ? entry : low), null);
    if (first == null || first.inherited === true) return null;
    let at = rows.findIndex((row) => rowEntries(row).some((entry) => entry.seq >= seq));
    if (at < 0) return null;
    if (at > 0 && rows[at - 1].kind === "time") at -= 1;
    return at;
  };
  const inserts = new Map<number, Row[]>();
  const put = (at: number, row: Row) => inserts.set(at, [...(inserts.get(at) ?? []), row]);
  // One per cut: the newest entry carrying it.
  const byCut = new Map<number, CompactionEntry>();
  for (const entry of own) {
    if (entry.keptFromSeq == null || entry.summary == null) continue;
    const seen = byCut.get(entry.keptFromSeq);
    if (seen == null || entry.seq > seen.seq) byCut.set(entry.keptFromSeq, entry);
  }
  const summaryAt = new Set<number>();
  // Newest first: where two cuts fall on one row, the newest summary's divider is the one drawn.
  for (const [cut, entry] of [...byCut].sort(([, a], [, b]) => b.seq - a.seq)) {
    const at = indexFor(cut);
    if (at == null || summaryAt.has(at)) continue;
    summaryAt.add(at);
    put(at, { kind: "divider", id: `divider-${entry.id}`, entry, variant: "summary" });
  }
  const newest = own.reduce((high, entry) => (entry.seq > high.seq ? entry : high));
  const stubsAt = indexFor(newest.stubBeforeSeq);
  if (stubsAt != null && !summaryAt.has(stubsAt)) put(stubsAt, { kind: "divider", id: `divider-stubs-${newest.id}`, entry: newest, variant: "stubs" });
  if (inserts.size === 0) return rows;
  return rows.flatMap((row, index) => [...(inserts.get(index) ?? []), row]);
}

export const rowKey = (row: Row) => (row.kind === "entry" ? row.entry.id : row.kind === "pending" ? row.send.clientNonce : row.id);
