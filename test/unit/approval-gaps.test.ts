// What runs on this PC without asking under auto review: commands rated read-only (both classifiers), reads and
// writes inside the agent's workspace once links are followed, and never a file that holds a secret.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { classifyBash } from "../../src/local-exec/bash-classify";
import { evaluate, type Grant } from "../../src/local-exec/policy";
import { classifyPowerShell } from "../../src/local-exec/powershell-classify";
import { printsGitContent } from "../../src/local-exec/read-gate";
import { mentionsSensitiveLocation } from "../../src/local-exec/sensitive";
import { LOCAL_TOOLS, type ToolContext } from "../../src/local-exec/tools";
import type { Risk, ToolPermission } from "../../src/shared/model";

const wasmDir = process.env.TEST_WASM_DIR!;
const asks = (risk: Risk) => risk === "mutating" || risk === "dangerous";

// ---------------------------------------------------------------------------------------------------------------
// Gap 1: commands rated read-only that run code or change things.

/** The review's bash list, then each class it stands for: rated at least mutating, so they ask. */
const BASH_NOT_READ_ONLY = [
  "sed -n '1e id' f", "awk 'BEGIN{\"id\"|getline}'", "rg --pre sh x", "sort --compress-program=sh f", "man -P 'x' ls", "git grep -O'x' y",
  "GIT_EXTERNAL_DIFF=x git diff", "GIT_CONFIG_COUNT=1 git status", "LESSOPEN='|x' less f", "LD_PRELOAD=./x.so ls", "npm audit fix --force",
  "npm config set script-shell x",
  // Assignments, before a command or alone (an exported variable such as PATH changes what runs next).
  "PATH=.:$PATH; ls", "X=1; ls", "FOO=bar cat f",
  // A program named by its path is whatever file is there, not the read-only program of that name.
  "./ls", "./cat f", "/tmp/x/grep y",
  // sed: e, w and W commands and flags, a script read from a file, in-place editing, options it doesn't know.
  "sed 's/a/b/w out' f", "sed 's/a/b/e' f", "sed -e '1W out' f", "sed --expression='$e id' f", "sed -f script.sed f", "sed -i 's/a/b/' f",
  "sed --in-pl 's/a/b/' f", "sed -n 'w out' f", "sed -ne '1e id' f", "sed '/x/{e id\n}' f",
  // awk at all.
  "awk '{print}' f", "gawk -f prog.awk f", "awk '{print > \"out\"}' f",
  // rg, ag, sort, man, less, more.
  "rg --pre=sh x", "rg --hostname-bin=x y", "ag --pager=x y", "sort -o out f", "sort --output=out f", "sort -uo out f", "sort --compress=sh f",
  "man --pager=x ls", "man -H ls", "man ./evil.1", "less f", "more f",
  // git: options before the subcommand, options that run a program or write, subcommands that write.
  "git -c core.pager=x log", "git --config-env=core.pager=X log", "git --exec-path=/tmp status", "git --git-dir=x status", "git -p log",
  "git grep --open-files-in-pager=x y", "git grep -nO y", "git diff --ext-diff", "git log --ext-diff", "git show --textconv HEAD",
  "git diff --output=x", "git log --output=/tmp/x", "git cat-file --filters HEAD:x", "git log --show-signature",
  "git branch newname", "git branch -f main HEAD", "git branch --set-upstream-to=origin/main", "git branch --edit-description",
  "git tag v1", "git tag -d v1", "git tag -v v1", "git remote update", "git remote prune origin", "git remote set-head origin -a",
  "git reflog expire --all", "git reflog delete HEAD@{1}", "git config --unset user.name", "git config --get x --add y z",
  "git -C sub branch newname", "git -C sub status",
  // npm, pnpm, yarn, cargo, go, pip: only a short list of subcommands that read.
  "npm --prefix ls install", "npm version patch", "npm help install", "npm why x", "pnpm audit --fix", "yarn version", "yarn config set x y",
  "cargo audit", "cargo outdated", "go list ./...", "pip config set global.index-url x", "npm audit fix",
  // find and fd actions; xargs, env, tee, tar.
  "find . -exec id \\;", "find . -fprint0 x", "find . -fls x", "fd -x rm", "fd --exec-batch rm", "fd -HX rm",
  "xargs ls", "env -S'sh -c id'", "env -i", "env ls", "tee out", "tar -xf a.tar", "tar --to-command=sh -xf a.tar",
  // Other options that write or run: date, file, tree, uniq, xxd, yq, hostname, history, ss, code.
  "date -s 1", "date --set=1", "file -C -m x", "tree -o out", "tree -R", "uniq a b", "xxd a b", "yq -i '.a=1' f.yaml", "yq --split-exp '.a' f.yaml",
  "hostname evil", "hostname -F file", "history -c", "history -w f", "ss -K", "code", "code .",
];

const POWERSHELL_NOT_READ_ONLY = [
  "1 | % { calc }", "ls | % { Remove-Item $_ -Recurse -Force }", "[System.Diagnostics.Process]::Start('cmd.exe','/c calc')",
  "(New-Object -ComObject WScript.Shell).Run('calc')", "[IO.File]::WriteAllText('x','y')", "ipconfig /release",
  // Script blocks, also as a parameter of a cmdlet that reads.
  "Get-ChildItem | Where-Object { $_.Length -gt 1 }", "Get-ChildItem | Select-Object @{n='a';e={calc}}", "Get-ChildItem | Sort-Object { calc }",
  "{ calc }", "Measure-Command { calc }",
  // ForEach-Object calls a method by its name.
  "Get-ChildItem | % Delete", "Get-ChildItem | ForEach-Object Delete", "Get-ChildItem | foreach Delete",
  // Static and method calls, New-Object, subexpressions, the call operator, dot-sourcing, a command in parentheses.
  "[math]::Round(1.5)", "$x.Delete()", "(Get-Item x).Delete()", "New-Object Net.WebClient", "Get-Content $(calc)", "\"$(calc)\"", "@(calc)",
  "(calc)", "Get-Content (calc)", "& calc", "& 'C:\\x\\ls.exe'", ". .\\x.ps1", "Get-ChildItem &",
  // Native programs with arguments not known to only read; options that write or open a page.
  "ipconfig /flushdns", "ipconfig /renew", "hostname evil", "Get-Help Get-Item -Online", "Test-ComputerSecureChannel -Repair",
  // git: the same rules as bash.
  "git branch newname", "git -c core.pager=x log", "git --git-dir=x status", "git diff --ext-diff", "git log --output=x", "git -C sub branch new", "git -C sub status",
];

/** Rated dangerous, as their plain or unabbreviated forms are. */
const DANGEROUS_BASH = ["rm -r ~/Documents", "ls; rm -r ~/", "rm -R build", "rm --recursive build", "rm --rec build", "rm -r ~/", "rm ~/", "echo $(rm -r x)"];
const DANGEROUS_POWERSHELL = [
  "Remove-Item C:\\Users\\me -Rec -Fo", "Remove-Item C:\\Users\\me -Rec", "Remove-Item x -Recurse", "rm x -r", "ri x -Re -Force",
  "Remove-Item x \u2013Recurse \u2013Force", "Remove-Item x -Recurse:$true", "ls | % { Remove-Item $_ -Recurse -Force }",
  "(Remove-Item x -Recurse -Force)", "Get-Content (Remove-Item x -Recurse)", "$null = Remove-Item x -Recurse", "Get-ChildItem | ForEach-Object { rd $_ -r }",
];

/** Ordinary commands that keep their read-only rating, given the agent's workspace (the read gate, read-gate.ts). */
const BASH_READ_ONLY = [
  "ls", "ls -la", "cat file", "git status", "git log", "git log --oneline -5", "git diff", "git diff --stat", "git show HEAD", "grep x file", "rg x",
  "rg -n x src", "find . -name x", "find . -name '*.ts' -type f", "sort file", "sort -rn file", "uniq -c file", "date", "tree", "tree -L 2",
  "hostname", "file x", "git branch", "git branch -a", "git tag", "git tag -l", "git --no-pager log", "git remote -v", "git rev-parse HEAD",
  "git ls-files", "git blame src/index.ts", "head -n 20 README.md", "wc -l f", "du -sh .", "echo hi", "pwd", "cat a.txt | grep foo | sort | uniq -c",
  "diff a b",
  // Back to read-only in their narrow forms: sed -n Np and jq with a path filter, each of one file, and date's +FORMAT.
  "sed -n 1p file", "sed -n '1,20p' file", "date +%s", "jq . data.json",
];

const POWERSHELL_READ_ONLY = [
  "Get-ChildItem", "Get-Content file", "Get-Content log.txt -Tail 50", "Select-String x file", "git status", "git log", "git diff",
  "Get-ChildItem | Sort-Object Length", "Get-ChildItem | Where-Object Length -gt 1", "Get-Content a.txt | Select-Object -First 20", "Get-Location",
  "Test-Path package.json", "dir", "cat README.md", "ipconfig", "ipconfig /all", "hostname", "Get-ChildItem | Measure-Object", "git branch",
];

/**
 * Ordinary commands rated read-only before the read gate that now ask, since they aren't in its table or use what
 * it doesn't check: package managers, sed other than -n Np, jq other than a path filter, yq, xxd, man, env,
 * history, ss, options outside the table, a % outside date's +FORMAT or a $ in the text, git config, reflog and
 * grep, a listing that walks folders, a glob in a folder not there, a path outside the workspace, programs that
 * list processes, and PowerShell expressions. They are mutating, never dangerous.
 */
const BASH_NOW_ASK = [
  "npm ls", "npm list --depth 0", "npm outdated", "npm view react version", "npm audit", "npm --version", "pnpm ls", "yarn --version",
  "cargo --version", "go version", "pip list", "sed 's/a/b/g' file", "sed -n '/foo/p' file",
  "sed -n -e 1p -e '$p' file", "sed -E 's/(a+)/<\\1>/' file", "sed '1d;$d' file", "sort -k2,2 -t, file", "date -Iseconds", "man ls",
  "xxd file", "hostname -s", "history", "ss -tlnp", "git branch --list 'f*'", "git config --get user.name", "git config --list", "git reflog",
  "git grep -n x", "env", "jq -n env", "yq '.a' f.yaml",
];

const POWERSHELL_NOW_ASK = [
  "Get-ChildItem -Recurse -Filter *.ts", "Select-String TODO -Path src\\*", "Get-Process", "whoami /all", "tasklist /v", "(Get-Date)", "'hello'",
  "$env:PATH", "Get-Help Get-Item", "Get-ChildItem C:\\ | Select-Object Name",
];

// The review's own examples are rated at least mutating; the rest of each class is not read-only (an interpreter
// such as xargs stays "unknown", which asks too).
test("gap 1: commands that run a program or change something are not read-only (bash)", async () => {
  for (const [index, command] of BASH_NOT_READ_ONLY.entries()) {
    const verdict = await classifyBash(command, wasmDir);
    const why = `${JSON.stringify(command)} -> ${verdict.risk} (${verdict.reasons.join("; ")})`;
    assert.ok(index < 12 ? asks(verdict.risk) : verdict.risk !== "read-only", why);
  }
});

test("gap 1: commands that run a program or change something are not read-only (PowerShell)", () => {
  for (const [index, command] of POWERSHELL_NOT_READ_ONLY.entries()) {
    const verdict = classifyPowerShell(command);
    const why = `${JSON.stringify(command)} -> ${verdict.risk} (${verdict.reasons.join("; ")})`;
    assert.ok(index < 6 ? asks(verdict.risk) : verdict.risk !== "read-only", why);
  }
});

test("gap 1: a recursive delete is dangerous, abbreviated, unforced or inside something else", async () => {
  for (const command of DANGEROUS_BASH) assert.equal((await classifyBash(command, wasmDir)).risk, "dangerous", command);
  for (const command of DANGEROUS_POWERSHELL) assert.equal(classifyPowerShell(command).risk, "dangerous", command);
  // A delete that isn't recursive and names no root or home folder still only changes something.
  assert.equal((await classifyBash("rm old.log", wasmDir)).risk, "mutating");
  assert.equal(classifyPowerShell("Remove-Item old.log").risk, "mutating");
  assert.equal(classifyPowerShell("Remove-Item old.log -Filter *.tmp").risk, "mutating");
});

test("gap 1: ordinary commands keep their read-only rating in the workspace, and the rest of the old list asks", async () => {
  const workspace = mkdtempSync(join(os.tmpdir(), "gaps-ordinary-"));
  // diff reads two existing regular files.
  for (const name of ["a", "b"]) writeFileSync(join(workspace, name), `${name}\n`);
  try {
    const scope = { workspace, cwd: workspace };
    for (const command of BASH_READ_ONLY) {
      const verdict = await classifyBash(command, wasmDir, scope);
      assert.equal(verdict.risk, "read-only", `${JSON.stringify(command)} -> ${verdict.risk} (${verdict.reasons.join("; ")})`);
    }
    for (const command of POWERSHELL_READ_ONLY) {
      const verdict = classifyPowerShell(command, scope);
      assert.equal(verdict.risk, "read-only", `${JSON.stringify(command)} -> ${verdict.risk} (${verdict.reasons.join("; ")})`);
    }
    for (const command of BASH_NOW_ASK) assert.equal((await classifyBash(command, wasmDir, scope)).risk, "mutating", command);
    for (const command of POWERSHELL_NOW_ASK) assert.equal(classifyPowerShell(command, scope).risk, "mutating", command);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("gap 1: auto review asks for them through a real run_shell plan", async () => {
  const workspace = mkdtempSync(join(os.tmpdir(), "gaps-shell-"));
  for (const name of ["a", "b"]) writeFileSync(join(workspace, name), `${name}\n`);
  try {
    const context = { agentId: "a1", cwd: workspace, wasmDir, shells: { ownsLog: () => false } } as unknown as ToolContext;
    const usesPowerShell = process.platform === "win32" && process.env.WISP_SHELL !== "bash";
    const [risky, ordinary] = usesPowerShell ? [[...POWERSHELL_NOT_READ_ONLY, ...POWERSHELL_NOW_ASK], POWERSHELL_READ_ONLY] : [[...BASH_NOT_READ_ONLY, ...BASH_NOW_ASK], BASH_READ_ONLY];
    for (const command of risky) {
      const plan = await LOCAL_TOOLS.run_shell.plan({ command }, context);
      assert.equal(evaluate({ permissionId: "shell", ...plan, workspace }, {}, []).decision, "ask", command);
    }
    for (const command of ordinary) {
      const plan = await LOCAL_TOOLS.run_shell.plan({ command }, context);
      // This workspace is no repository, where git diff and show would print the paths they are given.
      assert.equal(evaluate({ permissionId: "shell", ...plan, workspace }, {}, []).decision, printsGitContent(command) ? "ask" : "allow", command);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Gap 2: paths that leave the workspace through links.

const temp = (name: string) => mkdtempSync(join(os.tmpdir(), `gaps-${name}-`));
const workspace = temp("ws");
const elsewhere = temp("other");
after(() => {
  for (const dir of [workspace, elsewhere]) {
    try {
      for (const entry of readdirSync(dir)) chmodSync(join(dir, entry), 0o755);
    } catch {
      // nothing to restore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
writeFileSync(join(workspace, "notes.md"), "mine");
mkdirSync(join(workspace, "src"));
writeFileSync(join(workspace, "src", "index.ts"), "export {};");
writeFileSync(join(elsewhere, "secret.txt"), "TOPSECRET");
const shells = { ownsLog: () => false };
const context = { agentId: "a1", cwd: workspace, wasmDir, shells, signal: new AbortController().signal } as unknown as ToolContext;

async function decide(tool: string, args: Record<string, unknown>, permissions: Record<string, ToolPermission> = {}, grants: Grant[] = []) {
  const plan = await LOCAL_TOOLS[tool].plan(args, context);
  return { plan, decision: evaluate({ permissionId: LOCAL_TOOLS[tool].descriptor.permissionId, ...plan, workspace }, permissions, grants).decision };
}

test("gap 2: ordinary reads and writes in the workspace still run without asking", async () => {
  assert.equal((await decide("write_file", { path: "notes.md", content: "x" })).decision, "allow");
  assert.equal((await decide("write_file", { path: "new/deeper/file.md", content: "x" })).decision, "allow");
  assert.equal((await decide("edit_file", { path: "notes.md", old_string: "a", new_string: "b" })).decision, "allow");
  assert.equal((await decide("read_file", { path: "src/index.ts" })).plan.risk, "read-only");
  assert.equal((await decide("read_file", { path: "src/index.ts" })).decision, "allow");
  assert.equal((await decide("list_directory", {})).decision, "allow");
  assert.equal((await decide("search_files", { pattern: "x" })).decision, "allow");
});

test("gap 2: a junction out of the workspace is followed before the check: it asks", async (t) => {
  try {
    symlinkSync(elsewhere, join(workspace, "junction"), "junction");
  } catch {
    t.skip("this system would not create a junction");
    return;
  }
  for (const [tool, args] of [
    ["write_file", { path: "junction/x.md", content: "x" }],
    ["edit_file", { path: "junction/secret.txt", old_string: "T", new_string: "t" }],
    ["read_file", { path: "junction/secret.txt" }],
    ["list_directory", { path: "junction" }],
    ["search_files", { pattern: "x", path: "junction" }],
  ] as const) {
    const { plan, decision } = await decide(tool, args);
    assert.equal(decision, "ask", `${tool} ${JSON.stringify(args)} -> ${decision} (${plan.risk})`);
  }
  if (process.platform === "win32") {
    // Case: the workspace in another case is still the workspace; the junction in another case still leads out.
    assert.equal((await decide("write_file", { path: join(workspace.toUpperCase(), "NOTES.md"), content: "x" })).decision, "allow");
    assert.equal((await decide("write_file", { path: "JUNCTION/x.md", content: "x" })).decision, "ask");
    // A junction's 8.3 short name, under the workspace as written, leads out the same way (where the volume makes short names).
    symlinkSync(elsewhere, join(workspace, "long-junction-name"), "junction");
    const short = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${join(workspace, "long-junction-name")}').ShortPath`], { encoding: "utf8" }).trim();
    const segment = basename(short);
    if (segment.includes("~")) {
      assert.equal((await decide("write_file", { path: join(segment, "x.md"), content: "x" })).decision, "ask", segment);
      assert.equal((await decide("read_file", { path: join(segment, "secret.txt") })).decision, "ask", segment);
    } else t.diagnostic("this volume makes no 8.3 short names");
  }
  // A standing grant for the workspace folder doesn't cover a write that lands outside it; a denial still does.
  const grant = [{ toolId: "files.write", scope: `dir:${workspace}` }];
  assert.equal((await decide("write_file", { path: "junction/x.md", content: "x" }, { "files.write": "ask_always" }, grant)).decision, "ask");
  assert.equal((await decide("write_file", { path: "notes.md", content: "x" }, { "files.write": "ask_always" }, grant)).decision, "allow");
  const denial = [{ toolId: "files.write", scope: `deny:dir:${workspace}` }];
  assert.equal((await decide("write_file", { path: "junction/x.md", content: "x" }, { "files.write": "trusted" }, denial)).decision, "block");
});

test("gap 2: a directory symlink and a file symlink out of the workspace ask", async (t) => {
  try {
    symlinkSync(elsewhere, join(workspace, "dirlink"), "dir");
    symlinkSync(join(elsewhere, "secret.txt"), join(workspace, "filelink.txt"), "file");
  } catch {
    t.skip("this system would not create a symlink (Windows without Developer Mode)");
    return;
  }
  assert.equal((await decide("write_file", { path: "dirlink/x.md", content: "x" })).decision, "ask");
  assert.equal((await decide("write_file", { path: "filelink.txt", content: "x" })).decision, "ask");
  assert.equal((await decide("read_file", { path: "filelink.txt" })).decision, "ask");
  assert.equal((await decide("read_file", { path: "dirlink/secret.txt" })).decision, "ask");
  // A search of the workspace doesn't read through a link out of it.
  const found = await LOCAL_TOOLS.search_files.execute({ pattern: "TOPSECRET" }, context);
  assert.ok(!found.output.includes("TOPSECRET"), found.output);
});

test("gap 2: a link to something that holds a secret is rated by where it leads", async (t) => {
  const keys = join(elsewhere, ".ssh");
  mkdirSync(keys, { recursive: true });
  writeFileSync(join(keys, "id_ed25519"), "key");
  try {
    symlinkSync(keys, join(workspace, "keys"), "junction");
  } catch {
    t.skip("this system would not create a junction");
    return;
  }
  assert.equal((await decide("read_file", { path: "keys/id_ed25519" })).plan.risk, "dangerous");
  assert.equal((await decide("list_directory", { path: "keys" })).plan.risk, "dangerous");
});

test("gap 2: a write to a file with a second hard link asks; reading it doesn't", async (t) => {
  writeFileSync(join(elsewhere, "shared.md"), "x");
  try {
    linkSync(join(elsewhere, "shared.md"), join(workspace, "shared.md"));
  } catch {
    t.skip("this system would not make a hard link here");
    return;
  }
  assert.equal((await decide("write_file", { path: "shared.md", content: "y" })).decision, "ask");
  assert.equal((await decide("edit_file", { path: "shared.md", old_string: "x", new_string: "y" })).decision, "ask");
  assert.equal((await decide("read_file", { path: "shared.md" })).decision, "allow");
});

test("gap 2: a dangling link, a link loop and a file used as a folder fail closed", async (t) => {
  // Through a file: the path can't be resolved, so it asks (the write would fail anyway).
  assert.equal((await decide("write_file", { path: "notes.md/x.md", content: "x" })).decision, "ask");
  try {
    symlinkSync(join(elsewhere, "missing"), join(workspace, "dangling"), "junction");
    symlinkSync(join(workspace, "loop-b"), join(workspace, "loop-a"), "junction");
    symlinkSync(join(workspace, "loop-a"), join(workspace, "loop-b"), "junction");
  } catch {
    t.skip("this system would not create a junction");
    return;
  }
  for (const path of ["dangling", "dangling/x.md", "loop-a/x.md"]) {
    assert.equal((await decide("write_file", { path, content: "x" })).decision, "ask", path);
    assert.equal((await decide("read_file", { path })).decision, "ask", path);
  }
});

test("gap 2: a folder that can't be read fails closed", async (t) => {
  const locked = join(workspace, "locked");
  mkdirSync(join(locked, "sub"), { recursive: true });
  try {
    if (process.platform === "win32") execFileSync("icacls", [locked, "/deny", "*S-1-1-0:(OI)(CI)(RX)"], { stdio: "ignore" });
    else chmodSync(locked, 0);
  } catch {
    t.skip("could not take the read right away from a folder");
    return;
  }
  try {
    try {
      readdirSync(join(locked, "sub"));
      t.skip("the folder can still be read (running with rights that ignore it)");
      return;
    } catch {
      // As intended.
    }
    assert.equal((await decide("write_file", { path: "locked/sub/x.md", content: "x" })).decision, "ask");
    assert.equal((await decide("read_file", { path: "locked/sub/x.md" })).decision, "ask");
  } finally {
    if (process.platform === "win32") execFileSync("icacls", [locked, "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
    else chmodSync(locked, 0o755);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Gap 3: files that hold secrets.

const SECRET_FILES = [
  "credentials.json", "credentials", "client_secret.json", "client_secret_1234.apps.googleusercontent.com.json", "service-account.json",
  "service-account-prod.json", "my-serviceaccount-key.json", "server.key", "cert.pem", "store.p12", "store.pfx", "release.jks", "debug.keystore",
  "vault.kdbx", "terraform.tfstate", "terraform.tfstate.backup", "prod.tfvars", "secrets.yaml", "secrets.yml", "secrets.json", "secret.yaml",
  "secret.yml", ".netrc", "_netrc", ".pgpass", ".htpasswd", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "kubeconfig", ".dockercfg",
  ".docker/config.json", "wallet.dat", "CREDENTIALS.JSON", "Secrets.YAML", "Server.KEY",
];
const ORDINARY_FILES = ["notes.md", "README.md", "public.crt", "server.cer", "keys.md", "credentials.md", "secret-santa.md", "terraform.tf", "wallet.md", "monkey.ts", "src/index.ts"];

test("gap 3: files that hold secrets are recognized, by name and with a folder, in any case", () => {
  for (const name of SECRET_FILES) {
    // A file named credentials alone counts in a command that reads it (read-gate.test.ts), not as a bare word.
    const bare = /^credentials(\.json)?$/i.test(name) ? [] : [name];
    for (const text of [...bare, `config/${name}`, `C:\\Users\\me\\proj\\${name}`]) assert.ok(mentionsSensitiveLocation(text), text);
  }
  for (const name of ORDINARY_FILES) assert.ok(!mentionsSensitiveLocation(name), name);
});

test("gap 3: a read of one, or a command that names one, is dangerous", async () => {
  const usesPowerShell = process.platform === "win32" && process.env.WISP_SHELL !== "bash";
  for (const name of SECRET_FILES) {
    assert.equal((await LOCAL_TOOLS.read_file.plan({ path: name }, context)).risk, "dangerous", name);
    for (const command of [`cat ${name}`, `cat '${name}'`, `cat x;cat ${name};`, `grep -r x --file=${name}`, usesPowerShell ? `Get-Content (${name})` : `cat $(echo ${name})`]) {
      assert.equal((await LOCAL_TOOLS.run_shell.plan({ command }, context)).risk, "dangerous", command);
    }
  }
  for (const name of ORDINARY_FILES) assert.equal((await LOCAL_TOOLS.read_file.plan({ path: name }, context)).risk, "read-only", name);
});
