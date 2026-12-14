import assert from "node:assert/strict";
import { test } from "node:test";
import { WHATSAPP_MAX_TEXT, chunkText, toWhatsAppText } from "../../src/box/channels/format";

/** A header and delimiter row of n cells, then n one-cell rows: padding it in full would be n × n. */
function wideShortTable(n: number): string {
  return "|" + "a|".repeat(n) + "\n|" + "-|".repeat(n) + "\n" + "|a\n".repeat(n);
}

/** True when the string holds a high surrogate without its low half, or a low half on its own. */
function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

test("bold, italic, strike and headings", () => {
  assert.equal(toWhatsAppText("## Plan\n**Do** it _now_, ~~later~~"), "*Plan*\n*Do* it _now_, ~later~");
});
test("links keep their address", () => {
  assert.equal(toWhatsAppText("See [the docs](https://x.dev/a) or <https://x.dev>"), "See the docs (https://x.dev/a) or https://x.dev");
  assert.equal(toWhatsAppText("[https://x.dev](https://x.dev)"), "https://x.dev");
});
test("code is left alone", () => {
  assert.equal(toWhatsAppText("Run `a **b** c`\n```ts\nconst x = **1**;\n```"), "Run `a **b** c`\n```\nconst x = **1**;\n```");
});
test("a table becomes aligned monospace rows", () => {
  assert.equal(toWhatsAppText("| Name | Qty |\n| --- | --- |\n| Apples | 3 |\n| Kiwi | 12 |"),
    "```\nName   │ Qty\nApples │ 3\nKiwi   │ 12\n```");
});
test("bullets", () => { assert.equal(toWhatsAppText("- one\n* two"), "• one\n• two"); });

test("short text is one chunk", () => { assert.deepEqual(chunkText("hello"), ["hello"]); });
test("a long text is cut on a paragraph break", () => {
  const a = "a".repeat(60), b = "b".repeat(60);
  assert.deepEqual(chunkText(`${a}\n\n${b}`, 100), [a, b]);
});
test("no paragraph break: cut on a space, never inside a word", () => {
  const chunks = chunkText("word ".repeat(50).trim(), 32);
  assert.ok(chunks.every((c) => c.length <= 32 && !c.startsWith(" ") && c.split(" ").every((w) => w === "word")));
  assert.equal(chunks.join(" "), "word ".repeat(50).trim());
});
test("a cut inside a code block closes and reopens it", () => {
  const chunks = chunkText("```\n" + "line\n".repeat(30) + "```", 60);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.startsWith("```") && c.endsWith("```") && c.length <= 60));
});
test("one unbroken run longer than the limit is cut at the limit", () => {
  assert.deepEqual(chunkText("x".repeat(25), 10), ["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
});

// ---- Further rules ----

test("__bold__, ***both*** and images", () => {
  assert.equal(toWhatsAppText("__bold__ and ***both***"), "*bold* and *_both_*");
  assert.equal(toWhatsAppText("![a cat](https://x.dev/cat.png)"), "a cat (https://x.dev/cat.png)");
  assert.equal(toWhatsAppText("![](https://x.dev/cat.png)"), "https://x.dev/cat.png");
});
test("headings of any level, with closing hashes and inner emphasis, become one bold line", () => {
  assert.equal(toWhatsAppText("# One\n###### Six ##\n### **Already** bold"), "*One*\n*Six*\n*Already bold*");
  assert.equal(toWhatsAppText("#hashtag stays"), "#hashtag stays");
});
test("underscores inside words and addresses are not emphasis", () => {
  assert.equal(toWhatsAppText("call my_var_name"), "call my_var_name");
  assert.equal(toWhatsAppText("see https://x.dev/a_b_c and [doc](https://x.dev/*x*)"), "see https://x.dev/a_b_c and doc (https://x.dev/*x*)");
});
test("escaped characters stay literal", () => {
  assert.equal(toWhatsAppText("2 \\* 3 \\* 4 and \\_x\\_"), "2 * 3 * 4 and _x_");
});
test("a fence of tildes or more backticks loses its language and its content is untouched", () => {
  assert.equal(toWhatsAppText("~~~python\n# not a heading\n- not a bullet\n~~~"), "```\n# not a heading\n- not a bullet\n```");
  assert.equal(toWhatsAppText("````md\n```\ninner\n```\n````"), "```\n```\ninner\n```\n```");
});
test("a table cell loses its emphasis, keeps its link address, and a short row is filled", () => {
  assert.equal(
    toWhatsAppText("| Item | Link | Note |\n|:--|:-:|--:|\n| **A** | [x](https://x.dev) |\n| `B` | y | z |"),
    "```\nItem │ Link              │ Note\nA    │ x (https://x.dev) │\nB    │ y                 │ z\n```",
  );
});
test("a pipe in a code span or escaped does not split a cell", () => {
  assert.equal(toWhatsAppText("| a | b |\n|---|---|\n| `x|y` | 1\\|2 |"), "```\na   │ b\nx|y │ 1|2\n```");
});
test("nested lists keep their indent", () => {
  assert.equal(toWhatsAppText("- one\n  - two\n    * three\n1. **four**"), "• one\n  • two\n    • three\n1. *four*");
});
test("a thematic break is not a bullet", () => {
  assert.equal(toWhatsAppText("* * *\n---"), "* * *\n---");
});

// ---- Untrusted input: never throw, never hang, never produce an invalid string ----

test("an unclosed fence is closed at the end", () => {
  assert.equal(toWhatsAppText("text\n```js\nconst a = **1**;"), "text\n```\nconst a = **1**;\n```");
});
test("unbalanced emphasis is left as it was", () => {
  assert.equal(toWhatsAppText("**bold and *it"), "**bold and *it");
  assert.equal(toWhatsAppText("a ** b ~~ c __ d"), "a ** b ~~ c __ d");
  assert.equal(toWhatsAppText("`unclosed code **x**"), "`unclosed code *x*");
});
test("raw HTML passes through as text", () => {
  assert.equal(toWhatsAppText("<div>**hi**</div><br>"), "<div>*hi*</div><br>");
});
test("CRLF and NUL in the input are handled", () => {
  assert.equal(toWhatsAppText("**a**\r\n- b\u0000c"), "*a*\n• b�c");
});
test("emoji and characters outside the basic plane survive conversion", () => {
  const out = toWhatsAppText("**😀 𝔘𝔫𝔦**\n| 👨‍👩‍👧 | 𝟙 |\n|---|---|\n| a | b |");
  // Widths count graphemes, so the family emoji is one wide.
  assert.equal(out, "*😀 𝔘𝔫𝔦*\n```\n👨‍👩‍👧 │ 𝟙\na │ b\n```");
  assert.ok(!hasLoneSurrogate(out));
});
test("pathological input finishes quickly", () => {
  const inputs = [
    "**".repeat(100_000),
    "*a".repeat(100_000),
    "_a b_".repeat(40_000),
    "[".repeat(100_000) + "](",
    "![".repeat(50_000),
    "<https:".repeat(30_000),
    "`".repeat(1) + "``a".repeat(60_000),
    "https://" + "x".repeat(200_000),
    "[a](" + "x".repeat(200_000),
    "# " + " \t".repeat(100_000) + "x",
    "- ".repeat(100_000) + "x",
    "| a |\n" + "|-".repeat(100_000) + "|x",
    "x".repeat(300_000),
    "```\n".repeat(50_000),
    "https://x" + ".".repeat(300_000) + "a",
    "see https://x" + "*".repeat(300_000) + "a",
    "https://x" + "_~,;:!?'\"".repeat(30_000),
    "|a|\n|-|\n" + "|a\n".repeat(150_000),
    "\\".repeat(300_000),
    "|".repeat(300_000),
    "| a |\n|---|\n" + "|".repeat(300_000),
    wideShortTable(4_000),
    wideShortTable(16_000),
    // Rows of very different cell counts.
    "|a|\n|-|\n" + Array.from({ length: 3_000 }, (_, i) => "|" + "b|".repeat(i % 97 === 0 ? 2_000 : 1)).join("\n"),
    // One enormous cell among many empty ones.
    "|a|b|c|\n|-|-|-|\n" + "|||\n".repeat(20_000) + "|" + "z".repeat(100_000) + "||",
    // Thousands of columns and thousands of rows.
    "|" + "h|".repeat(2_000) + "\n|" + "-|".repeat(2_000) + "\n" + ("|" + "c|".repeat(2_000) + "\n").repeat(2_000),
  ];
  for (const input of inputs) {
    const name = JSON.stringify(input.slice(0, 16));
    let started = Date.now();
    const out = toWhatsAppText(input);
    assert.equal(typeof out, "string");
    assert.ok(Date.now() - started < 3_000, `toWhatsAppText too slow on ${name}`);
    assert.ok(out.length <= 5 * input.length + 4, `output of ${out.length} units for ${input.length} of input on ${name}`);
    assert.ok(!out.includes("\u0000"), `NUL in the output for ${name}`);
    started = Date.now();
    const chunks = chunkText(out);
    assert.ok(Date.now() - started < 3_000, `chunkText too slow on ${name}`);
    assert.ok(chunks.every((c) => c.length > 0 && c.length <= WHATSAPP_MAX_TEXT));
  }
});
test("a table is padded when that takes at most 3 × its source, or when the reply's 20,000-unit allowance covers it", () => {
  // Padded, this is more than 3 × its source but far below 20,000 units.
  const input = "|" + "a|".repeat(10) + "\n|" + "-|".repeat(10) + "\n|x|y\n" + "|a\n".repeat(9).trimEnd();
  const out = toWhatsAppText(input);
  assert.ok(out.length > 3 * input.length);
  assert.equal(out, "```\n" + Array(10).fill("a").join(" │ ") + "\nx │ y" + " │  ".repeat(7) + " │\n" + ("a" + " │  ".repeat(8) + " │\n").repeat(9) + "```");
});
test("a table too wide to pad within the bound is written unpadded, every cell kept, in order", () => {
  // Padded, this would be more than 3 × its source and more than 20,000 units.
  const input = "|" + "a|".repeat(200) + "\n|" + "-|".repeat(200) + "\n|x|y\n" + "|a\n".repeat(199).trimEnd();
  assert.equal(toWhatsAppText(input), "```\n" + Array(200).fill("a").join(" │ ") + "\nx │ y\n" + "a\n".repeat(199) + "```");
  // The reviewer's shape stays within the bound and keeps all its rows.
  const wide = wideShortTable(4_000).trimEnd();
  const out = toWhatsAppText(wide);
  assert.ok(out.length <= 5 * wide.length + 4);
  // A fence, the header, 4,000 rows, a fence.
  assert.equal(out.split("\n").length, 4_003);
  assert.ok(out.split("\n").slice(2, -1).every((row) => row === "a"));
});
/** The rows of each ``` block in the output, without its fences. */
function blocks(out: string): string[][] {
  const found: string[][] = [];
  let open: string[] | null = null;
  for (const line of out.split("\n")) {
    if (line === "```") {
      if (open) found.push(open);
      open = open ? null : [];
    } else open?.push(line);
  }
  return found;
}
/** The units a block's rows take, each with its line break. */
const units = (rows: string[]) => rows.reduce((n, row) => n + row.length + 1, 0);
/** Ten columns, nine short rows: padded, more than 3 × its source, and a few hundred units. */
const SMALL_WIDE = "|" + "a|".repeat(10) + "\n|" + "-|".repeat(10) + "\n|x|y\n" + "|a\n".repeat(9).trimEnd();
const SMALL_WIDE_PADDED = Array(10).fill("a").join(" │ ") + "\nx │ y" + " │  ".repeat(7) + " │\n" + ("a" + " │  ".repeat(8) + " │\n").repeat(9);

test("a reply's tables share one allowance of 20,000 units for padding past 3 × their source", () => {
  // One small wide table still pads.
  assert.equal(toWhatsAppText(SMALL_WIDE), "```\n" + SMALL_WIDE_PADDED + "```");

  // 30 wide short tables, each a few thousand units padded: the first ones pad until the allowance is
  // used up, the rest are written unpadded; a table within 3 × its source still pads after that, and
  // a later small one pads with what is left.
  const wide = Array.from({ length: 30 }, () => wideShortTable(30).trimEnd());
  const aligned = "| Name | Qty |\n| --- | --- |\n| Apples | 3 |\n| Kiwi | 12 |";
  const input = [...wide, aligned, SMALL_WIDE].join("\n\n");
  const out = toWhatsAppText(input);
  assert.ok(out.length <= 5 * input.length + 4 + 20_000, `output of ${out.length} units for ${input.length} of input`);
  const tables = blocks(out);
  assert.equal(tables.length, 32);
  const padded = tables.slice(0, 30).map((rows) => rows.slice(1).every((row) => row.startsWith("a │")));
  const unpadded = tables.slice(0, 30).map((rows) => rows.slice(1).every((row) => row === "a"));
  const first = padded.indexOf(false);
  assert.ok(first > 0, "the first tables are padded");
  assert.ok(padded.slice(first).every((on) => !on) && unpadded.slice(first).every((on) => on), "and every one after them is unpadded");
  // The allowance is 20,000: the padded tables' rows take no more, and one more such table would not have fitted.
  const spent = tables.slice(0, first).reduce((n, rows) => n + units(rows), 0);
  assert.ok(spent <= 20_000, `${spent} units padded`);
  assert.ok(spent + units(tables[0]) > 20_000, `${spent} units padded, and one more table of ${units(tables[0])} would have fitted`);
  assert.deepEqual(tables[30], ["Name   │ Qty", "Apples │ 3", "Kiwi   │ 12"]);
  assert.equal(tables[31].join("\n") + "\n", SMALL_WIDE_PADDED);
});

test("a table padded within 3 × its source takes nothing from the allowance", () => {
  const wide = Array.from({ length: 30 }, () => wideShortTable(30).trimEnd());
  const aligned = "| Name | Qty |\n| --- | --- |\n| Apples | 3 |\n| Kiwi | 12 |";
  const paddedWide = (out: string) => blocks(out).filter((rows) => rows.length > 2 && rows.slice(1).every((row) => row.startsWith("a │"))).length;
  const alone = paddedWide(toWhatsAppText(wide.join("\n\n")));
  // 200 aligned tables first, padded, about 8,000 units in all.
  const out = toWhatsAppText([...Array<string>(200).fill(aligned), ...wide].join("\n\n"));
  assert.equal(blocks(out).filter((rows) => rows[1] === "Apples │ 3").length, 200);
  assert.ok(alone > 0);
  assert.equal(paddedWide(out), alone, "as many wide tables pad after them as without them");
});

test("an address holding an escape or a code span comes out whole, with no placeholder left", () => {
  assert.equal(toWhatsAppText("[a](https://x.dev/a\\_b)"), "a (https://x.dev/a_b)");
  assert.equal(toWhatsAppText("<https://x.dev/a\\_b>"), "https://x.dev/a_b");
  assert.equal(toWhatsAppText("[a](https://x.dev/`x`)"), "a (https://x.dev/`x`)");
  assert.equal(toWhatsAppText("![`c`](https://x.dev/`c`)"), "`c` (https://x.dev/`c`)");
  assert.equal(toWhatsAppText("[https://x.dev/a\\_b](https://x.dev/a\\_b)"), "https://x.dev/a_b");
  const cell = toWhatsAppText("| l |\n|---|\n| [a](https://x.dev/a\\_b) |");
  assert.equal(cell, "```\nl\na (https://x.dev/a_b)\n```");
});
test("input cannot forge a placeholder", () => {
  for (const input of ["\u00000\u0000", "a\u00001\u0000b `c` \\_", "[x](https://x.dev/\u00000\u0000) `y`", "| \u00000\u0000 | `z` |\n|---|---|\n| a | b |"]) {
    const out = toWhatsAppText(input);
    assert.ok(!out.includes("\u0000"), JSON.stringify(out));
    // A forged placeholder never turns into a held value such as the code span.
    assert.ok(!/�`|�_/.test(out), JSON.stringify(out));
  }
  assert.equal(toWhatsAppText("\u00000\u0000 `c`"), "�0� `c`");
});
test("a line that starts with inline code is prose, not a fence, for chunking", () => {
  const prose = "```npm ci``` is the command\n\n" + Array.from({ length: 6 }, (_, i) => `Paragraph ${i} ${"word ".repeat(8)}`.trim()).join("\n\n");
  const chunks = chunkText(prose, 60);
  assert.ok(chunks.length > 1);
  assert.equal(chunks[0], "```npm ci``` is the command");
  assert.ok(chunks.slice(1).every((c) => !c.includes("```")), JSON.stringify(chunks));
});
test("a bare fence inside a four-backtick block ends the block when chunking, as WhatsApp shows it", () => {
  // WhatsApp cannot nest blocks: the inner ``` closes it, so the text between the inner fences is prose.
  const out = toWhatsAppText("````\n```\ninner\n```\n````");
  const chunks = chunkText(out + "\n" + "tail ".repeat(20).trim(), 40);
  assert.ok(chunks.every((c) => c.length <= 40 && (c.match(/^```[ \t]*$/gm)?.length ?? 0) % 2 === 0), JSON.stringify(chunks));
});
test("a huge table converts and chunks without breaking a row's code block", () => {
  const rows = Array.from({ length: 2_000 }, (_, i) => `| row ${i} | ${"v".repeat(i % 40)} |`);
  const out = toWhatsAppText(["| k | v |", "|---|---|", ...rows].join("\n"));
  assert.equal(out.split("\n").length, 2_003);
  const chunks = chunkText(out);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.startsWith("```") && c.endsWith("```") && c.length <= WHATSAPP_MAX_TEXT));
});

// ---- Chunking edge cases ----

test("empty and blank text give no chunks; text at the limit is one chunk", () => {
  assert.deepEqual(chunkText(""), []);
  assert.deepEqual(chunkText(" \n\n "), []);
  assert.deepEqual(chunkText("y".repeat(WHATSAPP_MAX_TEXT)), ["y".repeat(WHATSAPP_MAX_TEXT)]);
  assert.equal(chunkText("y".repeat(WHATSAPP_MAX_TEXT + 1)).length, 2);
});
test("no blank line: cut on the last newline", () => {
  assert.deepEqual(chunkText("aaaa bbbb\ncccc dddd\neeee", 20), ["aaaa bbbb\ncccc dddd", "eeee"]);
});
test("a cut just before the closing fence does not open an empty block", () => {
  // The blank line before the closing fence is the cut; the fence that follows it is consumed, not reopened.
  const body = "x".repeat(40);
  const chunks = chunkText("```\n" + body + "\n\n```\nafter that", 52);
  assert.deepEqual(chunks, ["```\n" + body + "\n```", "after that"]);
});
test("the indentation of code survives a reopened block", () => {
  const chunks = chunkText("```\n" + "    indented line\n".repeat(6) + "```", 60);
  assert.ok(chunks.length > 1);
  for (const c of chunks) {
    assert.ok(c.length <= 60);
    const lines = c.split("\n");
    assert.equal(lines[0], "```");
    assert.equal(lines.at(-1), "```");
    assert.ok(lines.slice(1, -1).every((l) => l === "    indented line"));
  }
});
test("a hard cut never splits a surrogate pair or a grapheme", () => {
  const smiles = chunkText("😀".repeat(25), 9);
  assert.ok(smiles.every((c) => c.length <= 9 && !hasLoneSurrogate(c)));
  assert.equal(smiles.join(""), "😀".repeat(25));

  const family = "👨‍👩‍👧"; // eight UTF-16 units, one grapheme
  const families = chunkText(family.repeat(10), 20);
  assert.ok(families.every((c) => c.length <= 20 && c.length % family.length === 0 && !hasLoneSurrogate(c)));
  assert.equal(families.join(""), family.repeat(10));
});
test("a single grapheme longer than the limit is cut between code points", () => {
  const zalgo = "a" + "́".repeat(30);
  const chunks = chunkText(zalgo, 10);
  assert.ok(chunks.every((c) => c.length <= 10 && !hasLoneSurrogate(c)));
  assert.equal(chunks.join(""), zalgo);
});
test("a chunk never ends right after an opening fence: the fence goes to the next chunk", () => {
  const text = "a".repeat(30) + "\n```\n" + "b".repeat(50) + "\n```";
  const chunks = chunkText(text, 40);
  assert.equal(chunks[0], "a".repeat(30));
  assert.ok(chunks[1].startsWith("```\nb"), JSON.stringify(chunks));
  assert.ok(chunks.every((c) => c.length <= 40 && !/```\n```$/.test(c) && (c.match(/^```[ \t]*$/gm)?.length ?? 0) % 2 === 0), JSON.stringify(chunks));
  assert.equal(chunks.slice(1).map((c) => c.split("\n").slice(1, -1).join("")).join(""), "b".repeat(50));
});
test("a tiny limit still terminates with valid chunks", () => {
  const chunks = chunkText("```\nabc def\n```", 3);
  assert.ok(chunks.length > 0 && chunks.every((c) => c.length > 0 && c.length <= 3));
});
