// Heuristic risk classification for PowerShell command lines (the default
// shell on Windows). It splits pipelines and statement lists, then rates each
// command by verb: Get-/Test-/Select- style cmdlets read, everything else is
// treated as a change. A statement that holds code the splitter can't rate
// (a script block, a .NET or method call, New-Object, a subexpression, the call
// operator or dot-sourcing) is never read-only, and what is inside its braces
// and parentheses is rated as commands of their own.
import { type Classification, type CommandFinding, classifyGit, type Risk } from "./bash-classify";
import { phoneCommandOffered, type PhoneScope } from "./phone-gate";
import { applyReadGate } from "./read-gate";

const READ_VERBS = new Set(["get", "test", "select", "measure", "find", "search", "show", "read", "resolve", "compare", "format", "out-string", "convertto", "convertfrom", "where", "sort", "group", "join", "split", "write-output", "write-host"]);
// ForEach-Object (%, foreach) isn't here: given a member name it calls that method on each item ("% Delete").
const READ_ALIASES = new Set(["ls", "dir", "gci", "cat", "type", "gc", "pwd", "gl", "echo", "where", "sls", "select", "sort", "measure", "ft", "fl", "?", "out-null", "out-string", "out-host", "out-default"]);
/** Native programs that only read, and the arguments each may have: null when none of its options writes or runs anything. */
const NATIVE_READ = new Map<string, RegExp | null>([
  ["ipconfig", /^\/all$/i],
  ["hostname", /^(?!)/],
  ["whoami", null],
  ["systeminfo", null],
  ["tasklist", null],
  ["findstr", null],
  ["tree", null],
]);
/** Read-only cmdlets with a parameter (any prefix PowerShell accepts) that opens a page or changes something. */
const CMDLET_WRITES = new Map<string, { parameter: RegExp; reason: string }>([
  ["get-help", { parameter: /^-o/i, reason: "Get-Help -Online opens a web page" }],
  ["test-computersecurechannel", { parameter: /^-r/i, reason: "Test-ComputerSecureChannel -Repair resets the machine's domain account" }],
]);
/**
 * Text after which the splitter can't be sure where statements begin: a backtick (an escape, which can hide a quote
 * or a line break), a # (a comment, which can hold a quote), or a character outside printable ASCII, tab, CR and LF
 * (PowerShell reads curly quotes as quotes and dashes as dashes).
 */
const HIDES_STATEMENTS = /[`#]|[^\x20-\x7e\t\r\n]/;
const DANGEROUS = /^(format-volume|clear-disk|initialize-disk|remove-partition|stop-computer|restart-computer|set-executionpolicy|disable-computerrestore|bcdedit|diskpart|cipher|reg)$/i;
const DESTRUCTIVE_ALIASES = new Set(["rm", "del", "erase", "rd", "rmdir", "ri", "remove-item"]);
const CODE_RUNNERS = new Set(["iex", "invoke-expression", "invoke-command", "icm", "start-process", "saps", "start", "powershell", "pwsh", "cmd", "bash", "sh", "wsl"]);
const GIT_READ = new Set(["status", "log", "diff", "show", "branch", "remote", "rev-parse", "ls-files", "blame"]);
/** -Recurse by any prefix PowerShell accepts (Remove-Item has no other parameter starting with r), with any dash and an optional :value. */
const RECURSE = /^-r(e(c(u(r(se?)?)?)?)?)?(:.*)?$/i;

const RISK_ORDER: Risk[] = ["read-only", "unknown", "mutating", "dangerous"];
const worst = (a: Risk, b: Risk): Risk => (RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b);

/** Splits at ; | && || and line breaks outside quotes, braces and parentheses. */
function splitStatements(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote != null) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "{" || char === "(") depth++;
    if ((char === "}" || char === ")") && depth > 0) depth--;
    const two = command.slice(i, i + 2);
    if (depth === 0 && (two === "&&" || two === "||")) {
      parts.push(current);
      current = "";
      i++;
      continue;
    }
    // PowerShell ends a statement at a carriage return as at a line feed.
    if (depth === 0 && (char === ";" || char === "|" || char === "\n" || char === "\r")) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/**
 * The statement with what is inside its single-quoted strings (which PowerShell never expands) blanked, and with
 * what is inside double-quoted ones blanked too; each the same length as the statement.
 */
function unquoted(statement: string): { single: string; both: string } {
  let single = "";
  let both = "";
  let quote: string | null = null;
  for (let i = 0; i < statement.length; i++) {
    const char = statement[i];
    if (quote == null || char === quote) {
      quote = quote == null && (char === "'" || char === '"') ? char : null;
      single += char;
      both += char;
    } else if (quote === '"' && char === "`" && i + 1 < statement.length) {
      single += char + statement[++i];
      both += "  ";
    } else {
      single += quote === "'" ? " " : char;
      both += " ";
    }
  }
  return { single, both };
}

/** Why the statement runs code the classifier can't rate; null when it doesn't. */
function runsCode(statement: string): string | null {
  const { single, both } = unquoted(statement);
  if (/\$\(/.test(single) || /@\(/.test(both)) return "runs a subexpression";
  if (both.includes("{")) return "has a script block";
  if (both.includes("::")) return "calls a .NET method";
  if (/\)\s*\./.test(both) || /\.[A-Za-z_]\w*\s*\(/.test(both)) return "calls a method";
  if (/\bnew-object\b/i.test(both)) return "creates an object with New-Object";
  if (/^\.(\s|['"$({])/.test(both)) return "dot-sources a script";
  if (/(^|[^>&])&(?!&)/.test(both)) return "uses the call operator or runs a job";
  return null;
}

/** What is inside each outermost pair of braces or parentheses (outside quotes), to the end when one isn't closed. */
function groups(statement: string): string[] {
  const { both } = unquoted(statement);
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < both.length; i++) {
    const char = both[i];
    if (char === "{" || char === "(") {
      if (depth++ === 0) start = i + 1;
    } else if ((char === "}" || char === ")") && depth > 0 && --depth === 0) out.push(statement.slice(start, i));
  }
  if (depth > 0) out.push(statement.slice(start));
  return out;
}

/**
 * Classify a PowerShell command line. `scope`: the agent's workspace and where the command runs. A read-only rating
 * stands only when the command also passes the read gate (applyReadGate in read-gate.ts, which needs the scope);
 * otherwise it is "mutating", as is anything the classifier can't rate. The scope also decides what a phone is
 * offered (`opaque`; without a scope, a command that names a path is not offered).
 */
export function classifyPowerShell(command: string, scope?: PhoneScope): Classification {
  const verdict = rateCommandLine(command);
  // Offered to a phone only when it is one command the phone gate recognises.
  if (!phoneCommandOffered("powershell", command, scope ?? null)) verdict.opaque = true;
  return applyReadGate("powershell", command, verdict, scope ?? null);
}

/** The classifier's own rating, before the read gate; what is inside braces, parentheses and assignments is rated by it too. */
function rateCommandLine(command: string): Classification {
  const findings: CommandFinding[] = [];
  const reasons: string[] = [];
  let risk: Risk = "read-only";
  let opaque = false;
  const bump = (next: Risk) => {
    risk = worst(risk, next);
  };

  // Statements the splitter may not see are never trusted: the line is a change at least, never offered to a phone,
  // and its "always" covers only the exact text (a finding with no program name first). Each piece between ; | &
  // and line breaks, read without quotes, is rated too, so a delete hidden behind a quote is still dangerous.
  if (HIDES_STATEMENTS.test(command)) {
    let hidden: { risk: Risk; reason: string } = { risk: "mutating", reason: "has a backtick, a # or a character outside ASCII, so its statements can't be split for sure" };
    for (const piece of command.split(/[;|&\n\r]+/)) {
      const statement = piece.replace(/^[\s`'"‘’“”(]+/, "").trim();
      if (statement === "") continue;
      const rated = rateStatement(statement.replace(/[–—―]/g, "-"));
      if (rated.risk === "dangerous") hidden = { risk: "dangerous", reason: `${rated.reason}, behind a quote, a comment or an escape` };
    }
    findings.push({ text: command, name: "", ...hidden });
    bump(hidden.risk);
    opaque = true;
  }

  if (/(^|[^>])>{1,2}\s*(?!\$null\b)[^\s&|]/.test(command.replace(/2>&1/g, ""))) {
    bump("mutating");
    reasons.push("redirects output to a file");
  }
  if (/\b(iex|invoke-expression|start-process|invoke-command)\b|&\s*\(|\[scriptblock\]/i.test(command)) {
    bump("unknown");
    opaque = true;
    reasons.push("runs code that cannot be inspected");
  }

  for (const statement of splitStatements(command)) {
    const { name, ...rated } = rateStatement(statement);
    let verdict: { risk: Risk; reason: string } = rated;
    // Code it can't rate is a change at least; the commands inside its braces and parentheses, or the value of an
    // assignment (which holds them), are rated too, and the statement is as risky as the riskiest.
    const code = runsCode(statement);
    if (code != null && verdict.risk !== "dangerous") verdict = { risk: "mutating", reason: code };
    const assigned = /^\$[^\s=]+\s*[-+*/%]?=\s*(.+)$/s.exec(statement)?.[1];
    for (const part of assigned != null ? [assigned] : groups(statement)) {
      const nested = rateCommandLine(part);
      if (RISK_ORDER.indexOf(nested.risk) > RISK_ORDER.indexOf(verdict.risk)) verdict = { risk: nested.risk, reason: nested.reasons[0] ?? `runs ${part.trim()}` };
    }
    findings.push({ text: statement, name, ...verdict });
    bump(verdict.risk);
  }
  if (findings.length === 0) bump("unknown");
  if (findings.length === 0 || findings.some((finding) => finding.risk === "unknown")) opaque = true;
  return { risk, commands: findings, reasons: [...reasons, ...findings.filter((f) => f.risk !== "read-only").map((f) => (f.name === "" ? f.reason : `${f.name}: ${f.reason}`))], opaque };
}

/** One statement by its command name and arguments, before what runsCode and the nested commands add. */
function rateStatement(statement: string): { name: string; risk: Risk; reason: string } {
  // A statement that starts with a literal, variable or sub-expression is an
  // expression whose value is just written out, not a command.
  if (/^(['"]|\$(?![({])|\d|\(|@\(|\[)/.test(statement) && !/=/.test(statement.replace(/(['"]).*?\1/g, ""))) return { name: "", risk: "read-only", reason: "expression" };
  const name = statement.replace(/^[&.]\s*/, "").split(/\s+/)[0]?.replace(/^["']|["']$/g, "") ?? "";
  // A cmdlet named with its module (Microsoft.PowerShell.Management\Remove-Item) is that cmdlet.
  const lower = name.toLowerCase().replace(/^[\w.]+\\(?=[\w-]+$)/, "");
  // PowerShell reads an en dash, em dash or horizontal bar before a parameter name as a dash.
  const args = statement
    .split(/\s+/)
    .slice(1)
    .map((arg) => arg.replace(/^[–—―]/, "-"));
  if (DANGEROUS.test(lower)) return { name, risk: "dangerous", reason: `${name} can damage the system` };
  if (CODE_RUNNERS.has(lower)) return { name, risk: "unknown", reason: `${name} runs code that cannot be inspected` };
  if (DESTRUCTIVE_ALIASES.has(lower)) {
    // Commands run with -NonInteractive here, so nothing prompts before each item: a recursive delete is a forced one.
    return args.some((arg) => RECURSE.test(arg)) ? { name, risk: "dangerous", reason: "recursive forced delete" } : { name, risk: "mutating", reason: "deletes files" };
  }
  if (lower === "git") return { name, ...classifyGit(args.map((arg) => arg.replace(/^(['"])(.*)\1$/, "$2")), GIT_READ) };
  if (["node", "npm", "python", "py"].includes(lower)) {
    return args.every((arg) => /^(--version|-v|-V)$/.test(arg)) && args.length > 0 ? { name, risk: "read-only", reason: `${name} version` } : { name, risk: "unknown", reason: `${name} runs a program` };
  }
  if (NATIVE_READ.has(lower)) {
    const allowed = NATIVE_READ.get(lower) ?? null;
    return allowed == null || args.every((arg) => allowed.test(arg)) ? { name, risk: "read-only", reason: name } : { name, risk: "mutating", reason: `${name} ${args.join(" ")} changes something` };
  }
  const writes = CMDLET_WRITES.get(lower);
  if (writes != null && args.some((arg) => writes.parameter.test(arg))) return { name, risk: "mutating", reason: writes.reason };
  if (READ_ALIASES.has(lower)) return { name, risk: "read-only", reason: name };
  const verb = lower.includes("-") ? lower.split("-")[0] : lower;
  return READ_VERBS.has(verb) || READ_VERBS.has(lower) ? { name, risk: "read-only", reason: name } : { name, risk: "mutating", reason: `${name} is not a read-only cmdlet` };
}
