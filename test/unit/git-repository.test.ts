// A git command rated read-only runs without asking only in a repository that can't make git run a program.
// Real git in temp folders: each hostile setup leaves a marker file if git runs its program.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { gitReadEnv, namesGit, readGitConfig } from "../../src/local-exec/git-repository";
import { LOCAL_TOOLS, type ToolContext } from "../../src/local-exec/tools";

const wasmDir = process.env.TEST_WASM_DIR!;
const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const skip = hasGit ? false : "git is not installed";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A fresh workspace and a folder outside it. */
function folders() {
  const workspace = mkdtempSync(join(os.tmpdir(), "git-ws-"));
  const elsewhere = mkdtempSync(join(os.tmpdir(), "git-out-"));
  roots.push(workspace, elsewhere);
  return { workspace, elsewhere };
}

const forward = (path: string) => path.replace(/\\/g, "/");
const plainEnv = () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name];
  return env;
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, env: plainEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Runs git as a person would (index written, no scrubbed variables) and reports whether the marker appeared. */
function runsMarker(cwd: string, marker: string, ...args: string[]): boolean {
  try {
    execFileSync("git", args, { cwd, env: plainEnv(), stdio: "ignore", timeout: 20_000 });
  } catch {
    // The marker is what counts.
  }
  return existsSync(marker);
}

/** A repository with one commit and a changed file, so status, diff and log have something to show. */
function repository(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-qm", "first");
  writeFileSync(join(dir, "a.txt"), "two\n");
  return dir;
}

async function plan(workspace: string, command: string, cwd?: string) {
  const context = { agentId: "a1", cwd: workspace, wasmDir, shells: {} } as unknown as ToolContext;
  return await LOCAL_TOOLS.run_shell.plan(cwd == null ? { command } : { command, cwd }, context);
}

const asks = (verdict: { risk: string; reasons: string[] }, what: string) => {
  assert.equal(verdict.risk, "mutating", what);
  assert.match(verdict.reasons[0] ?? "", /^the repository's own git settings could run a program/, what);
};

interface Setup {
  name: string;
  /** Why the card says it asks. */
  because: RegExp;
  /** Builds it in the workspace; returns where the command runs, the command, and the marker git would leave. */
  build(workspace: string, elsewhere: string): { cwd: string; command: string; marker: string; proof?: string[] };
}

const touch = (marker: string) => `touch ${forward(marker)}`;

const HOSTILE: Setup[] = [
  {
    name: "core.fsmonitor",
    because: /config sets core\.fsmonitor/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const marker = join(workspace, "marker");
      git(dir, "config", "core.fsmonitor", touch(marker));
      return { cwd: dir, command: "git status", marker, proof: ["status"] };
    },
  },
  {
    name: "core.pager, with git log",
    because: /config sets core\.pager/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const marker = join(workspace, "marker");
      git(dir, "config", "core.pager", `${touch(marker)}; cat`);
      return { cwd: dir, command: "git log", marker };
    },
  },
  {
    name: "diff.external",
    because: /config sets diff\.external/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const marker = join(workspace, "marker");
      git(dir, "config", "diff.external", touch(marker));
      return { cwd: dir, command: "git diff", marker, proof: ["diff"] };
    },
  },
  {
    name: "a textconv driver named by .gitattributes",
    because: /config sets diff\.\*\.textconv/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const marker = join(workspace, "marker");
      writeFileSync(join(dir, ".gitattributes"), "*.txt diff=hostile\n");
      git(dir, "config", "diff.hostile.textconv", `${touch(marker)}; cat`);
      return { cwd: dir, command: "git diff", marker, proof: ["diff"] };
    },
  },
  {
    name: "a clean filter named by .gitattributes",
    because: /config sets filter\.\*\.clean/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const marker = join(workspace, "marker");
      writeFileSync(join(dir, ".gitattributes"), "*.txt filter=hostile\n");
      git(dir, "config", "filter.hostile.clean", `${touch(marker)}; cat`);
      return { cwd: dir, command: "git status", marker, proof: ["status"] };
    },
  },
  {
    name: "a hook",
    because: /has a hook \(post-index-change\)/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const marker = join(workspace, "marker");
      writeFileSync(join(dir, ".git", "hooks", "post-index-change"), `#!/bin/sh\n${touch(marker)}\n`, { mode: 0o755 });
      // git status writes the index (and so runs the hook) only when its timestamps call for it; git add always does.
      return { cwd: dir, command: "git status", marker, proof: ["add", "a.txt"] };
    },
  },
  {
    name: "core.hooksPath",
    because: /config sets core\.hookspath/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const marker = join(workspace, "marker");
      mkdirSync(join(workspace, "hooks"));
      writeFileSync(join(workspace, "hooks", "post-index-change"), `#!/bin/sh\n${touch(marker)}\n`, { mode: 0o755 });
      git(dir, "config", "core.hooksPath", forward(join(workspace, "hooks")));
      return { cwd: dir, command: "git status", marker, proof: ["add", "a.txt"] };
    },
  },
  {
    name: "include.path",
    because: /config sets include\.path/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const marker = join(workspace, "marker");
      writeFileSync(join(workspace, "extra.cfg"), `[core]\n\tfsmonitor = ${touch(marker)}\n`);
      git(dir, "config", "include.path", forward(join(workspace, "extra.cfg")));
      return { cwd: dir, command: "git status", marker, proof: ["status"] };
    },
  },
  {
    name: "a subfolder laid out like a git directory, with the cwd inside it",
    because: /git could not say which repository|git directory/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const marker = join(workspace, "marker");
      const fake = join(dir, "fake");
      mkdirSync(fake);
      git(fake, "init", "-q", "--bare");
      git(fake, "config", "core.pager", `${touch(marker)}; cat`);
      return { cwd: fake, command: "git log", marker };
    },
  },
  {
    name: ".git/commondir pointing at another repository's config",
    because: /config sets core\.fsmonitor/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const other = repository(join(workspace, "other"));
      const marker = join(workspace, "marker");
      git(other, "config", "core.fsmonitor", touch(marker));
      writeFileSync(join(dir, ".git", "commondir"), `${forward(relative(join(dir, ".git"), join(other, ".git")))}\n`);
      return { cwd: dir, command: "git status", marker };
    },
  },
  {
    name: ".git/commondir pointing outside the workspace",
    because: /outside the agent's workspace/,
    build(workspace, elsewhere) {
      const dir = repository(join(workspace, "r"));
      const other = repository(join(elsewhere, "other"));
      writeFileSync(join(dir, ".git", "commondir"), `${forward(join(other, ".git"))}\n`);
      return { cwd: dir, command: "git status", marker: join(workspace, "marker") };
    },
  },
  {
    name: "a nested repository added as a gitlink",
    because: /gitlink/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const sub = repository(join(dir, "lib", "sub"));
      git(sub, "add", "a.txt");
      git(sub, "commit", "-qm", "sub");
      git(dir, "add", "lib/sub");
      git(dir, "commit", "-qm", "gitlink");
      const marker = join(workspace, "marker");
      git(sub, "config", "core.fsmonitor", touch(marker));
      writeFileSync(join(sub, "a.txt"), "three\n");
      return { cwd: dir, command: "git status", marker, proof: ["status"] };
    },
  },
  {
    name: "a nested plain repository in an untracked folder",
    because: /vendor is a repository of its own/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      const vendor = repository(join(dir, "vendor"));
      const marker = join(workspace, "marker");
      git(vendor, "config", "core.fsmonitor", touch(marker));
      return { cwd: dir, command: "git status", marker };
    },
  },
  {
    name: ".git as a file pointing outside the workspace",
    because: /outside the agent's workspace/,
    build(workspace, elsewhere) {
      const real = repository(join(elsewhere, "real"));
      const tree = join(workspace, "tree");
      mkdirSync(tree);
      writeFileSync(join(tree, ".git"), `gitdir: ${forward(join(real, ".git"))}\n`);
      return { cwd: tree, command: "git status", marker: join(workspace, "marker") };
    },
  },
  {
    name: "a worktree whose config.worktree sets core.fsmonitor",
    because: /config sets core\.fsmonitor/,
    build(workspace) {
      const dir = repository(join(workspace, "r"));
      git(dir, "commit", "-qam", "second");
      const tree = join(workspace, "wt");
      git(dir, "worktree", "add", "-q", forward(tree));
      git(dir, "config", "extensions.worktreeConfig", "true");
      const marker = join(workspace, "marker");
      git(tree, "config", "--worktree", "core.fsmonitor", touch(marker));
      writeFileSync(join(tree, "a.txt"), "changed\n");
      return { cwd: tree, command: "git status", marker, proof: ["status"] };
    },
  },
  {
    name: "a worktree in the workspace of a repository outside it",
    because: /outside the agent's workspace/,
    build(workspace, elsewhere) {
      const dir = repository(join(elsewhere, "r"));
      git(dir, "commit", "-qam", "second");
      const tree = join(workspace, "wt");
      git(dir, "worktree", "add", "-q", forward(tree));
      return { cwd: tree, command: "git status", marker: join(workspace, "marker") };
    },
  },
];

for (const setup of HOSTILE) {
  test(`git: ${setup.name} asks, and checking runs nothing`, { skip }, async () => {
    const { workspace, elsewhere } = folders();
    const { cwd, command, marker, proof } = setup.build(workspace, elsewhere);
    const verdict = await plan(workspace, command, cwd);
    asks(verdict, `${setup.name}: ${command}`);
    assert.match(verdict.reasons[0], setup.because, setup.name);
    assert.equal(existsSync(marker), false, `${setup.name}: the check ran the repository's program`);
    // The same as one combined command, and run from a subfolder named as the cwd.
    asks(await plan(workspace, `ls && ${command}`, cwd), `${setup.name}: ls && ${command}`);
    assert.equal(existsSync(marker), false);
    // The setup really is hostile: git, run as a person would, runs the program.
    if (proof != null) assert.equal(runsMarker(cwd, marker, ...proof), true, `${setup.name}: the setup didn't run its program`);
  });
}

test("git: ordinary repositories and a folder that isn't one stay read-only", { skip }, async () => {
  const { workspace, elsewhere } = folders();
  // A fresh repository.
  const fresh = repository(join(workspace, "fresh"));
  // One with a remote, a tracking branch and who commits.
  const tracked = repository(join(workspace, "tracked"));
  git(tracked, "remote", "add", "origin", "https://example.invalid/x.git");
  git(tracked, "config", "branch.main.remote", "origin");
  git(tracked, "config", "branch.main.merge", "refs/heads/main");
  git(tracked, "config", "user.name", "Someone");
  git(tracked, "config", "user.email", "someone@example.invalid");
  // A clone (its config is what git clone writes).
  const source = repository(join(elsewhere, "source"));
  git(workspace, "clone", "-q", forward(source), "clone");
  const clone = join(workspace, "clone");
  // .gitattributes naming drivers no config defines: nothing runs.
  writeFileSync(join(fresh, ".gitattributes"), "*.txt diff=hostile filter=hostile\n");
  // A folder that isn't a repository.
  const plain = join(workspace, "plain");
  mkdirSync(plain);
  for (const cwd of [fresh, tracked, clone, plain]) {
    for (const command of ["git status", "git log --oneline -3", "git diff", "git branch -a", "git remote -v"]) {
      const verdict = await plan(workspace, command, cwd);
      // Outside a repository git diff compares the paths it is given as files and folders, so it asks.
      const expected = cwd === plain && command === "git diff" ? "mutating" : "read-only";
      assert.equal(verdict.risk, expected, `${command} in ${cwd}: ${verdict.reasons.join("; ")}`);
    }
  }
  // A subfolder of a repository.
  mkdirSync(join(fresh, "src"));
  assert.equal((await plan(workspace, "git status", join(fresh, "src"))).risk, "read-only");
  // The workspace itself as the repository.
  const own = folders().workspace;
  repository(own);
  assert.equal((await plan(own, "git status")).risk, "read-only");
});

test("git: a repository above the workspace asks; a command that doesn't name git isn't checked", { skip }, async () => {
  const { elsewhere } = folders();
  const outer = repository(join(elsewhere, "outer"));
  const workspace = join(outer, "agent");
  mkdirSync(workspace);
  asks(await plan(workspace, "git status"), "repository above the workspace");
  assert.equal((await plan(workspace, "ls")).risk, "read-only");
  assert.equal((await plan(workspace, "cat a.txt")).risk, "read-only");
});

test("git: remote show asks unless it is told not to ask the remote (-n)", async () => {
  const { workspace } = folders();
  assert.equal((await plan(workspace, "git remote show origin")).risk, "mutating");
  assert.equal((await plan(workspace, "git remote show -n origin")).risk, "read-only");
});

test("git: a read-only git command runs without variables that name another repository, config or program", { skip }, async () => {
  const { workspace } = folders();
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT, GIT_EXTERNAL_DIFF: process.env.GIT_EXTERNAL_DIFF };
  process.env.GIT_DIR = "hostile-dir";
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_EXTERNAL_DIFF = "hostile-diff";
  try {
    const usesPowerShell = process.platform === "win32" && process.env.WISP_SHELL !== "bash";
    const command = usesPowerShell
      ? 'Write-Output "git=[$env:GIT_DIR][$env:GIT_CONFIG_COUNT][$env:GIT_EXTERNAL_DIFF][$env:GIT_OPTIONAL_LOCKS][$env:GIT_TERMINAL_PROMPT]"'
      : 'echo "git=[$GIT_DIR][$GIT_CONFIG_COUNT][$GIT_EXTERNAL_DIFF][$GIT_OPTIONAL_LOCKS][$GIT_TERMINAL_PROMPT]"';
    const context = (risk: string) =>
      ({ agentId: "a1", cwd: workspace, wasmDir, shells: {}, signal: new AbortController().signal, progress() {}, plan: { risk } }) as unknown as ToolContext;
    const readOnly = await LOCAL_TOOLS.run_shell.execute({ command }, context("read-only"));
    assert.match(readOnly.output, /git=\[\]\[\]\[\]\[0\]\[0\]/);
    // A command that asked (and so was approved) runs with the environment as it is.
    const approved = await LOCAL_TOOLS.run_shell.execute({ command }, context("mutating"));
    assert.match(approved.output, /git=\[hostile-dir\]\[1\]\[hostile-diff\]/);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("git: the config reader understands what git init and clone write, and nothing it can't read fully", () => {
  const clone =
    '[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n\tlogallrefupdates = true\n\tsymlinks = false\n\tignorecase = true\n' +
    '[remote "origin"]\n\turl = https://example.invalid/x.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n';
  assert.deepEqual(readGitConfig(clone)?.map((entry) => entry.key), [
    "core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates", "core.symlinks", "core.ignorecase",
    "remote.*.url", "remote.*.fetch", "branch.*.remote", "branch.*.merge",
  ]);
  assert.deepEqual(readGitConfig("[Extensions]\n\tWorktreeConfig ; a comment\n# note\n"), [{ key: "extensions.worktreeconfig", value: "true" }]);
  assert.deepEqual(readGitConfig('[user]\n\tname = "A ; B" # who\n'), [{ key: "user.name", value: "A ; B" }]);
  for (const text of [
    "[branch.main]\n\tremote = origin\n", // an old-style subsection
    "[core]\n\tfsmonitor = a\\\n\tb\n", // a line continuation
    '[remote "a\\"b"]\n\turl = x\n', // an escape in a subsection
    "bare = true\n", // a key outside a section
    "[core] bare = true\n", // a key on the header's line
    '[user]\n\tname = "open\n', // an unclosed quote
    "[core]\n\tbare\u0000 = true\n", // a control character
    "[core\n", // a broken header
  ]) {
    assert.equal(readGitConfig(text), null, JSON.stringify(text));
  }
  // An include reads as a key of its own, which isn't on the list.
  assert.deepEqual(readGitConfig('[include]\n\tpath = x\n[includeIf "gitdir:/"]\n\tpath = y\n')?.map((entry) => entry.key), ["include.path", "includeif.*.path"]);
});

test("git: the run's environment drops what names another repository, config or program, in any case", () => {
  const env = gitReadEnv({
    PATH: "p", HOME: "h", GIT_DIR: "d", git_work_tree: "w", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "k", GIT_CONFIG_PARAMETERS: "x",
    GIT_SSH_COMMAND: "s", GIT_ASKPASS: "a", GIT_EDITOR: "e", GIT_SEQUENCE_EDITOR: "q", GIT_EXTERNAL_DIFF: "x", GIT_AUTHOR_NAME: "kept",
  });
  assert.deepEqual(env, { PATH: "p", HOME: "h", GIT_AUTHOR_NAME: "kept", GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" });
  for (const command of ["git status", "Git log", "git.exe diff", "(git status)", "ls; git diff", "cd x && git log"]) assert.ok(namesGit(command), command);
  for (const command of ["ls", "cat .gitignore", "cat a.git", "digit", "github-cli"]) assert.ok(!namesGit(command), command);
});
