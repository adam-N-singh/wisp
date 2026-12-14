// Shell command risk classification with tree-sitter-bash (WASM build, so no
// native addon is needed): split compound commands into simple commands and
// decide which ones can run without asking the user.
import { readFileSync } from "node:fs";
import { Language, type Node, Parser } from "web-tree-sitter";
import { phoneCommandOffered, type PhoneScope } from "./phone-gate";
import { applyReadGate, safeAssignment } from "./read-gate";

export type Risk = "read-only" | "mutating" | "dangerous" | "unknown";

export interface CommandFinding {
  text: string;
  name: string;
  risk: Risk;
  reason: string;
}

export interface Classification {
  risk: Risk;
  commands: CommandFinding[];
  reasons: string[];
  /**
   * The command is not offered to a paired phone (offeredToPhones): some part of it is not positively
   * recognised by the phone gate (phone-gate.ts), whatever `risk` says. Only offeredToPhones reads it.
   */
  opaque: boolean;
}

const RISK_ORDER: Record<Risk, number> = { "read-only": 0, unknown: 1, mutating: 2, dangerous: 3 };
const worst = (a: Risk, b: Risk): Risk => (RISK_ORDER[a] >= RISK_ORDER[b] ? a : b);

let parserPromise: Promise<Parser> | null = null;

export function initBashParser(wasmDir: string): Promise<Parser> {
  parserPromise ??= (async () => {
    await Parser.init({ wasmBinary: readFileSync(`${wasmDir}/tree-sitter.wasm`) } as object);
    const bash = await Language.load(readFileSync(`${wasmDir}/tree-sitter-bash.wasm`));
    const parser = new Parser();
    parser.setLanguage(bash);
    return parser;
  })();
  return parserPromise;
}

// Programs that only read, with the options of each that run a program or write a file taken out by
// READ_ONLY_UNLESS below. awk, gawk, less and more aren't here: an awk program can run commands and write files,
// and a pager can start an editor or a shell.
const READ_ONLY = new Set([
  "ls", "dir", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "ag", "pwd", "echo", "printf", "which", "whereis",
  "whoami", "id", "date", "stat", "file", "du", "df", "tree", "sort", "uniq", "cut", "tr", "column", "nl", "fold", "rev",
  "basename", "dirname", "realpath", "readlink", "diff", "cmp", "comm", "md5sum", "sha1sum", "sha256sum", "shasum", "cksum",
  "xxd", "hexdump", "od", "strings", "jq", "yq", "ps", "uname", "hostname", "uptime", "free", "type", "test", "[", "true",
  "false", "seq", "expr", "bc", "env", "printenv", "locale", "man", "help", "history", "lsof", "netstat", "ss",
  "ping", "nslookup", "dig", "host", "sed", "find", "fd", "Get-ChildItem", "Get-Content", "Get-Location", "Select-String",
]);

const DANGEROUS = new Set(["mkfs", "dd", "shutdown", "reboot", "halt", "poweroff", "fdisk", "parted", "diskutil", "format", "shred", "wipefs"]);
const ESCALATION = new Set(["sudo", "su", "doas", "runas", "pkexec"]);
const INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "fish", "eval", "exec", "source", ".", "xargs", "powershell", "pwsh", "cmd"]);

/**
 * Whether a cluster of short options ("-abc") holds one of `flags`, reading up to the first option that takes the
 * rest of the word as its value (`takesValue`).
 */
export function shortHas(arg: string, flags: string, takesValue = ""): boolean {
  if (!/^-[^-]/.test(arg)) return false;
  for (const char of arg.slice(1)) {
    if (flags.includes(char)) return true;
    if (takesValue.includes(char)) return false;
  }
  return false;
}

/** The words that aren't options, skipping the value after each option in `valued` given as its own word. */
function positionals(args: string[], valued: string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (valued.includes(args[i])) i++;
    else if (!args[i].startsWith("-") || args[i] === "-") out.push(args[i]);
  }
  return out;
}

/**
 * Whether a sed script only prints, deletes, substitutes and moves text: every command one of p d q Q n N P D h H g
 * G x l = z { } : b t T a i c r R #, and s and y with their parts read the way GNU sed reads them (a backslash
 * escapes the delimiter; brackets don't). The e, w and W commands, the s command's e and w flags, and anything this
 * reading doesn't recognise make it false.
 */
export function sedScriptReads(script: string): boolean {
  let i = 0;
  const at = () => script[i] ?? "";
  const skipBlank = () => {
    while (/[ \t\n;]/.test(at()) && i < script.length) i++;
  };
  const delimited = (delimiter: string): boolean => {
    while (i < script.length) {
      const char = script[i++];
      if (char === "\\") i++;
      else if (char === delimiter) return true;
    }
    return false;
  };
  const toLineEnd = () => {
    while (i < script.length && script[i] !== "\n") i++;
  };
  const address = (): boolean => {
    if (/\d/.test(at())) {
      while (/[\d~]/.test(at())) i++;
    } else if (at() === "$") i++;
    else if (at() === "/" || at() === "\\") {
      const delimiter = at() === "\\" ? script[++i] : "/";
      i++;
      if (delimiter == null || !delimited(delimiter)) return false;
      while (/[IM]/.test(at())) i++;
    }
    return true;
  };
  for (;;) {
    skipBlank();
    if (i >= script.length) return true;
    if (!address()) return false;
    if (at() === ",") {
      i++;
      if (at() === "+" || at() === "~") i++;
      if (!address()) return false;
    }
    while (at() === " " || at() === "!") i++;
    const command = script[i++] ?? "";
    if ("pdqQnNPDhHgGxlz={}".includes(command)) {
      while (/[\d ]/.test(at())) i++;
      continue;
    }
    if (":btTaicrR#".includes(command)) {
      toLineEnd();
      continue;
    }
    if (command === "s" || command === "y") {
      const delimiter = script[i++];
      if (delimiter == null || delimiter === "\n" || delimiter === "\\" || !delimited(delimiter) || !delimited(delimiter)) return false;
      if (command === "s") while (/[gpiImM\d]/.test(at())) i++;
      continue;
    }
    return false;
  }
}

/** sed's long options that take no file and run nothing, in full. */
const SED_SAFE_LONG = /^--(quiet|silent|regexp-extended|null-data|zero-terminated|separate|sandbox|unbuffered|debug|posix|line-length=\d+)$/;

/** Why a sed command isn't read-only: in-place editing, a script from a file or that runs or writes, an option it doesn't know. Null when it only reads. */
function sedWrites(args: string[]): string | null {
  const scripts: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--expression=")) scripts.push(arg.slice("--expression=".length));
    else if (arg === "--expression") scripts.push(args[++i] ?? "");
    else if (arg.startsWith("--")) {
      if (!SED_SAFE_LONG.test(arg)) return `sed ${arg} edits in place, reads its script from a file or isn't an option the classifier knows`;
    } else if (/^-[^-]/.test(arg)) {
      for (let j = 1; j < arg.length; j++) {
        const char = arg[j];
        if (char === "e") {
          scripts.push(j + 1 < arg.length ? arg.slice(j + 1) : (args[++i] ?? ""));
          break;
        }
        if (char === "l") {
          if (j + 1 === arg.length) i++;
          break;
        }
        if (!"nEsrzu".includes(char)) return `sed -${char} edits in place, reads its script from a file or isn't an option the classifier knows`;
      }
    } else rest.push(arg);
  }
  if (scripts.length === 0) scripts.push(rest.shift() ?? "");
  return scripts.every(sedScriptReads) ? null : "sed script that can run a command or write a file (e, w, W), or one the classifier can't read";
}

/** Why a git option makes a read-only subcommand run a program or write a file; null when it doesn't. */
function gitOptionWrites(arg: string, sub: string): string | null {
  if (/^--output(=|$)/.test(arg)) return "git --output writes a file";
  if (/^--ext(-(d(i(ff?)?)?)?)?$/.test(arg)) return "git --ext-diff runs an external diff program";
  if (/^--textc/.test(arg) || /^--filters/.test(arg)) return "git runs the configured conversion filters";
  if (/^--show-signature/.test(arg)) return "git --show-signature runs gpg";
  if (sub === "grep" && (/^--open/.test(arg) || shortHas(arg, "O", "efABCm"))) return "git grep -O runs a pager";
  return null;
}

const BRANCH_LIST_OPTIONS = /^(-a|--all|-r|--remotes|-l|--list|-v|-vv|--verbose|--show-current|--contains|--no-contains|--merged|--no-merged|--points-at|--sort|--format|--column|--no-column|--color|--no-color|-i|--ignore-case|--abbrev|--no-abbrev|-q|--quiet|--omit-empty)(=.*)?$/;
/** Options that put git branch in list mode, where a word is a pattern or a commit rather than a branch to make. */
const BRANCH_LISTING = /^(-l|--list|-v|-vv|--verbose|--show-current|--contains|--no-contains|--merged|--no-merged|--points-at)(=.*)?$/;
const TAG_LIST_OPTIONS = /^(-l|--list|-n\d*|--contains|--no-contains|--merged|--no-merged|--points-at|--sort|--format|--column|--no-column|-i|--ignore-case|--color)(=.*)?$/;

/**
 * Rates a git command line (`args`: what follows "git"). Read-only only for a subcommand in `readSubs`, with no
 * option before it but --no-pager (-c, -C, --git-dir, --exec-path and the like can make it run other code or read
 * another repository), and none after it that runs a program or writes (gitOptionWrites); branch, tag, config,
 * remote and reflog only in their listing forms. Shared with the PowerShell classifier, which passes its own list.
 */
export function classifyGit(args: string[], readSubs: ReadonlySet<string>): { risk: Risk; reason: string } {
  let i = 0;
  let globals = false;
  for (; i < args.length && args[i].startsWith("-"); i++) {
    const arg = args[i];
    if (arg === "--no-pager") continue;
    globals = true;
    if (arg === "-C" || arg === "-c" || /^--(git-dir|work-tree|namespace|super-prefix|config-env|exec-path|list-cmds)$/.test(arg)) i++;
  }
  const sub = args[i] ?? "";
  const rest = args.slice(i + 1);
  if (sub === "push" && rest.some((arg) => arg === "--force" || arg === "-f" || arg.startsWith("--force") || shortHas(arg, "f"))) return { risk: "dangerous", reason: "force push" };
  if (sub === "reset" && rest.includes("--hard")) return { risk: "dangerous", reason: "git reset --hard discards work" };
  if (sub === "clean" && rest.some((arg) => /^-[a-zA-Z]*f/.test(arg) || arg === "--force")) return { risk: "dangerous", reason: "git clean deletes untracked files" };
  if (!readSubs.has(sub)) return { risk: "mutating", reason: `git ${sub || "(no subcommand)"}` };
  if (globals) return { risk: "mutating", reason: "git with an option before the subcommand (-c, -C, --git-dir and the like)" };
  for (const arg of rest) {
    const writes = gitOptionWrites(arg, sub);
    if (writes != null) return { risk: "mutating", reason: writes };
  }
  const options = rest.filter((arg) => arg.startsWith("-"));
  const words = rest.filter((arg) => !arg.startsWith("-"));
  if (sub === "branch") {
    const listing = options.some((arg) => BRANCH_LISTING.test(arg));
    if (!options.every((arg) => BRANCH_LIST_OPTIONS.test(arg)) || (words.length > 0 && !listing)) return { risk: "mutating", reason: "git branch edit" };
  }
  if (sub === "tag" && rest.length > 0 && (!options.some((arg) => arg === "-l" || arg === "--list") || !options.every((arg) => TAG_LIST_OPTIONS.test(arg)))) return { risk: "mutating", reason: "git tag edit" };
  if (sub === "config") {
    const reads = options.some((arg) => arg === "--list" || arg === "-l" || arg.startsWith("--get"));
    const writes = rest.some((arg) => /^(--add|--unset|--replace-all|--rename-section|--remove-section|-e|--edit|set|unset|rename-section|remove-section|edit)(=.*)?$/.test(arg));
    if (!reads || writes) return { risk: "mutating", reason: "git config write" };
  }
  // git remote show asks the remote (running the transport its URL names) unless given -n.
  if (sub === "remote" && !(rest.length === 0 || /^(-v|--verbose|get-url)$/.test(rest[0]) || (rest[0] === "show" && rest.includes("-n")))) return { risk: "mutating", reason: "git remote edit, or show asking the remote" };
  if (sub === "reflog" && words.some((arg) => arg === "expire" || arg === "delete" || arg === "drop")) return { risk: "mutating", reason: "git reflog edit" };
  return { risk: "read-only", reason: `git ${sub}` };
}

// Read-only only for these subcommands / flags.
const GIT_READ = new Set(["status", "log", "diff", "show", "branch", "remote", "rev-parse", "ls-files", "ls-tree", "blame", "describe", "tag", "config", "shortlog", "grep", "reflog", "cat-file", "whatchanged"]);
/**
 * Each package manager's subcommands that only read, as its first word. yarn and pnpm run a package.json script for
 * a name they don't know, so theirs are only the built-in commands both versions have.
 */
const NODE_PACKAGES_READ = ["ls", "list", "view", "info", "outdated", "audit", "--version", "-v"];
const PKG_READ = new Map<string, Set<string>>([
  ["npm", new Set(NODE_PACKAGES_READ)],
  ["pnpm", new Set(["ls", "list", "outdated", "audit", "--version", "-v"])],
  ["yarn", new Set(["info", "--version", "-v"])],
  ["cargo", new Set(["--version", "-V", "version"])],
  ["go", new Set(["version"])],
  ["pip", new Set(["--version", "-V", "-v", "list"])],
  ["pip3", new Set(["--version", "-V", "-v", "list"])],
]);

/**
 * For a program on READ_ONLY, why the options it is given make it run a program or write a file, or null when
 * they don't. A program missing here has no such option.
 */
const READ_ONLY_UNLESS = new Map(Object.entries<(args: string[]) => string | null>({
  sed: sedWrites,
  rg: (args) => (args.some((arg) => /^--(pre|hostname-bin)(=|$)/.test(arg)) ? "rg --pre or --hostname-bin runs a program" : null),
  ag: (args) => (args.some((arg) => /^--pag/.test(arg)) ? "ag --pager runs a program" : null),
  sort: (args) => (args.some((arg) => /^--(o|co)/.test(arg) || shortHas(arg, "o", "kStT")) ? "sort --output writes a file; --compress-program runs one" : null),
  man: (args) => (args.some((arg) => arg.startsWith("-") || /[\\/]/.test(arg)) ? "man with an option or a file can run a pager, browser or formatter it names" : null),
  date: (args) => (args.some((arg) => /^--s/.test(arg) || shortHas(arg, "s", "dfrI")) ? "date --set changes the clock" : null),
  file: (args) => (args.some((arg) => /^--co/.test(arg) || shortHas(arg, "C", "efFmP")) ? "file -C writes a compiled magic file" : null),
  tree: (args) => (args.some((arg) => arg === "--output" || shortHas(arg, "oR", "LPIHT")) ? "tree -o writes a file; -R writes one in every folder" : null),
  uniq: (args) => (positionals(args, ["-f", "-s", "-w"]).length > 1 ? "uniq writes its second file" : null),
  xxd: (args) => (positionals(args, ["-c", "-g", "-l", "-o", "-s", "-n", "-C"]).length > 1 ? "xxd writes its second file" : null),
  yq: (args) => (args.some((arg) => /^--(inplace|in-place|split-exp)/.test(arg) || shortHas(arg, "is", "opI")) ? "yq -i edits a file; -s writes files" : null),
  hostname: (args) => (args.some((arg) => !arg.startsWith("-") || /^--(fi|b)/.test(arg) || shortHas(arg, "Fb")) ? "hostname with a name or a file sets the name" : null),
  history: (args) => (args.length === 0 || (args.length === 1 && /^\d+$/.test(args[0])) ? null : "history with an option clears or writes the history"),
  ss: (args) => (args.some((arg) => /^--k/.test(arg) || shortHas(arg, "K", "fAFN")) ? "ss -K closes connections" : null),
  env: (args) => (args.length > 0 ? "env runs another command or changes what it runs with" : null),
  find: (args) => (args.some((arg) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(arg)) ? "find with an action that runs a program or writes" : null),
  fd: (args) => (args.some((arg) => arg.startsWith("--exec") || shortHas(arg, "xX", "edtEcjS")) ? "fd --exec runs a program" : null),
}));

/** Programs that run the program named in their arguments: rated as that program, and as a change at least. */
const WRAPPERS = new Set(["command", "builtin", "nice", "nohup", "timeout", "time", "stdbuf", "ionice", "chrt", "taskset", "setsid"]);
/** Each wrapper's options that take the next word as their value. */
const WRAPPER_VALUES = new Map<string, RegExp>([["nice", /^-n$/], ["timeout", /^-(s|k)$/], ["ionice", /^-(c|n|p)$/], ["stdbuf", /^-(i|o|e)$/]]);

/** A wrapper's program and that program's arguments: after the wrapper's options, and for timeout, taskset and chrt after the word they take first. */
function wrapped(base: string, args: string[]): [string, string[]] | null {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += WRAPPER_VALUES.get(base)?.test(args[i]) === true ? 2 : 1;
  if (base === "timeout" || base === "taskset" || base === "chrt") i++;
  return i < args.length ? [args[i], args.slice(i + 1)] : null;
}

function classifySimple(name: string, args: string[]): { risk: Risk; reason: string } {
  const verdict = classifyByName(name, args);
  // A program named by its path is whatever file is there, not the read-only program of that name.
  if (verdict.risk === "read-only" && /[\\/]/.test(name)) return { risk: "mutating", reason: `${name} runs the program at that path` };
  return verdict;
}

function classifyByName(name: string, args: string[]): { risk: Risk; reason: string } {
  const base = name.replace(/^.*[\\/]/, "");
  if (ESCALATION.has(base)) return { risk: "dangerous", reason: `${base} escalates privileges` };
  if (DANGEROUS.has(base)) return { risk: "dangerous", reason: `${base} can destroy data or stop the machine` };
  if (base === "rm" || base === "rmdir" || base === "del" || base === "Remove-Item") {
    // Commands run without a terminal here, so nothing prompts before each file: a recursive delete is a forced one.
    const recursive = args.some((arg) => /^-[a-zA-Z]*[rR]/.test(arg) || (arg.length >= 3 && "--recursive".startsWith(arg)) || arg === "-Recurse");
    const rootish = args.some((arg) => /^(\/+|\/\*|~[\\/]*|~[\\/]\*|\*|[A-Za-z]:[\\/]?|\$HOME[\\/]*|\$\{HOME\}[\\/]*)$/.test(arg));
    if (rootish || recursive) return { risk: "dangerous", reason: "recursive forced delete" };
    return { risk: "mutating", reason: "deletes files" };
  }
  if (INTERPRETERS.has(base)) return { risk: "unknown", reason: `${base} runs code that cannot be inspected` };
  if (WRAPPERS.has(base)) {
    const inner = wrapped(base, args);
    if (inner == null) return { risk: "mutating", reason: `${base} with nothing the classifier can find to run` };
    const verdict = classifySimple(inner[0], inner[1]);
    return { risk: worst(verdict.risk, "mutating"), reason: `${base} runs ${inner[0]}: ${verdict.reason}` };
  }
  if (base === "git") return classifyGit(args, GIT_READ);
  const packageReads = PKG_READ.get(base);
  if (packageReads != null) {
    const sub = args[0] ?? "";
    const reads = packageReads.has(sub) && (!sub.startsWith("-") || args.length === 1) && !(sub === "audit" && args.some((arg) => arg === "fix" || arg === "--fix"));
    return reads ? { risk: "read-only", reason: `${base} ${sub}` } : { risk: "mutating", reason: `${base} ${sub}`.trim() };
  }
  if (["node", "python", "python3", "ruby", "java", "tsc"].includes(base)) {
    const versionOnly = args.length > 0 && args.every((arg) => /^(--version|-v|-V|--help|-h)$/.test(arg));
    return versionOnly ? { risk: "read-only", reason: `${base} version` } : { risk: "unknown", reason: `${base} runs a program` };
  }
  if (base === "code") return { risk: "mutating", reason: "opens an editor" };
  if (READ_ONLY.has(base) || READ_ONLY.has(name)) {
    const writes = READ_ONLY_UNLESS.get(base)?.(args) ?? null;
    return writes == null ? { risk: "read-only", reason: base } : { risk: "mutating", reason: writes };
  }
  if (["curl", "wget", "Invoke-WebRequest", "iwr"].includes(base)) {
    const writes = args.some((arg) => ["-o", "-O", "--output", "--remote-name", "-X", "--request", "-d", "--data", "-F", "--form", "--upload-file", "-T"].includes(arg));
    return writes ? { risk: "mutating", reason: `${base} sends data or writes a file` } : { risk: "unknown", reason: `${base} reaches the network` };
  }
  return { risk: "mutating", reason: `${base} is not on the read-only list` };
}

function nodeText(node: Node, source: string): string {
  return source.slice(node.startIndex, node.endIndex);
}

/**
 * A word as the shell passes it on once its quotes and escapes are taken off: 'a'b"c" and a''bc give abc, \x gives
 * x, $'x' gives x. Expansions ($x, globs, braces) are left as written.
 */
export function shellValue(word: string): string {
  let out = "";
  let i = 0;
  while (i < word.length) {
    const char = word[i];
    if (char === "'" || (char === "$" && word[i + 1] === "'")) {
      const start = char === "$" ? i + 2 : i + 1;
      const end = word.indexOf("'", start);
      out += word.slice(start, end < 0 ? word.length : end);
      i = end < 0 ? word.length : end + 1;
    } else if (char === '"') {
      for (i++; i < word.length && word[i] !== '"'; i++) {
        if (word[i] === "\\" && i + 1 < word.length && '"\\$`\n'.includes(word[i + 1])) i++;
        out += word[i];
      }
      i++;
    } else if (char === "\\" && i + 1 < word.length) {
      out += word[i + 1];
      i += 2;
    } else {
      out += char;
      i++;
    }
  }
  return out;
}

/**
 * Classify a bash command line. `scope`: the agent's workspace and where the command runs. A read-only rating
 * stands only when the command also passes the read gate (applyReadGate in read-gate.ts, which needs the scope);
 * otherwise it is "mutating", as is anything the classifier can't rate. The scope also decides what a phone is
 * offered (`opaque`).
 */
export async function classifyBash(text: string, wasmDir: string, scope?: PhoneScope): Promise<Classification> {
  // A carriage return is read as a line break, so what follows one is rated as a command of its own.
  const command = text.replace(/\r/g, "\n");
  const parser = await initBashParser(wasmDir);
  const tree = parser.parse(command);
  if (tree == null) return applyReadGate<Classification>("bash", text, { risk: "unknown", commands: [], reasons: ["could not parse"], opaque: true }, scope ?? null);
  const findings: CommandFinding[] = [];
  const reasons: string[] = [];
  let risk: Risk = "read-only";

  let opaque = false;
  if (tree.rootNode.hasError) {
    risk = "unknown";
    opaque = true;
    reasons.push("command has syntax the parser could not read");
  }

  const visit = (node: Node) => {
    switch (node.type) {
      case "command": {
        const nameNode = node.childForFieldName("name");
        const name = nameNode == null ? "" : shellValue(nodeText(nameNode, command));
        const args = node.children
          .filter((child): child is Node => child != null && child.type !== "command_name" && child.type !== "variable_assignment" && child !== nameNode && !child.type.endsWith("redirect"))
          .map((child) => shellValue(nodeText(child, command)));
        const verdict = name === "" ? { risk: "read-only" as Risk, reason: "assignment only" } : classifySimple(name, args);
        findings.push({ text: nodeText(node, command), name, ...verdict });
        risk = worst(risk, verdict.risk);
        break;
      }
      case "file_redirect": {
        const op = node.children.find((child) => child != null && /^(>|>>|&>|&>>|>\||<>)$/.test(child.type));
        const target = node.childForFieldName("destination");
        const targetText = target == null ? "" : shellValue(nodeText(target, command));
        if (op != null && !/^\/dev\/(null|stdout|stderr)$/.test(targetText) && !/^&?\d$/.test(targetText)) {
          risk = worst(risk, "mutating");
          reasons.push(`writes to ${targetText || "a file"}`);
        }
        break;
      }
      case "variable_assignment": {
        // An assignment is a finding of its own, so the command's grant scope is the exact text. Before a command, a
        // locale, time zone or output width or colour with a plain value (safeAssignment in read-gate.ts) is rated
        // as the command it prefixes; any other assignment, and any alone (an exported variable such as PATH or
        // LD_PRELOAD changes what runs next), is mutating.
        const text = nodeText(node, command);
        const variable = text.split("=")[0];
        if (node.parent?.type === "command" && safeAssignment(text)) {
          findings.push({ text, name: variable, risk: "read-only", reason: `sets ${variable} for one command` });
          break;
        }
        findings.push({ text, name: variable, risk: "mutating", reason: `sets ${variable}, which can change what a command runs` });
        risk = worst(risk, "mutating");
        break;
      }
      case "command_substitution":
      case "process_substitution":
        reasons.push(`${node.type.replace("_", " ")} runs a nested command`);
        break;
      case "heredoc_redirect":
        break;
    }
    for (const child of node.children) if (child != null) visit(child);
  };
  visit(tree.rootNode);
  if (!phoneCommandOffered("bash", text, scope ?? null)) opaque = true;
  tree.delete();

  // A pipe into an interpreter turns data into code.
  for (let i = 1; i < findings.length; i++) {
    if (INTERPRETERS.has(findings[i].name.replace(/^.*[\\/]/, ""))) risk = worst(risk, "unknown");
  }
  if (findings.length === 0 && risk === "read-only" && command.trim().length > 0) risk = "unknown";
  if (findings.length === 0 || findings.some((finding) => finding.risk === "unknown")) opaque = true;
  const all = [...reasons, ...findings.filter((f) => f.risk !== "read-only").map((f) => `${f.name}: ${f.reason}`)];
  return applyReadGate("bash", text, { risk, commands: findings, reasons: all, opaque }, scope ?? null);
}
