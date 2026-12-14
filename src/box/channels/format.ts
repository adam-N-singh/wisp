// Turns a bot's Markdown reply into WhatsApp's own text format and cuts long
// text into messages WhatsApp accepts. A reply is untrusted text as far as
// formatting goes: whatever it holds (unclosed fences, unbalanced emphasis,
// very long lines, huge tables), these functions return a valid string in
// time linear in its length, and never split a surrogate pair or, where a
// cut can avoid it, a grapheme.

export const WHATSAPP_MAX_TEXT = 4_096;

const FENCE_MARK = "```";
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// ---- Markdown to WhatsApp ----

/**
 * WhatsApp's formatting from Markdown, outside code spans and fenced code:
 * bold `*x*`, italic `_x_`, strike `~x~`, a heading as a bold line, a link as
 * `text (url)`, a bullet as `•`, a table as aligned rows in a code block, and a
 * fence without its language. Anything that does not parse is left as written.
 *
 * Size bound: the output is at most 5 × the input's length + 4 units, plus
 * TABLE_PADDED_MAX for the whole call, and the time taken is linear in the
 * input and the output. No line conversion lengthens a line; a table (at least
 * five units of Markdown) writes at most 3 × its source + 8, except a table
 * padded past that, which writes its padded rows + 8, and all such tables of
 * one call share TABLE_PADDED_MAX (see renderTable); closing an unclosed fence
 * adds four.
 */
export function toWhatsAppText(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").replace(/\u0000/g, "�").split("\n");
  const out: string[] = [];
  const allowance: PaddingAllowance = { left: TABLE_PADDED_MAX };
  let fence: { char: string; length: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        out.push(FENCE_MARK);
        fence = null;
      } else {
        out.push(line);
      }
      continue;
    }
    const open = openingFence(line);
    if (open) {
      fence = open;
      out.push(FENCE_MARK);
      continue;
    }
    if (i + 1 < lines.length && line.includes("|") && isTableSeparator(lines[i + 1])) {
      let end = i + 2;
      while (end < lines.length && lines[end].trim() !== "" && lines[end].includes("|") && !openingFence(lines[end])) end++;
      // Pushed one by one: spreading a long table into push() overflows the stack.
      let source = 0;
      for (let k = i; k < end; k++) source += lines[k].length + 1;
      for (const row of renderTable([lines[i], ...lines.slice(i + 2, end)], source, allowance)) out.push(row);
      i = end - 1;
      continue;
    }
    out.push(convertLine(line));
  }
  if (fence) out.push(FENCE_MARK);
  return out.join("\n");
}

function openingFence(line: string): { char: string; length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  // A backtick fence's info string cannot hold a backtick (so "```x```" is inline code).
  if (match[1][0] === "`" && match[2].includes("`")) return null;
  return { char: match[1][0], length: match[1].length };
}

/** A delimiter row such as `| --- | :-: |`, checked without a regex so a huge row stays linear. */
function isTableSeparator(line: string): boolean {
  if (!line.includes("|") || !line.includes("-")) return false;
  for (const char of line) if (!"|-: \t".includes(char)) return false;
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|")) row = row.slice(0, -1);
  return row.split("|").every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/**
 * Padding a table may write at most this many units per unit of its Markdown
 * (all its lines, the delimiter row included) without using the call's
 * TABLE_PADDED_MAX allowance; a table padded past that is paid for from the
 * allowance. Padding fills every row to the widest row's column count and every
 * cell to its column's width, so a wide table of short rows would otherwise
 * grow as columns × rows.
 */
const TABLE_PADDING_FACTOR = 3;
/**
 * The units one call of toWhatsAppText may spend on tables padded past
 * TABLE_PADDING_FACTOR × their source, all such tables together, so a small
 * wide table still aligns while a reply of many of them stays bounded.
 */
const TABLE_PADDED_MAX = 20_000;

/** What is left of one call's TABLE_PADDED_MAX. */
interface PaddingAllowance {
  left: number;
}

/**
 * A table's rows in a ``` block. Padded and aligned when that output stays
 * within TABLE_PADDING_FACTOR times `sourceLength`, which uses none of
 * `allowance`; past that, padded when what is left of `allowance` covers the
 * padded rows, which are then taken out of it; otherwise each row's own cells,
 * unpadded, in order. An unpadded row is at most three units per unit of its
 * line (a cell never grows, and each ` │ ` stands for one `|`), so a table's
 * output is at most 3 × its source + 8, or, padded from the allowance, the
 * units taken from it + 8.
 */
function renderTable(rows: string[], sourceLength: number, allowance: PaddingAllowance): string[] {
  const cells = rows.map((row) => splitCells(row).map((cell) => inline(cell, "plain")));
  const sizes = cells.map((row) => row.map(graphemeLength));
  // Plain loops: spreading one argument per row into Math.max overflows the stack on a long table.
  let columns = 0;
  for (const row of cells) columns = Math.max(columns, row.length);
  const widths = new Array<number>(columns).fill(0);
  for (const row of sizes) row.forEach((size, c) => (widths[c] = Math.max(widths[c], size)));
  // The padded output's length, worked out per cell rather than per column so it stays linear.
  let fixed = 3 * (columns - 1);
  for (let c = 0; c < columns - 1; c++) fixed += widths[c];
  let padded = 0;
  cells.forEach((row, r) => {
    padded += fixed + 1;
    row.forEach((cell, c) => (padded += c === columns - 1 ? cell.length : cell.length - sizes[r][c]));
  });
  if (padded > TABLE_PADDING_FACTOR * sourceLength) {
    if (padded > allowance.left) return [FENCE_MARK, ...cells.map((row) => row.join(" │ ").trimEnd()), FENCE_MARK];
    allowance.left -= padded;
  }
  const lines = cells.map((row, r) => {
    const parts: string[] = [];
    for (let c = 0; c < columns; c++) {
      const cell = row[c] ?? "";
      parts.push(c === columns - 1 ? cell : cell + " ".repeat(widths[c] - (sizes[r][c] ?? 0)));
    }
    return parts.join(" │ ").trimEnd();
  });
  return [FENCE_MARK, ...lines, FENCE_MARK];
}

/** A row's cells. A pipe inside a code span or escaped as `\|` does not split a cell. */
function splitCells(row: string): string[] {
  let text = row.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const cells: string[] = [];
  let start = 0;
  let inCode = false;
  for (let k = 0; k < text.length; k++) {
    const char = text[k];
    if (char === "\\") k++;
    else if (char === "`") inCode = !inCode;
    else if (char === "|" && !inCode) {
      cells.push(text.slice(start, k).trim());
      start = k + 1;
    }
  }
  cells.push(text.slice(start).trim());
  return cells;
}

function convertLine(line: string): string {
  // A thematic break ("* * *", "---") is not a bullet.
  if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) return line;
  const heading = /^ {0,3}#{1,6}(?=[ \t]|$)/.exec(line);
  if (heading) {
    const text = inline(line.slice(heading[0].length).trim().replace(/(^|[ \t])#+$/, "").trim(), "plain");
    return text ? `*${text}*` : line;
  }
  const bullet = /^([ \t]*)[-*+][ \t]+(.*)$/.exec(line);
  if (bullet) return `${bullet[1]}• ${inline(bullet[2], "whatsapp")}`;
  return inline(line, "whatsapp");
}

/** `whatsapp` writes WhatsApp's emphasis marks; `plain` drops them (inside a heading's bold or a table's code block). */
type InlineMode = "whatsapp" | "plain";

/**
 * One line's inline Markdown. Code spans, escaped characters and addresses are
 * held aside as `\u0000n\u0000` (the input has no NUL) so emphasis is never
 * read inside them, then put back.
 */
function inline(text: string, mode: InlineMode): string {
  // Fast path: without these characters there is nothing to convert (most table cells).
  if (!/[`\\[\]<*_~:]/.test(text)) return text;
  // The input cannot forge a placeholder: toWhatsAppText replaces every NUL before any line reaches here.
  const held: string[] = [];
  const restore = (value: string): string => value.replace(/\u0000(\d+)\u0000/g, (_m, n: string) => held[Number(n)] ?? "");
  // A held value is expanded as it is held (an address may contain an escape or a code span held
  // earlier), so no held value holds a placeholder and one restore at the end is enough.
  const hold = (value: string): string => `\u0000${held.push(restore(value)) - 1}\u0000`;
  let s = holdCodeSpans(text, mode, hold);
  s = s.replace(/\\([!-/:-@[-`{-~])/g, (_m, char: string) => hold(char));
  s = s.replace(
    /!\[([^[\]]*)\]\(\s*<?((?:[^\s()<>]|\([^\s()<>]*\))+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g,
    (_m, alt: string, url: string) => (alt.trim() ? `${alt.trim()} (${hold(url)})` : hold(url)),
  );
  s = s.replace(
    /\[([^[\]]*)\]\(\s*<?((?:[^\s()<>]|\([^\s()<>]*\))+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g,
    (_m, label: string, url: string) => {
      const text = restore(label.trim());
      return text === "" || text === restore(url) ? hold(url) : `${label} (${hold(url)})`;
    },
  );
  s = s.replace(/<((?:https?|ftp):\/\/[^\s<>]+|mailto:[^\s<>]+)>/gi, (_m, url: string) => hold(url));
  s = s.replace(/\b(?:https?|ftp):\/\/[^\s<>\u0000]+/gi, (url) => {
    // Emphasis marks and sentence punctuation right after an address are not part of it.
    // A backward loop, not a regex: an unanchored `[...]+$` rescans a long run from every position.
    let end = url.length;
    while (end > 0 && URL_TRAILING.includes(url[end - 1])) end--;
    return hold(url.slice(0, end)) + url.slice(end);
  });
  s = convertEmphasis(s, mode);
  return restore(s);
}

const URL_TRAILING = "*_~.,;:!?'\"";

/** Holds each code span (a backtick run closed by the next run of the same length). Unclosed runs stay literal. */
function holdCodeSpans(text: string, mode: InlineMode, hold: (value: string) => string): string {
  const runs = [...text.matchAll(/`+/g)].map((m) => ({ start: m.index, length: m[0].length }));
  if (runs.length < 2) return text;
  // The indexes of the runs of each length, and how far each list has been passed.
  const byLength = new Map<number, number[]>();
  runs.forEach((run, index) => {
    const same = byLength.get(run.length);
    if (same) same.push(index);
    else byLength.set(run.length, [index]);
  });
  const next = new Map<number, number>();
  let out = "";
  let pos = 0;
  let i = 0;
  while (i < runs.length) {
    const open = runs[i];
    const same = byLength.get(open.length) ?? [];
    let p = next.get(open.length) ?? 0;
    while (p < same.length && same[p] <= i) p++;
    next.set(open.length, p);
    if (p >= same.length) {
      i++;
      continue;
    }
    const close = runs[same[p]];
    const content = text.slice(open.start + open.length, close.start);
    out += text.slice(pos, open.start) + hold(mode === "plain" ? content.trim() : text.slice(open.start, close.start + close.length));
    pos = close.start + close.length;
    i = same[p] + 1;
  }
  return out + text.slice(pos);
}

interface DelimiterRun {
  start: number;
  length: number;
  char: string;
  canOpen: boolean;
  canClose: boolean;
}

/**
 * Pairs runs of `*`, `_` and `~` of equal length, each closer with the nearest
 * open run, in one pass: `***x***` is bold italic, `**x**`/`__x__` bold,
 * `*x*`/`_x_` italic, `~~x~~` strike. A run opens only before a non-space and
 * closes only after one; `_` never opens or closes inside a word. Unpaired runs
 * stay as written.
 */
function convertEmphasis(s: string, mode: InlineMode): string {
  const runs: DelimiterRun[] = [];
  for (const m of s.matchAll(/\*+|_+|~+/g)) {
    const before = s[m.index - 1] ?? " ";
    const after = s[m.index + m[0].length] ?? " ";
    const char = m[0][0];
    let canOpen = !/\s/.test(after);
    let canClose = !/\s/.test(before);
    if (char === "_") {
      canOpen &&= !/[\p{L}\p{N}]/u.test(before);
      canClose &&= !/[\p{L}\p{N}]/u.test(after);
    }
    runs.push({ start: m.index, length: m[0].length, char, canOpen, canClose });
  }
  const open = new Map<string, DelimiterRun[]>();
  const marks = new Map<DelimiterRun, string>();
  for (const run of runs) {
    if (run.length > (run.char === "~" ? 2 : 3)) continue;
    const key = run.char + run.length;
    const stack = open.get(key) ?? [];
    open.set(key, stack);
    const opener = run.canClose ? stack.pop() : undefined;
    if (opener) {
      const [before, after] = emphasisMarks(run, mode);
      marks.set(opener, before);
      marks.set(run, after);
    } else if (run.canOpen) {
      stack.push(run);
    }
  }
  if (marks.size === 0) return s;
  let out = "";
  let pos = 0;
  for (const run of runs) {
    const mark = marks.get(run);
    if (mark === undefined) continue;
    out += s.slice(pos, run.start) + mark;
    pos = run.start + run.length;
  }
  return out + s.slice(pos);
}

function emphasisMarks(run: DelimiterRun, mode: InlineMode): [string, string] {
  if (mode === "plain") return ["", ""];
  if (run.char === "~") return ["~", "~"];
  if (run.length === 3) return ["*_", "_*"];
  if (run.length === 2) return ["*", "*"];
  return ["_", "_"];
}

function graphemeLength(text: string): number {
  // Fast path: printable ASCII is one grapheme per unit.
  if (/^[\x20-\x7e]*$/.test(text)) return text.length;
  let count = 0;
  for (const _ of graphemes.segment(text)) count++;
  return count;
}

// ---- Chunking ----

/**
 * Cuts text into chunks of at most `max` UTF-16 units: at the last blank line
 * before the limit, else the last newline, else the last space, else at the
 * limit (moved back to a grapheme boundary, or at least a code point boundary).
 * A cut inside a ``` block closes the block at the end of the chunk and reopens
 * it at the start of the next; both fences count toward the limit. A chunk
 * never ends right after an opening fence: that fence starts the next chunk.
 * Chunks are trimmed and never empty.
 */
export function chunkText(text: string, max: number = WHATSAPP_MAX_TEXT): string[] {
  const limit = Math.max(1, Math.floor(max));
  // Closing and reopening a block costs eight units; below this there is no room for code between them.
  const fences = limit >= 16;
  const closing = `\n${FENCE_MARK}`;
  const reopening = `${FENCE_MARK}\n`;
  const chunks: string[] = [];
  const source = text.replace(/\r\n?/g, "\n").trim();
  // The unsent text is `source` from `pos`, after a reopened fence when `reopened`. Each chunk looks only
  // at a window of it (the limit plus what a grapheme cut needs past it), so the whole is never copied per chunk.
  let pos = 0;
  let reopened = false;
  const skipWhitespace = (from: number): number => {
    while (from < source.length && /\s/.test(source[from])) from++;
    return from;
  };
  while (true) {
    const prefix = reopened ? reopening : "";
    if (prefix.length + source.length - pos <= limit) {
      const last = (prefix + source.slice(pos)).trim();
      if (last) chunks.push(last);
      return chunks;
    }
    const rest = prefix + source.slice(pos, pos + limit + 66 - prefix.length);
    // A chunk that starts with a fence line must hold more than that line, or a reopened block would never shrink.
    const floor = fences ? (/^```[ \t]*\n/.exec(rest)?.[0].length ?? 0) : 0;
    let cut = findCut(rest, limit, floor);
    let inside = fences && insideFence(rest.slice(0, cut));
    if (inside) {
      cut = findCut(rest, limit - closing.length, floor);
      inside = insideFence(rest.slice(0, cut));
    }
    if (inside) {
      // A chunk never ends right after an opening fence: when the block opens on the chunk's last line, the
      // chunk ends before that line and the fence starts the next one.
      const raw = rest.slice(0, cut).trimEnd();
      const fenceAt = raw.lastIndexOf("\n") + 1;
      const before = raw.slice(0, fenceAt);
      if (/^ {0,3}```[ \t]*$/.test(raw.slice(fenceAt)) && before.trim() !== "" && !insideFence(before)) {
        chunks.push(before.trim());
        reopened = false;
        pos += fenceAt - prefix.length;
        continue;
      }
    }
    const head = rest.slice(0, cut).trim();
    let next = pos + cut - prefix.length;
    if (inside) {
      chunks.push(head + closing);
      while (source[next] === "\n") next++;
      // When the block's own closing fence comes next, it ends here rather than opening an empty block.
      const ownClose = / {0,3}```[ \t]*(?:\n|$)/y;
      ownClose.lastIndex = next;
      const match = ownClose.exec(source);
      reopened = !match;
      if (match) next = skipWhitespace(next + match[0].length);
    } else {
      if (head) chunks.push(head);
      reopened = false;
      next = skipWhitespace(next);
    }
    pos = next;
  }
}

/** Where to cut `text` so the first part has at most `budget` units and, where possible, more than `floor`. */
function findCut(text: string, budget: number, floor: number): number {
  for (const separator of ["\n\n", "\n", " "]) {
    const at = text.lastIndexOf(separator, budget);
    if (at > floor) return at;
  }
  // A hard cut: the last grapheme boundary within the budget. Only the text just past it affects where boundaries fall.
  let best = 0;
  for (const { index } of graphemes.segment(text.slice(0, budget + 64))) {
    if (index > budget) break;
    if (index > floor) best = index;
  }
  if (best > 0) return best;
  // One grapheme longer than the budget (or a floor past it): cut between code points.
  const splitsPair = /[\uD800-\uDBFF]/.test(text[budget - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[budget] ?? "");
  const at = splitsPair ? budget - 1 : budget;
  // A limit too small for one character still makes progress, one whole code point at a time.
  return at > 0 ? at : String.fromCodePoint(text.codePointAt(0) ?? 0).length;
}

/**
 * Whether the text ends inside a ``` block. Only a bare fence line counts, the
 * only fence toWhatsAppText emits; a line that starts with inline ```code``` is
 * prose. WhatsApp cannot nest blocks, so a bare ``` inside a block (as a
 * four-backtick or ~~~ block may carry) ends it there, and is counted so.
 */
function insideFence(text: string): boolean {
  let inside = false;
  for (const line of text.split("\n")) if (/^ {0,3}```[ \t]*$/.test(line)) inside = !inside;
  return inside;
}
