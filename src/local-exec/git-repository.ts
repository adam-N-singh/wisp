// Whether the repository a git command will use can make git run a program. git takes settings from the
// repository it finds (core.fsmonitor, core.pager, diff and filter drivers, hooks, aliases, includes, a submodule's
// own config…), and the agent can write all of them in its workspace, so a git command rated read-only keeps that
// rating (and runs without asking) only when this check, made when the call is planned, finds the repository inert.
// The user's global and system git config stay trusted, as before.
//
// Verified with git 2.49 on Windows (test/unit/git-repository.test.ts): `git rev-parse` with the options below runs
// nothing from a hostile repository config (core.fsmonitor, core.pager, pager.*, diff.external, core.sshCommand,
// core.editor, alias.*, credential.helper, gpg.program, uploadpack.packObjectsHook, core.hooksPath, include.path,
// core.askPass, core.alternateRefsCommand, sequence.editor). Even so, git's discovery opens the folders a .git file
// or commondir names, which can be on another host, so the repository is found and vetted in JavaScript first and
// git is asked only to confirm it. `git ls-files` does run core.fsmonitor, so it is run only once the config is
// known to be inert. A parent's `git status`, `diff` and `log` run a gitlinked repository's own config; an untracked
// nested repository's isn't entered, but one next to the work tree's top or on the way to the cwd still asks. With
// no repository at all git isn't started by this check, and a command that prints content (git diff, show, blame)
// asks: git diff outside a repository compares the paths it is given as files and folders (--no-index).
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isInside } from "../shared/paths";
import { insideReally, realPath } from "./real-paths";
import { mentionsSensitiveLocation } from "./sensitive";

/**
 * Config keys a repository may set and still be inert: what git init and git clone write, who commits, and two
 * values other tools leave that git never reads as a program. Each runs nothing, whatever its value. Any other key,
 * an include or includeIf, or a line the reader below doesn't fully understand means the command asks.
 * Keys are section.key, or section.*.key for a key under a subsection; lower case, as git compares them.
 */
const INERT_KEYS = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.logallrefupdates",
  "core.ignorecase",
  "core.symlinks",
  "core.autocrlf",
  "core.eol",
  "core.precomposeunicode",
  "remote.*.url",
  "remote.*.fetch",
  "branch.*.remote",
  "branch.*.merge",
  // VS Code records the branch it was made from; git doesn't read it.
  "branch.*.vscode-merge-base",
  "user.name",
  "user.email",
  "init.defaultbranch",
  "extensions.worktreeconfig",
  "extensions.objectformat",
  // git-lfs's format number (git-lfs's programs come from the global config, which stays trusted).
  "lfs.repositoryformatversion",
]);

interface ConfigEntry {
  key: string;
  value: string;
}

/**
 * A git config file as section.key (or section.*.key) and value, or null when it holds anything this reader doesn't
 * fully understand: an old-style [section.sub] header, a backslash anywhere (escapes and line continuations), a
 * key outside a section or on a header's line, a control character.
 */
export function readGitConfig(text: string): ConfigEntry[] | null {
  const entries: ConfigEntry[] = [];
  let section: string | null = null;
  if (/[\\\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return null;
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[([A-Za-z0-9-]+)(?:\s+"([^"]*)")?\]\s*(?:[#;].*)?$/.exec(line);
    if (header != null) {
      section = header[2] == null ? header[1].toLowerCase() : `${header[1].toLowerCase()}.*`;
      continue;
    }
    const pair = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*)|[#;].*)?$/.exec(line);
    if (pair == null || section == null) return null;
    let value = pair[2] ?? "true";
    // A value's comment starts at a # or ; outside quotes; quotes are dropped, as git does.
    let plain = "";
    let quoted = false;
    for (const char of value) {
      if (char === '"') quoted = !quoted;
      else if (!quoted && (char === "#" || char === ";")) break;
      else plain += char;
    }
    if (quoted) return null;
    value = plain.trim();
    entries.push({ key: `${section}.${pair[1].toLowerCase()}`, value });
  }
  return entries;
}

const truthy = (value: string) => /^(true|yes|on|1)$/i.test(value);

/** Environment variables a git command run here is not given: they name another repository, config or program. */
const GIT_ENV_REMOVED = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|EXTERNAL_DIFF|CONFIG.*|SSH.*|ASKPASS|EDITOR|SEQUENCE_EDITOR|PROXY_COMMAND|EXEC_PATH)$/;

/**
 * The environment for a git command that runs as read-only, and for this check's own git: `base` without the
 * variables in GIT_ENV_REMOVED (on Windows, in any case), with optional locks off (so `git status` doesn't write
 * the index), no pager and no prompt for a password. The global and system config are still read.
 */
export function gitReadEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) if (!GIT_ENV_REMOVED.test(name.toUpperCase())) env[name] = value;
  return { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" };
}

/** Whether a command line names git (git, git.exe, in any case), which is when the repository is checked. */
export function namesGit(command: string): boolean {
  return /(^|[^A-Za-z0-9_.-])git(\.exe)?(?![A-Za-z0-9_-])/i.test(command);
}

let gitProgram: string | null | undefined;

/** git's full path from PATH (absolute folders only), so the check never runs a git.exe left in the folder it checks. */
function findGit(): string | null {
  if (gitProgram !== undefined) return gitProgram;
  const names = process.platform === "win32" ? ["git.exe"] : ["git"];
  for (const folder of (process.env.PATH ?? process.env.Path ?? "").split(delimiter)) {
    if (!isAbsolute(folder)) continue;
    for (const name of names) {
      const candidate = join(folder, name);
      if (existsSync(candidate)) return (gitProgram = candidate);
    }
  }
  return (gitProgram = null);
}

function runGit(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const git = findGit();
  if (git == null) return Promise.resolve({ code: -1, stdout: "", stderr: "git was not found" });
  return new Promise((done) => {
    execFile(git, args, { cwd, env: { ...gitReadEnv(process.env), LC_ALL: "C", LANGUAGE: "C" }, timeout: 5_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const code = error == null ? 0 : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? Number((error as { code: number }).code) : -1;
      done({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** A config file's entries: [] when it isn't there, null when it can't be read or understood. */
function configAt(path: string): ConfigEntry[] | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  return readGitConfig(text);
}

const exists = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
};

/** A path to another host (\\host\share, //host/share, and \\?\ forms): never opened by this check. */
const NETWORK = /^(\\\\|\/\/)/;

/**
 * The folder a .git file's "gitdir:" or a commondir file names, from `base`, or why it can't be used: a network
 * path, a folder that isn't there, or one outside `workspace` as written or once links are followed.
 */
function namedFolder(text: string, base: string, workspace: string, what: string): string | { path: string } {
  if (NETWORK.test(text)) return `${what} names a network path`;
  const full = resolve(base, text);
  if (NETWORK.test(full)) return `${what} names a network path`;
  if (!isInside(full, workspace) || !insideReally(full, workspace)) return `${what} names a git directory outside the agent's workspace`;
  if (!exists(full)) return `${what} names a git directory that isn't there`;
  return { path: full };
}

/** A one-line file's text without its line break, or null when it can't be read or holds more than one line. */
function oneLine(path: string): string | null {
  try {
    const text = readFileSync(path, "utf8").replace(/\r?\n$/, "");
    return /[\r\n\0]/.test(text) || text === "" ? null : text;
  } catch {
    return null;
  }
}

const isFolder = (path: string) => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};
const isFile = (path: string) => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};
/** There, but a link (or a junction) rather than a plain file or folder. */
const isLink = (path: string) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/** What walking up from a folder finds, as git looks: the first .git, or a git directory itself; and any .git above the workspace. */
interface Walk {
  /** The folder holding the first .git (a work tree's top). */
  found: string | null;
  /** The first folder that is itself a git directory (named .git, or with a HEAD file and an objects, refs or commondir entry, as git accepts). */
  gitDirAt: string | null;
  /** A folder outside the workspace that holds a .git. */
  above: string | null;
}

function walkUp(start: string, workspace: string): Walk {
  const walk: Walk = { found: null, gitDirAt: null, above: null };
  for (let level = start; ; level = dirname(level)) {
    const dotGit = exists(join(level, ".git"));
    if (dotGit && !isInside(level, workspace)) walk.above ??= level;
    if (walk.found == null && walk.gitDirAt == null) {
      const gitDirLike = isFile(join(level, "HEAD")) && ["objects", "refs", "commondir"].some((name) => exists(join(level, name)));
      if (/^\.git$/i.test(basename(level)) || (!dotGit && gitDirLike)) walk.gitDirAt = level;
      else if (dotGit) walk.found = level;
    }
    if (dirname(level) === level) return walk;
  }
}

/** The reason for a command that prints content (git diff, show, blame) where there is no repository. */
export const NO_REPOSITORY = "there is no git repository here, so git would compare the paths it is given as files and folders and print them";

export type GitRunner =(cwd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * Why the repository a git command run in `cwd` would use could run a program, or reach another host, or null when
 * it can't. The repository is found in JavaScript first, as git looks for it, and no git process starts until it
 * is known to be inert: walking up from `cwd` (as written and once links are followed, which must agree) to the
 * filesystem's root, there is no .git in a folder outside `workspace`; the first .git found (or none: then there is
 * no repository, git isn't run, and the answer is null, or NO_REPOSITORY for a command that prints content) is a
 * plain folder, or a plain file whose "gitdir:" names a folder that is there, inside `workspace` through links and
 * not on a network path, and so is a commondir file's (a plain file too); the command doesn't run in a git
 * directory; its config (and config.worktree with extensions.worktreeConfig), plain files and not links, sets
 * only INERT_KEYS, read by readGitConfig, so no include; its hooks folder holds only *.sample files; it has no
 * .gitmodules at the top and no modules folder; no objects/info/alternates or http-alternates, and an objects
 * folder inside `workspace` through links; no folder at the top or on the way down to `cwd` holds a .git of its
 * own; and the daemon's environment sets neither GIT_ALTERNATE_OBJECT_DIRECTORIES nor GIT_OBJECT_DIRECTORY. Only
 * then is git asked (`run`, git itself by default) which repository it uses, which must be the one found, and
 * whether its index has a gitlink; and, for a command that prints files' content (`content`), whether a file in
 * the index or in any commit reachable from a ref or the reflog has a name a credential store has. Anything unusual gives a reason.
 */
export async function gitRepositoryRisk(cwd: string, workspace: string, options: { run?: GitRunner; content?: boolean } = {}): Promise<string | null> {
  const run = options.run ?? runGit;
  if (!existsSync(cwd)) return null; // The command can't run there.
  // The command's own run drops these (gitReadEnv), but the daemon having them set at all is unusual enough to ask.
  const objects = Object.keys(process.env).find((name) => /^GIT_(ALTERNATE_OBJECT_DIRECTORIES|OBJECT_DIRECTORY)$/i.test(name) && process.env[name]);
  if (objects != null) return `the app's environment sets ${objects.toUpperCase()}, which points git at objects elsewhere`;

  // Find the repository as git would, from the folder as written and as it really is.
  const realCwd = realPath(cwd);
  const realWorkspace = realPath(workspace);
  if (realCwd == null || realWorkspace == null) return "the folder it runs in can't be followed";
  const walks = [walkUp(resolve(cwd), resolve(workspace)), walkUp(realCwd, realWorkspace)];
  const above = walks.find((walk) => walk.above != null)?.above;
  if (above != null) return `there is a git repository above the agent's workspace (${above})`;
  if (walks.some((walk) => walk.gitDirAt != null)) return "the command runs in a git directory, not a work tree";
  const [found, foundReally] = walks.map((walk) => (walk.found == null ? null : realPath(walk.found)));
  if (found !== foundReally) return "the folders it runs in lead to different repositories through links";
  // No repository: git isn't run. git diff then compares the paths it is given as files and folders (--no-index),
  // so a command that prints content asks; status, log and branch only fail.
  if (walks[0].found == null) return options.content === true ? NO_REPOSITORY : null;
  const top = walks[0].found;

  // Its git directory and common directory, read from .git and commondir files without git. Each must be a plain
  // file or folder: a link there would have git read what it leads to.
  const dotGit = join(top, ".git");
  if (!isFile(dotGit) && !isFolder(dotGit)) return "its .git is a link, not a plain folder or file";
  let gitDir = dotGit;
  if (isFile(dotGit)) {
    const line = oneLine(dotGit);
    const named = line == null ? null : /^gitdir: (.+)$/.exec(line);
    if (named == null) return "its .git file has lines this check doesn't read";
    const folder = namedFolder(named[1], top, workspace, "its .git file");
    if (typeof folder === "string") return folder;
    gitDir = folder.path;
  }
  let commonDir = gitDir;
  if (exists(join(gitDir, "commondir"))) {
    if (!isFile(join(gitDir, "commondir"))) return "its commondir is a link, not a plain file";
    const line = oneLine(join(gitDir, "commondir"));
    if (line == null) return "its commondir file has lines this check doesn't read";
    const folder = namedFolder(line, gitDir, workspace, "its commondir file");
    if (typeof folder === "string") return folder;
    commonDir = folder.path;
  }
  if (![gitDir, commonDir, top].every((path) => insideReally(path, workspace))) return "the repository is outside the agent's workspace";

  for (const [name, folder] of [["config", commonDir], ["config.worktree", gitDir]] as const) {
    if (isLink(join(folder, name))) return `its ${name} is a link, not a plain file`;
  }
  const config = configAt(join(commonDir, "config"));
  if (config == null) return "its config has lines this check doesn't read";
  const all = [...config];
  if (config.some((entry) => entry.key === "extensions.worktreeconfig" && truthy(entry.value))) {
    const worktree = configAt(join(gitDir, "config.worktree"));
    if (worktree == null) return "its config.worktree has lines this check doesn't read";
    all.push(...worktree);
  }
  const unknown = all.find((entry) => !INERT_KEYS.has(entry.key));
  if (unknown != null) return `its config sets ${unknown.key}`;

  try {
    const hooks = readdirSync(join(commonDir, "hooks"));
    const hook = hooks.find((name) => !name.endsWith(".sample"));
    if (hook != null) return `it has a hook (${hook})`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "its hooks folder can't be read";
  }
  if (exists(join(top, ".gitmodules")) || exists(join(commonDir, "modules"))) return "it has submodules";
  // Objects borrowed from another repository (git show <hash> would print them), or an objects folder that leads out.
  for (const name of ["alternates", "http-alternates"]) if (exists(join(commonDir, "objects", "info", name))) return `it borrows objects from elsewhere (objects/info/${name})`;
  if (!insideReally(join(commonDir, "objects"), workspace)) return "its objects folder leads outside the agent's workspace";

  // A folder next to the top, or on the way down to the cwd, that is a repository of its own.
  const realTop = realPath(top);
  if (realTop == null) return "the work tree can't be followed";
  const below = relative(realTop, realCwd);
  if (below.startsWith("..") || isAbsolute(below)) return "the command runs outside the repository's work tree";
  const chain = [realTop];
  for (const part of below.split(sep).filter((segment) => segment !== "")) chain.push(join(chain[chain.length - 1], part));
  for (const folder of chain) {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return "a folder of the work tree can't be read";
    }
    for (const entry of entries) {
      if (folder === realTop && entry.name === ".git") continue;
      if ((entry.isDirectory() || entry.isSymbolicLink()) && exists(join(folder, entry.name, ".git"))) return `${entry.name} is a repository of its own`;
    }
  }

  // Only now is git run: `git rev-parse` with these options runs nothing from the repository, and must name the
  // repository found above.
  const probe = await run(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--is-inside-git-dir", "--is-bare-repository", "--show-toplevel"]);
  if (probe.code !== 0) return probe.code === -1 && /not found/.test(probe.stderr) ? "git was not found on PATH to check the repository" : "git could not say which repository it would use";
  const [gitAnswer, commonAnswer, insideGitDir, bare, topAnswer] = probe.stdout.split(/\r?\n/);
  if (insideGitDir !== "false" || bare !== "false" || !gitAnswer || !commonAnswer || !topAnswer) return "the command runs in a git directory, not a work tree";
  const same = (mine: string, git: string) => {
    const real = realPath(mine);
    return real != null && real === realPath(git);
  };
  if (!same(gitDir, gitAnswer) || !same(commonDir, commonAnswer) || !same(top, topAnswer)) return "git's answer doesn't match the repository this check found";

  // A gitlink anywhere in the index (git status, diff and log run that repository's own config). Read only now
  // that the config is inert: ls-files runs core.fsmonitor.
  const index = await run(top, ["ls-files", "--stage", "-z"]);
  if (index.code !== 0) return "git could not list the repository's index";
  if (index.stdout.split("\0").some((line) => line.startsWith("160000 "))) return "it has a submodule (a gitlink)";

  // A command that prints files' content (git show, diff, blame): no file it could print, in the index or anywhere
  // in the history, has a name a credential store has.
  if (options.content === true) {
    const history = await run(top, ["log", "--all", "--reflog", "--format=", "--name-only", "--no-renames", "-z"]);
    if (history.code !== 0) return "git could not list the files its history has held";
    const names = [...index.stdout.split("\0").map((line) => line.slice(line.indexOf("\t") + 1)), ...history.stdout.split(/[\0\n]/)];
    // With a leading separator, a file at the top (credentials) matches as a nested one (x/credentials) does.
    const secret = names.find((name) => name !== "" && mentionsSensitiveLocation(`/${name}`));
    if (secret != null) return `it has tracked ${secret}, which may hold credentials or keys and which git show, diff and blame print`;
  }
  return null;
}
