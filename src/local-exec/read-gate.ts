// What may run without asking as a read: a command is rated read-only only when its classifier says so AND it
// passes this gate (applyReadGate, which both classifiers call). The gate is an allowlist, like the phone gate
// (phone-gate.ts, which shares the word splitter and the path check here): plain ASCII text with no character a
// shell gives a meaning to, simple commands joined by | && ; or a line break, each a program from READ_COMMANDS
// (or git, from GIT_COMMANDS) with only the flags its entry names, written in full, and paths that are relative,
// plain and inside the agent's workspace once links are followed. In PowerShell a pipeline is judged as a unit:
// only its first stage may take a path (POWERSHELL_DISPLAY). Anything else is "mutating", so it asks.
import { lstatSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { Risk } from "../shared/model";
import { insideWorkspace, realPath } from "./real-paths";
import { JQ_FILTER, mentionsSensitiveLocation } from "./sensitive";

export type Shell = "bash" | "powershell";

/** Where a command runs: the agent's workspace, and the folder it runs in. */
export interface CommandScope {
  workspace: string;
  cwd: string;
}

export interface Word {
  text: string;
  quoted: boolean;
}

/** A part's words, split at spaces and tabs; a word is plain or wholly inside one pair of quotes. Null otherwise. */
export function splitWords(part: string): Word[] | null {
  const out: Word[] = [];
  let i = 0;
  const blank = (char: string | undefined) => char === " " || char === "\t";
  while (i < part.length) {
    if (blank(part[i])) {
      i++;
      continue;
    }
    const quote = part[i];
    if (quote === "'" || quote === '"') {
      const end = part.indexOf(quote, i + 1);
      if (end < 0) return null;
      const text = part.slice(i + 1, end);
      if (text === "" || /['"]/.test(text) || (end + 1 < part.length && !blank(part[end + 1]))) return null;
      out.push({ text, quoted: true });
      i = end + 1;
      continue;
    }
    let end = i;
    while (end < part.length && !blank(part[end])) {
      if (part[end] === "'" || part[end] === '"') return null;
      end++;
    }
    out.push({ text: part.slice(i, end), quoted: false });
    i = end;
  }
  return out;
}

/** Names Windows gives to devices, with any extension. */
export const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com\d|lpt\d)$/i;

/**
 * `text` (a path as written) resolved from `scope.cwd`, when it stays inside the workspace as written and once
 * links are followed and names no credential store, as written or where it leads; null otherwise.
 */
export function workspacePath(text: string, scope: CommandScope): string | null {
  const full = resolve(scope.cwd, text);
  if (!insideWorkspace(full, scope.workspace)) return null;
  const real = realPath(full);
  if (real == null || mentionsSensitiveLocation(text) || mentionsSensitiveLocation(real)) return null;
  return full;
}

/** A segment a path read may have: not empty, not "..", no trailing dot or space (Windows drops them) but ".", no device name. */
function readSegment(segment: string): boolean {
  if (segment === "." ) return true;
  if (segment === "" || segment === ".." || /[. ]$/.test(segment) || segment.startsWith(" ")) return false;
  return !DEVICE.test(segment.split(".")[0]);
}

/**
 * Whether a word is a path the gate lets a read name: plain characters, relative (no leading / or \, no drive or
 * ":"), no leading "-", plain segments, inside the workspace through links, no credential store. A * or ? only in
 * the last segment after a literal folder (src/*.ts); then every name in that folder the pattern matches must
 * be no credential store and no link out of the workspace.
 */
export function readPath(word: Word, scope: CommandScope, shell: Shell): boolean {
  const text = word.text;
  if (!/^[A-Za-z0-9_\-./\\ *?]+$/.test(text) || (!word.quoted && text.includes(" ")) || /^[-/\\]/.test(text)) return false;
  // PowerShell reads a bare word starting with a digit as a number (1kb, 0x10).
  if (shell === "powershell" && !word.quoted && /^[0-9]/.test(text)) return false;
  const segments = text.replace(/[\\/]+$/, "").split(/[\\/]/);
  if (segments.length === 0 || !segments.every((segment) => readSegment(segment.replace(/[*?]/g, "x")))) return false;
  const globAt = segments.findIndex((segment) => /[*?]/.test(segment));
  if (globAt < 0) return workspacePath(text, scope) != null;
  if (globAt !== segments.length - 1 || globAt === 0) return false;
  const folderText = segments.slice(0, -1).join("/");
  const folder = workspacePath(folderText, scope);
  if (folder == null) return false;
  const escaped = segments[globAt].replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  const pattern = new RegExp(`^${escaped}$`, "i");
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!pattern.test(entry.name)) continue;
    const child = join(folder, entry.name);
    if (mentionsSensitiveLocation(child)) return false;
    if (entry.isSymbolicLink() && !insideWorkspace(child, scope.workspace)) return false;
  }
  return true;
}

/** Whether a path, from the cwd, is an existing regular file: not a folder, a link or a pattern. */
function regularFile(text: string, scope: CommandScope): boolean {
  if (/[*?]/.test(text)) return false;
  try {
    return lstatSync(resolve(scope.cwd, text)).isFile();
  } catch {
    return false;
  }
}

/** A literal: quoted or plain, not starting with "-", no quote or separator; an unquoted one in bash has no * or ? (the shell would expand it). */
function literal(word: Word, shell: Shell): boolean {
  if (word.text === "" || word.text.startsWith("-") || /[;|&'"\\]/.test(shell === "bash" ? word.text : word.text.replace(/\\/g, ""))) return false;
  return !(shell === "bash" && !word.quoted && /[*?]/.test(word.text));
}

/**
 * Get-ChildItem's -Filter: *.ext (letters and digits) or one plain name, never a path or another pattern, and no
 * name a credential store has (*.pem is checked as x.pem).
 */
function filterName(text: string): boolean {
  const extension = /^\*\.([A-Za-z0-9]{1,16})$/.exec(text);
  if (extension != null) return !mentionsSensitiveLocation(`x.${extension[1]}`);
  return /^\.?[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(text) && readSegment(text) && !mentionsSensitiveLocation(text);
}

type ValueKind = "count" | "literal" | "path" | "filter" | "names" | "char" | "list" | "keydef" | "findtype" | "size" | "signed" | "pathtype" | "range";

const VALUE_TEXT: Record<Exclude<ValueKind, "literal" | "path" | "filter">, RegExp> = {
  count: /^\d{1,9}$/,
  names: /^[A-Za-z_][A-Za-z0-9_]*(,[A-Za-z_][A-Za-z0-9_]*)*$/,
  char: /^[A-Za-z0-9 ,.:_=+\-/]$/,
  list: /^\d+(-\d*)?(,\d+(-\d*)?)*$/,
  keydef: /^\d+(\.\d+)?[bdfghinrRV]*(,\d+(\.\d+)?[bdfghinrRV]*)?$/,
  findtype: /^[fdl]$/,
  size: /^[+-]?\d{1,9}[ckMG]?$/,
  signed: /^[+-]?\d{1,9}$/,
  pathtype: /^(leaf|container|any)$/i,
  range: /^\d{1,9},\d{1,9}$/,
};

function value(word: Word, kind: ValueKind, scope: CommandScope, shell: Shell): boolean {
  if (kind === "literal") return literal(word, shell);
  if (kind === "path") return readPath(word, scope, shell);
  if (kind === "filter") return filterName(word.text);
  return VALUE_TEXT[kind].test(word.text);
}

/**
 * A program a read may run. `switches`: flags allowed alone, exactly as written (bundles listed one by one).
 * `values`: flags that take the next word, and what it must be. `countSwitch`: also -N. `positional`: what the
 * other words are ("paths"; "pattern": one literal pattern first, then paths; "literals"; "names": property
 * names; "none"), from `min` to `max`. `patternFlag`: a flag that gives the pattern instead (then the other words
 * are paths). PowerShell's names and flags are matched in lower case.
 */
interface ReadCommand {
  switches?: string[];
  values?: [string, ValueKind][];
  countSwitch?: boolean;
  positional: "paths" | "pattern" | "literals" | "names" | "none";
  min?: number;
  max?: number;
  patternFlag?: string;
  /** A literal positional must match this (date's +format, ipconfig's /all). */
  literalText?: RegExp;
  /** Each path must be an existing regular file, not a folder, a link or a pattern (diff). */
  files?: boolean;
  /**
   * It reads every file in a folder it is given (or the cwd when given none): "always" (rg, Select-String), or
   * "with -r" (grep -r and its bundles). Such a folder must pass searchProblem.
   */
  walks?: "always" | "with -r";
}

/** Limits of the walk searchProblem makes: entries seen, and folder depth below the one searched. */
const WALK_ENTRIES = 5_000;
const WALK_DEPTH = 12;

/**
 * Why a search of every file under `start` could print a credential file, or null when it can't: a walk that
 * doesn't follow links finds no name a credential store has (sensitive.ts), no link, and stays within WALK_ENTRIES
 * entries and WALK_DEPTH levels. .git and node_modules are named but not entered. A file, or a path that isn't
 * there, is null (nothing to walk).
 */
function searchProblem(start: string, scope: CommandScope): string | null {
  let stat;
  try {
    stat = lstatSync(start);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) return "it would search through a link";
  if (!stat.isDirectory()) return null;
  const stack = [{ folder: start, depth: 0 }];
  let seen = 0;
  while (stack.length > 0) {
    const { folder, depth } = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return "a folder it would search can't be read";
    }
    for (const entry of entries) {
      if (++seen > WALK_ENTRIES) return `the folders it would search hold more than ${WALK_ENTRIES} entries, too many to check`;
      const child = join(folder, entry.name);
      const shown = relative(scope.workspace, child);
      // With a leading separator, a file at the top (credentials) matches as a nested one (x/credentials) does.
      if (mentionsSensitiveLocation(`${sep}${shown}`)) return `it would search ${shown}, which may hold credentials or keys`;
      if (entry.isSymbolicLink()) return `it would search through a link (${shown})`;
      if (!entry.isDirectory() || /^(\.git|node_modules)$/i.test(entry.name)) continue;
      if (depth + 1 > WALK_DEPTH) return `the folders it would search go more than ${WALK_DEPTH} levels deep, too deep to check`;
      stack.push({ folder: child, depth: depth + 1 });
    }
  }
  return null;
}

const LS_SWITCHES = ["-l", "-a", "-A", "-1", "-h", "-t", "-r", "-S", "-d", "-F", "-la", "-al", "-lh", "-hl", "-lah", "-alh", "-lt", "-ltr", "-latr", "-lart", "-lA", "-Al", "-lS"];
const GREP_SWITCHES = [
  "-r", "-n", "-i", "-l", "-L", "-c", "-v", "-w", "-x", "-E", "-F", "-h", "-H", "-o", "-s", "-q", "-I",
  "-rn", "-nr", "-ri", "-ir", "-rl", "-lr", "-rni", "-rin", "-nri", "-irn", "-ril", "-rli", "-rnw", "-rnI", "-rIn", "-in", "-ni", "-il", "-li",
  "-iv", "-vi", "-ci", "-ic", "-rc", "-cr", "-Ei", "-iE", "-Eo", "-oE", "-rE", "-rnE", "-rh", "-hr", "-nw", "-wn", "-niw", "-inw",
];
const COUNTS: [string, ValueKind][] = [["-n", "count"], ["-c", "count"]];

/**
 * Every program a read may run in bash, by its exact name; find, sed (sed -n Np of one file) and jq (a path filter
 * of one file) have rules of their own. Left out on purpose (they ask): awk, xxd, less, more, man, env, xargs, tee,
 * yq, fd, test and [, network lookups (ping, nslookup, dig, host), and every package manager. Flags that write, run a program, read a file named by an option, follow links out or wait
 * (tail -f, grep -R and -f, rg --pre, -L and -z, find -L and its actions, sort -o and -T, tree -o and -R) aren't
 * listed, so they fail. No program here reads file names from standard input (xargs is out, and so are flags
 * such as --files0-from, file -f and grep -f), so what comes down a pipe is only ever read as text.
 */
export const BASH_READS = new Map<string, ReadCommand>([
  ["ls", { switches: LS_SWITCHES, positional: "paths", max: 16 }],
  ["cat", { switches: ["-n"], positional: "paths", max: 16 }],
  ["head", { values: COUNTS, countSwitch: true, positional: "paths", max: 16 }],
  ["tail", { values: COUNTS, countSwitch: true, positional: "paths", max: 16 }],
  ["wc", { switches: ["-l", "-w", "-c", "-m", "-L"], positional: "paths", max: 16 }],
  ["grep", { switches: GREP_SWITCHES, values: [["-A", "count"], ["-B", "count"], ["-C", "count"], ["-m", "count"]], positional: "pattern", max: 16, walks: "with -r" }],
  ["rg", {
    switches: ["-n", "-i", "-l", "-c", "-v", "-w", "-F", "-S", "-s", "-N", "--no-heading", "--line-number", "--ignore-case", "--fixed-strings", "--files-with-matches", "--count", "--smart-case", "--word-regexp"],
    values: [["-A", "count"], ["-B", "count"], ["-C", "count"], ["-m", "count"], ["-t", "literal"], ["-T", "literal"], ["-g", "literal"]],
    positional: "pattern",
    max: 16,
    walks: "always",
  }],
  ["sort", { switches: ["-n", "-r", "-u", "-f", "-h", "-V", "-b", "-nr", "-rn", "-ru", "-ur", "-nu", "-un", "-fu", "-uf"], values: [["-k", "keydef"], ["-t", "char"]], positional: "paths", max: 16 }],
  ["uniq", { switches: ["-c", "-d", "-u", "-i", "-ci", "-ic"], positional: "paths", max: 1 }],
  ["cut", { values: [["-d", "char"], ["-f", "list"], ["-c", "list"], ["-b", "list"]], positional: "paths", max: 16 }],
  ["tr", { switches: ["-d", "-s"], positional: "literals", min: 1, max: 2 }],
  ["diff", { switches: ["-u", "-q", "-w", "-b", "-i"], positional: "paths", min: 2, max: 2, files: true }],
  ["stat", { positional: "paths", min: 1, max: 16 }],
  ["du", { switches: ["-s", "-h", "-sh", "-hs", "-a", "-c", "-k", "-m", "-ch", "-sch"], values: [["-d", "count"]], positional: "paths", max: 16 }],
  ["file", { switches: ["-b", "-i", "-bi"], positional: "paths", min: 1, max: 16 }],
  ["tree", { switches: ["-a", "-d", "-f", "-i", "--noreport"], values: [["-L", "count"]], positional: "paths", max: 4 }],
  ["basename", { positional: "literals", min: 1, max: 2 }],
  ["dirname", { positional: "literals", min: 1, max: 16 }],
  ["realpath", { positional: "paths", min: 1, max: 16 }],
  ["pwd", { switches: ["-P", "-L"], positional: "none" }],
  ["echo", { switches: ["-n"], positional: "literals", max: 32 }],
  ["printf", { positional: "literals", min: 1, max: 32 }],
  ["true", { positional: "none" }],
  ["date", { switches: ["-u", "-R"], positional: "literals", max: 1, literalText: /^\+[A-Za-z0-9 %:._/-]*$/ }],
  ["whoami", { positional: "none" }],
  ["hostname", { positional: "none" }],
  ["uname", { switches: ["-a", "-s", "-r", "-m", "-n", "-o", "-v", "-p", "-sr", "-rs"], positional: "none" }],
  ["which", { switches: ["-a"], positional: "literals", min: 1, max: 8 }],
]);

const POWERSHELL_LIST = { switches: ["-force", "-name", "-file", "-directory", "-hidden"], values: [["-filter", "filter"], ["-path", "path"]] as [string, ValueKind][], positional: "paths" as const, max: 1 };
const POWERSHELL_CONTENT = { switches: ["-raw"], values: [["-totalcount", "count"], ["-tail", "count"], ["-head", "count"], ["-first", "count"], ["-path", "path"]] as [string, ValueKind][], positional: "paths" as const, max: 1 };
const POWERSHELL_SEARCH: ReadCommand = { switches: ["-simplematch", "-casesensitive", "-list", "-quiet", "-notmatch", "-allmatches"], values: [["-pattern", "literal"], ["-path", "path"]], positional: "pattern", max: 1, patternFlag: "-pattern", walks: "always" };
/** Select-String after Get-Content: it searches what comes down the pipe, so it takes a pattern and no path. */
const POWERSHELL_PIPED_SEARCH: ReadCommand = { ...POWERSHELL_SEARCH, values: [["-pattern", "literal"]], max: 0, walks: undefined };
const POWERSHELL_NAMES = (switches: string[], values: [string, ValueKind][] = []): ReadCommand => ({ switches, values: [["-property", "names"], ...values], positional: "names", max: 8 });

/**
 * What may follow a | in PowerShell: cmdlets that only sort, pick, count or show the objects they are given. A
 * cmdlet that takes a path (Get-Content, Get-ChildItem, Get-Item, Test-Path, Resolve-Path, Split-Path, Join-Path,
 * Select-String with a path) reads a string or a file object that comes down the pipe as a path, wherever it
 * leads, so it may only be a pipeline's first stage. Select-String may follow Get-Content of a checked file,
 * searching its lines (POWERSHELL_PIPED_SEARCH). So Write-Output first is followed only by these.
 */
const POWERSHELL_DISPLAY = new Set(["select-object", "select", "sort-object", "sort", "measure-object", "measure", "format-table", "ft", "format-list", "fl", "where-object", "where", "?"]);
const POWERSHELL_CONTENT_NAMES = new Set(["get-content", "cat", "gc", "type"]);

/**
 * Every command a read may run in PowerShell, by name in lower case (aliases too). Where-Object is checked by
 * its own rule (whereObject); git by GIT_COMMANDS. Get-Clipboard, Get-Date with a parameter, -Wait, -Stream,
 * -Recurse (which follows junctions on Windows PowerShell), -Include, -Encoding, -OutVariable and every other
 * parameter not listed fail.
 */
export const POWERSHELL_READS = new Map<string, ReadCommand>([
  ...["get-childitem", "ls", "dir", "gci"].map((name) => [name, POWERSHELL_LIST] as const),
  ...["get-content", "cat", "gc", "type"].map((name) => [name, POWERSHELL_CONTENT] as const),
  ...["select-string", "sls"].map((name) => [name, POWERSHELL_SEARCH] as const),
  ["test-path", { values: [["-pathtype", "pathtype"], ["-path", "path"]], positional: "paths", max: 1 }],
  ...["get-item", "gi"].map((name) => [name, { switches: ["-force"], values: [["-path", "path"]], positional: "paths", max: 1 } as ReadCommand] as const),
  ...["get-location", "gl", "pwd"].map((name) => [name, { positional: "none" } as ReadCommand] as const),
  ["get-date", { positional: "none" }],
  ...["measure-object", "measure"].map((name) => [name, POWERSHELL_NAMES(["-line", "-word", "-character", "-sum", "-average", "-maximum", "-minimum"])] as const),
  ...["select-object", "select"].map((name) => [name, POWERSHELL_NAMES([], [["-first", "count"], ["-last", "count"]])] as const),
  ...["sort-object", "sort"].map((name) => [name, POWERSHELL_NAMES(["-descending", "-unique"])] as const),
  ...["format-table", "ft", "format-list", "fl"].map((name) => [name, POWERSHELL_NAMES(["-autosize", "-wrap"])] as const),
  ...["write-output", "echo", "write"].map((name) => [name, { positional: "literals", max: 32 } as ReadCommand] as const),
  ...["resolve-path", "rvpa"].map((name) => [name, { switches: ["-relative"], values: [["-path", "path"]], positional: "paths", max: 1 } as ReadCommand] as const),
  ["split-path", { switches: ["-leaf", "-parent", "-noqualifier", "-extension", "-leafbase"], values: [["-path", "path"]], positional: "paths", max: 1 }],
  ["join-path", { values: [["-path", "path"], ["-childpath", "path"]], positional: "paths", max: 2 }],
  ["ipconfig", { positional: "literals", max: 1, literalText: /^\/all$/i }],
  ["whoami", { positional: "none" }],
  ["hostname", { positional: "none" }],
]);

/** The pretty formats git log and show may be given (--format= or --pretty=): git's named ones, no placeholders. */
const GIT_FORMATS = new Set(["oneline", "short", "medium", "full", "fuller", "reference", "raw"]);

/**
 * git's subcommands a read may run, with their exact flags. `positional`: "paths"; "revs" (revisions only);
 * "both" (each a revision or a path); "show" (a revision may name a path in it after ":"); "none". Every
 * read-only git command must also pass the repository check (git-repository.ts) when it is planned.
 */
interface GitCommand {
  switches?: string[];
  values?: [string, ValueKind][];
  countSwitch?: boolean;
  formats?: boolean;
  positional: "paths" | "revs" | "both" | "show" | "none";
  min?: number;
  max?: number;
  required?: string;
  /** It prints files' content (git diff, show, blame), so the repository check is stricter (git-repository.ts). */
  content?: true;
}

export const GIT_COMMANDS = new Map<string, GitCommand>([
  ["status", { switches: ["-s", "--short", "-b", "--branch", "--porcelain", "-sb"], positional: "paths", max: 16 }],
  ["log", { switches: ["--oneline", "--stat", "--graph", "--decorate", "--all", "--name-only", "--name-status"], values: [["-n", "count"]], countSwitch: true, formats: true, positional: "both", max: 16 }],
  ["diff", { switches: ["--stat", "--name-only", "--name-status", "--cached", "--staged"], positional: "both", max: 16, content: true }],
  ["show", { switches: ["--stat", "--name-only", "--name-status", "--oneline"], formats: true, positional: "show", max: 8, content: true }],
  ["branch", { switches: ["-a", "-r", "-v", "-vv", "--show-current"], positional: "none" }],
  ["rev-parse", { switches: ["--abbrev-ref", "--short", "--show-toplevel", "--is-inside-work-tree", "--git-dir", "--verify"], positional: "revs", max: 4 }],
  ["ls-files", { switches: ["-c", "--cached", "-m", "--modified", "-s", "--stage"], positional: "paths", max: 16 }],
  ["blame", { values: [["-L", "range"]], positional: "both", min: 1, max: 2, content: true }],
  ["describe", { switches: ["--tags", "--always"], positional: "revs", max: 1 }],
  ["shortlog", { switches: ["-sn"], required: "-sn", positional: "revs", max: 1 }],
  ["tag", { switches: ["-l"], positional: "none" }],
]);

/** Whether a command line runs one of git's subcommands that print files' content (`content` in GIT_COMMANDS). */
const GIT_CONTENT = new RegExp(`(^|[^A-Za-z0-9_.-])git(\\.exe)?\\s+(--no-pager\\s+)?(${[...GIT_COMMANDS].filter(([, spec]) => spec.content === true).map(([name]) => name).join("|")})(?![A-Za-z0-9_-])`, "i");
export const printsGitContent = (command: string) => GIT_CONTENT.test(command);

/** A revision written with plain characters (a branch, tag, hash, HEAD, or a range a..b), then ~N and ^N steps back (HEAD~1, main~2^). */
const REVISION = /^[A-Za-z0-9_][A-Za-z0-9_./-]*([~^]\d{0,3})*$/;
const revision = (text: string) => {
  const base = text.replace(/([~^]\d{0,3})*$/, "");
  return REVISION.test(text) && !base.includes("//") && !/[./]$/.test(base) && !mentionsSensitiveLocation(base);
};

function gitPart(args: Word[], scope: CommandScope, shell: Shell): string | null {
  let i = 0;
  if (args[0]?.text === "--no-pager" && !args[0].quoted) i++;
  const subWord = args[i];
  if (subWord == null || subWord.quoted) return "git with no subcommand, or an option before it";
  const rest = args.slice(i + 1);
  const plain = rest.every((word) => !word.quoted || literal(word, shell));
  if (!plain) return "git with an argument the gate can't read";
  const texts = rest.map((word) => word.text);
  // The two with a fixed shape.
  if (subWord.text === "remote") return texts.length === 0 || (texts.length === 1 && texts[0] === "-v") || (texts.length === 3 && texts[0] === "show" && texts[1] === "-n" && /^[A-Za-z0-9_.-]+$/.test(texts[2])) ? null : "git remote other than -v or show -n <name>";
  if (subWord.text === "stash") return texts.length === 1 && texts[0] === "list" ? null : "git stash other than list";
  const spec = GIT_COMMANDS.get(subWord.text);
  if (spec == null) return `git ${subWord.text} is not a read the app can check`;
  const seen = new Set<string>();
  const positional: Word[] = [];
  for (let j = 0; j < rest.length; j++) {
    const word = rest[j];
    if (word.quoted || !word.text.startsWith("-")) {
      positional.push(word);
      continue;
    }
    const flag = word.text;
    if (seen.has(flag)) return `git ${subWord.text} with ${flag} twice`;
    seen.add(flag);
    if (spec.switches?.includes(flag) || (spec.countSwitch === true && /^-\d{1,9}$/.test(flag))) continue;
    const format = /^--(format|pretty)=(.*)$/.exec(flag);
    if (format != null && spec.formats === true && GIT_FORMATS.has(format[2])) continue;
    const kind = spec.values?.find(([name]) => name === flag)?.[1];
    const next = rest[++j];
    if (kind == null || next == null || !value(next, kind, scope, shell)) return `git ${subWord.text} with ${flag}`;
  }
  if (spec.required != null && !seen.has(spec.required)) return `git ${subWord.text} without ${spec.required}`;
  if (positional.length < (spec.min ?? 0) || positional.length > (spec.max ?? 0)) return `git ${subWord.text} with that many arguments`;
  for (const word of positional) {
    const isPath = readPath(word, scope, shell);
    const ok =
      spec.positional === "paths" ? isPath
      : spec.positional === "revs" ? revision(word.text)
      : spec.positional === "both" ? isPath || revision(word.text)
      : spec.positional === "show" ? isPath || revision(word.text) || showObject(word.text, scope, shell)
      : false;
    if (!ok) return `git ${subWord.text} with ${JSON.stringify(word.text)}, not a plain revision or a path inside the workspace`;
  }
  return null;
}

/** git show's <revision>:<path>, the path plain and inside the workspace. */
function showObject(text: string, scope: CommandScope, shell: Shell): boolean {
  const colon = text.indexOf(":");
  if (colon <= 0) return false;
  return revision(text.slice(0, colon)) && readPath({ text: text.slice(colon + 1), quoted: false }, scope, shell);
}

/** Where-Object's simple form: a property, a comparison, and a literal; no script block. */
function whereObject(args: Word[], shell: Shell): string | null {
  if (args.length !== 3) return "Where-Object other than <Property> -eq|-ne|-gt|-lt|-like|-match <value>";
  const [property, operator, operand] = args;
  if (property.quoted || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(property.text)) return "Where-Object with a property that isn't a plain name";
  if (operator.quoted || !/^-(eq|ne|gt|lt|like|match)$/i.test(operator.text)) return "Where-Object with a comparison other than -eq -ne -gt -lt -like -match";
  return literal(operand, shell) ? null : "Where-Object with a value that isn't a plain literal";
}

function programPart(spec: ReadCommand, name: string, args: Word[], scope: CommandScope, shell: Shell): string | null {
  const fold = (text: string) => (shell === "powershell" ? text.toLowerCase() : text);
  const seen = new Set<string>();
  const positional: Word[] = [];
  const flagPaths: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word.quoted || !word.text.startsWith("-") || (shell === "bash" && word.text === "-")) {
      positional.push(word);
      continue;
    }
    const flag = fold(word.text);
    if (seen.has(flag)) return `${name} with ${word.text} twice`;
    seen.add(flag);
    if (spec.switches?.includes(flag) || (spec.countSwitch === true && /^-\d{1,9}$/.test(flag))) continue;
    const kind = spec.values?.find(([entry]) => entry === flag)?.[1];
    const next = args[++i];
    if (kind == null) return `${name} with ${word.text}, which isn't on its list`;
    if (next == null || !value(next, kind, scope, shell)) return `${name} ${word.text} with a value the gate can't check`;
    if (kind === "path") flagPaths.push(next);
  }
  let paths = positional;
  if (spec.positional === "pattern" && !(spec.patternFlag != null && seen.has(spec.patternFlag))) {
    const pattern = positional[0];
    if (pattern == null || !literal(pattern, shell)) return `${name} without one plain pattern first`;
    paths = positional.slice(1);
  }
  if (paths.length < (spec.min ?? 0) || paths.length > (spec.max ?? 0)) return `${name} with that many arguments`;
  for (const word of paths) {
    const ok =
      spec.positional === "paths" || spec.positional === "pattern" ? readPath(word, scope, shell) && (spec.files !== true || regularFile(word.text, scope))
      : spec.positional === "literals" ? literal(word, shell) && (spec.literalText == null || spec.literalText.test(word.text))
      : spec.positional === "names" ? !word.quoted && /^[A-Za-z_][A-Za-z0-9_]*,?$/.test(word.text)
      : false;
    if (!ok) return `${name} with ${JSON.stringify(word.text)}, not a plain path inside the workspace or a plain value`;
  }
  // A search of whole folders (grep -r, rg, Select-String): each folder it reads, or the cwd when it is given no
  // path (grep without -r and Select-String then read their input instead), must pass searchProblem.
  const walking = spec.walks === "always" || (spec.walks === "with -r" && [...seen].some((flag) => /^-[A-Za-z]*r/.test(flag)));
  if (walking) {
    const targets = [...paths, ...flagPaths].map((word) => word.text);
    if (targets.length === 0 && (name === "rg" || spec.walks === "with -r")) targets.push(".");
    for (const target of targets) {
      // In bash a pattern can match folders, which grep -r and rg would search too.
      if (/[*?]/.test(target) && shell === "bash") return `${name} searching a pattern, which may match folders`;
      const problem = searchProblem(resolve(scope.cwd, target), scope);
      if (problem != null) return `${name}: ${problem}`;
    }
  }
  return null;
}

/** find: paths first, then only -name -iname -path (a pattern), -type, -maxdepth, -mindepth, -size, -mtime, -newer (a path) and -print. */
function findPart(args: Word[], scope: CommandScope, shell: Shell): string | null {
  let i = 0;
  for (; i < args.length && (args[i].quoted || !args[i].text.startsWith("-")); i++) {
    if (!readPath(args[i], scope, shell)) return `find with ${JSON.stringify(args[i].text)}, not a plain path inside the workspace`;
  }
  const tests = new Map<string, ValueKind>([["-name", "literal"], ["-iname", "literal"], ["-path", "literal"], ["-type", "findtype"], ["-maxdepth", "count"], ["-mindepth", "count"], ["-size", "size"], ["-mtime", "signed"], ["-newer", "path"]]);
  for (; i < args.length; i++) {
    const word = args[i];
    if (word.quoted) return "find with a quoted word where a test belongs";
    if (word.text === "-print") continue;
    const kind = tests.get(word.text);
    const next = args[++i];
    if (kind == null) return `find with ${word.text}, which isn't on its list`;
    if (next == null || !value(next, kind, scope, shell)) return `find ${word.text} with a value the gate can't check`;
  }
  return null;
}

/** One path that is a plain read inside the workspace and no pattern (so the shell can't make it several). */
const onePath = (word: Word, scope: CommandScope, shell: Shell) => !/[*?]/.test(word.text) && readPath(word, scope, shell);

/** sed only as `sed -n N p` or `sed -n N,M p` of one file: printing lines, nothing else. */
function sedPart(args: Word[], scope: CommandScope, shell: Shell): string | null {
  if (args.length !== 3 || args[0].quoted || args[0].text !== "-n") return "sed other than sed -n <lines>p <file>";
  if (!/^\d{1,9}(,\d{1,9})?p$/.test(args[1].text)) return "sed with a script other than <line>p or <line>,<line>p";
  return onePath(args[2], scope, shell) ? null : `sed with ${JSON.stringify(args[2].text)}, not one plain path inside the workspace`;
}

/** jq only with -r, -c or -S, a filter that picks a path (JQ_FILTER in sensitive.ts: .a.b, .[0], .a[1].b ...), and one file. */
function jqPart(args: Word[], scope: CommandScope, shell: Shell): string | null {
  let i = 0;
  const seen = new Set<string>();
  for (; i < args.length && !args[i].quoted && args[i].text.startsWith("-"); i++) {
    if (!["-r", "-c", "-S"].includes(args[i].text) || seen.has(args[i].text)) return `jq with ${args[i].text}`;
    seen.add(args[i].text);
  }
  const rest = args.slice(i);
  if (rest.length !== 2) return "jq other than jq <filter> <file>";
  if (!JQ_FILTER.test(rest[0].text)) return "jq with a filter other than a path such as .a or .[0]";
  return onePath(rest[1], scope, shell) ? null : `jq with ${JSON.stringify(rest[1].text)}, not one plain path inside the workspace`;
}

/**
 * bash's leading assignments a read may have: locale, time zone and output width or colour, with a plain value
 * that names no path (no / or \, not starting with a dot, so TZ=/etc/x and LC_ALL=./x ask).
 */
const SAFE_ASSIGNMENT = /^(LC_ALL|LC_[A-Z]+|LANG|TZ|NO_COLOR|FORCE_COLOR|COLUMNS|LINES)=((?!\.)[A-Za-z0-9_.+-]*)$/;
export const safeAssignment = (text: string) => SAFE_ASSIGNMENT.test(text) && !text.includes("..");

/** Characters a shell gives a meaning to, which a read never has: expansions, groups, redirections, history, comments. */
const MEANINGFUL = /[`#$(){}<>!@]/;

/**
 * Characters a read has only in certain words of one command (checked by partProblem, then by the command's own
 * rule): ~ and ^ in git's revision words, one or several (git diff HEAD~1 HEAD^), % in bash date's +FORMAT, [ and ]
 * in bash jq's quoted filter ('.[0]').
 */
const IN_ONE_WORD = /[~^%[\]]/;

/** A command's place in its pipeline: its index, and the first stage's program name (lower case in PowerShell). */
interface Stage {
  index: number;
  first: string;
}

/** A pipeline stage's words and program name, or why it has none. */
function stageWords(part: string, shell: Shell): { name: string; head: Word; args: Word[] } | string {
  const all = splitWords(part);
  if (all == null || all.length === 0) return "a word the gate can't read (quotes joined to other text, or an empty part)";
  let start = 0;
  if (shell === "bash") while (start < all.length && !all[start].quoted && safeAssignment(all[start].text)) start++;
  const [head, ...args] = all.slice(start);
  if (head == null || head.quoted || /[\\/=]/.test(head.text)) return "the command isn't a plain program name";
  return { name: shell === "powershell" ? head.text.toLowerCase() : head.text, head, args };
}

/** One command of the line: null when it is a plain read the gate lets through, or why it isn't. */
function partProblem(part: string, scope: CommandScope, shell: Shell, stage: Stage): string | null {
  const words = stageWords(part, shell);
  if (typeof words === "string") return words;
  const { name, head, args } = words;
  const marked = [head, ...args].filter((word) => IN_ONE_WORD.test(word.text));
  if (marked.length > 0) {
    const allowed =
      name === "git" ? marked.every((word) => !/[%[\]]/.test(word.text))
      : shell === "bash" && name === "date" ? marked.every((word) => !/[~^[\]]/.test(word.text))
      : shell === "bash" && name === "jq" ? marked.every((word) => word.quoted && !/[~^%]/.test(word.text))
      : false;
    if (!allowed) return "it has a character the shell gives a meaning to";
  }
  if (shell === "powershell" && stage.index > 0) {
    if (name === "select-string" || name === "sls") {
      return POWERSHELL_CONTENT_NAMES.has(stage.first) ? programPart(POWERSHELL_PIPED_SEARCH, head.text, args, scope, shell) : `${head.text} after a | other than Get-Content's reads what comes down the pipe as a path`;
    }
    if (!POWERSHELL_DISPLAY.has(name)) return `${head.text} after a | may read what comes down the pipe as a path; only Select-Object, Sort-Object, Measure-Object, Format-Table, Format-List and Where-Object may follow`;
  }
  if (name === "git") return gitPart(args, scope, shell);
  if (shell === "powershell" && (name === "where-object" || name === "where" || name === "?")) return whereObject(args, shell);
  if (shell === "bash" && name === "find") return findPart(args, scope, shell);
  if (shell === "bash" && name === "sed") return sedPart(args, scope, shell);
  if (shell === "bash" && name === "jq") return jqPart(args, scope, shell);
  const spec = (shell === "bash" ? BASH_READS : POWERSHELL_READS).get(name);
  if (spec == null) return `${head.text} is not a read the app can check`;
  return programPart(spec, head.text, args, scope, shell);
}

/**
 * Why `command` is not a plain read the app can check in `shell`, or null when it is: see the file's comment.
 * Without a scope nothing passes.
 */
export function readGateProblem(shell: Shell, command: string, scope: CommandScope | null): string | null {
  if (scope == null) return "no workspace to check its paths against";
  if (!/^[\x20-\x7e\n\t]*$/.test(command)) return "it has a character other than printable ASCII, a tab or a line break";
  if (MEANINGFUL.test(command)) return "it has a character the shell gives a meaning to";
  if (shell === "bash" && command.includes("\\")) return "it has a backslash";
  if (!insideWorkspace(scope.cwd, scope.workspace)) return "it runs outside the agent's workspace";
  // Split into statements at ; && and line breaks, and each statement into pipeline stages at |, outside quotes; a
  // lone & or || leaves a part the gate refuses. A pipeline is judged as a unit (partProblem's Stage).
  const statements: string[][] = [];
  let stages: string[] = [];
  let current = "";
  let quote: string | null = null;
  const endStatement = () => {
    stages.push(current);
    statements.push(stages);
    stages = [];
    current = "";
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote != null) {
      if (/[;|&\n]/.test(char)) return "a quoted word with a separator in it";
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "&") {
      if (command[i + 1] !== "&") return "it has a lone &";
      endStatement();
      i++;
      continue;
    }
    if (char === ";" || char === "\n") {
      endStatement();
      continue;
    }
    if (char === "|") {
      stages.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (quote != null) return "an unclosed quote";
  endStatement();
  for (const pipeline of statements) {
    const first = stageWords(pipeline[0].trim(), shell);
    const stage = { index: 0, first: typeof first === "string" ? "" : first.name };
    for (let index = 0; index < pipeline.length; index++) {
      const problem = partProblem(pipeline[index].trim(), scope, shell, { ...stage, index });
      if (problem != null) return problem;
    }
  }
  return null;
}

/**
 * Applies the gate to a classifier's verdict, so there is one answer for both (each classifier calls this last): a
 * read-only rating stays only when the command passes the gate, and becomes "mutating" with the gate's reason when
 * it doesn't; a command the classifier couldn't rate ("unknown") is "mutating" too; "mutating" and "dangerous" stay.
 */
export function applyReadGate<T extends { risk: Risk; reasons: string[] }>(shell: Shell, command: string, verdict: T, scope: CommandScope | null): T {
  if (verdict.risk === "unknown") return { ...verdict, risk: "mutating" };
  if (verdict.risk !== "read-only") return verdict;
  const problem = readGateProblem(shell, command, scope);
  if (problem == null) return verdict;
  return { ...verdict, risk: "mutating", reasons: [`not a plain read the app can check: ${problem}`, ...verdict.reasons] };
}
