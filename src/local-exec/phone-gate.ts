// What the daemon offers a paired phone to approve (offeredToPhones in approvals.ts), beyond the shared rule in
// shared/phone-pc-approvals.ts. It decides only what a phone is offered: a command's risk and what the policy
// runs without asking are the classifiers' and the policy's, unchanged.
//
// It is kept small on purpose. A command is offered only when it is one of the few in PHONE_COMMANDS, alone,
// with only the flags its entry names and plain paths that stay inside the agent's workspace. A write is offered
// only for a document or a note (.md .txt .csv .tsv .log) inside the workspace. Anything else is answered in the app.
import { lstatSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { isInside } from "../shared/paths";
import { readGateProblem, splitWords as words, type Word } from "./read-gate";
import { realPath } from "./real-paths";
import { mentionsSensitiveLocation } from "./sensitive";

/** Where a command runs, for the paths it names: the agent's workspace, and the folder it runs in. */
export interface PhoneScope {
  workspace: string;
  cwd: string;
}

/**
 * One command a phone may be offered. `names`: its name and aliases (PowerShell's in lower case, matched
 * without case). `switches`: the flags it may have alone. `values`: the flags that take the next word, and what
 * that word must be ("count": digits; "literal": one quoted text; "directory": the word Directory; "read": a
 * path read). `countSwitch`: also "-N" with N digits. `paths`: what its other words are ("read": paths read,
 * "folder": folders made, "copy": a file and where it is copied to), from `min` to `max` of them. `required`:
 * flags it must have.
 */
export interface PhoneCommand {
  names: string[];
  switches: string[];
  values: Record<string, string>;
  countSwitch: boolean;
  paths: string;
  min: number;
  max: number;
  required: string[];
}

/** Every command a phone may be offered, by shell. Nothing else is. */
export const PHONE_COMMANDS: { bash: PhoneCommand[]; powershell: PhoneCommand[] } = {
  bash: [
    { names: ["ls"], switches: ["-l", "-a", "-la", "-al", "-1", "-h"], values: {}, countSwitch: false, paths: "read", min: 0, max: 8, required: [] },
    { names: ["cat"], switches: [], values: {}, countSwitch: false, paths: "read", min: 1, max: 8, required: [] },
    { names: ["head"], switches: [], values: { "-n": "count" }, countSwitch: true, paths: "read", min: 1, max: 8, required: [] },
    { names: ["tail"], switches: [], values: { "-n": "count" }, countSwitch: true, paths: "read", min: 1, max: 8, required: [] },
    { names: ["wc"], switches: ["-l", "-w", "-c"], values: {}, countSwitch: false, paths: "read", min: 1, max: 8, required: [] },
    { names: ["mkdir"], switches: ["-p"], values: {}, countSwitch: false, paths: "folder", min: 1, max: 8, required: [] },
    { names: ["cp"], switches: [], values: {}, countSwitch: false, paths: "copy", min: 2, max: 2, required: [] },
  ],
  powershell: [
    { names: ["get-childitem", "ls", "dir", "gci"], switches: ["-force", "-name", "-file", "-directory"], values: {}, countSwitch: false, paths: "read", min: 0, max: 1, required: [] },
    { names: ["get-content", "cat", "gc", "type"], switches: ["-raw"], values: { "-totalcount": "count", "-tail": "count" }, countSwitch: false, paths: "read", min: 1, max: 1, required: [] },
    { names: ["test-path"], switches: [], values: {}, countSwitch: false, paths: "read", min: 1, max: 1, required: [] },
    { names: ["select-string", "sls"], switches: ["-simplematch", "-casesensitive"], values: { "-pattern": "literal", "-path": "read" }, countSwitch: false, paths: "read", min: 0, max: 0, required: ["-pattern", "-path", "-simplematch"] },
    { names: ["new-item"], switches: [], values: { "-itemtype": "directory" }, countSwitch: false, paths: "folder", min: 1, max: 1, required: ["-itemtype"] },
    { names: ["copy-item", "cp", "copy", "cpi"], switches: [], values: {}, countSwitch: false, paths: "copy", min: 2, max: 2, required: [] },
  ],
};

/** The only characters a command offered to a phone may hold: no operator, expansion, redirection, line break or wildcard. */
const COMMAND_TEXT = /^[A-Za-z0-9_\-./\\ '"]+$/;
/** The only characters a path may hold (a space only inside quotes). */
const PATH_TEXT = /^[A-Za-z0-9_\-./\\ ]+$/;
/** Names Windows gives to devices, with any extension. */
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
/** Folder names a git directory has: a folder made or written to is never one, so no folder can pass for a repository. */
const GIT_SHAPED = new Set(["objects", "refs", "hooks"]);
/** The kinds of file a phone may have written: documents and notes. */
const NOTE_EXTENSIONS = new Set(["md", "txt", "csv", "tsv", "log"]);
/** Notes a coding agent reads as its instructions: a .md file whose name before its first dot is one of these. */
const AGENT_NOTES = new Set(["agent", "agents", "claude", "gemini", "qwen", "warp", "crush", "conventions", "copilot-instructions", "cursorrules"]);
/** Python's package lists: a .txt file with one of these in its name, or in a folder named one of them. */
const PACKAGE_LISTS = ["requirements", "constraints"];


/** A path segment that names a plain file or folder: not empty, no dot first (".", "..", dotfiles), no space first or last, no trailing dot, no device name. */
function plainSegment(segment: string): boolean {
  if (segment === "" || segment.startsWith(".") || segment.startsWith(" ") || segment.endsWith(".") || segment.endsWith(" ") || /[:~]/.test(segment)) return false;
  return !DEVICE.test(segment.split(".")[0].trimEnd());
}

/**
 * `path` in the workspace: its segments from the workspace as written and once resolved, and where it
 * resolves to. Null when it is outside, also through a link, or a segment isn't plain, or it names a location
 * that holds credentials.
 */
function inWorkspace(path: string, workspace: string): { written: string[]; real: string[]; at: string } | null {
  const real = realPath(path);
  const root = realPath(workspace);
  if (real == null || root == null || !isInside(path, workspace) || !isInside(real, root)) return null;
  const split = (rel: string) => (rel === "" ? [] : rel.split(/[\\/]+/));
  const written = split(relative(resolve(workspace), resolve(path)));
  const resolved = split(relative(root, real));
  if (!written.every(plainSegment) || !resolved.every(plainSegment)) return null;
  if (mentionsSensitiveLocation(written.join("/")) || mentionsSensitiveLocation(resolved.join("/"))) return null;
  return { written, real: resolved, at: real };
}

const gitShaped = (segments: string[]) => segments.some((segment) => GIT_SHAPED.has(segment.toLowerCase()));

/**
 * A file a phone may have written, by its segments under the workspace: its last extension one of NOTE_EXTENSIONS;
 * not CMake's build (CMakeLists.txt) or an agent's instructions (AGENT_NOTES); and not a package list (a .txt
 * file with PACKAGE_LISTS in its name or in a folder so named).
 */
function noteName(segments: string[]): boolean {
  const lower = segments.map((segment) => segment.toLowerCase());
  const name = lower[lower.length - 1];
  const dot = name.lastIndexOf(".");
  const extension = name.slice(dot + 1);
  if (dot <= 0 || !NOTE_EXTENSIONS.has(extension) || name === "cmakelists.txt") return false;
  if (extension === "md" && AGENT_NOTES.has(name.slice(0, name.indexOf(".")))) return false;
  if (extension === "txt" && PACKAGE_LISTS.some((list) => name.includes(list) || lower.slice(0, -1).includes(list))) return false;
  return true;
}

/**
 * Whether a phone may be offered a write to `path` (a file written or edited, or where a file is copied): inside
 * the agent's workspace, also once links and junctions are followed; no segment with a dot first, a trailing dot
 * or space, a device name, or a git directory's folder name; a document or a note by its last extension (.md
 * .txt .csv .tsv .log) and not one that says what runs (noteName), as written and as resolved; and, when it is
 * there, a plain file with one name only.
 */
export function phoneWritablePath(path: string, workspace: string): boolean {
  const where = inWorkspace(path, workspace);
  if (where == null || where.written.length === 0 || where.real.length === 0) return false;
  if (gitShaped(where.written) || gitShaped(where.real)) return false;
  if (!noteName(where.written) || !noteName(where.real)) return false;
  try {
    const stat = statSync(where.at);
    return stat.isFile() && stat.nlink <= 1;
  } catch {
    return true; // Not there yet.
  }
}

/** A word as a path: plain characters, no leading "-", "/" or "\", only plain segments. The full path, or null. */
function pathWord(word: Word, scope: PhoneScope, shell: "bash" | "powershell"): string | null {
  const text = word.text;
  if (!PATH_TEXT.test(text) || (!word.quoted && text.includes(" ")) || /^[-/\\]/.test(text)) return null;
  // A backslash escapes in bash; PowerShell reads a bare word starting with a digit as a number (1kb, 0x10).
  if (shell === "bash" ? text.includes("\\") : !word.quoted && /^[0-9]/.test(text)) return null;
  const trimmed = text.replace(/[\\/]$/, "");
  if (!trimmed.split(/[\\/]/).every(plainSegment) || mentionsSensitiveLocation(text)) return null;
  return resolve(scope.cwd, trimmed);
}

/** A path read: plain, inside the workspace. */
const readable = (word: Word, scope: PhoneScope, shell: "bash" | "powershell") => {
  const path = pathWord(word, scope, shell);
  return path != null && inWorkspace(path, scope.workspace) != null;
};

/** A folder made: readable, and no segment a git directory's folder name. */
function folder(word: Word, scope: PhoneScope, shell: "bash" | "powershell"): boolean {
  const path = pathWord(word, scope, shell);
  const where = path == null ? null : inWorkspace(path, scope.workspace);
  return where != null && where.written.length > 0 && !gitShaped(where.written) && !gitShaped(where.real);
}

/** A copy: the source a plain file (not a folder or a link) in the workspace, the destination a file a phone may have written. */
function copy(from: Word, to: Word, scope: PhoneScope, shell: "bash" | "powershell"): boolean {
  const source = pathWord(from, scope, shell);
  const target = pathWord(to, scope, shell);
  if (source == null || target == null || inWorkspace(source, scope.workspace) == null) return false;
  try {
    if (!lstatSync(source).isFile()) return false;
  } catch {
    return false;
  }
  return phoneWritablePath(target, scope.workspace);
}

/**
 * Whether `command` is offered to a phone in `shell`: one command from PHONE_COMMANDS, alone, of COMMAND_TEXT
 * characters, with only its own flags (each once, written in full; PowerShell's without case) and its own kind
 * of plain paths, all inside the agent's workspace. A read is offered only when it also passes the read gate
 * (read-gate.ts), whose table holds every read here: the words are split, and the text and paths checked, there
 * first. Without a scope nothing is offered.
 */
export function phoneCommandOffered(shell: "bash" | "powershell", command: string, scope: PhoneScope | null): boolean {
  if (scope == null || !COMMAND_TEXT.test(command)) return false;
  const all = words(command);
  if (all == null || all.length === 0 || all[0].quoted) return false;
  const [head, ...args] = all;
  const fold = (text: string) => (shell === "powershell" ? text.toLowerCase() : text);
  const rule = PHONE_COMMANDS[shell].find((entry) => entry.names.includes(fold(head.text)));
  if (rule == null || (rule.paths === "read" && readGateProblem(shell, command, scope) != null)) return false;
  const seen = new Set<string>();
  const positional: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word.quoted || !word.text.startsWith("-")) {
      positional.push(word);
      continue;
    }
    const flag = fold(word.text);
    if (seen.has(flag)) return false;
    seen.add(flag);
    if (rule.switches.includes(flag) || (rule.countSwitch && /^-\d{1,6}$/.test(flag))) continue;
    const kind = rule.values[flag];
    const value = args[++i];
    if (kind == null || value == null) return false;
    if (kind === "count" && !(!value.quoted && /^\d{1,6}$/.test(value.text))) return false;
    if (kind === "literal" && !value.quoted) return false;
    if (kind === "directory" && !(!value.quoted && value.text.toLowerCase() === "directory")) return false;
    if (kind === "read" && !readable(value, scope, shell)) return false;
  }
  if (!rule.required.every((flag) => seen.has(flag)) || positional.length < rule.min || positional.length > rule.max) return false;
  if (rule.paths === "copy") return copy(positional[0], positional[1], scope, shell);
  if (rule.paths === "folder") return positional.every((word) => folder(word, scope, shell));
  return positional.every((word) => readable(word, scope, shell));
}
