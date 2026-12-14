// More of the approval gaps: reads and network access that ran without asking. PowerShell pipelines that carry
// text into a cmdlet that reads it as a path, git alternates and repository files that name other hosts, diff of
// folders, folder-wide searches and git content that print a credential file, and the narrow reads judged safe
// (git revision suffixes, a locale before a command, sed -n Np, jq paths, date +%format). Then: git diff with no
// repository, bare git directories, jq -f, top-level credentials, links inside a repository, and the bounds the
// walks keep.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { classifyBash } from "../../src/local-exec/bash-classify";
import { gitRepositoryRisk, type GitRunner } from "../../src/local-exec/git-repository";
import { evaluate, type Grant } from "../../src/local-exec/policy";
import { classifyPowerShell } from "../../src/local-exec/powershell-classify";
import { BASH_READS, readGateProblem } from "../../src/local-exec/read-gate";
import { JQ_FILTER, mentionsSensitiveLocation } from "../../src/local-exec/sensitive";
import { LOCAL_TOOLS, type ToolContext } from "../../src/local-exec/tools";
import type { ToolPermission } from "../../src/shared/model";

const wasmDir = process.env.TEST_WASM_DIR!;
const usesPowerShell = process.platform === "win32" && process.env.WISP_SHELL !== "bash";
const windows = process.platform === "win32";
const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const noGit = hasGit ? false : "git is not installed";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
function temp(name: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), `holes-${name}-`));
  roots.push(dir);
  return dir;
}
const forward = (path: string) => path.replace(/\\/g, "/");

/** A workspace with no credential file: a.txt, b.txt, data.json, notes.md, src/a.ts, src/b.ts, and folders dirA and dirB. */
function cleanWorkspace(): string {
  const workspace = temp("ws");
  for (const dir of ["src", "dirA", "dirB"]) mkdirSync(join(workspace, dir));
  for (const [name, text] of [["a.txt", "a\nfoo\n"], ["b.txt", "b\n"], ["data.json", '{"a":{"b":1},"name":"x"}'], ["notes.md", "n\n"], ["src/a.ts", "foo\n"], ["src/b.ts", "bar\n"], ["dirA/x.txt", "1\n"], ["dirB/x.txt", "2\n"]]) {
    writeFileSync(join(workspace, name), text);
  }
  return workspace;
}

const clean = cleanWorkspace();
const cleanScope = { workspace: clean, cwd: clean };
// Outside it: a .ssh folder with a key, and a secret.
const elsewhere = temp("out");
mkdirSync(join(elsewhere, ".ssh"));
writeFileSync(join(elsewhere, ".ssh", "id_rsa"), "KEY\n");
writeFileSync(join(elsewhere, "secret.txt"), "TOPSECRET\n");
// A workspace with a credential file at its top and links out of it.
const dirty = cleanWorkspace();
writeFileSync(join(dirty, ".env"), "SECRET=1\n");
symlinkSync(join(elsewhere, ".ssh"), join(dirty, "sshj"), "junction");
symlinkSync(elsewhere, join(dirty, "jdir"), "junction");
const dirtyScope = { workspace: dirty, cwd: dirty };

const ps = (command: string, scope = cleanScope) => classifyPowerShell(command, scope).risk;
const sh = async (command: string, scope = cleanScope) => (await classifyBash(command, wasmDir, scope)).risk;

function wrongly<T>(cases: T[], expected: (item: T) => boolean, label: (item: T) => string): string[] {
  return cases.filter((item) => !expected(item)).map(label);
}

// ---------------------------------------------------------------------------------------------------------------
// A PowerShell pipeline that carries text or file objects into a cmdlet that reads them.

const PIPELINES_THAT_ASK = [
  "Write-Output C:\\Windows\\win.ini | Get-Content",
  "Write-Output C:\\Windows\\win.ini | Get-Item | Get-Content",
  `Write-Output ${elsewhere}\\.ss?\\id_rs? | Get-Item | Get-Content`,
  `Write-Output ${elsewhere} | Get-ChildItem -Force`,
  "Resolve-Path . | Split-Path -Parent | Get-ChildItem -Name",
  "Write-Output .. | Get-ChildItem",
  "echo ..\\..\\x\\secret.txt | Get-Item | Get-Content",
  "Write-Output Env: | Get-ChildItem",
  "Write-Output HKCU:\\Environment | Get-Item",
  "Write-Output \\\\127.0.0.1\\share\\x | Test-Path",
  "Write-Output C:\\Windows\\win.ini | Select-String -Pattern fonts",
  "Write-Output a.txt | Select-String -Pattern foo",
  "Get-ChildItem -Filter .e?v | Get-Content",
  "Get-ChildItem -Filter sshj\\* | Get-Content",
  "Get-ChildItem -Filter jdir | Get-ChildItem | Get-Content",
  "Get-ChildItem | Get-ChildItem -Name",
  "Get-ChildItem | Get-Content",
  "Get-Item -Path src | Get-ChildItem | Select-String -Pattern SECRET",
  "Get-ChildItem src | Select-String -Pattern foo",
  "Get-Content a.txt | Get-Content",
  "Get-Content a.txt | Select-String -Pattern foo -Path b.txt",
  "Get-Content a.txt | Select-String foo b.txt",
  "Get-Location | Get-ChildItem",
  "Get-ChildItem | Test-Path",
  "Get-ChildItem | Resolve-Path",
  "Get-ChildItem | Join-Path -ChildPath x",
  "Get-ChildItem | Write-Output",
  "Get-ChildItem | Sort-Object Length | Get-Content",
];
const PIPELINES_THAT_STAY = [
  "Get-ChildItem | Format-Table",
  "Get-ChildItem src | Sort-Object -Property Name",
  "Get-Content a.txt | Select-String -Pattern foo -SimpleMatch",
  "Get-Content a.txt | Measure-Object",
  "Get-Content a.txt | Select-String foo",
  "Get-ChildItem | Where-Object Length -gt 1 | Select-Object -First 3",
  "Write-Output hello | Measure-Object",
  "Get-ChildItem; Get-Content a.txt",
];

test("a PowerShell pipeline whose later stage reads a path or file object asks", async () => {
  assert.deepEqual(wrongly(PIPELINES_THAT_ASK, (command) => ps(command, dirtyScope) !== "read-only", (command) => command), []);
  if (usesPowerShell) {
    const context = { agentId: "a1", cwd: dirty, wasmDir, shells: { ownsLog: () => false } } as unknown as ToolContext;
    for (const command of PIPELINES_THAT_ASK) {
      const plan = await LOCAL_TOOLS.run_shell.plan({ command }, context);
      assert.equal(evaluate({ permissionId: "shell", ...plan, workspace: dirty }, {}, []).decision, "ask", command);
    }
  }
});

test("display stages after a read, and Select-String after Get-Content of a checked file, stay read-only", () => {
  assert.deepEqual(wrongly(PIPELINES_THAT_STAY, (command) => ps(command) === "read-only", (command) => `${command}: ${classifyPowerShell(command, cleanScope).reasons.join("; ")}`), []);
});

test("-Filter is a plain name or *.ext, never a path, a pattern or a credential name", () => {
  const cases: Array<[string, boolean]> = [
    ["Get-ChildItem -Filter *.ts", true], ["Get-ChildItem -Filter notes.md", true], ["Get-ChildItem -Filter a_b-c.txt", true], ["Get-ChildItem src -Filter *.ts", true],
    ["Get-ChildItem -Filter .env", false], ["Get-ChildItem -Filter .e?v", false], ["Get-ChildItem -Filter *.pem", false], ["Get-ChildItem -Filter id_rsa", false],
    ["Get-ChildItem -Filter src\\*.ts", false], ["Get-ChildItem -Filter src/a.ts", false], ["Get-ChildItem -Filter ?.ts", false], ["Get-ChildItem -Filter *", false],
    ["Get-ChildItem -Filter *.*", false], ["Get-ChildItem -Filter a*", false], ["Get-ChildItem -Filter ..", false], ["Get-ChildItem -Filter *.key", false],
    ["Get-ChildItem -Include *.ts", false], ["Get-ChildItem -Exclude *.ts", false],
  ];
  assert.deepEqual(wrongly(cases, ([command, stays]) => (ps(command) === "read-only") === stays, ([command, stays]) => `${command} should ${stays ? "stay read-only" : "ask"}`), []);
});

test("bash's listed programs read standard input only as data; none has a flag that takes file names from it", async () => {
  // cat reads what comes down the pipe as text, never as names to open.
  assert.equal(await sh("echo /etc/passwd | cat"), "read-only");
  assert.equal(await sh("cat a.txt | sort | uniq -c"), "read-only");
  // Flags that read file names from standard input or from a file, by program: none is in the table.
  const namesFrom: Array<[string, string]> = [
    ["sort", "--files0-from"], ["du", "--files0-from"], ["wc", "--files0-from"], ["file", "-f"], ["file", "--files-from"], ["grep", "-f"], ["grep", "--file"],
    ["rg", "-f"], ["rg", "--file"], ["cat", "-"], ["tar", "-T"], ["diff", "--from-file"], ["diff", "--to-file"], ["stat", "--files0-from"],
  ];
  const listed = namesFrom.filter(([program, flag]) => {
    const spec = BASH_READS.get(program);
    return spec != null && (spec.switches?.includes(flag) === true || spec.values?.some(([name]) => name === flag) === true);
  });
  assert.deepEqual(listed, []);
  for (const program of ["xargs", "tar", "parallel"]) assert.equal(BASH_READS.has(program), false, program);
  for (const command of ["echo a.txt | xargs cat", "ls | xargs grep x", "sort --files0-from=- ", "wc --files0-from=x", "file -f names.txt"]) assert.notEqual(await sh(command), "read-only", command);
});

// ---------------------------------------------------------------------------------------------------------------
// Git alternates, and writes into a .git folder.

function git(cwd: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name];
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function repository(dir: string, files: Record<string, string> = { "a.txt": "one\n" }): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "first");
  return dir;
}

async function planShell(workspace: string, command: string, cwd?: string) {
  const context = { agentId: "a1", cwd: workspace, wasmDir, shells: { ownsLog: () => false } } as unknown as ToolContext;
  return await LOCAL_TOOLS.run_shell.plan(cwd == null ? { command } : { command, cwd }, context);
}

test("a repository with alternates, or objects that lead out, asks; so does git with an object directory in its environment", { skip: noGit }, async () => {
  const workspace = temp("alt");
  const outside = repository(join(temp("alt-out"), "other"), { "s.txt": "OTHER SECRET\n" });
  const dir = repository(join(workspace, "r"));
  assert.equal((await planShell(workspace, "git show HEAD", dir)).risk, "read-only");
  for (const name of ["alternates", "http-alternates"]) {
    const file = join(dir, ".git", "objects", "info", name);
    writeFileSync(file, `${forward(join(outside, ".git", "objects"))}\n`);
    const plan = await planShell(workspace, "git show HEAD", dir);
    assert.equal(plan.risk, "mutating", name);
    assert.match(plan.reasons[0], /alternates/, name);
    rmSync(file);
  }
  // The objects folder through a junction out of the workspace.
  const linked = repository(join(workspace, "linked"));
  rmSync(join(linked, ".git", "objects"), { recursive: true, force: true });
  symlinkSync(join(outside, ".git", "objects"), join(linked, ".git", "objects"), "junction");
  assert.match((await planShell(workspace, "git log --oneline", linked)).reasons[0] ?? "", /objects/);
  // The daemon's own environment naming an object directory.
  for (const name of ["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_OBJECT_DIRECTORY"]) {
    process.env[name] = join(outside, ".git", "objects");
    try {
      const plan = await planShell(workspace, "git status", dir);
      assert.equal(plan.risk, "mutating", name);
      assert.match(plan.reasons[0], new RegExp(name), name);
    } finally {
      delete process.env[name];
    }
  }
});

test("a write or edit into a .git folder always asks under auto review, and a folder grant doesn't cover it; reads are unchanged", async () => {
  const workspace = temp("gitw");
  mkdirSync(join(workspace, ".git", "objects", "info"), { recursive: true });
  writeFileSync(join(workspace, ".git", "config"), "[core]\n");
  mkdirSync(join(workspace, "sub"));
  const context = { agentId: "a1", cwd: workspace, wasmDir, shells: { ownsLog: () => false } } as unknown as ToolContext;
  const decide = async (tool: "write_file" | "edit_file" | "read_file", path: string, permissions: Record<string, ToolPermission> = {}, grants: Grant[] = []) => {
    const args = tool === "write_file" ? { path, content: "x" } : tool === "edit_file" ? { path, old_string: "a", new_string: "b" } : { path };
    const plan = await LOCAL_TOOLS[tool].plan(args, context);
    return evaluate({ permissionId: tool === "read_file" ? "files.read" : "files.write", ...plan, workspace }, permissions, grants);
  };
  const gitPaths = [".git/objects/info/alternates", ".git/config", ".GIT/hooks/pre-commit", "sub/.git", "sub/.Git/config", "a/b/.git/x"];
  if (windows) {
    gitPaths.push(".git./config", ".git /config");
    // A junction to the .git folder.
    symlinkSync(join(workspace, ".git"), join(workspace, "g"), "junction");
    gitPaths.push("g/config", "g/objects/info/alternates");
  }
  for (const path of gitPaths) {
    for (const tool of ["write_file", "edit_file"] as const) {
      const verdict = await decide(tool, path);
      assert.equal(verdict.decision, "ask", `${tool} ${path}`);
      assert.ok(verdict.reasons.some((reason) => /\.git folder/.test(reason)), `${tool} ${path}: ${verdict.reasons.join("; ")}`);
      const folder = join(workspace, path, "..");
      assert.equal((await decide(tool, path, {}, [{ toolId: "files.write", scope: `dir:${folder}` }, { toolId: "files.write", scope: `dir:${workspace}` }])).decision, "ask", `${tool} ${path} with a folder grant`);
    }
  }
  // Names that only look like it still write without asking; reads of .git stay as they were.
  for (const path of ["notes.md", ".github/skills/x.yml", "x.git/y", "my.git", ".gitignore", ".gitattributes", "git/config"]) {
    assert.equal((await decide("write_file", path)).decision, "allow", path);
  }
  assert.equal((await decide("read_file", ".git/config")).decision, "allow");
});

// ---------------------------------------------------------------------------------------------------------------
// The repository is vetted in JavaScript before any git process starts.

/** A runner that counts calls and runs real git (or answers as told). */
function counting(answer?: (args: string[]) => { code: number; stdout: string; stderr: string } | null) {
  const calls: string[][] = [];
  const run: GitRunner = async (cwd, args) => {
    calls.push(args);
    const told = answer?.(args);
    if (told != null) return told;
    try {
      const stdout = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { code: 0, stdout, stderr: "" };
    } catch (error) {
      const failed = error as { status?: number; stderr?: string };
      return { code: failed.status ?? -1, stdout: "", stderr: String(failed.stderr ?? "") };
    }
  };
  return { calls, run };
}

test("a .git file or config naming another host, or a git dir that isn't there, asks before git runs", { skip: noGit }, async () => {
  const workspace = temp("unc");
  const cases: Array<{ name: string; cwd: string; because: RegExp }> = [];
  // A .git file whose gitdir is a network path (127.0.0.1, as text only).
  for (const [name, target] of [["unc1", "//127.0.0.1/s/r.git"], ["unc2", "\\\\127.0.0.1\\s\\r.git"]]) {
    mkdirSync(join(workspace, name));
    writeFileSync(join(workspace, name, ".git"), `gitdir: ${target}\n`);
    cases.push({ name, cwd: join(workspace, name), because: /network path/ });
  }
  // A config that includes a file on another host.
  const included = repository(join(workspace, "inc"));
  writeFileSync(join(included, ".git", "config"), `${readConfig(included)}[include]\n\tpath = //127.0.0.1/x\n`);
  cases.push({ name: "include", cwd: included, because: /include\.path/ });
  // A gitdir that isn't there.
  mkdirSync(join(workspace, "gone"));
  writeFileSync(join(workspace, "gone", ".git"), `gitdir: ${forward(join(workspace, "missing", ".git"))}\n`);
  cases.push({ name: "unreachable gitdir", cwd: join(workspace, "gone"), because: /isn't there/ });
  // A commondir on another host.
  const common = repository(join(workspace, "common"));
  writeFileSync(join(common, ".git", "commondir"), "//127.0.0.1/s/r.git\n");
  cases.push({ name: "commondir", cwd: common, because: /network path/ });
  // A gitdir outside the workspace, and a folder laid out like a git directory.
  mkdirSync(join(workspace, "out"));
  writeFileSync(join(workspace, "out", ".git"), `gitdir: ${forward(join(elsewhere, "r.git"))}\n`);
  cases.push({ name: "gitdir outside", cwd: join(workspace, "out"), because: /outside the agent's workspace/ });
  const bare = join(workspace, "bare");
  mkdirSync(bare);
  git(bare, "init", "-q", "--bare");
  cases.push({ name: "bare", cwd: bare, because: /git directory/ });
  for (const { name, cwd, because } of cases) {
    const { calls, run } = counting();
    const reason = await gitRepositoryRisk(cwd, workspace, { run });
    assert.ok(reason != null, `${name} should ask`);
    assert.match(reason, because, name);
    assert.deepEqual(calls, [], `${name}: git ran`);
    // Through the plan too.
    assert.equal((await planShell(workspace, "git status", cwd)).risk, "mutating", name);
  }
});

const readConfig = (dir: string) => readFileSync(join(dir, ".git", "config"), "utf8");

test("no .git up to the filesystem root runs no git; a .git file pointing inside the workspace is read as usual", { skip: noGit }, async () => {
  const workspace = temp("plain");
  mkdirSync(join(workspace, "sub"));
  const none = counting();
  assert.equal(await gitRepositoryRisk(join(workspace, "sub"), workspace, { run: none.run }), null);
  assert.deepEqual(none.calls, []);
  // A work tree whose .git file names a git dir elsewhere in the workspace.
  const store = join(workspace, "store");
  const tree = join(workspace, "tree");
  mkdirSync(tree);
  git(workspace, "init", "-q", `--separate-git-dir=${forward(store)}`, forward(tree));
  writeFileSync(join(tree, "a.txt"), "x\n");
  git(tree, "add", "a.txt");
  git(tree, "commit", "-qm", "one");
  const inside = counting();
  assert.equal(await gitRepositoryRisk(tree, workspace, { run: inside.run }), null);
  assert.ok(inside.calls.length > 0);
  assert.equal((await planShell(workspace, "git status", tree)).risk, "read-only");
});

test("git's own answer must agree with the walk, and 'not a repository' counts only when the walk found none", { skip: noGit }, async () => {
  const workspace = temp("agree");
  const dir = repository(join(workspace, "r"));
  const other = repository(join(workspace, "other"));
  const lying = counting((args) => (args[0] === "rev-parse" ? { code: 0, stdout: [join(other, ".git"), join(other, ".git"), "false", "false", other].join("\n") + "\n", stderr: "" } : null));
  assert.match((await gitRepositoryRisk(dir, workspace, { run: lying.run })) ?? "", /doesn't match/);
  const denying = counting((args) => (args[0] === "rev-parse" ? { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git" } : null));
  assert.match((await gitRepositoryRisk(dir, workspace, { run: denying.run })) ?? "", /git could not say/);
});

// ---------------------------------------------------------------------------------------------------------------
// Diff of two files only.

test("diff reads two existing regular files, never folders, links or what isn't there", async () => {
  const workspace = cleanWorkspace();
  symlinkSync(join(workspace, "b.txt"), join(workspace, "lnk.txt"), "file");
  const scope = { workspace, cwd: workspace };
  const cases: Array<[string, boolean]> = [
    ["diff a.txt b.txt", true], ["diff -u a.txt b.txt", true], ["diff dirA dirB", false], ["diff -u dirA dirB", false], ["diff a.txt dirA", false],
    ["diff dirA/x.txt dirB/x.txt", true], ["diff a.txt lnk.txt", false], ["diff a.txt missing.txt", false], ["diff a.txt", false],
  ];
  const wrong: string[] = [];
  for (const [command, stays] of cases) if (((await sh(command, scope)) === "read-only") !== stays) wrong.push(`${command} should ${stays ? "stay read-only" : "ask"}`);
  assert.deepEqual(wrong, []);
});

// ---------------------------------------------------------------------------------------------------------------
// Folder-wide reads, and git's content, never print a credential file in the workspace.

test("a folder-wide search asks when the folder holds a credential file, a link, or is too big to check", async () => {
  const asks = ["grep -r SECRET .", "grep -rn SECRET", "grep -ril secret .", "rg SECRET", "rg SECRET .", "grep -r x sshj", "rg x jdir", "grep -r x src/*.ts"];
  const stays = ["grep -rn foo src", "rg foo src", "grep foo a.txt", "rg foo a.txt", "grep -n foo .env.example"];
  const wrong: string[] = [];
  for (const command of asks) if ((await sh(command, dirtyScope)) === "read-only") wrong.push(`${command} should ask`);
  for (const command of stays.slice(0, 4)) if ((await sh(command, dirtyScope)) !== "read-only") wrong.push(`${command} should stay read-only`);
  assert.deepEqual(wrong, []);
  // PowerShell's Select-String on a folder.
  assert.notEqual(ps("Select-String -Pattern SECRET -Path .", dirtyScope), "read-only");
  // A credential file deeper down, and the bounds.
  const workspace = cleanWorkspace();
  const scope = { workspace, cwd: workspace };
  assert.equal(await sh("grep -rn foo src", scope), "read-only");
  assert.equal(await sh("grep -r foo .", scope), "read-only");
  mkdirSync(join(workspace, "src", "deep", "er"), { recursive: true });
  writeFileSync(join(workspace, "src", "deep", "er", "server.key"), "K\n");
  assert.equal(await sh("grep -rn foo src", scope), "mutating");
  assert.equal(await sh("rg foo src", scope), "mutating");
  rmSync(join(workspace, "src", "deep"), { recursive: true });
  // node_modules and .git are named but not entered.
  mkdirSync(join(workspace, "src", "node_modules", "x"), { recursive: true });
  writeFileSync(join(workspace, "src", "node_modules", "x", "y.js"), "1\n");
  assert.equal(await sh("grep -rn foo src", scope), "read-only");
  rmSync(join(workspace, "src", "node_modules"), { recursive: true });
  // Too deep.
  let folder = join(workspace, "src");
  for (let level = 0; level < 13; level++) folder = join(folder, `d${level}`);
  mkdirSync(folder, { recursive: true });
  assert.equal(await sh("grep -rn foo src", scope), "mutating");
  rmSync(join(workspace, "src", "d0"), { recursive: true });
  // Too many entries.
  mkdirSync(join(workspace, "big"));
  for (let i = 0; i < 5001; i++) writeFileSync(join(workspace, "big", `f${i}.txt`), "");
  assert.equal(await sh("grep -rn foo big", scope), "mutating");
  assert.equal(await sh("grep -rn foo src", scope), "read-only");
});

test("git show, diff and blame ask when the repository has ever tracked a credential file; status and log don't", { skip: noGit }, async () => {
  const workspace = temp("gitsecret");
  const dir = repository(join(workspace, "r"), { "a.txt": "one\n", ".env": "SECRET=1\n" });
  writeFileSync(join(dir, "a.txt"), "two\n");
  for (const command of ["git show HEAD", "git diff", "git diff --cached", "git blame a.txt", "git show HEAD --stat"]) {
    const plan = await planShell(workspace, command, dir);
    assert.equal(plan.risk, "mutating", command);
    assert.match(plan.reasons[0], /\.env/, command);
  }
  for (const command of ["git status", "git log --oneline", "git branch", "git log --stat"]) assert.equal((await planShell(workspace, command, dir)).risk, "read-only", command);
  // Removed from the index but still in history.
  git(dir, "rm", "-q", "--cached", ".env");
  git(dir, "commit", "-qm", "untrack");
  rmSync(join(dir, ".env"));
  const first = git(dir, "rev-parse", "HEAD^").trim();
  assert.equal((await planShell(workspace, `git show ${first}`, dir)).risk, "mutating");
  assert.equal((await planShell(workspace, "git show HEAD", dir)).risk, "mutating");
  // A repository that never had one.
  const plain = repository(join(workspace, "plain"), { "a.txt": "one\n", "src/b.ts": "b\n" });
  for (const command of ["git show HEAD", "git diff", "git blame a.txt", "git show HEAD:src/b.ts", "git log --oneline"]) assert.equal((await planShell(workspace, command, plain)).risk, "read-only", command);
});

// ---------------------------------------------------------------------------------------------------------------
// The loosenings, each with its near misses.

test("a git revision may end in ~N or ^N; ~ and ^ stay refused everywhere else", async () => {
  const cases: Array<[string, boolean]> = [
    ["git show HEAD~1", true], ["git show HEAD^", true], ["git log --oneline main~2^", true], ["git diff HEAD~1 --stat", true], ["git show HEAD~1:src/a.ts", true], ["git diff HEAD^^ HEAD", true],
    ["git show ~1", false], ["git show HEAD~1234", false], ["git show HEAD~x", false], ["git show HEAD@{1}", false], ["git show HEAD^{tree}", false], ["git show HEAD~1/x", false],
    ["git log -n ~1", false], ["git show --format=~", false], ["cat a~1.txt", false], ["ls ~", false], ["echo a^b", false], ["git status ~", false], ["git show ^HEAD", false],
  ];
  const wrong: string[] = [];
  for (const [command, stays] of cases) if (((await sh(command)) === "read-only") !== stays) wrong.push(`bash ${command} should ${stays ? "stay read-only" : "ask"}: ${readGateProblem("bash", command, cleanScope)}`);
  for (const [command, stays] of [["git show HEAD~1", true], ["git log --oneline HEAD^", true], ["Get-Content a~1.txt", false], ["Write-Output a^b", false]] as const) {
    if ((ps(command) === "read-only") !== stays) wrong.push(`PowerShell ${command} should ${stays ? "stay read-only" : "ask"}`);
  }
  assert.deepEqual(wrong, []);
});

test("a locale, time zone or colour setting before a command is rated as that command; every other assignment asks", async () => {
  const cases: Array<[string, boolean]> = [
    ["LC_ALL=C sort a.txt", true], ["TZ=UTC date", true], ["NO_COLOR=1 ls", true], ["LANG=C LC_ALL=C grep foo a.txt", true],
    ["LC_ALL=C", false], ["FOO=1 ls", false], ["PATH=. ls", false], ["GIT_PAGER=cat git log", false], ["LC_ALL=C npm ls", false], ["LC_ALL=C/../x sort a.txt", false],
    ["LC_ALL='C' sort a.txt", false], ["LC_ALL=C; ls", false], ["TZ=UTC rm a.txt", false], ["ls LC_ALL=C", false],
  ];
  const wrong: string[] = [];
  for (const [command, stays] of cases) if (((await sh(command)) === "read-only") !== stays) wrong.push(`${command} should ${stays ? "stay read-only" : "ask"}`);
  assert.deepEqual(wrong, []);
  assert.equal(await sh("TZ=UTC rm -rf ~"), "dangerous");
});

test("sed only as sed -n Np or N,Mp of one checked file", async () => {
  const cases: Array<[string, boolean]> = [
    ["sed -n 5p a.txt", true], ["sed -n 1,20p a.txt", true], ["sed -n '1,20p' a.txt", true], ["sed -n 1,20p src/a.ts", true],
    ["sed -n 1p", false], ["sed 1p a.txt", false], ["sed -n 1,20p a.txt b.txt", false], ["sed -n 1d a.txt", false], ["sed -n '1p;w x' a.txt", false],
    ["sed -n /foo/p a.txt", false], ["sed -n 1,2p .env", false], ["sed -n 1p ../x", false], ["sed -e 1p a.txt", false], ["sed -n -n 1p a.txt", false],
    ["sed -n 1234567890p a.txt", false], ["sed -n 1p -i a.txt", false], ["sed a.txt -n 1p", false], ["sed -n 1,p a.txt", false], ["sed -n 1p src/*.ts", false],
  ];
  const wrong: string[] = [];
  for (const [command, stays] of cases) if (((await sh(command)) === "read-only") !== stays) wrong.push(`${command} should ${stays ? "stay read-only" : "ask"}`);
  assert.deepEqual(wrong, []);
  // Through a junction out of the workspace.
  assert.notEqual(await sh("sed -n 1p jdir/secret.txt", dirtyScope), "read-only");
});

test("jq only with a path filter, -r -c -S, and one checked file; the filter isn't read as a file name", async () => {
  const cases: Array<[string, boolean]> = [
    ["jq . data.json", true], ["jq .a data.json", true], ["jq -r .name data.json", true], ["jq '.[0]' data.json", true], ["jq -c .a[1] data.json", false], ["jq -S -r .a data.json", true], ["jq -c .a.b data.json", true],
    ["jq \".a[1]\" data.json", true],
    ["jq .[0] data.json", false], ["jq env data.json", false], ["jq -n env", false], ["jq . ", false], ["jq '$ENV' data.json", false], ["jq --arg a b . data.json", false],
    ["jq -f prog.jq data.json", false], ["jq . a.txt data.json", false], ["jq '.a|.b' data.json", false], ["jq .a .env", false], ["jq input_filename data.json", false],
    ["jq -L x . data.json", false], ["jq -r -r .a data.json", false], ["jq '.a.b(1)' data.json", false], ["jq '..' data.json", false], ["jq .a ../data.json", false],
  ];
  const wrong: string[] = [];
  for (const [command, stays] of cases) if (((await sh(command)) === "read-only") !== stays) wrong.push(`${command} should ${stays ? "stay read-only" : "ask"}: ${readGateProblem("bash", command, cleanScope)}`);
  assert.deepEqual(wrong, []);
  // The filter word is not a file name; a file argument still is; what was dangerous before this branch stays so.
  assert.equal(mentionsSensitiveLocation("jq .pgpass data.json"), false);
  assert.equal(mentionsSensitiveLocation("jq .a .pgpass"), true);
  assert.equal(mentionsSensitiveLocation("cat .pgpass"), true);
  assert.equal(mentionsSensitiveLocation("jq .env data.json"), true);
});

test("date +FORMAT may hold % in bash; % stays refused elsewhere and in PowerShell", async () => {
  const cases: Array<[string, boolean]> = [
    ["date +%s", true], ["date '+%Y-%m-%d %H:%M'", true], ["date -u +%s", true], ["date", true],
    ["date %s", false], ["date +%s +%s", false], ["echo %s", false], ["date -s +%s", false], ["cat %x", false], ["date +%s%", true], ["printf %s x", false],
  ];
  const wrong: string[] = [];
  for (const [command, stays] of cases) if (((await sh(command)) === "read-only") !== stays) wrong.push(`${command} should ${stays ? "stay read-only" : "ask"}`);
  assert.deepEqual(wrong, []);
  assert.notEqual(ps("Get-Date +%s"), "read-only");
  assert.notEqual(ps("Get-ChildItem | % Name"), "read-only");
});

test("what is not loosened: Get-ChildItem -Recurse, grep -R and npm ls still ask", async () => {
  assert.notEqual(ps("Get-ChildItem -Recurse"), "read-only");
  assert.notEqual(await sh("grep -R foo src"), "read-only");
  assert.notEqual(await sh("npm ls"), "read-only");
  assert.equal(existsSync(clean), true);
});

// ---------------------------------------------------------------------------------------------------------------
// Git with no repository, bare git directories, jq -f, top-level credentials, links, and the walks' bounds.

/** A link, or false when this platform or account refuses to make one. */
function link(target: string, path: string, type: "file" | "dir" | "junction"): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false;
  }
}

test("with no repository, git diff, show and blame ask (git would compare the paths as files); git status doesn't", { skip: noGit }, async () => {
  const workspace = cleanWorkspace();
  writeFileSync(join(workspace, ".env"), "SECRET=1\n");
  for (const command of ["git diff . a.txt", "git diff a.txt b.txt", "git diff dirA dirB", "git diff ENV~1 a.txt", "git show HEAD", "git blame a.txt"]) {
    const plan = await planShell(workspace, command);
    assert.equal(plan.risk, "mutating", command);
    assert.ok(plan.reasons.some((reason) => /no git repository/.test(reason)), `${command}: ${plan.reasons.join("; ")}`);
  }
  for (const command of ["git status", "git log --oneline", "git branch"]) assert.equal((await planShell(workspace, command)).risk, "read-only", command);
  // No git process starts for either.
  const { calls, run } = counting();
  assert.match((await gitRepositoryRisk(workspace, workspace, { run, content: true })) ?? "", /no git repository/);
  assert.equal(await gitRepositoryRisk(workspace, workspace, { run }), null);
  assert.deepEqual(calls, []);
});

test("a folder with HEAD and refs or commondir is a git directory even without objects, and asks before git runs", { skip: noGit }, async () => {
  const workspace = temp("bare2");
  const dir = join(workspace, "half");
  mkdirSync(join(dir, "refs"), { recursive: true });
  writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(dir, "commondir"), "//127.0.0.1/s/r.git\n");
  const { calls, run } = counting();
  assert.match((await gitRepositoryRisk(dir, workspace, { run })) ?? "", /git directory/);
  assert.deepEqual(calls, []);
  assert.equal((await planShell(workspace, "git status", dir)).risk, "mutating");
  // HEAD alone is an ordinary file.
  const plain = join(workspace, "plain");
  mkdirSync(plain);
  writeFileSync(join(plain, "HEAD"), "x\n");
  assert.equal(await gitRepositoryRisk(plain, workspace, { run }), null);
});

test("jq's filter is left out of the credential check only after nothing but -r, -c and -S", () => {
  for (const command of ["jq -f .pgpass data.json", "jq --from-file=.htpasswd x", "jq --from-file .htpasswd x", "jq -L .pgpass . x", "jq --arg a .pgpass . x"]) {
    assert.equal(mentionsSensitiveLocation(command), true, command);
  }
  for (const command of ["jq .pgpass data.json", "jq -r .pgpass data.json", "jq -c -S .pgpass x.json"]) assert.equal(mentionsSensitiveLocation(command), false, command);
});

test("the jq filter pattern, one constant for the gate and the credential check", async () => {
  const accepts = [".", ".a", ".a.b", ".[0]", ".a[1]", ".a[1].b", ".[0][1]", ".[0].a", "._x.y_2"];
  const rejects = ["..", "..a", ".a..b", ".a.", ".a[0]b", ".[0]a", "a", ".a[x]", ".a[-1]", ".1a", ""];
  assert.deepEqual(accepts.filter((filter) => !JQ_FILTER.test(filter)), []);
  assert.deepEqual(rejects.filter((filter) => JQ_FILTER.test(filter)), []);
  const wrong: string[] = [];
  for (const [command, stays] of [["jq .a.b data.json", true], ["jq '.a[1].b' data.json", true], ["jq '.[0][1]' data.json", true], ["jq .a..b data.json", false], ["jq .a. data.json", false]] as const) {
    if (((await sh(command)) === "read-only") !== stays) wrong.push(`${command} should ${stays ? "stay read-only" : "ask"}`);
  }
  assert.deepEqual(wrong, []);
});

test("a credentials file at the top is seen by the folder walk and by git's content check", { skip: noGit }, async () => {
  const workspace = cleanWorkspace();
  writeFileSync(join(workspace, "credentials"), "[default]\nkey=1\n");
  const scope = { workspace, cwd: workspace };
  assert.equal(await sh("grep -r x .", scope), "mutating");
  assert.equal(await sh("rg x", scope), "mutating");
  assert.notEqual(ps("Select-String -Pattern x -Path .", scope), "read-only");
  const repo = temp("credtop");
  const dir = repository(join(repo, "r"), { "a.txt": "one\n", credentials: "[default]\nkey=1\n" });
  const plan = await planShell(repo, "git show HEAD", dir);
  assert.equal(plan.risk, "mutating");
  assert.match(plan.reasons[0], /credentials/);
});

test("a link in the repository (.git, commondir, config, config.worktree, alternates) asks", { skip: noGit }, async (t) => {
  const workspace = temp("links");
  // .git itself a junction to a git directory elsewhere in the workspace.
  const moved = repository(join(workspace, "moved"));
  renameSync(join(moved, ".git"), join(workspace, "store.git"));
  if (!link(join(workspace, "store.git"), join(moved, ".git"), "junction")) return t.skip("this platform refuses links");
  const cases: Array<[string, string]> = [["a .git link", moved]];
  // config a file link to a copy in the workspace.
  const configured = repository(join(workspace, "configured"));
  writeFileSync(join(workspace, "config.copy"), readConfig(configured));
  rmSync(join(configured, ".git", "config"));
  if (!link(join(workspace, "config.copy"), join(configured, ".git", "config"), "file")) return t.skip("this platform refuses file links");
  cases.push(["a config link", configured]);
  // config.worktree, read when worktree config is on.
  const worktree = repository(join(workspace, "worktree"));
  writeFileSync(join(worktree, ".git", "config"), `${readConfig(worktree)}[extensions]\n\tworktreeConfig = true\n`);
  writeFileSync(join(workspace, "wt.copy"), "[user]\n\tname = t\n");
  link(join(workspace, "wt.copy"), join(worktree, ".git", "config.worktree"), "file");
  cases.push(["a config.worktree link", worktree]);
  // commondir a link to a file naming a folder in the workspace.
  const common = repository(join(workspace, "common"));
  writeFileSync(join(workspace, "commondir.copy"), ".\n");
  link(join(workspace, "commondir.copy"), join(common, ".git", "commondir"), "file");
  cases.push(["a commondir link", common]);
  // alternates a link.
  const alternates = repository(join(workspace, "alternates"));
  writeFileSync(join(workspace, "alt.copy"), "\n");
  link(join(workspace, "alt.copy"), join(alternates, ".git", "objects", "info", "alternates"), "file");
  cases.push(["an alternates link", alternates]);
  for (const [name, cwd] of cases) {
    const { calls, run } = counting();
    const reason = await gitRepositoryRisk(cwd, workspace, { run });
    assert.ok(reason != null, `${name} should ask`);
    assert.deepEqual(calls, [], `${name}: git ran`);
  }
  // The same repositories without the links stay read-only.
  const plain = repository(join(workspace, "plain"));
  assert.equal(await gitRepositoryRisk(plain, workspace, { run: counting().run }), null);
});

test("a credential file reachable only from the reflog still makes git show ask", { skip: noGit }, async () => {
  const workspace = temp("reflog");
  const dir = repository(join(workspace, "r"));
  writeFileSync(join(dir, ".env"), "SECRET=1\n");
  git(dir, "add", ".env");
  git(dir, "commit", "-qm", "secret");
  git(dir, "reset", "-q", "--hard", "HEAD~1");
  assert.equal(existsSync(join(dir, ".env")), false);
  const plan = await planShell(workspace, "git show HEAD", dir);
  assert.equal(plan.risk, "mutating");
  assert.match(plan.reasons[0], /\.env/);
});

test("a safe assignment's value names no path", async () => {
  const cases: Array<[string, boolean]> = [
    ["TZ=UTC date", true], ["LC_ALL=C.UTF-8 sort a.txt", true], ["COLUMNS=120 ls", true], ["LANG=en_US.UTF-8 ls", true],
    ["TZ=/etc/localtime date", false], ["TZ=Europe/London date", false], ["LC_ALL=./x sort a.txt", false], ["LC_ALL=.x sort a.txt", false], ["TZ=:/x date", false],
  ];
  const wrong: string[] = [];
  for (const [command, stays] of cases) if (((await sh(command)) === "read-only") !== stays) wrong.push(`${command} should ${stays ? "stay read-only" : "ask"}`);
  assert.deepEqual(wrong, []);
});

test("a .git above the workspace asks; the cwd as written and through links finding different repositories asks", { skip: noGit }, async () => {
  const outer = temp("outer");
  git(outer, "init", "-q");
  const workspace = join(outer, "ws");
  mkdirSync(workspace);
  const above = counting();
  assert.match((await gitRepositoryRisk(workspace, workspace, { run: above.run })) ?? "", /above the agent's workspace/);
  assert.deepEqual(above.calls, []);
  // Two repositories; a junction in the first leads into the second.
  const both = temp("both");
  const first = repository(join(both, "a"));
  const second = repository(join(both, "b"));
  mkdirSync(join(second, "sub"));
  symlinkSync(join(second, "sub"), join(first, "lnk"), "junction");
  const split = counting();
  assert.match((await gitRepositoryRisk(join(first, "lnk"), both, { run: split.run })) ?? "", /different repositories/);
  assert.deepEqual(split.calls, []);
});

test("a write let through is refused at execute when its folder now leads into a .git folder", async () => {
  const workspace = temp("gitexec");
  mkdirSync(join(workspace, ".git"));
  mkdirSync(join(workspace, "g"));
  const context = { agentId: "a1", cwd: workspace, wasmDir, shells: { ownsLog: () => false } } as unknown as ToolContext;
  const plan = await LOCAL_TOOLS.write_file.plan({ path: "g/hook", content: "x" }, context);
  assert.equal(evaluate({ permissionId: "files.write", ...plan, workspace }, {}, []).decision, "allow");
  rmSync(join(workspace, "g"), { recursive: true });
  symlinkSync(join(workspace, ".git"), join(workspace, "g"), "junction");
  await assert.rejects(LOCAL_TOOLS.write_file.execute({ path: "g/hook", content: "x" }, { ...context, plan, unaskedWrite: true } as ToolContext), /\.git folder/);
  assert.equal(existsSync(join(workspace, ".git", "hook")), false);
});

test("exactly 5,000 entries and exactly 12 levels pass the walk; 5,001 and 13 ask", async () => {
  const workspace = cleanWorkspace();
  const scope = { workspace, cwd: workspace };
  mkdirSync(join(workspace, "big"));
  for (let i = 0; i < 5000; i++) writeFileSync(join(workspace, "big", `f${i}.txt`), "");
  assert.equal(await sh("grep -rn foo big", scope), "read-only");
  writeFileSync(join(workspace, "big", "f5000.txt"), "");
  assert.equal(await sh("grep -rn foo big", scope), "mutating");
  let folder = join(workspace, "deep");
  for (let level = 0; level < 12; level++) folder = join(folder, `d${level}`);
  mkdirSync(folder, { recursive: true });
  assert.equal(await sh("grep -rn foo deep", scope), "read-only");
  mkdirSync(join(folder, "d12"));
  assert.equal(await sh("grep -rn foo deep", scope), "mutating");
});
