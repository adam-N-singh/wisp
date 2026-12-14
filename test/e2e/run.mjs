// End-to-end smoke test: launches the built app with an isolated user-data
// folder and the offline mock model, then drives the main flows through the UI.
// Usage: node test/e2e/run.mjs   (after `node scripts/build.mjs`)
import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { driveAgentBrowser, startTestSite } from "./agent-browser-step.mjs";
import { driveReach } from "./reach-step.mjs";
import { driveVault, startLoginSite } from "./vault-step.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const userData = mkdtempSync(join(tmpdir(), "wisp-e2e-"));
const shots = join(root, "test", "e2e", "screenshots");
mkdirSync(shots, { recursive: true });

const results = [];
const step = async (name, fn) => {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`  ok   ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
    console.log(`  FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
};

const app = await electron.launch({
  executablePath: join(root, "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : "electron"),
  args: [root, `--user-data-dir=${userData}`],
  env: { ...process.env, WISP_USER_DATA_DIR: userData, NODE_ENV: "production" },
  timeout: 60_000,
});
const logs = [];
app.process().stdout?.on("data", (chunk) => logs.push(String(chunk)));
app.process().stderr?.on("data", (chunk) => logs.push(String(chunk)));

let page;
try {
  page = await app.firstWindow();
  page.on("console", (message) => {
    if (message.type() === "error") logs.push(`[renderer console] ${message.text()}`);
  });
  page.on("pageerror", (error) => logs.push(`[renderer pageerror] ${error.message}`));
  await page.setViewportSize({ width: 1180, height: 780 }).catch(() => undefined);

  await step("main window loads and shows onboarding", async () => {
    await page.getByRole("dialog", { name: "Welcome to Wisp" }).waitFor({ timeout: 30_000 });
    await page.screenshot({ path: join(shots, "01-onboarding.png") });
  });

  await step("onboarding: offline mock model + first agent", async () => {
    await page.getByRole("button", { name: "Get started" }).click();
    await page.getByRole("radio", { name: /Offline mock/ }).click();
    await page.screenshot({ path: join(shots, "01b-onboarding-providers.png") });
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("button", { name: "Create agent" }).click();
    await page.getByRole("heading", { name: "Wisp", level: 1 }).waitFor({ timeout: 20_000 });
    await page.screenshot({ path: join(shots, "02-first-agent.png") });
  });

  const composer = () => page.getByRole("textbox", { name: /Message Wisp/ });
  const send = async (text) => {
    await composer().fill(text);
    await composer().press("Enter");
  };

  await step("sidebar shows the box connection as live", async () => {
    await page.locator('.connection-dot--connected[title="Connected to your box"]').waitFor({ timeout: 15_000 });
  });

  await step("chat: prompt round-trip through coordinator -> box -> model", async () => {
    await send("hello there");
    // Scoped to the conversation: the sidebar row previews the same reply once the turn ends.
    await page.getByLabel("Conversation with Wisp").getByText("Mock model here. You said: \"hello there\"", { exact: false }).waitFor({ timeout: 20_000 });
    await page.screenshot({ path: join(shots, "03-chat.png") });
  });

  await step("tool: list_directory of the agent workspace runs without approval", async () => {
    await send("/tool list_directory {}");
    await page.getByText("Tool finished. Output:", { exact: false }).first().waitFor({ timeout: 20_000 });
  });

  await step("tool: write_file inside the agent workspace runs without approval", async () => {
    await send('/tool write_file {"path":"notes/hello.txt","content":"written by the e2e test"}');
    await page.getByText("Created ", { exact: false }).first().waitFor({ timeout: 20_000 }).catch(async () => {
      await page.getByText("Tool finished. Output:", { exact: false }).nth(1).waitFor({ timeout: 5_000 });
    });
  });

  await step("tool: a mutating shell command asks for approval; Allow once runs it", async () => {
    const command = process.platform === "win32" ? "New-Item -ItemType Directory -Force -Path approved-dir | Out-Null; 'made it'" : "mkdir -p approved-dir && echo made it";
    await send(`/tool run_shell ${JSON.stringify({ command })}`);
    const allow = page.getByRole("button", { name: "Allow once" });
    await allow.waitFor({ timeout: 20_000 });
    await page.screenshot({ path: join(shots, "04-approval.png") });
    await allow.click();
    await page.getByText("Allowed once").waitFor({ timeout: 10_000 });
    await page.getByText("made it", { exact: false }).first().waitFor({ timeout: 30_000 });
  });

  await step("tool: Deny stops a mutating command", async () => {
    const command = process.platform === "win32" ? "Remove-Item -Path approved-dir" : "rmdir approved-dir";
    await send(`/tool run_shell ${JSON.stringify({ command })}`);
    const deny = page.getByRole("button", { name: "Deny", exact: true });
    await deny.waitFor({ timeout: 20_000 });
    await deny.click();
    await page.getByText("Denied", { exact: true }).waitFor({ timeout: 10_000 });
  });

  await step("tool: screenshot needs approval and its image is served via wisp-media", async () => {
    await send("/tool take_screenshot {}");
    const allow = page.getByRole("button", { name: "Allow once" });
    await allow.waitFor({ timeout: 20_000 });
    await allow.click();
    await page.getByText("Screenshot ", { exact: false }).first().waitFor({ timeout: 30_000 });
    await page.getByRole("tab", { name: "Computer" }).click();
    const image = page.getByRole("img", { name: "Latest screen the agent captured" });
    await image.waitFor({ timeout: 10_000 });
    const loaded = await image.evaluate((element) => element.complete && element.naturalWidth > 0);
    if (!loaded) throw new Error("wisp-media image did not load");
    await page.screenshot({ path: join(shots, "05a-computer-tab.png") });
  });

  await step("outline: Show full conversation lists thinking, cards and tool calls, live; a call opens to its output", async () => {
    // A reply still being written when the panel opens goes on growing in it.
    const words = Array.from({ length: 120 }, (_, index) => `word${index + 1}`).join(" ");
    await send(`/echo Outline check: ${words}`);
    await page.getByRole("button", { name: "Show full conversation" }).click();
    const panel = page.getByRole("dialog", { name: "Full conversation with Wisp" });
    await panel.getByText("word120", { exact: false }).waitFor({ timeout: 20_000 });
    await panel.getByRole("tab", { name: "Main", selected: true }).waitFor();
    await panel.getByRole("button", { name: "Show more" }).last().waitFor();
    await panel.getByText("Thought for", { exact: false }).first().waitFor();
    await panel.getByText("Allowed once").first().waitFor();
    await panel.getByText("Denied", { exact: true }).waitFor();
    // The denied command failed, so its row is open at the reason.
    await panel.locator(".outline-item--tool-call .outline-tool--failed").first().waitFor();
    await panel.locator(".outline-item--tool-call .tool-call__error").first().waitFor();
    const listing = panel.locator(".outline-item--tool-call", { hasText: "list_directory" }).first();
    await listing.getByRole("button").click();
    await listing.locator(".tool-call__output").waitFor({ timeout: 10_000 });
    await page.screenshot({ path: join(shots, "05b-outline.png") });
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    // The sidebar row's menu opens it too.
    await page.getByRole("button", { name: "Wisp actions" }).click();
    await page.getByRole("menuitem", { name: "Show full conversation" }).click();
    await panel.getByText("word120", { exact: false }).waitFor({ timeout: 10_000 });
    await panel.getByRole("button", { name: "Close" }).click();
    await panel.waitFor({ state: "hidden" });
  });

  await step("pages: a document opens on the stage beside the chat, and from Ctrl+K; the user's edit is a new revision the next message tells the agent about", async () => {
    const markdown = "# Trip plan\n\nTwo days in Portugal.\n\n- Day 1: Lisbon\n- Day 2: Sintra\n\n| Day | Train |\n|---|---|\n| 1 | 09:10 |";
    await send(`/tool create_document ${JSON.stringify({ title: "Trip plan", markdown })}`);
    const card = page.getByRole("button", { name: "Open Trip plan" });
    await card.waitFor({ timeout: 20_000 });
    await card.click();
    const stage = page.getByRole("region", { name: "Page: Trip plan" });
    // The chat's own Markdown, with the chat beside it and the details pane out of the way.
    await stage.getByRole("heading", { name: "Trip plan", level: 1 }).waitFor({ timeout: 10_000 });
    await stage.getByRole("cell", { name: "09:10" }).waitFor();
    await page.getByLabel("Conversation with Wisp").waitFor();
    await page.getByLabel("Agent details").waitFor({ state: "hidden" });
    await page.screenshot({ path: join(shots, "05c-page-stage.png") });
    await stage.getByRole("button", { name: "Edit" }).click();
    const source = stage.getByRole("textbox", { name: "Markdown" });
    await source.fill(markdown.replace("Sintra", "Cascais"));
    await stage.getByText("Unsaved changes", { exact: false }).waitFor();
    await source.press("Control+s");
    await stage.getByText("Revision 2 · Edited by you", { exact: false }).waitFor({ timeout: 10_000 });
    await page.screenshot({ path: join(shots, "05d-page-editor.png") });
    // Esc leaves the editor, then closes the page.
    await page.keyboard.press("Escape");
    await stage.getByText("Day 2: Cascais").waitFor();
    await page.keyboard.press("Escape");
    await stage.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Open Trip plan" }).getByText("revision 2, edited by you", { exact: false }).waitFor();
    // Ctrl+K finds it by its title and opens it on the stage again; the agent's browser is an action there too.
    const palette = page.getByRole("dialog", { name: "Jump to" });
    await page.keyboard.press("Control+k");
    await palette.getByRole("combobox", { name: "Jump to" }).fill("trip");
    await palette.getByRole("group", { name: "Pages" }).getByRole("option", { name: /^Trip plan/ }).click();
    await stage.getByRole("heading", { name: "Trip plan", level: 1 }).waitFor({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await stage.waitFor({ state: "hidden" });
    await page.keyboard.press("Control+k");
    await palette.getByRole("combobox", { name: "Jump to" }).fill("browser");
    await palette.getByRole("option", { name: "Wisp: Show agent browser" }).waitFor({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await palette.waitFor({ state: "hidden" });
    await send("What did I change?");
    await page.getByText("Page you changed:").waitFor({ timeout: 20_000 });
    await page.getByLabel("Conversation with Wisp").getByText('You said: "What did I change?"', { exact: false }).waitFor({ timeout: 20_000 });
  });

  await step("canvases: an agent's canvas runs on the stage, its button changes the page, a link opens only from a click, and a second write_canvas is revision 2", async () => {
    // Links the canvas opens are caught here instead of reaching the browser.
    const caught = await app.evaluate(({ shell }) => {
      globalThis.__canvasLinks = [];
      try {
        shell.openExternal = async (url) => void globalThis.__canvasLinks.push(url);
      } catch {
        // read-only: the link checks below are skipped
      }
      return String(shell.openExternal).includes("__canvasLinks");
    });
    const waitUntil = async (check, what, timeoutMs = 10_000) => {
      const started = Date.now();
      while (!(await check())) {
        if (Date.now() - started > timeoutMs) throw new Error(`timed out: ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    const counter = (label) =>
      `<!doctype html><html><head><title>Counter</title><style>body { padding: 24px; } button { font-size: 18px; }</style></head><body>` +
      `<h1>Clicks</h1><p id="out">0 clicks so far</p><button id="more">${label}</button> <button id="later">Open later</button> <a href="https://example.com/docs">Docs</a>` +
      `<script>let n = 0; document.getElementById("more").onclick = () => { n++; document.getElementById("out").textContent = n + " clicks so far"; };` +
      `document.getElementById("later").onclick = () => setTimeout(() => window.open("https://example.com/later"), 1600);</script></body></html>`;
    await send(`/tool write_canvas ${JSON.stringify({ contents: counter("Add one") })}`);
    const card = page.getByRole("button", { name: "Open Counter" });
    await card.waitFor({ timeout: 20_000 });
    await card.getByText("Canvas ·", { exact: false }).waitFor();
    await card.click();
    const stage = page.getByRole("region", { name: "Page: Counter" });
    await stage.getByText("Canvas · Revision 1 · Made by Wisp", { exact: false }).waitFor({ timeout: 10_000 });
    // Clicked as soon as the button shows, a slow first run (a fresh build) can beat the canvas's own
    // script to it, and the click does nothing: the stage marks the frame loaded once that has run.
    await page.locator('iframe[title="Counter"]:not(.page-stage__canvas--loading)').waitFor({ timeout: 15_000 });
    const frame = page.frameLocator('iframe[title="Counter"]');
    await frame.getByRole("button", { name: "Add one" }).click({ timeout: 10_000 });
    await frame.getByText("1 clicks so far").waitFor({ timeout: 10_000 });
    await frame.getByRole("button", { name: "Add one" }).click();
    await frame.getByText("2 clicks so far").waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('iframe[title="Counter"]').getAttribute("sandbox"), "allow-scripts allow-pointer-lock");
    await page.screenshot({ path: join(shots, "05e-canvas-stage.png") });
    if (caught) {
      // A click on a link opens it; a window.open long after the click doesn't. Main opens a link only
      // within a second of the click (CanvasLinkGate), which a loaded run can miss: the click is then
      // made again, saying what main logged, and the step fails only when none of three opens it.
      const links = () => app.evaluate(() => globalThis.__canvasLinks);
      const refusal = stage.getByText("The canvas asked to open a link", { exact: false });
      for (let attempt = 1; ; attempt++) {
        await frame.getByRole("link", { name: "Docs" }).click();
        try {
          await waitUntil(async () => (await links()).includes("https://example.com/docs"), "the clicked link opened", attempt < 3 ? 5_000 : 10_000);
          break;
        } catch (error) {
          const refused = await refusal.isVisible();
          const why = logs.join("").split("\n").filter((line) => line.includes("[canvas]")).at(-1) ?? "main logged nothing";
          if (attempt === 3) throw new Error(`${error instanceof Error ? error.message : String(error)} (${refused ? "the stage said it was refused; " : ""}${why})`);
          console.log(`       (the Docs link didn't open from click ${attempt}${refused ? ", and the stage said it was refused" : ""}: ${why}; clicking again)`);
          if (refused) await stage.getByRole("button", { name: "Dismiss" }).first().click();
        }
      }
      // The window.open's refusal must be its own, not one left from a retried click.
      await refusal.waitFor({ state: "hidden", timeout: 10_000 });
      await frame.getByRole("button", { name: "Open later" }).click();
      await refusal.waitFor({ timeout: 10_000 });
      const opened = await links();
      assert.ok(opened.length > 0 && opened.every((url) => url === "https://example.com/docs"), `opened: ${JSON.stringify(opened)}`);
    } else console.log("       (shell.openExternal is read-only here: the link checks were skipped)");

    // The agent writes it again: revision 2 shows on the stage at once.
    const conversation = await page.getByLabel("Conversation with Wisp").innerText();
    const canvasId = /"canvas_id":\s*"(canvas-[0-9a-f]+)"/.exec(conversation)?.[1];
    if (canvasId == null) throw new Error("write_canvas's result names no canvas_id");
    await send(`/tool write_canvas ${JSON.stringify({ canvas_id: canvasId, contents: counter("Add two") })}`);
    await stage.getByText("Canvas · Revision 2 · Made by Wisp", { exact: false }).waitFor({ timeout: 20_000 });
    await frame.getByRole("button", { name: "Add two" }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Open Counter" }).getByText("revision 2", { exact: false }).waitFor();
    // History: back to revision 1 and restore it, as the user's revision 3.
    await stage.getByRole("button", { name: "History" }).click();
    await page.getByRole("menuitem", { name: /^Revision 1/ }).click();
    await stage.getByText("You’re looking at revision 1", { exact: false }).waitFor();
    await frame.getByRole("button", { name: "Add one" }).waitFor({ timeout: 10_000 });
    await stage.getByRole("button", { name: "Restore this revision" }).click();
    await stage.getByText("Canvas · Revision 3 · Restored by you", { exact: false }).waitFor({ timeout: 10_000 });
    await frame.getByRole("button", { name: "Add one" }).waitFor({ timeout: 10_000 });
    await stage.getByRole("button", { name: "Close the page" }).click();
    await stage.waitFor({ state: "hidden" });
    // Ctrl+K finds canvases too.
    const palette = page.getByRole("dialog", { name: "Jump to" });
    await page.keyboard.press("Control+k");
    await palette.getByRole("combobox", { name: "Jump to" }).fill("counter");
    await palette.getByRole("group", { name: "Pages" }).getByRole("option", { name: /^Counter/ }).click();
    await stage.getByText("Canvas · Revision 3", { exact: false }).waitFor({ timeout: 10_000 });
    await stage.getByRole("button", { name: "Close the page" }).click();
    await stage.waitFor({ state: "hidden" });
  });

  await step("canvases: no app bridge or WebRTC in a canvas or its srcdoc child, a javascript: child stays blocked, and the window keeps its sandbox", async () => {
    // The main window: still sandboxed and isolated; the preload runs in every frame, only to lock the others down.
    const prefs = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().includes("/renderer/index.html"));
      const web = window?.webContents.getLastWebPreferences();
      return { sandbox: web?.sandbox, contextIsolation: web?.contextIsolation, nodeIntegration: web?.nodeIntegration, nodeIntegrationInSubFrames: web?.nodeIntegrationInSubFrames, webrtc: window?.webContents.getWebRTCIPHandlingPolicy() };
    });
    assert.deepEqual(prefs, { sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true, webrtc: "disable_non_proxied_udp" });
    const contents = String.raw`<!doctype html><title>Isolation</title>
<p id="top">waiting</p><p id="child">waiting</p><p id="js">waiting</p>
<script>
function seen(where) { return where + ": desktop " + typeof window.desktop + ", RTCPeerConnection " + typeof window.RTCPeerConnection + ", webkitRTCPeerConnection " + typeof window.webkitRTCPeerConnection; }
document.getElementById("top").textContent = seen("top");
addEventListener("message", function (event) { if (event.data && event.data.k) document.getElementById(event.data.k).textContent = event.data.v; });
var child = document.createElement("iframe");
child.srcdoc = "<script>parent.postMessage({ k: 'child', v: 'child: desktop ' + typeof window.desktop + ', RTCPeerConnection ' + typeof window.RTCPeerConnection + ', webkitRTCPeerConnection ' + typeof window.webkitRTCPeerConnection }, '*')<\/script>";
document.body.appendChild(child);
var js = document.createElement("iframe");
js.src = "javascript:'<script>parent.postMessage({ k: \"js\", v: \"javascript child ran, RTCPeerConnection \" + typeof window.RTCPeerConnection }, \"*\")<\/script>'";
document.body.appendChild(js);
setTimeout(function () { if (document.getElementById("js").textContent === "waiting") document.getElementById("js").textContent = "javascript child blocked"; }, 2000);
</script>`;
    await send(`/tool write_canvas ${JSON.stringify({ contents })}`);
    const card = page.getByRole("button", { name: "Open Isolation" });
    await card.waitFor({ timeout: 20_000 });
    await card.click();
    const stage = page.getByRole("region", { name: "Page: Isolation" });
    const frame = page.frameLocator('iframe[title="Isolation"]');
    await frame.getByText("top: desktop undefined, RTCPeerConnection undefined, webkitRTCPeerConnection undefined").waitFor({ timeout: 10_000 });
    await frame.getByText("child: desktop undefined, RTCPeerConnection undefined, webkitRTCPeerConnection undefined").waitFor({ timeout: 10_000 });
    await frame.getByText("javascript child blocked").waitFor({ timeout: 10_000 });
    // The app's own page still has its bridge.
    assert.equal(await page.evaluate(() => typeof window.desktop), "object");
    await stage.getByRole("button", { name: "Close the page" }).click();
    await stage.waitFor({ state: "hidden" });
  });

  await step("background command: approved, shown in Async tasks with its output and stopped there; one that ends wakes the agent", async () => {
    const powershell = process.platform === "win32";
    const conversation = page.getByLabel("Conversation with Wisp");
    await send(`/tool run_shell ${JSON.stringify({ command: powershell ? "Write-Output 'bg ready'; Start-Sleep -Seconds 120" : "echo bg ready; sleep 120", background: true })}`);
    // It goes through the daemon's approval policy like any command.
    await page.getByRole("button", { name: "Allow once" }).click({ timeout: 20_000 });
    const pill = page.getByRole("button", { name: "1 running" });
    await pill.waitFor({ timeout: 20_000 });
    await page.getByRole("tab", { name: "Overview" }).click();
    await page.getByRole("button", { name: "Async tasks", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "Async tasks: Wisp" });
    // The end of its output, read while the panel is open.
    await panel.locator(".async-task__output", { hasText: "bg ready" }).waitFor({ timeout: 20_000 });
    await panel.getByText(/^Background command \d+ · /).waitFor();
    await page.screenshot({ path: join(shots, "05c-async-tasks.png") });
    await panel.getByRole("button", { name: /^Stop Background command \d+$/ }).click();
    await panel.getByText("Wisp has nothing running in the background.").waitFor({ timeout: 20_000 });
    // It moves to the Ended section, which says who stopped it and keeps its log and last output.
    const ended = panel.getByRole("region", { name: "Ended" });
    await ended.getByText("Stopped by you").waitFor({ timeout: 10_000 });
    await ended.getByRole("button", { name: "Open log" }).waitFor();
    await ended.getByRole("button", { name: "Last output" }).click();
    await ended.getByLabel(/^Last output of Background command \d+$/).getByText("bg ready", { exact: false }).waitFor();
    await page.screenshot({ path: join(shots, "05d-async-tasks-ended.png") });
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    await pill.waitFor({ state: "hidden", timeout: 10_000 });

    // One that ends by itself: the agent is told in a message the chat doesn't show, and replies.
    await send(`/tool run_shell ${JSON.stringify({ command: powershell ? "Write-Output 'bg done'; Start-Sleep -Seconds 2" : "echo bg done; sleep 2", background: true })}`);
    await page.getByRole("button", { name: "Allow once" }).click({ timeout: 20_000 });
    await conversation.getByText(/You said: "\[Background command \d+ finished: exit code 0/).waitFor({ timeout: 30_000 });
    if ((await conversation.getByText(/^\[Background command \d+/).count()) > 0) throw new Error("the box's message to the agent is shown in the chat");
    // The sidebar row's menu opens the panel too.
    await page.getByRole("button", { name: "Wisp actions" }).click();
    await page.getByRole("menuitem", { name: /^Async tasks/ }).click();
    await panel.getByText("Wisp has nothing running in the background.").waitFor({ timeout: 10_000 });
    // Newest first: the one that finished, then the one stopped.
    await ended.locator(".async-task").first().getByText("Finished · exit code 0").waitFor({ timeout: 10_000 });
    if ((await ended.locator(".async-task").count()) !== 2) throw new Error("the Ended section should list both commands");
    await panel.getByRole("button", { name: "Close" }).click();
    await panel.waitFor({ state: "hidden" });
  });

  await step("agent browser: a local test page is read, typed into (asked once for the site), clicked, downloaded from; prompts, overlays and files are refused; calls wait while the user has it; a purchase asks; the user is handed the browser", async () => {
    const site = await startTestSite();
    try {
      await driveAgentBrowser({ app, page, send, site, conversation: () => page.getByLabel("Conversation with Wisp"), screenshot: async (name, options) => (options?.png != null ? writeFileSync(join(shots, name), options.png) : await page.screenshot({ path: join(shots, name) })) });
      await page.getByRole("tab", { name: "Computer" }).click();
      await page.getByRole("region", { name: "Agent browser" }).getByRole("button", { name: "Show agent browser" }).waitFor({ timeout: 10_000 });
      await page.getByRole("tab", { name: "Overview" }).click();
    } finally {
      await site.close();
    }
  });

  await step("vault: a login saved in Settings (and a Chrome export imported) is refused on another site, and fills on its own after Allow once on this PC; the page gets it, the agent and the transcript never see it", async () => {
    const site = await startLoginSite();
    try {
      await driveVault({ app, page, send, site, userData, boxDir: join(userData, "box"), conversation: () => page.getByLabel("Conversation with Wisp"), screenshot: (name) => page.screenshot({ path: join(shots, name) }) });
    } finally {
      await site.close();
    }
  });

  await step("info pane shows overview and automations tabs", async () => {
    await page.getByRole("tab", { name: "Automations" }).click();
    await page.getByRole("button", { name: "New automation" }).click();
    await page.getByPlaceholder("Morning briefing").fill("Daily check-in");
    await page.getByPlaceholder("Summarize my unread email and today’s calendar.").fill("Say good morning.");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await page.getByText("Weekdays at 09:00").waitFor({ timeout: 10_000 });
    await page.getByRole("tab", { name: "Overview" }).click();
    await page.screenshot({ path: join(shots, "05-info-pane.png") });
  });

  await step("reach: Settings → Reach shows WhatsApp not linked, with the notice, the recommended number picked and Link WhatsApp; no phone section, and no result choice in the automation editor", async () => {
    await driveReach({ page, screenshot: (name) => page.screenshot({ path: join(shots, name) }) });
  });

  await step("settings view renders all sections", async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    for (const section of ["Reach", "Models", "Cloud computer", "Permissions", "Vault", "MCP servers", "About", "General"]) {
      await page.getByRole("button", { name: section, exact: true }).click();
    }
    // Usage: the mock's replies so far are counted (or, with none, it says so); 30 days reads again.
    await page.getByRole("button", { name: "Usage", exact: true }).click();
    await page.getByRole("heading", { name: "Usage" }).waitFor();
    await page.locator(".usage-table, .usage-empty").first().waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "30 days", exact: true }).click();
    await page.locator(".usage-table, .usage-empty").first().waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "General", exact: true }).click();
    await page.getByRole("heading", { name: "General" }).waitFor();
    await page.getByRole("button", { name: "Dark" }).click();
    await page.screenshot({ path: join(shots, "06-settings-dark.png") });
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await page.screenshot({ path: join(shots, "07-chat-dark.png") });
  });

  await step("MCP: add a stdio server in Settings, then call its tool through an approval", async () => {
    const serverScript = join(userData, "echo-mcp.cjs");
    writeFileSync(
      serverScript,
      `const rl = require("node:readline").createInterface({ input: process.stdin });
       const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
       rl.on("line", (line) => {
         const msg = JSON.parse(line);
         if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } } });
         else if (msg.method === "tools/list") send({ id: msg.id, result: { tools: [{ name: "echo", description: "Echo text back", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
         else if (msg.method === "tools/call") send({ id: msg.id, result: { content: [{ type: "text", text: "echo: " + msg.params.arguments.text }] } });
         else if (msg.id != null) send({ id: msg.id, error: { code: -32601, message: "nope" } });
       });`,
    );
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "MCP servers", exact: true }).click();
    await page.getByRole("radio", { name: "JSON config" }).click();
    await page.getByPlaceholder("everything").fill("echo-test");
    await page.locator(".settings-section textarea").fill(JSON.stringify({ command: process.execPath, args: [serverScript] }));
    await page.getByRole("button", { name: "Add server" }).click();
    await page.getByText("1 tools").waitFor({ timeout: 20_000 });
    await page.screenshot({ path: join(shots, "08-mcp.png") });
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await send('/tool mcp__echo-test__echo {"text":"hi from mcp"}');
    const allow = page.getByRole("button", { name: "Allow once" });
    await allow.waitFor({ timeout: 20_000 });
    await allow.click();
    await page.getByText("echo: hi from mcp").first().waitFor({ timeout: 20_000 });
  });

  await step("desktop mount: the floating panel sends a prompt to the agent", async () => {
    await page.getByRole("button", { name: "Mount on desktop" }).click();
    let panel = null;
    for (const deadline = Date.now() + 20_000; panel == null && Date.now() < deadline; ) {
      panel = app.windows().find((window) => window.url().endsWith("panel.html")) ?? null;
      if (panel == null) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (panel == null) throw new Error(`panel window never appeared; windows: ${app.windows().map((window) => window.url()).join(", ")}`);
    await panel.waitForLoadState("domcontentloaded");
    await panel.locator(".mark").waitFor({ timeout: 15_000 });
    await panel.locator(".mark").click();
    const box = panel.getByPlaceholder("Message Wisp");
    await box.waitFor({ timeout: 10_000 });
    await box.fill("sent from the desktop panel");
    await box.press("Enter");
    await page.getByText("sent from the desktop panel", { exact: true }).waitFor({ timeout: 20_000 });
    await page.getByText("From desktop").first().waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Unmount from desktop" }).click();
  });

  await step("models: provider cards render; a custom endpoint serves the default model", async () => {
    // A fake OpenAI-compatible server: /models and a streamed /chat/completions.
    const server = createServer((request, response) => {
      if (request.url?.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
      }
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const messages = JSON.parse(body).messages;
        const last = String(messages[messages.length - 1].content).split("\n").pop();
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `fake says: ${last}` } }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        // 45% of the 200,000-token window set below, so the context meter shows (and no compaction starts).
        response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 90_000, completion_tokens: 5 } })}\n\n`);
        response.end("data: [DONE]\n\n");
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: "Models", exact: true }).click();
      for (const card of ["xAI", "OpenAI", "Anthropic", "Claude Code", "Custom endpoint"]) await page.getByRole("region", { name: card, exact: true }).waitFor({ timeout: 10_000 });
      // The helper model defaults to each bot's own model.
      await page.waitForFunction(() => document.querySelector('select[aria-label="Helper model"]')?.selectedOptions[0]?.textContent === "Same as each bot", null, { timeout: 10_000 });
      // There is no fallback model until one is picked.
      await page.waitForFunction(() => document.querySelector('select[aria-label="Fallback model"]')?.selectedOptions[0]?.textContent === "None", null, { timeout: 10_000 });
      await page.getByRole("radio", { name: "ChatGPT plan" }).click();
      await page.getByRole("button", { name: "Continue with ChatGPT" }).waitFor({ timeout: 10_000 });
      await page.screenshot({ path: join(shots, "09-models.png") });
      await page.getByRole("radio", { name: "API key" }).click();
      await page.getByLabel("Custom base URL").fill(`http://127.0.0.1:${server.address().port}/v1`);
      await page.getByRole("region", { name: "Custom endpoint" }).getByRole("button", { name: "Save", exact: true }).click();
      await page.getByLabel("Default model").locator('option[value="custom:fake-model"]').waitFor({ state: "attached", timeout: 15_000 });
      await page.getByLabel("Default model").selectOption("custom:fake-model");
      // The endpoint's context window, which the box sizes its conversations to.
      const windowField = page.getByLabel("Context window (tokens)");
      const saveWindow = windowField.locator("xpath=..").getByRole("button", { name: "Save", exact: true });
      // Only digits, with or without thousands separators, from 16,000 to 10,000,000.
      for (const typed of ["1e5", "0x4000", "8,000"]) {
        await windowField.fill(typed);
        await saveWindow.click();
        await page.getByRole("region", { name: "Custom endpoint" }).getByText("Enter a whole number of tokens between 16,000 and 10,000,000.").waitFor({ timeout: 10_000 });
      }
      await windowField.fill("200000");
      await saveWindow.click();
      // Saved, it shows with its thousands separators.
      await page.waitForFunction(() => document.querySelector('input[aria-label="Context window (tokens)"]')?.value === "200,000", null, { timeout: 10_000 });
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await page.getByText("fake-model · Custom endpoint").first().waitFor({ timeout: 10_000 });
      await send("hello custom");
      await page.getByLabel("Conversation with Wisp").getByText("fake says: hello custom").waitFor({ timeout: 20_000 });
      // The endpoint said the request read 90,000 tokens: the meter under the message box shows 45% of the window.
      const meter = page.getByRole("meter", { name: "Context used" });
      await meter.waitFor({ timeout: 10_000 });
      assert.equal(await meter.getAttribute("title"), "Context: 45% of 200,000 tokens. Earlier messages are summarised automatically.");
      // Its percentage is written beside it.
      await page.locator(".composer__context-label").getByText("Context 45%", { exact: true }).waitFor({ timeout: 10_000 });
      await page.screenshot({ path: join(shots, "09b-context-meter.png") });
      // Back to the mock for the remaining steps.
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: "Models", exact: true }).click();
      await page.getByRole("button", { name: "Use as default" }).click();
      await page.getByRole("button", { name: "Back", exact: true }).click();
    } finally {
      server.close();
    }
  });

  await step("agent settings: model picker and This PC / Cloud computer choice", async () => {
    await page.getByRole("button", { name: "Edit agent" }).first().click();
    await page.getByRole("dialog", { name: /Edit Wisp/ }).waitFor({ timeout: 10_000 });
    // The bot's fallback model starts as the app's.
    await page.waitForFunction(() => document.querySelector('dialog select[aria-label="Fallback model"]')?.selectedOptions[0]?.textContent === "App default", null, { timeout: 10_000 });
    await page.getByRole("radio", { name: "Cloud computer" }).click();
    await page.getByText("The cloud computer isn’t set up yet.").waitFor({ timeout: 5_000 });
    await page.screenshot({ path: join(shots, "10-agent-dialog.png") });
    await page.getByRole("button", { name: "Cancel" }).click();
  });

  await step("persistence: settings, client slices, box store and transcript log", async () => {
    await page.waitForTimeout(1500);
    const settings = JSON.parse(readFileSync(join(userData, "settings.json"), "utf8"));
    if (settings.models.defaultModel.provider !== "mock") throw new Error("default model not persisted");
    if (settings.models.customBaseUrl.length === 0) throw new Error("custom endpoint not persisted");
    if (settings.models.customContextWindow !== 200_000) throw new Error("custom endpoint's context window not persisted");
    if (settings.theme !== "dark") throw new Error("theme not persisted");
    const blobs = readdirSync(join(userData, "ui-state"));
    if (!blobs.some((name) => name.endsWith(".blob"))) throw new Error("no client persistence blobs");
    const agents = JSON.parse(readFileSync(join(userData, "box", "agents.json"), "utf8")).agents;
    if (agents.length !== 1 || agents[0].name !== "Wisp") throw new Error("box roster not persisted");
    const log = readFileSync(join(userData, "box", "transcripts", `${agents[0].id}.jsonl`), "utf8").trim().split("\n");
    if (log.length < 8) throw new Error(`transcript log too short (${log.length})`);
    const workspaceFile = join(userData, "box", "workspaces", agents[0].id, "notes", "hello.txt");
    if (!existsSync(workspaceFile)) throw new Error("write_file did not create the workspace file");
    if (!existsSync(join(userData, "window-state.json"))) throw new Error("window-state.json missing");
  });

  await step("group chat: two mock bots both reply, then only the one @mentioned (picked from the @ menu); a member's page opens beside the group", async () => {
    await page.getByLabel("New agent").click();
    await page.getByPlaceholder("Research assistant").fill("Scout");
    await page.getByRole("button", { name: "Create agent" }).click();
    await page.getByRole("heading", { name: "Scout", level: 1 }).waitFor({ timeout: 20_000 });
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+N" : "Control+Shift+N");
    const dialog = page.getByRole("dialog", { name: "New group chat" });
    await dialog.getByRole("checkbox", { name: /^Wisp/ }).check();
    await dialog.getByRole("checkbox", { name: /^Scout/ }).check();
    await dialog.getByRole("button", { name: "Create group chat" }).click();
    await page.getByRole("heading", { name: "Wisp, Scout", level: 1 }).waitFor({ timeout: 20_000 });
    const room = page.getByLabel("Conversation with Wisp, Scout");
    const message = () => page.getByRole("textbox", { name: "Message group" });
    await room.getByText("Wisp and Scout joined").waitFor({ timeout: 10_000 });
    if ((await page.locator(".agent-row .avatar-stack").count()) !== 1) throw new Error("the group chat's row has no stacked avatar");

    // No mention: every bot gets a turn, each post under its own name.
    await message().fill("hello both");
    await message().press("Enter");
    await room.getByText('Wisp here. You said: "hello both".').waitFor({ timeout: 20_000 });
    await room.getByText('Scout here. You said: "hello both".').waitFor({ timeout: 20_000 });
    if ((await room.locator(".message__author", { hasText: /^Scout$/ }).count()) !== 1) throw new Error("Scout's post doesn't carry its name");
    await page.locator('[aria-label="Bots are replying"]').waitFor({ state: "detached", timeout: 20_000 });

    // "@Sc" offers Scout (and not Wisp); Enter puts the mention in.
    await message().fill("@Sc");
    const menu = page.getByRole("listbox", { name: "Mention" });
    await menu.getByRole("option", { name: /Scout/ }).waitFor({ timeout: 5_000 });
    if ((await menu.getByRole("option", { name: /Wisp/ }).count()) !== 0) throw new Error("the @ menu offered Wisp for “@Sc”");
    await message().press("Enter");
    if ((await message().inputValue()) !== "@Scout ") throw new Error(`the @ menu wrote “${await message().inputValue()}”`);
    await page.keyboard.type("only you");
    await message().press("Enter");
    await room.getByText('Scout here. You said: "only you".').waitFor({ timeout: 20_000 });
    await page.locator('[aria-label="Bots are replying"]').waitFor({ state: "detached", timeout: 20_000 });
    if ((await room.getByText('Wisp here. You said: "only you"').count()) !== 0) throw new Error("Wisp replied though only Scout was mentioned");

    // The details pane lists the members; each bot answered in its own room session, and its own chat is untouched.
    if (!(await page.getByRole("complementary", { name: "Group chat details" }).isVisible())) await page.getByRole("button", { name: "Toggle details" }).click();
    const members = page.getByRole("region", { name: "Members" });
    await members.getByText("Wisp", { exact: true }).waitFor({ timeout: 5_000 });
    await members.getByText("Scout", { exact: true }).waitFor({ timeout: 5_000 });
    await page.screenshot({ path: join(shots, "11-group-chat.png") });
    const rows = JSON.parse(readFileSync(join(userData, "box", "agents.json"), "utf8")).agents;
    const group = rows.find((row) => row.isGroup);
    const scout = rows.find((row) => row.name === "Scout");
    if (group == null || scout == null) throw new Error("the group chat isn't in the box roster");
    if (!existsSync(join(userData, "box", "sessions", scout.id, `group~${group.id}.jsonl`))) throw new Error("Scout's room session isn't on disk");
    if (existsSync(join(userData, "box", "transcripts", `${scout.id}.jsonl`))) throw new Error("Scout's own chat got the room's messages");

    // A document Scout writes in the group shows its card there, which opens Scout's page beside the group's chat.
    await message().fill('@Scout /tool create_document {"title":"Room plan","markdown":"# Room plan\\n\\nWritten in the group."}');
    await message().press("Enter");
    const pageCard = room.getByRole("button", { name: "Open Room plan" });
    await pageCard.waitFor({ timeout: 20_000 });
    await page.locator('[aria-label="Bots are replying"]').waitFor({ state: "detached", timeout: 20_000 });
    await pageCard.click();
    await page.getByText(/Written by Scout/).waitFor({ timeout: 10_000 });
    await page.getByRole("heading", { name: "Wisp, Scout", level: 1 }).waitFor({ timeout: 5_000 });
    await page.screenshot({ path: join(shots, "11b-group-chat-page.png") });
    await page.keyboard.press("Escape");
    await page.getByText(/Written by Scout/).waitFor({ state: "detached", timeout: 10_000 });
  });

  await step("task threads: Create Thread on a message opens a thread that answers through the mock model; its card and sidebar row follow it waiting, answered and finished", async () => {
    await page.locator(".agent-row").filter({ has: page.locator(".agent-row__name", { hasText: /^Wisp$/ }) }).click();
    await page.getByRole("heading", { name: "Wisp", level: 1 }).waitFor({ timeout: 10_000 });
    const chat = page.getByLabel("Conversation with Wisp");
    // A new message, answered: the chat's oldest ones are beyond the pages loaded by now.
    await send("plan the trip");
    await chat.getByText('Mock model here. You said: "plan the trip"', { exact: false }).waitFor({ timeout: 20_000 });
    const asked = chat.locator(".message--user", { hasText: "plan the trip" }).last();
    await asked.scrollIntoViewIfNeeded();
    await asked.locator(".message__bubble").hover();
    await asked.getByRole("button", { name: "More message actions" }).click();
    await page.getByRole("menuitem", { name: "Create Thread" }).click();

    // The thread opens in the chat's place, named after the message, with the chat up to it as its context.
    const thread = page.getByLabel("Thread plan the trip with Wisp");
    await thread.getByRole("heading", { name: "plan the trip", level: 1 }).waitFor({ timeout: 10_000 });
    await thread.getByRole("navigation", { name: "Breadcrumb" }).getByText("Task thread").waitFor({ timeout: 5_000 });
    // The chat's messages and tool calls before it are the thread's hidden context.
    await thread.getByText("Reply to carry on from here.", { exact: false }).waitFor({ timeout: 5_000 });
    if ((await thread.locator(".tool-group, .transcript__row").count()) !== 0) throw new Error("the thread shows the chat it was made from");
    const reply = () => page.getByRole("textbox", { name: "Reply in thread" });
    await reply().fill("in the thread");
    await reply().press("Enter");
    await thread.getByText('Mock model here. You said: "in the thread"', { exact: false }).waitFor({ timeout: 20_000 });
    const threads = page.getByRole("list", { name: "Threads for Wisp" });
    await threads.getByRole("button", { name: /^Open task plan the trip/ }).waitFor({ timeout: 5_000 });
    await page.screenshot({ path: join(shots, "12-task-thread.png") });
    // On disk: the thread's own session, which starts with its hidden copy of the chat; the chat never got the thread's message.
    const wisp = JSON.parse(readFileSync(join(userData, "box", "agents.json"), "utf8")).agents.find((row) => row.name === "Wisp");
    const sessionFiles = readdirSync(join(userData, "box", "sessions", wisp.id)).filter((name) => name.startsWith("task~") && name.endsWith(".jsonl"));
    if (sessionFiles.length !== 1) throw new Error(`expected one thread session, found ${sessionFiles.join(", ")}`);
    const threadLog = readFileSync(join(userData, "box", "sessions", wisp.id, sessionFiles[0]), "utf8");
    if (!threadLog.includes('"inherited":true') || !threadLog.includes("in the thread")) throw new Error("the thread's session lacks its copy of the chat or its own message");
    if (readFileSync(join(userData, "box", "transcripts", `${wisp.id}.jsonl`), "utf8").includes("in the thread")) throw new Error("the chat got the thread's message");

    // The thread waits for an approval: its card in the chat and its row say so.
    const command = process.platform === "win32" ? "New-Item -ItemType Directory -Force -Path thread-dir | Out-Null; 'from the thread'" : "mkdir -p thread-dir && echo from the thread";
    await reply().fill(`/tool run_shell ${JSON.stringify({ command })}`);
    await reply().press("Enter");
    await thread.getByRole("button", { name: "Allow once" }).waitFor({ timeout: 20_000 });
    await thread.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Main chat" }).click();
    await page.getByRole("heading", { name: "Wisp", level: 1 }).waitFor({ timeout: 10_000 });
    const card = chat.getByRole("button", { name: "Open thread plan the trip" });
    await card.getByText("Needs attention").waitFor({ timeout: 10_000 });
    await threads.getByRole("button", { name: "Open task plan the trip, needs attention" }).waitFor({ timeout: 5_000 });
    await page.screenshot({ path: join(shots, "12b-task-card.png") });

    // The card opens the thread, where the approval is answered and the thread replies.
    await card.click();
    await thread.getByRole("button", { name: "Allow once" }).click();
    await thread.getByText("from the thread", { exact: false }).first().waitFor({ timeout: 30_000 });
    await thread.getByText("Tool finished. Output:", { exact: false }).waitFor({ timeout: 20_000 });
    await threads.getByRole("button", { name: /^Open task plan the trip(, new reply)?$/ }).waitFor({ timeout: 5_000 });

    // A document the agent writes in the thread opens beside the thread, whose message box writes to the thread.
    await reply().fill('/tool create_document {"title":"Thread notes","markdown":"# Thread notes\\n\\nWritten in the thread."}');
    await reply().press("Enter");
    await thread.getByRole("button", { name: "Open Thread notes" }).click({ timeout: 20_000 });
    const notes = page.getByRole("region", { name: "Page: Thread notes" });
    await notes.getByRole("heading", { name: "Thread notes", level: 1 }).waitFor({ timeout: 10_000 });
    await thread.getByRole("navigation", { name: "Breadcrumb" }).getByText("Task thread").waitFor({ timeout: 5_000 });
    if ((await page.getByLabel("Conversation with Wisp").count()) !== 0) throw new Error("the page opened beside the main chat, not the thread");
    // The thread's column fits the stage: its long conversation scrolls inside it, the message box stays in view.
    const box = await reply().boundingBox();
    if (box == null || box.y + box.height > (page.viewportSize()?.height ?? 780)) throw new Error("the thread's message box is below the stage");
    await reply().fill("beside the page");
    await reply().press("Enter");
    await thread.getByText('Mock model here. You said: "beside the page"', { exact: false }).waitFor({ timeout: 20_000 });
    await page.screenshot({ path: join(shots, "12d-thread-page.png") });
    if (readFileSync(join(userData, "box", "transcripts", `${wisp.id}.jsonl`), "utf8").includes("beside the page")) throw new Error("the message beside the page went to the main chat");
    await notes.getByRole("button", { name: "Close the page" }).click();
    await notes.waitFor({ state: "hidden", timeout: 10_000 });
    await thread.getByRole("heading", { name: "plan the trip", level: 1 }).waitFor({ timeout: 5_000 });

    // Mark as finished: the thread leaves the sidebar, the chat says so and its card says Done; the details pane still lists it.
    await thread.getByRole("button", { name: "Thread actions" }).click();
    await page.getByRole("menuitem", { name: "Mark as finished" }).click();
    await thread.getByText("Marked as finished. A message opens it again.").waitFor({ timeout: 10_000 });
    await thread.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Main chat" }).click();
    await chat.getByText("as finished", { exact: false }).waitFor({ timeout: 10_000 });
    await card.getByText("Done").waitFor({ timeout: 10_000 });
    await threads.waitFor({ state: "detached", timeout: 5_000 });
    if (!(await page.getByRole("complementary", { name: "Agent details" }).isVisible())) await page.getByRole("button", { name: "Toggle details" }).click();
    await page.getByRole("tab", { name: "Overview" }).click();
    await page.getByRole("region", { name: "Threads" }).getByRole("button", { name: /^Open task plan the trip/ }).waitFor({ timeout: 5_000 });
    await page.screenshot({ path: join(shots, "12c-thread-finished.png") });
  });

  await step("subagents: a background subagent shows in Async tasks with its progress; its conversation opens on its own tab of the full conversation, live; its end wakes the agent", async () => {
    const chat = page.getByLabel("Conversation with Wisp");
    // The mock answers the child's prompt after a wait, long enough for the checks of it running below on a slow machine.
    await send(`/tool task ${JSON.stringify({ description: "Survey the workspace", prompt: "/wait 30000 Found three files in the workspace.", subagent_type: "explore", background: true })}`);
    await chat.getByText("Started subagent “Survey the workspace”", { exact: false }).waitFor({ timeout: 20_000 });
    const pill = page.getByRole("button", { name: "1 running" });
    await pill.waitFor({ timeout: 20_000 });
    if (!(await page.getByRole("complementary", { name: "Agent details" }).isVisible())) await page.getByRole("button", { name: "Toggle details" }).click();
    await page.getByRole("tab", { name: "Overview" }).click();
    await page.getByRole("complementary", { name: "Agent details" }).getByText("1 subagent running").waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Async tasks", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "Async tasks: Wisp" });
    const row = panel.locator(".async-task", { hasText: "Survey the workspace" });
    await row.getByText(/^Subagent \(explore\) · /).waitFor({ timeout: 10_000 });
    await row.getByRole("button", { name: "Stop Subagent (explore)" }).waitFor();
    await page.screenshot({ path: join(shots, "13-subagent-async-task.png") });

    // Its conversation, on its own tab: the task it was given, then its reply as it comes.
    await row.getByRole("button", { name: "Conversation" }).click();
    const outline = page.getByRole("dialog", { name: "Full conversation with Wisp" });
    await outline.getByRole("tab", { name: "Survey the workspace", selected: true }).waitFor({ timeout: 10_000 });
    await outline.getByRole("tab", { name: "Main" }).waitFor();
    await outline.getByText("Task from Wisp").waitFor({ timeout: 10_000 });
    await outline.getByText("/wait 30000 Found three files in the workspace.").waitFor();
    await outline.getByText(/^Subagent \(explore\) · in the background · Running$/).waitFor();
    await outline.getByText("Found three files in the workspace.", { exact: true }).waitFor({ timeout: 60_000 });
    await outline.getByText(/· Done$/).waitFor({ timeout: 10_000 });
    await page.screenshot({ path: join(shots, "13b-subagent-outline.png") });
    // The Main tab is the agent's own conversation, where the subagent's reply isn't.
    await outline.getByRole("tab", { name: "Main" }).click();
    await outline.getByText("Started subagent “Survey the workspace”", { exact: false }).first().waitFor({ timeout: 10_000 });
    if ((await outline.getByText("Found three files in the workspace.", { exact: true }).count()) !== 0) throw new Error("the subagent's reply is in the agent's own outline");
    // Exact: the agent browser step's "Closed tab …" call is a row in Main by now.
    await outline.getByRole("button", { name: "Close", exact: true }).click();
    await outline.waitFor({ state: "hidden" });

    // It ended: the agent was told in a message the chat doesn't show, and answered it.
    await chat.getByText(/You said: "\[Subagent “Survey the workspace” \(explore\) finished/).waitFor({ timeout: 30_000 });
    if ((await chat.getByText(/^\[Subagent “/).count()) > 0) throw new Error("the box's message to the agent is shown in the chat");
    await pill.waitFor({ state: "hidden", timeout: 10_000 });
    await page.getByRole("button", { name: "Wisp actions" }).click();
    await page.getByRole("menuitem", { name: /^Async tasks/ }).click();
    const ended = panel.getByRole("region", { name: "Ended" });
    const done = ended.locator(".async-task", { hasText: "Survey the workspace" });
    await done.getByText("Finished", { exact: true }).waitFor({ timeout: 10_000 });
    await done.getByRole("button", { name: "Last reply" }).click();
    await done.getByText("Found three files in the workspace.").waitFor();
    await page.screenshot({ path: join(shots, "13c-subagent-ended.png") });
    await panel.getByRole("button", { name: "Close", exact: true }).click();
    await panel.waitFor({ state: "hidden" });
    // On disk: its own session beside the agent's chat.
    const wisp = JSON.parse(readFileSync(join(userData, "box", "agents.json"), "utf8")).agents.find((agent) => agent.name === "Wisp");
    const children = readdirSync(join(userData, "box", "sessions", wisp.id)).filter((name) => /^task~subagent-[0-9a-f-]+~main\.jsonl$/.test(name));
    if (children.length !== 1) throw new Error(`expected one subagent session, found ${children.join(", ")}`);
  });

  await step("compact: /compact summarises the chat on request; its divider opens to the summary", async () => {
    // Scout's own chat, which is short: the mock writes the summary by echoing the whole request word by word.
    await page.locator(".agent-row").filter({ has: page.locator(".agent-row__name", { hasText: /^Scout$/ }) }).click();
    await page.getByRole("heading", { name: "Scout", level: 1 }).waitFor({ timeout: 10_000 });
    const chat = page.getByLabel("Conversation with Scout");
    const box = page.getByRole("textbox", { name: /Message Scout/ });
    const say = async (text) => {
      await box.fill(text);
      await box.press("Enter");
    };
    for (const text of ["first message", "second message"]) {
      await say(text);
      await chat.getByText(`Mock model here. You said: "${text}"`, { exact: false }).waitFor({ timeout: 20_000 });
    }
    // /compact is refused while the agent works, so wait for it to finish.
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden", timeout: 20_000 });
    await say("/compact");
    const divider = chat.getByRole("button", { name: "Earlier messages summarised" });
    await divider.waitFor({ timeout: 30_000 });
    if ((await box.inputValue()) !== "") throw new Error("/compact was left in the message box");
    if ((await chat.getByText("/compact", { exact: true }).count()) !== 0) throw new Error("/compact was sent as a message");
    await divider.click();
    // The mock model writes the summary as it answers anything.
    await chat.locator(".compaction-summary").getByText("Mock model here.", { exact: false }).first().waitFor({ timeout: 5_000 });
    await page.screenshot({ path: join(shots, "14-compacted.png") });
    // Again with nothing said since: nothing new, said as information, gone once the user types.
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden", timeout: 30_000 });
    await say("/compact");
    const info = page.locator(".composer__error--info").getByText("Nothing new to compact.", { exact: true });
    await info.waitFor({ timeout: 10_000 });
    if ((await chat.getByRole("button", { name: "Earlier messages summarised" }).count()) !== 1) throw new Error("expected one summary divider");
    await box.fill("a");
    await info.waitFor({ state: "hidden", timeout: 5_000 });
    await box.fill("");
    // The chat goes on from the summary.
    await say("after compacting");
    await chat.getByText(`Mock model here. You said: "after compacting"`, { exact: false }).waitFor({ timeout: 20_000 });
  });
} catch {
  if (page != null) await page.screenshot({ path: join(shots, "failure.png") }).catch(() => undefined);
} finally {
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => undefined);
  await app.close().catch(() => undefined);
}

const failed = results.filter((result) => !result.ok);
const errors = logs.join("").split("\n").filter((line) => /error|exception|failed/i.test(line) && !/DevTools|Autofill|GPU|gpu|Electron Security Warning/.test(line));
console.log(`\n${results.length - failed.length}/${results.length} steps passed`);
if (errors.length > 0) console.log(`\nprocess log lines mentioning errors:\n${errors.slice(0, 40).join("\n")}`);
rmSync(userData, { recursive: true, force: true });
process.exit(failed.length === 0 ? 0 : 1);
