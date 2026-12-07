// The usage log: what each model call used, for Settings → Usage. One JSON line per call in
// <dir>/<yyyy-mm>.jsonl, by the UTC month of its time. A row holds counts, names and times
// only: never message text, prompt text or tool arguments.
//
// A summary reads only the month files that overlap its range, and skips lines that don't parse.
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import type { UsageKind, UsageRow, UsageSummary, UsageTotals } from "../shared/model";

const MONTH_FILE = /^(\d{4})-(\d{2})\.jsonl$/;

const pad = (value: number) => String(value).padStart(2, "0");

/** "2026-12", the UTC month of `at`: the file its row goes in. */
const monthOf = (at: number) => {
  const date = new Date(at);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;
};

/** "2026-12-04", the day of `at` in the box's time zone. */
const dayOf = (at: number) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The file exists, isn't empty, and doesn't end with a newline. */
function endsCutOff(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return false;
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** A line that parsed into something with a row's shape. */
function isRow(value: unknown): value is UsageRow {
  if (typeof value !== "object" || value == null) return false;
  const row = value as Record<string, unknown>;
  return (
    isCount(row.at) &&
    typeof row.agentId === "string" &&
    typeof row.kind === "string" &&
    typeof row.provider === "string" &&
    typeof row.model === "string" &&
    isCount(row.input) &&
    isCount(row.output) &&
    isCount(row.cached) &&
    Array.isArray(row.tools)
  );
}

const zero = (): UsageTotals => ({ steps: 0, input: 0, output: 0, cached: 0 });

function add(totals: UsageTotals, row: UsageRow): void {
  totals.steps += 1;
  totals.input += row.input;
  totals.output += row.output;
  totals.cached += row.cached;
}

/** The groups as a list, the most tokens first. */
function byTokens<K extends string, V extends string>(groups: Map<V, UsageTotals>, key: K): Array<UsageTotals & Record<K, V>> {
  return [...groups.entries()]
    .sort(([, a], [, b]) => b.input + b.output - (a.input + a.output))
    .map(([value, totals]) => ({ [key]: value, ...totals }) as UsageTotals & Record<K, V>);
}

export class UsageLog {
  constructor(private readonly dir: string) {}

  /**
   * Appends the row to its month's file. A file whose last line was cut off (a crash mid-append)
   * gets its newline first, so this row starts a line of its own. Throws when it can't be written:
   * the caller decides what that means.
   */
  append(row: UsageRow): void {
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, `${monthOf(row.at)}.jsonl`);
    appendFileSync(file, `${endsCutOff(file) ? "\n" : ""}${JSON.stringify(row)}\n`);
  }

  /** The rows with `sinceMs <= at < untilMs`, summed. */
  summary(sinceMs: number, untilMs: number): UsageSummary {
    const totals = zero();
    const agents = new Map<string, UsageTotals>();
    const days = new Map<string, UsageTotals>();
    const kinds = new Map<UsageKind, UsageTotals>();
    const models = new Map<string, UsageTotals>();
    const tools = new Map<string, number>();
    const group = <V>(groups: Map<V, UsageTotals>, value: V, row: UsageRow) => {
      let entry = groups.get(value);
      if (entry == null) groups.set(value, (entry = zero()));
      add(entry, row);
    };
    for (const row of this.rows(sinceMs, untilMs)) {
      add(totals, row);
      group(agents, row.agentId, row);
      group(days, dayOf(row.at), row);
      group(kinds, row.kind, row);
      group(models, `${row.provider}:${row.model}`, row);
      for (const name of row.tools) if (typeof name === "string") tools.set(name, (tools.get(name) ?? 0) + 1);
    }
    return {
      totals,
      byAgent: byTokens(agents, "agentId"),
      byDay: [...days.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([day, sums]) => ({ day, ...sums })),
      byKind: byTokens(kinds, "kind"),
      byModel: byTokens(models, "model"),
      tools: [...tools.entries()].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0)).map(([name, calls]) => ({ name, calls })),
    };
  }

  /** The rows in range, from the month files that overlap it. */
  private *rows(sinceMs: number, untilMs: number): Generator<UsageRow> {
    let files: string[];
    try {
      files = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const file of files.sort()) {
      const month = MONTH_FILE.exec(file);
      if (month == null) continue;
      const start = Date.UTC(Number(month[1]), Number(month[2]) - 1, 1);
      const end = Date.UTC(Number(month[1]), Number(month[2]), 1);
      if (end <= sinceMs || start >= untilMs) continue;
      let text: string;
      try {
        text = readFileSync(join(this.dir, file), "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (line.trim().length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (isRow(parsed) && parsed.at >= sinceMs && parsed.at < untilMs) yield parsed;
      }
    }
  }
}
