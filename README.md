# Wisp

> [!NOTE]
> Wisp is still in development, and this isn't the final version. Expect bugs, unfinished features and changes
> between releases.

A desktop app for personal AI agents. You message your agents ("wisps") like contacts: each one has its own
conversation, todo list, automations, skills, connected apps, files and memories, and can use tools on your computer
with your approval.

How it's built:
- Electron main, plus a preload exposing `window.desktop`.
- A coordinator utility process, a "box" that runs the agents, and a `local-exec` daemon for tools on your computer.
- Typed RPC edges between processes.

The box runs on this PC by default, or on an always-on server of your own (**remote box**), and agents use **your own
model accounts**: xAI, OpenAI (API key or your ChatGPT plan), Anthropic, your installed Claude Code, or any
OpenAI-compatible endpoint. Agents work on this PC by default, or on an optional **cloud computer**.

## Install on Windows

For 64-bit Windows 10 or 11. The PC needs nothing else: Git and Node.js are only for [running from source](#run-from-source).

1. Download `Wisp-Setup-<version>.exe` from the **Assets** of the [latest release](https://github.com/adam-N-singh/wisp/releases/latest).
2. Run it. Wisp installs for your Windows user (no admin rights), adds a Start menu entry and a desktop shortcut,
   and opens.
3. The installer isn't code-signed, so Windows may warn about it:
   - If your browser says the file isn't commonly downloaded, choose **Keep**.
   - If SmartScreen says "Windows protected your PC", choose **More info → Run anyway**.
   - Windows 11's Smart App Control, when it's on, blocks unsigned apps outright. Run Wisp from source instead.

The installed app keeps itself up to date from new releases (see [Installer and updates](#installer-and-updates)).
To remove it, open **Settings → Apps → Installed apps** and choose **Uninstall** in Wisp's **…** menu. Your agents and
settings in `%APPDATA%\Wisp` are kept.

## Run from source

You need Git and Node.js 22.19 or newer (developed on Node 24). With an older Node.js, `npm install` stops with an
`EBADENGINE` error.

```bash
git clone https://github.com/adam-N-singh/wisp.git
```

```bash
cd wisp
```

```bash
npm install
```

```bash
npm run dev
```

`npm run dev` builds every process and starts the app. Electron doesn't download during `npm install`; the first
start fetches it (about 100 MB). The end-to-end tests launch the Electron binary directly, so on a new computer start
the app once, or run `node node_modules/electron/install.js`, before `npm run test:e2e`.

Your agents, settings, keys and sign-ins live in the app's data folder on each computer (`%APPDATA%\Wisp` on
Windows), not in the repository, so connect your model providers again on each device.

On first launch the onboarding asks how agents should reach a model (see below), or you can choose the offline
**mock model** to try the app without a network. Connect more providers, pick the default model, set reasoning
effort and turn web search on or off in **Settings → Models**; each agent can override the model in its settings. Keys and sign-in tokens are
encrypted with your OS keychain (Electron `safeStorage`) and only sent to their provider.

## Models and providers

Several providers can be connected at once; a model is named `provider:model` (agents store their override that way).

| Provider | How it connects | API | Web search | Notes |
| --- | --- | --- | --- | --- |
| xAI | API key | Responses (`https://api.x.ai/v1/responses`) while web search is on, otherwise Chat Completions | `web_search` and `x_search` (posts and people on X) | Default `grok-4.7`; encrypted reasoning and search calls are replayed between steps |
| OpenAI, API key | API key | Responses API, `store: false` | `web_search`, with the pages each search consulted | Default `gpt-6.1-sol`; encrypted reasoning items and search calls are replayed between steps |
| OpenAI, ChatGPT plan | **Continue with ChatGPT** | Responses API with the plan's OAuth token | `web_search` (allowed on the plan route, subject to the account's or workspace's policy) | OpenAI's Sign in with ChatGPT for local apps: PKCE on a `127.0.0.1` loopback, dynamic client registration, `chatgpt.tokens.use.direct` scope. Requests draw on the Plus/Pro plan's included usage; cap the app in ChatGPT settings → Usage |
| Anthropic | API key | Messages API via `@anthropic-ai/sdk` | The `web_search_20250305` server tool | Default `claude-opus-5-5`; adaptive thinking (summarized), thinking blocks, search results and citations replayed unchanged, `drop_block` for mismatches, server-side refusal fallbacks, prompt caching |
| Claude Code | Your installed `claude` CLI and its own sign-in | `claude -p --output-format stream-json` per turn | Claude Code's own WebSearch tool | How to use a Claude Pro/Max plan here: Claude Code runs the agent in its workspace with its own tools; the app's tools (questions, automations, screenshots, clipboard) and approval cards reach it through a stdio MCP bridge (`--permission-prompt-tool`) |
| Custom endpoint | Base URL (+ optional key) | Chat Completions | None | OpenRouter, Ollama, LM Studio, … |

**Web search** (Settings → Models, on by default) lets agents answer from the live web:
- Each provider runs its own search inside the model's reply, billed with the model; there's no separate search
  key. Grok models also search X unless you turn off **Search X with xAI**.
- While a search runs, the agent's activity reads "Searching the web for “…”". The reply's
  sources show under it: the pages it cites as chips, and every page the search found when you open the list. Links
  open in your browser.
- xAI's search tools exist only on its Responses API (Live Search on Chat Completions was retired), so xAI requests
  go there while search is on: `store: false`, with encrypted reasoning and search calls replayed as for OpenAI.
  With search off, xAI stays on Chat Completions.
- Anthropic gets the basic search tool. The newer versions filter results by running code in an Anthropic sandbox,
  a second computer that agents with a shell on this PC could confuse with it, and they aren't ZDR-eligible.
- A turn Anthropic's search loop pauses (`pause_turn`) is sent back unchanged and continues. A search that never ran
  (the run stopped first) is left out of later requests, so it can't break the conversation.
- If a provider refuses the search tool (a model without it, or search turned off for the account or workspace), the
  request is sent again without it and a notice says so. That model answers without searching until the app restarts.
- The offline mock acts out a search for `/search <query>`: the activity, a cited reply and its sources, no network.

**Voice** (dictation, voice memos and Read aloud, see [What you can do](#what-you-can-do)) uses the providers' own
speech APIs, with an API key:
- xAI: speech to text (`POST /v1/stt`, with word timings) and text to speech (`POST /v1/tts`, with the voices
  `GET /v1/tts/voices` lists).
- OpenAI: `POST /v1/audio/transcriptions` with `gpt-transcribe`, and `POST /v1/audio/speech` with `gpt-4o-mini-tts`
  (13 voices). OpenAI shuts that speech model down on 6 January 2027, and its successor works only over the
  Realtime API.
- A ChatGPT plan sign-in can do neither: it only reaches `/v1/responses`. Anthropic, Claude Code and custom endpoints
  have no speech API here. With neither xAI nor an OpenAI API key connected, the microphone says what to add, and Read
  aloud doesn't show.
- A recording is transcribed by the agent's own provider when it can, otherwise by xAI, then OpenAI. A WebM recording
  (from a recorder that can't make MP4) goes to OpenAI, because xAI doesn't list WebM. Replies are read aloud by the
  provider of the agent's voice.

**When a model fails** (all providers but Claude Code, which runs its own loop):
- Retries: a step that fails before it wrote anything (no reply text, reasoning or tool call) is sent again, the same
  request, after 2, 8 and 30 seconds, or after the provider's `Retry-After` (capped at 2 minutes). Rate limits, a busy
  provider, timeouts and dropped connections are retried; a refused sign-in, a bad request, a used-up plan or credit
  balance, or a conversation too long for the model is not. A step that already wrote something is not retried.
- The watchdog: a stream that sends nothing for 90 seconds before its first event, or goes silent for 120 seconds
  after it, is ended and counts as a timeout. At high reasoning effort both limits are 300 seconds. Any sign of life
  from the provider (a tool call's arguments arriving, reasoning without a summary, a keep-alive) counts, not only
  text.
- The fallback model: Settings → Models → **Fallback model** (app-wide, none by default) and each agent's own
  **Fallback model** (its settings; **App default** uses the app's). When a step still fails after its retries and
  the failure is one another model might not have, the fallback answers that step and the rest of the turn, with
  retries of its own, and a notice says so. The next turn tries the agent's own model again. Claude Code can't be a
  fallback, and an agent on Claude Code has none. Inside a group chat's room a member has 180 seconds, so a member
  whose provider hangs runs out of time before its fallback is reached.
- The loop guard: when an agent repeats the exact same tool call and it fails with the same error, the result warns
  it from the 2nd failure; after the 4th, that call is not run again. A turn in which 3 calls were refused is stopped
  ("Stopped: the agent kept repeating a step that fails."). A successful change (a write, a command) clears the
  counts; reading, questions to you and todo list updates don't.

**Settings → Usage** shows the tokens the agents' model steps used over the last 7, 30 or 90 days, as each provider
reported them: totals, the share read from cache, and tables by bot, day, kind (chat, automations, subagents, …) and
model, with the most used tools. Each attempt is a step: a retried attempt counts as a step of its own, and an attempt
that failed before the provider reported its tokens isn't counted. Summaries of long conversations count under the
Compaction kind, as the model that wrote them reported them; the helper model's other background work and Claude Code
turns aren't counted. The log is one JSON line per step (counts, names and times; never message text or tool
arguments) under `<dataDir>/usage/`, one file per month. It grows by month and is never pruned.

Subscription plans and the rules that apply:
- **ChatGPT**: OpenAI documents Sign in with ChatGPT plan usage for open-source and locally hosted apps; the app follows
  its UI rules ("Continue with ChatGPT", a one-time "You're using your ChatGPT plan" notice, "Using ChatGPT plan ·
  Manage usage" by the composer, Manage usage on limit errors). Only `/v1/responses` is called; temperature and other
  unsupported fields are never sent, and tools go in one namespace.
- **Claude**: Anthropic does not allow third-party apps to offer Claude.ai sign-in or to use Free/Pro/Max credentials,
  so this app never handles them. It runs your own unmodified Claude Code, which you sign in to yourself (Settings →
  Models → Claude Code → Sign in opens `claude auth login` in a terminal). Anthropic's terms describe plan limits as
  sized for ordinary individual use of Claude Code; for anything you distribute to others, use API keys.

## Cloud computer

Agents can work on a cloud Linux machine instead of this PC (pick **This PC** or **Cloud computer** per agent). It is
one [E2B](https://e2b.dev) sandbox shared by your cloud agents, each in `/home/user/agents/<agentId>`:
- Created on the first cloud tool call with `lifecycle.onTimeout: "pause"`; it pauses itself after the idle time you
  choose (default 10 minutes) and `Sandbox.connect` resumes it with its disk, memory and processes.
- E2B bills per second while it runs (about $0.05 per vCPU-hour) and nothing for compute while paused.
- **Headless** gives shell and file tools with the local tools' names (`run_shell`, `read_file`, …). **Desktop**
  (`@e2b/desktop`) adds `take_screenshot`, `computer_click/type/key/scroll/move/drag` and `open_url`, plus a live view
  (noVNC) you can open from Settings or the agent's Computer tab.
- It is isolated from this PC, so its commands run without approval unless you turn on "Ask before running commands".
- Background commands run there too (see [What you can do](#what-you-can-do)). The box checks on them every 5 s,
  rewriting each log's header as the PC's daemon does, which keeps the sandbox from pausing while one runs. One you
  pause yourself stays paused, and its commands with it: Async tasks then shows their output from before rather than
  waking it.

OpenAI's and Anthropic's hosted containers were considered but only run commands their own models issue (and expire
after 20–60 minutes idle), so they can't serve as a general computer for every provider. For automations that must run
24/7 with this PC off, run the box itself on a server (next section).

## Remote box

The box (agents, transcripts, automations, model calls, MCP servers, Claude Code runs) can run on a small always-on
server instead of this PC. Agents and their cron automations then keep running
while the PC is off. Tools on this PC work whenever it's on: its local-exec daemon dials out to the server.

```bash
cd deploy && cp .env.example .env
```

Set `BOX_DOMAIN` in `.env` to a DNS name that points at the server, then start the box and Caddy (automatic HTTPS):

```bash
docker compose up -d --build
```

Read the generated token, then in the app open Settings → Box → **Remote server** and enter `https://<BOX_DOMAIN>` and
the token:

```bash
docker compose exec box cat /data/gateway-token
```

- The app checks the address and token, moves the coordinator and local-exec to the server, and sends your model and
  cloud-computer settings, which the box keeps so it runs with the PC off.
- A ChatGPT sign-in moves to the box, which refreshes it from then on (OpenAI's flow for self-hosted machines). So do
  MCP server sign-ins: you sign in on the PC, and the box keeps and refreshes the result.
- Claude Code runs on the server: build with `CLAUDE_CODE=1` in `.env`, then sign in there with
  `docker compose exec -it box claude auth login`.
- Agents live on the box they were created on.
- A background command on the PC keeps running while the PC's connection to the server drops. The daemon reports
  its start and end as they happen and sends its whole list each time it reconnects, so an end the box missed still
  reaches the agent.
- A bot template you publish for anyone with the link is served at `https://<BOX_DOMAIN>/t/<shareId>` without the
  box's token (see Bot templates under [What you can do](#what-you-can-do)).

[`docs/remote-box.md`](docs/remote-box.md) covers TLS, tokens, how keys reach the server, E2B,
Claude Code's terms and costs (a Hetzner CX23 or a $6 DigitalOcean droplet). Without Docker: `npm run build:box-server`,
then `node dist/box-server/main.cjs --help`.

Other scripts:

| Script | What it does |
| --- | --- |
| `npm run build` | Bundle every process into `dist/` (esbuild for Node-side bundles, Vite for the renderer) |
| `npm start` | Launch the built app |
| `npm run typecheck` | `tsc --noEmit` over all sources |
| `npm test` | Unit tests: RPC framework, box store and harness, skills (SKILL.md parsing and imports, the store, the harness and Claude Code engine using them, scheduled runs, a gateway round-trip with the mock model), memory (the store, the rules and budget, the prompt, the tools and review, a scripted model, Claude Code's bridge, a gateway round-trip with the mock model through Start fresh conversation), message search (across agents and in one conversation with paging, hidden agents in the roster, automation edits), voice (who transcribes and speaks, xAI's and OpenAI's speech requests against a fake speech server with word timings, language hints and refusals, replies as speakable text in parts, voice memos in the harness and through the gateway with the mock model, a recording uploaded once to a remote box, the web-permission rules), message actions (reactions and Good / Bad votes stored on the entry, sent as ordered `updated` events and kept across a restart, out of the model's conversation; reply quotes in the model's prompt), visualizations (the box tool, its store and `/media`, the frame's document), documents (titles from the first heading, card excerpts, both read in one pass over 256 KB lines built to backtrack, edits that must match once, the note on the user's next message; the page store with each revision's Markdown by hash, a restart, the oldest revisions dropped and Markdown no page names deleted, also with the agent; stale revisions refused, a whole new text refused without its base revision, restore; the tools posting a card and updating it in place, also after Start fresh conversation, and an `editable` event when the run that wrote a page ends; Claude Code's bridge; through the gateway with a scripted model: read-only while the agent writes, the 409s, the Library, revisions, restore, delete and `page-changed` events), canvases (frame addresses with the theme first, the shell with its link guard; the link gate: only http, https, mailto and tel, only within a second of a click or key, one link per click; WebRTC taken out of a frame by a copy of the preload's function, and both shells' Trusted Types policy and default policy; a write refused over a revision the user restored unless it names it; title and card text read in one pass (256 KB of openers that never close in milliseconds) and the same as before, an oversized write's activity line not read for a title; link requests heard twice a second and refusals logged once a minute; pointer lock for a canvas's own frame only; the stage store never going back to an older revision when an event overtakes a read or a restore, against a fake gateway; HTML kept by hash as `.html`, revisions, restore as the user's, renames without a revision, a restart; `write_canvas` and `read_canvas` with their results, the 256 KB cap and refusals; Claude Code's bridge; against a box server: the token on `GET /pages`, main's frames with their headers read from it, a second write as revision 2, rename, the Library, restore and delete; 499 and 422), the full conversation outline (what each kind of entry shows, without tool arguments, output or replay state; an event only when an item is new or changed; new items put in their place; a gateway round-trip with the mock model: thinking, replies and tool calls done and failed, kept live by events, each call's detail on request, `/echo`, Start fresh conversation), model adapters (Chat Completions, Responses incl. the ChatGPT plan route and xAI, Anthropic; each provider's web search: request shapes, search activity, citations, replay, `pause_turn`, refused tools) against local fake servers, Sign in with ChatGPT against a fake auth server, remote MCP servers (Streamable HTTP, OAuth discovery, registration, PKCE, refresh, a tool call through the approval card, the hand-off to a remote box) against a fake MCP server and a fake authorization server, Connect Apps (every catalog entry checked, fields filled into addresses and headers, apps and more accounts added through the gateway against fake MCP servers, renames, a new token, removal, replies and events in order, switched-off tools kept from the model and from Claude Code, app instructions in the prompt only while the app's tools are on), bot templates (the format and its checks, hidden characters taken out, an agent made into versions and a new agent made from one through the gateway with the same skills, routines and memories, publishing and the tokenless `/t/` link, imports that report what they skip, routines that don't run until switched on, main's fetcher, every starter in the gallery and its listing), background commands (real processes started into their log, awaited for a line of output and to their end, stopped with every process they started, a command past its timeout kept running; a restarted daemon marking what it can't see as lost; the box's registry, the hidden message and wake when one ends unseen, none after a stop or an await, lost tasks after a restart of the box or the PC, the cloud computer's against a fake sandbox, the Ended list and Stop all, and a remote box whose PC drops and reconnects), subagents (a child's own session, prompt-only conversation, fewer tools and an explore child's read-only ones, refusals with why; a foreground reply cut to about 8k characters as the call's result; a background one as an Async task with its progress, its end waking the parent and Stop telling it without; 3 per agent and 6 in the box, 25 steps, a token budget from usage events; approval cards copied into the parent's chat and answered on the child's entry, through a group chat's room too, a background one failing them unless the agent lets it ask; deleting a thread, a group chat or the agent deletes its children and drops their notes, as Start fresh does; the parent's interrupt stopping a foreground child only; aborted after a restart, a background one's parent told; Claude Code's own subagents routed into a conversation of their own with their approvals still settling; the gateway's `readSubagents` and a subagent's outline), task threads (the fork's hidden copy of the chat, capped at what the model reads, and the prompt cache; the thread's own run, approvals, questions and todos; the card following rename, pin, unread replies and Mark as finished, and what the chat is told; a thread's background commands, also after it is deleted; deleting a thread or its agent, and Start fresh; the gateway's thread methods and their refusals; Read aloud in a thread), plugin marketplaces (sources however they're written, the marketplace and plugin formats with what isn't supported, GitHub archives read entry by entry with links, escapes and long names; through the gateway against a fake GitHub: a marketplace indexed and pinned, plugins reviewed, refused without the review or with a stale one, installed with their values and a server that runs only once confirmed, without the box's keys in its environment, read-only plugin skills without their hidden characters, run and copied, a second plugin with an installed one's name refused, a plugin in its own repository read on demand, a restart, an update's review (the version, a skill changed with a hidden message cleaned out, one added and one removed, with their texts, and its other files), a refresh that never moves an installed plugin, an update that asks again when its command changes, uninstall, a marketplace added by its link, removal; `renames` chains followed to a listed plugin or null, loops and dead ends skipped; a plugin turned off with its server stopped, its skills gone and its values and server settings kept, also across a restart, and back on, its server shown off (`pluginOff`) with its own switch refused meanwhile; a renamed plugin moved with its server id, settings, data and skills, a removed one kept until the user confirms only it; the daily check on a moved clock: not before a day, only head commits when nothing moved, a marketplace with nothing installed left alone, newer files marked for a plugin in the repository and one in its own without installing or re-indexing, its scratch folder gone, then Refresh and the update as before; a change to a plugin's servers alone, at the same commit, marked and then read as an update that asks again), the composer's `/` menu (a plugin's skill as `/<plugin>:<skill>`, matched and run with the colon or a dash; with the colon only the plugin's skill, never an own skill that folds to it, also through `load_skill`; a new or renamed own skill refused a plugin's command, also while the plugin is turned off, and one that had it first kept while edited), plugin files at startup (nothing deleted when `plugins.json` is unreadable, missing or has an entry that fails its checks; an old commit folder deleted only when no MCP server runs from it; `plugin-data/` never), line diffs (the changed middle of a long text, unchanged runs folded, too-long changes refused), updates (a check, the download and its progress, ready and announced once, kept ready through later checks and failures unless a newer version turns up, one check at a time, the automatic schedule switched off and on, short error lines, nothing in a development build), the agent browser (snapshots of an accessibility tree with refs, secret fields left out, refs kept until the page navigates, same-origin frames read in their place with refs that name their frame and other frames named but unread, fields holding a value described first wherever they are and one left undescribed showing no value, window places kept per agent and dropped when no screen shows them, the untrusted-content wrapper, which addresses open, keys, secret fields, how the policy rates clicks, typing and keys, site grants and denials, what an approval card shows, an approval not carrying over to a changed page and carrying over once to a call resent with the user's answer; in the harness, a question card for a tool that asks the user, one approval across a hand-over, and a call while the PC is offline), the vault (values sealed, an unreadable vault.json never written over, password exports, site matching, `vault_list` value-free, fills refused on the wrong origin or into a frame, the card always asking, approvals spent once and bound to the tab, document and fields shown, what a fill reports and logs (skipped dropdowns, interruptions, maybe-filled fields), list boxes and role overrides masked, over-long import rows reported, masking in snapshots, values blanked as forms and scripts encode them and on the clipboard, clipboard chords, screenshot regions found by value, frame worlds dropped on navigation, the audit chain and its sealed head, a torn last line recovered), the Claude Code engine against a fake CLI, the MCP bridge, cloud tools, cron, command classifiers, permission policy, the standalone box server (settings, TLS, tokens, admin, gateway round-trip, uploads, ChatGPT refresh, time zones) |
| `npm run test:e2e` | Build, then drive the real app with Playwright, the mock model and a local fake OpenAI-compatible endpoint. Screenshots go to `test/e2e/screenshots/`; one of them captures your actual screen |
| `npm run test:e2e:remote` | Build, start the standalone box server on loopback, and switch the real app to it (prompt, a PC tool call, an image upload, a background command on the PC stopped from Async tasks, the agent browser on a local test page, a vault fill on this PC with no value on the server, a canvas kept on the server and run on this PC's stage, switching back) |
| `npm run build:box-server` / `npm run box-server` | Build only the standalone box server, the Claude Code bridge and the WhatsApp worker; run it (`--help` lists its settings) |
| `npm run package` | Production build (minified, `NODE_ENV=production`), then a Windows NSIS installer via electron-builder in `release/`, with the `latest.yml` and blockmap updates use; nothing is uploaded. It isn't code-signed, so Windows SmartScreen asks once: **More info → Run anyway** |
| `npm run release` | The same, then uploads the installer, blockmap and `latest.yml` to a draft GitHub release (needs `GH_TOKEN`; see [Installer and updates](#installer-and-updates)) |

To use a separate data folder, pass `--user-data-dir=<dir>` or set `WISP_USER_DATA_DIR`.

## Installer and updates

`npm run package` builds `release/Wisp Setup <version>.exe`. It installs Wisp for the current Windows user (no admin
rights) with a Start menu entry and a desktop shortcut, and the PC needs nothing else. It isn't code-signed, so
SmartScreen asks once (**More info → Run anyway**), and Windows 11's Smart App Control, when on, refuses it.

The installed app updates itself from this repository's GitHub Releases, with electron-updater:

- Shortly after it starts and then every 4 hours, it checks the latest published release. A newer version downloads in
  the background (only the changed blocks, when it can) and installs silently the next time Wisp quits.
- As Wisp keeps running in the tray, a downloaded update also shows a notification and a **Restart to update** item in
  the tray. **Settings → About** has the same button, **Check for updates** and the **Automatic updates** switch
  (checking from Settings works with it off).
- A development build (`npm run dev`) doesn't update.

To publish a release:

1. Raise `version` in `package.json`: `npm version patch` (or `minor`, `major`) commits it with a `v<version>` tag. Push both.
2. Set `GH_TOKEN` to a GitHub token that can write to this repository (fine-grained: **Contents: Read and write**).
3. `npm run release` builds the installer and uploads it, its blockmap and `latest.yml` to a draft release tagged
   `v<version>`.
4. Publish the draft on GitHub. Installed copies pick it up on their next check; drafts and pre-releases are skipped.

The repository and its releases must be public, as installed copies read them without a token.

## WhatsApp

You can reach your bots from your phone over WhatsApp: the box links a WhatsApp account as a linked device, as
WhatsApp Web does, and a message from a phone you paired goes to a bot as if typed in the app. The bot's reply comes
back in the same chat.

This uses WhatsApp's linked-devices feature through an unofficial library ([Baileys](https://github.com/WhiskeySockets/Baileys)).
WhatsApp can restrict accounts that use unofficial clients, and an update on their side can break it. A separate
number for your bots limits the risk.

**Link and pair** in Settings → Reach:
- Pick the number your bots use: **A separate number for my bots** (recommended; you message it from your own phone)
  or **My own number** (you message yourself). Then **Link WhatsApp** and scan the code with WhatsApp on the phone
  that has that number: Settings → Linked devices → Link a device.
- **Add my phone** shows a six-digit code that works for 10 minutes. Send it from your phone to the bot's number, or
  with your own number in your chat with yourself. Five wrong codes cancel it. Paired phones are listed with
  **Remove**.
- With a [remote box](#remote-box), all of this runs on the server: the code to scan is made there and shown in the
  app, and the bots answer while this PC is off.
- Don't link the same WhatsApp account on this PC and on a box server at once: both would answer.
- **Reset…** (shown when the channel is in an error, such as saved files this PC can't open) starts over: it forgets
  the linked account and every paired phone. A reset, or an unlink while WhatsApp isn't connected, doesn't remove the
  device from WhatsApp's own Linked devices list, so remove it there.

**From the phone**: `/bots` lists your bots, `/bot <name>` switches bot, `/status` says what the current bot is doing,
`/stop` stops it, `/new` starts a fresh conversation, `/compact` summarises earlier messages, `/quiet 2h` sends no
unasked messages for a while (`/quiet off` ends it) and `/help` lists these. A bot's own skill runs as `/<skill>`, as
in the app. Anything else is a message to the current bot.

**What the phone is told**: for a turn with a message from the phone in it, the bot's reply, a line when it couldn't
finish, its questions (with numbered options; reply with a number or your own words) and its approval notices. A turn
started in the app sends the phone nothing (no reply, question, approval notice, typing or failure line), unless a
message from the phone joins it, which makes it the phone's. The questions and approval notices of a turn no one
started in the app (an automation's or scheduled skill's, one a background command's end started, a task thread's) go
to every paired phone that isn't `/quiet`, and `/status` says only that a bot waits for an answer in the app when its
app-started turn waits. Retries, the switch to a fallback model and summarising are shown only in the app. An automation's or scheduled skill's result goes to the phone when its
editor's **Send the result to** says This app and my phone (it always goes to the app); that choice shows when a phone
is paired, or when the result is already set to go to one.

**Approvals**: an approval notice says what the bot wants to do and where. By default you answer it in the app (or
send `/stop`). **Approve from this phone**, a switch under each paired phone in Settings → Reach (off until you turn
it on; no message from a phone changes it), lets that phone answer some requests: their notice ends with
`Reply "yes 4821" to allow it once, or "no 4821" to refuse.` Only that exact reply, from the chat the code was sent
to, answers; a plain "yes" is a message to the bot, as before. While approvals are on, a message that is exactly
"yes" or "no" followed by four digits is read as an answer and never reaches the bot. A phone can only allow once or
refuse, never **Always allow** or **Never**, and the card in the app then says which phone answered.
- What a phone can approve: a tool of an MCP server connected by an `https://` address on the internet (not
  `localhost`, a private, link-local or other reserved address, a name without a dot, or a name such as `*.ts.net` or
  `*.nip.io` that points back at a PC or a network, which may be on your PC or your network), and an action on the
  [cloud computer](#cloud-computer) asked with "Ask before running commands" on. The box settles both; neither tool
  runs on your PC. The app can't rate how risky a connected app's tool is, so the phone is shown the tool's name and
  all of its arguments instead, and a command on the cloud computer in full. The address is judged as written: the
  app doesn't look up what a name resolves to, and doesn't stop the server redirecting the call to another address.
- What the phone is shown is the whole action, never cut short and as it reads: one longer than 600 characters,
  holding ```` ``` ```` or any character other than plain ASCII letters, digits, punctuation, spaces, tabs and line
  breaks, or with more than 20 line breaks or a run of more than 40 spaces, gets no code, and its notice says to
  approve it in the app. The app on this PC checks the same rule again before it lets a phone's answer run anything
  here.
- Commands and file edits on this PC, only with the box on this PC: a second switch, **Also approve commands and file
  edits on this PC** (shown only while the box runs on this PC, usable only with the first one on, off until you turn
  it on), lets the phone allow once or refuse these, and nothing else:
  - one of these commands, alone, with only these flags and with paths inside the bot's folder (no `..`, no folder or
    name starting with a dot, no drive or full path):
    - bash: `ls` (`-l -a -la -al -1 -h`), `cat`, `head` and `tail` (`-n N` or `-N`), `wc` (`-l -w -c`),
      `mkdir` (`-p`), and `cp` of one file;
    - PowerShell: `Get-ChildItem`, `ls`, `dir`, `gci` (`-Force -Name -File -Directory`), `Get-Content`,
      `cat`, `gc`, `type` (`-TotalCount N -Tail N -Raw`), `Test-Path`, `Select-String` or `sls` (`-Pattern` with
      one quoted text, `-Path` and `-SimpleMatch`, which it must have, and `-CaseSensitive`), `New-Item -ItemType
      Directory` with one folder, and `Copy-Item`, `cp`, `copy`, `cpi` of one file;
    - a listing shows one folder, never the folders inside it; a folder made is never named `objects`, `refs` or
      `hooks`; and a file is copied only where a write may go;
  - a write or an edit of a document or a note in the bot's folder: a file whose name ends in `.md`, `.txt`, `.csv`,
    `.tsv` or `.log`, but not `CMakeLists.txt`, not a `.txt` file with `requirements` or `constraints` in its name or in
    a folder of that name, and not a `.md` file a coding agent reads as its instructions: one whose name before its
    first dot is, in any case, `agent`, `agents`, `claude`, `gemini`, `qwen`, `warp`, `crush`, `conventions`,
    `copilot-instructions` or `cursorrules` (such as `CLAUDE.md` or `AGENTS.override.md`); with no folder or name
    starting with a dot, not a device name such as `CON`, and not a file with a second name (a hard link). The phone
    sees the file's path, not what is written. A note that another file pulls in, for example by an import line in an
    agent's instruction file, isn't covered: the phone may still be offered a write to it.

  The command runs in the bot's folder or a folder in it (shown before the command, as `in docs: …`), never in the
  background: one still running at its timeout is stopped, not left running. A folder that is a link or junction out
  of the bot's folder is followed before every check. The daemon checks the request again when the answer comes and
  refuses it if it no longer qualifies. The check and the run are separate moments, so another program on the PC
  changing a file or a folder between them isn't covered. The phone is shown the same text as the card in the app,
  from the PC's daemon, in full under the rule above. The daemon runs it only if the app on this PC confirms that a
  phone allowed exactly that request, shown that text, while the same box process it started runs on this PC; a
  remote box can't get that, so with a remote box a phone still can't approve anything on your PC. Turning the second
  switch off kills its codes, as do the events below.
- What stays on the PC: everything else on your PC (every command and file write not described above, the agent
  browser, screenshots, the clipboard, Always allow), every PC request with a remote box, vault fills, tools of MCP
  servers the box starts as programs (plugin servers included: with the box on this PC they run on it), MCP servers
  at a local address or over plain `http://`, Claude Code's own prompts, requests rated high risk, and requests in a
  task thread, a group chat or from a subagent. A turn started in the app (an automation's **Run now** included) sends
  the phone nothing, so no code either.
- A code is four random digits, made for one request and one chat, never logged or saved. It stops working once it
  is used, when the request is answered in the app or its turn ends, when the switch is turned off, the phone is
  removed, WhatsApp is unlinked or reset, or after 10 minutes; a reply with it is then told the request is no longer
  waiting. Three wrong codes from one chat close the requests its codes were for to every phone (the app still
  answers them); that chat is told, and so, once, is each other chat that held a code for them. A reply sent more
  than 10 minutes before WhatsApp reconnected never answers. A photo's or a file's caption that is such a reply
  answers as the reply would; a voice note is never read for a code. A bot's message that reads as such a reply is
  never sent to a phone.
- The risk: with the switch on, whoever holds that unlocked phone or takes over that WhatsApp account can approve
  those actions; with the second switch on too, that includes running commands on this PC. With your own number,
  every device linked to that WhatsApp account (WhatsApp Web, the desktop app, a tablet) can answer too. Turn it on
  only for a phone you keep locked.

**What is read and kept**:
- Like WhatsApp Web, the linked device receives every message to the linked account, groups included. Only messages
  from a paired phone are passed to your bots; with your own number, only your chat with yourself is. Everything
  else is dropped without being stored or logged, and gets no reply. With a separate number, a one-to-one message
  that is not from a paired phone is counted ("Messages ignored"); with your own number, a message in your chat with
  yourself before a phone is paired is. Messages older than ten minutes, reactions, edits and everything else dropped
  are not counted.
- Because the device receives all of it, the saved session also holds WhatsApp's protocol keys and identifiers for
  the account's contacts and groups (no message content).
- From a paired phone: text, photos and documents up to 20 MB, and voice notes, which are transcribed (by a connected
  provider that can) and given to the bot as a voice memo. The files are saved, not encrypted, in the box's
  `attachments/` folder, with the files you attach in the app.
- Messages sent more than 10 minutes before WhatsApp reconnected are not acted on; the phone is told how many.

**Where the session is kept**: the box keeps the linked session and the paired phones in `channels/` in its data
folder. The saved session is a working login for the linked device: anyone who gets these files can use WhatsApp as
that device, reading new messages to the account and sending as it, until the device is removed under Linked devices
in WhatsApp. Only the box on this PC encrypts them at rest, with a key kept in the app's secret store. On a box
server they are owner-only files (mode 600) in the data volume, not encrypted. When no keyring (GNOME Keyring or
KWallet) is available at launch on Linux, Electron's `safeStorage` reports encryption as unavailable, so no key is
made and the files are saved unencrypted, as on a box server. Either way, keep the data folder or volume private, and
back it up as you do the rest. If a saved key can no longer be read later (a locked or missing keyring, or the data
folder moved to another user or PC), Reach shows that the saved files can't be opened on this PC, and **Reset…**
starts over.

**Unlink** in Settings → Reach logs the device out, so WhatsApp removes it from Linked devices, and deletes the
session. Paired phones are kept for the next link. Removing the device from the phone's Linked devices list works
too: the box deletes the session and Reach shows WhatsApp as not linked.

## What you can do

- **Agents**: create bots with a name, role, instructions, avatar (26 shapes × 9 colors) and an optional model override. Pin, rename, duplicate, share as a template, delete, or start a fresh conversation.
  - Each sidebar row has an actions menu (its … button or a right-click), as does the conversation's **More**
    button: also **Mute finished notifications** (questions and approvals still notify) and **Hide from sidebar**.
  - Hidden agents are listed in a **Hidden agents** group at the end of the sidebar, where **Show in sidebar** brings
    one back. They can still be opened from there, the palette or a notification.
- **Group chats**: **New group chat** (**Ctrl+Shift+N**, the palette, or the group's details pane) puts two to eight
  bots in one conversation. The group is a row of its own in the sidebar, with its first two
  bots' avatars stacked, and its conversation is what you see; it has no model of its own.
  - **Who replies**: a message that @mentions bots goes to them, in the order mentioned, and `@everyone` to all of
    them. One that mentions no one gives every bot a turn, in order, and a bot with nothing to add passes (a pass isn't
    posted). The message box's `@` menu lists the bots and "everyone".
  - **Bot to bot**: a bot that @mentions another in its post gives that one a turn next. Per message of yours, at
    most three bot hops and twice as many posts as bots; the bot on the last hop or with the last post is told it's
    winding down, and its mentions start nothing. Each turn has a deadline (three minutes), not counting time spent
    waiting for your approval or answer. Messages you send meanwhile skip the turns still waiting and are answered
    next, all of them: "@Scout check A" then "@Atlas check B" gives Scout and then Atlas a turn. **Stop** stops every
    bot's turn and says "Stopped." at once; what you send right after is answered as soon as the stopped turn has
    wound down. **Start fresh conversation** clears the group and each bot's conversation for it, and nothing of a
    turn it stopped turns up afterwards.
  - A bot that can't take its turn says why in the group ("Scout couldn't answer: No model is configured…").
  - Each post shows its bot's name and avatar; under the messages, "Scout is reading" or "Scout · Typing…" says
    whose turn it is. A bot's approval card or question shows in the group marked "Scout asks", and your answer goes
    to that bot. So do the documents, canvases and visualizations a bot makes in the group: a page's card opens the
    page beside the group's chat and follows it as it changes. If the bot changes the page from its own chat later,
    that chat gets a card of its own.
  - A background command a bot starts in the group tells that bot there when it ends, and the bot gets a turn to say
    so; your own chat with the bot hears nothing of it. Deleting the group stops the commands its bots started there,
    which tell no one how they end.
  - Each bot keeps its own conversation for the group (its `group:<roomId>` session): its own system prompt with a
    section about the group (its name, the other bots, how to @mention them, that it may pass), and each turn one
    message with the group's new messages since its last turn, each after its author's name. So a bot keeps its own
    model and provider, its prompt cache and its reasoning; bots on different providers, and Claude Code bots (a
    Claude Code session per group), share a group. Your own chat with each bot is unchanged.
  - The details pane renames the group and lists its **Members**, to add or remove (at least two). Deleting a group
    deletes its conversation and each bot's conversation for it, never the bots; deleting a bot takes it out of its
    groups. Groups take text messages only for now, and have no skills, automations or template of their own.
  - The gateway methods are `makeGroupChat` and `changeGroupMembers`; the turns are
    `src/box/rooms.ts`. The offline mock answers a group turn as "<its name> here. You said: …" and passes when only
    bots spoke. People can't join a group, and bots can't message each other outside one (there's no
    `message_agent` tool).
- **Task threads**: **Create Thread**, in a message's **More message actions** (the last button of its hover
  toolbar), starts a thread from the bot's chat up to that message. The thread opens in the chat's place, under
  "Main chat › Task thread" (Main chat goes back), with the message it starts from at the top; what you send there
  goes to the thread alone.
  - A thread is a conversation of the bot's own (its `task:<id>` session) that starts with a hidden copy of the chat up
    to the message: the prompts, replies and tool calls the model reads, as far back as it would read them there. So
    the thread's first request extends the chat's at that point and the provider's prompt cache can hit; after that the
    thread only adds to itself. The bot's memory, skills, apps, workspace and computer are the same; the thread's run,
    approvals, questions, todos (the details pane shows the thread's while it's open), Claude Code session and turn
    numbers are its own. A background command started in a thread tells that thread when it ends, and the thread
    answers. A document or canvas card in the thread opens the page beside the thread, whose message box writes to the
    thread.
  - The thread is named after the message's first line. Only a message in the chat starts one, and not one whose turn
    is more than the model reads at once (about 90% of its context window), which would leave the thread with nothing. The
    chat gets the thread's card, which opens it and says how it is: working, **Needs attention** (an approval or a
    question waits there), the new reply you haven't seen, or **Done**. Each open (or pinned) thread is a row of its own
    under its bot in the sidebar ("Open task {name}", with ", new reply" or ", needs attention"), and the details
    pane's Overview lists them all under **Threads**. A thread's actions (its row's … or a right-click, or the thread's
    header): **Rename…**, **Pin**, **Mark as finished** and **Delete…**.
  - **Mark as finished** says "Marked “…” as finished" in the chat and tells the chat's next turn, in a message the
    chat doesn't show, that the thread finished and what it last said. If the thread is still working, that waits
    for its turn to end, so the chat hears the reply it ends on. A reply a finished thread writes later (a background
    command woke it) is told to the chat the same way. A finished thread leaves the sidebar, except while it works
    or has a new reply you haven't seen. A message sent to a finished thread opens it again.
  - Deleting a thread deletes its conversation and stops the background commands it started, which tell no one how
    they end (the chat never hears of them); its card stays in the chat, marked deleted. **Start fresh
    conversation** on the chat leaves its threads as they are (each keeps its copy), and a thread itself isn't
    started fresh. Deleting the bot deletes its threads.
  - The gateway methods are `makeThreadFromMessage` (it returns the thread, and refuses a `sessionId` other than the
    chat's, since entry ids repeat across conversations), `readAgentThreads`, `finishThread`, `markThreadRead`,
    `changeThreadPinned`, `retitleThread`, `removeThread` and `allAgentThreads`, with the `agent-threads` event
    (the bot's threads) and the chat's `task-changed` entries; the box's side is `src/box/threads.ts`. Threads open
    in the chat's place only: there's no side-by-side layout, nor threads in group chats, a thread of a thread, or a
    thread's tab in the full conversation. Find in chat and Show full conversation are the chat's.
- **Long conversations**: When a conversation nears its model's limit, old tool output is trimmed first: a long
  result (or one with an image) from earlier in the conversation is sent as a short stub. When that isn't enough,
  earlier messages are summarised, and the model reads the summary and the newest messages in their place. The chat
  still shows every message.
  - The summary is the helper model's (Settings → Models). It reads at most 60% of its own context window, so a
    helper with a smaller window than the bot's summarises from less: it reads the newest of the earlier messages,
    and is still given the first line of every earlier request it can't read. When the helper can't be reached,
    those first lines are the summary until it can.
  - On a turn that ran on the fallback model, the conversation is cut to fit the fallback's window.
  - The chat shows **Older tool output trimmed** where the stubs start, and **Earlier messages summarised** above
    the first message the model still reads in full, which opens to the summary.
  - `/compact` summarises on request. It says **Nothing to compact yet.** when the conversation is too short,
    **Nothing new to compact.** when nothing was said since the last summary, and **Wait until the agent has
    finished.** during a turn. A bot on Claude Code keeps its own context, so `/compact` says there's nothing to
    compact.
  - From 40% use, a thin bar under the message box, labelled **Context 62%** (say), shows how full the model's
    context was at the last request; its tooltip gives the window. It changes after each compaction, and when the
    bot's model or a model's window changes. A bot on Claude Code has none.
  - A model the app doesn't know is taken to have 128,000 tokens; the custom endpoint's card in Settings → Models
    has a **Context window (tokens)** field for its real size, from 16,000 to 10,000,000. Below 16,000 the system
    prompt, the tools, the newest messages and a summary leave no room to work in, so a smaller size saved earlier
    is treated as not set. The gateway method is `compactConversation`.
- **Full conversation**: **Show full conversation**, in an agent's actions menu, behind the outline button in the
  conversation's header, or in the palette, opens an outline of the whole conversation in order: your
  messages, the model's thinking, the replies, the cards the agent posted (questions, approvals, visualizations) and
  every tool call, with a spinner while it runs, an x-circle when it failed and a wrench when it's done.
  - A tool call opens to its arguments and output, which the box sends only then (`getToolCallDetail`). The outline
    itself comes from `readOutline` and stays live from the box's `outline` events, so a reply still being
    written grows in it. Long messages are cut down until you open them.
  - It has a tab per conversation: **Main**, then one per subagent the agent ran (see Subagents), named after it, with
    a spinner while it runs and a line on what it is (its type, whether it ran in the background, from a thread or a
    group chat, how it ended). A subagent's tab is its own conversation: the task it was given, its thinking, replies
    and tool calls. The chat keeps its collapsed tool lines as well.
- **Command palette**: **Ctrl+K** ("Jump to") finds agents, the documents and canvases agents wrote, actions (New agent, Connect Apps, each Settings section,
  Theme, Keyboard shortcuts, and the open agent's full conversation, async tasks, agent browser, Skills, Automations, editor, notifications and sidebar visibility) and
  messages; **Ctrl+Shift+F** ("Search agents") lists agents, hidden ones included, and messages. Messages come from the
  box's `findAcrossAgents`, across every conversation. Arrows and Enter pick, **Ctrl+1–9** picks that row (hold Ctrl to see
  the numbers), Esc closes. Picking a message opens its conversation at it, with the find bar open.
  - **Pages** come from the box's `libraryPages`, across every agent: with nothing typed, the newest few of agents
    in the sidebar; typing finds them by title, hidden agents' too (marked Hidden, as hidden agents are). Picking one
    opens its agent's conversation with the page on the stage. A page with unsaved changes says so.
  - **"<agent>: Show agent browser"** brings up the agent's browser window, as its Computer tab does. It's offered only
    for agents that work on this PC, not on the cloud computer.
- **Find in chat**: **Ctrl+F** opens a find bar over the conversation. The box searches the whole conversation
  (`findInConversation`, newest first, paged with `beforeSeq`), so **Enter** steps to an older match and
  **Shift+Enter** to a newer one, loading older pages (up to 20) to reach it. Matches are painted with the CSS Custom
  Highlight API, the current one apart; Esc closes. New replies that match are added as they finish.
- **Keyboard shortcuts**: **Ctrl+/** lists them all. Besides the above: **Alt+↑/↓** previous or next agent, **Ctrl+1–9**
  agent 1 to 9 in the sidebar, **Ctrl+Tab** / **Ctrl+Shift+Tab** cycle through agents (let go of Ctrl to open one),
  **Ctrl+D** dictation, **Ctrl+N** new agent, **Ctrl+Shift+N** new group chat, **Ctrl+,** settings, **Ctrl+I** the message box, **Ctrl+B** sidebar, **Ctrl+Alt+B** details
  pane, **Ctrl+Shift+,** edit the agent, **Ctrl+Shift+W** its skills, **Ctrl+Shift+M** Connect Apps, and on a page
  **Esc** out of its editor and then off the stage, **Ctrl+S** to save it (⌘ for Ctrl on macOS). None clash with Windows, Electron's default menu (Ctrl+W/M/R, Ctrl+Shift+I/R, Ctrl+0/+/−, F11) or the
  desktop mount's Alt+Shift+Space.
- **Chat**: streaming replies with collapsible reasoning, Markdown with highlighted code, math and diagrams, attachments (paste, drop, pick; images go to the model), stop a run, unread tracking, sends that survive restarts.
  - **Message actions**: hovering a message shows a toolbar: **Add reaction** (an emoji picker; reactions
    sit under the message as chips, and clicking yours takes it back), **Reply**, **Copy**, and on the agent's replies
    **Good** / **Bad**. Bad asks what went wrong, with a few reasons to pick from (Not what I asked, Inaccurate, Low
    quality, Too slow) and an optional note. Reactions and votes show at once and are kept with the message in the box
    (gateway `setReaction`, `rateReply`). They aren't sent anywhere else, and the model doesn't see them.
  - **Replies**: Reply puts a quote of the message, or of the text you selected in it, above the message box. The sent
    message carries the quote, and clicking it goes back to the message it answers. The agent reads the quote before
    your text.
  - **Timeline**: a timestamp row ("Today 3:42 PM", "Yesterday …", then the date) opens the conversation and follows a
    gap of 15 minutes or a new day. Scrolled up, a pill offers **Scroll to bottom**, or **New messages** when new ones
    arrive.
  - **Math and diagrams**: `$$…$$`, in a line of text or on lines of its own, and ```` ```math ```` blocks render with
    KaTeX; a single `$` stays text. ```` ```mermaid ```` blocks become Mermaid diagrams
    (`securityLevel: "strict"`), drawn once the reply is finished, with their code a click away. Both load on first
    use, so the main bundle stays small, follow the light or dark theme, and show their source when it doesn't parse.
    The offline mock streams back whatever follows `/echo`, to see how a reply renders.
  - **Visualizations**: agents can show a chart or a small widget with `show_visualization`: an HTML fragment that
    runs in a frame sandboxed to scripts only, with a strict CSP, so it loads nothing from the network and can't
    reach the app. It gets the theme's colors (`--viz-*` CSS variables, `window.WispViz`) and grows to its content's
    height. The box keeps the HTML by its hash in `attachments/visualizations/`.
- **Documents**: agents write Markdown documents for you with `create_document` (a plan, a report, notes, a draft)
  and change them with `edit_document`. Each one shows in the chat as a card, and opening it puts it on the page
  stage: the page on the main stage, with the chat beside it as a companion column (at least
  424 px; drag the line between them to resize). Below about 848 px the page takes the stage, and **Chat** swaps to the
  chat. **Esc** or **Close** goes back.
  - The page renders through the chat's own Markdown (GFM, math, Mermaid, no raw HTML), so it reads like a reply.
    **Edit** shows its Markdown beside a live preview (one or the other on a narrow stage), **Ctrl+S** or **Save**
    saves, and **Esc** leaves the editor. Unsaved edits stay when you close the page or quit the app, and the page's
    card and its Library row say so until you save or discard them.
  - Every save, yours or the agent's, is a revision. **History** lists the last 50 with who made each and opens an
    older one, and **Restore this revision** adds it again as the newest. A save names the revision it was made on,
    so neither side writes over a change it hasn't seen: the agent is told to read the page again (and can replace a
    page's whole text only by naming the revision it read), and you get **Updated by {agent}: Reload / Keep mine**.
    While a run is writing a page, it's read-only for you; the box says when that run ends, and it's yours to edit
    again.
  - **Changes** shows what the revision on the stage changed: a line diff against the kept revision before it
    (lines added and removed, with unchanged runs folded to a few lines either side). It stays on as you step
    through **History**, so each revision shows its own change.
  - The agent learns what you changed from your next message, which starts with a short note naming those pages
    (shown on the message as **Pages you changed**), the way a reply's quote reaches it. The conversation it has
    already read doesn't change. `read_document` gives it a page as it is now.
  - **Save as Markdown…** writes a `.md` file where you pick, and **Copy as Markdown** copies it. There's no sharing
    or public link: pages are yours alone. The agent's **Overview** lists its documents under **Library**, and
    **Ctrl+K** finds any agent's by title. **Delete
    page…** deletes a page and its revisions; its card stays, marked deleted.
  - Pages live in the box, not in the agent's workspace (which may be on this PC while the box is remote, or on the
    cloud computer): `pages/<agentId>/index.json` lists them with their revisions, and each revision's Markdown is
    kept by its hash in `attachments/pages/`. A document holds at most 256 KB, because its tool calls are replayed to
    the model. Claude Code agents get the same tools through the bridge.
- **Canvases**: agents make interactive pages for you with `write_canvas` (a tool, a calculator, a game, a dashboard):
  one self-contained HTML document with inline script and style, since nothing compiles it.
  Its card opens it on the page stage beside the chat, like a document, and
  it fills the stage there.
  - It runs in a frame sandboxed to scripts and pointer lock, served by main on
    `wisp-canvas://frame/store/<agentId>/<canvasId>?theme=…&rev=…` with these headers: a CSP that loads
    nothing from the network and connects nowhere, ending in `sandbox allow-scripts allow-pointer-lock`, and a
    permissions policy denying sensors, the camera and microphone, payment, USB and the clipboard. It gets the theme's
    colors as visualizations do (`--viz-*`, `window.WispViz`).
  - It may lock the pointer (for a game, say): main allows pointer lock to a canvas's own frame in the main window
    and to nothing else. Chromium asks only from a click or key press in the canvas, and **Esc** lets the pointer go.
  - No CSP directive covers WebRTC, so canvases and visualizations are closed off from it apart from the CSP: the main
    window's preload runs in every frame and, in any frame but the app's own page, exposes nothing and only takes
    `RTCPeerConnection` and `webkitRTCPeerConnection` out before the frame's script runs (frames a canvas makes
    too). The one world it doesn't reach, a child frame given a `javascript:` address, is refused by Trusted Types
    (`require-trusted-types-for 'script'`; the frame's own script gets a pass-through default policy, so it works as
    before), and WebRTC sends no UDP outside a proxy (`disable_non_proxied_udp`).
  - Main reads the canvas from the box over the gateway's token-guarded `GET /pages/<agentId>/<canvasId>`, so a canvas
    on a box server shows the same way. Frames asked for by revision are kept (the last 32).
  - A link in a canvas, or its `window.open`, opens in your browser (or mail or phone app) only for http, https,
    mailto and tel links, only while the canvas has the focus, and only within a second of a real click or key press
    in the window (main's `openLinkFromCanvas`); one click opens one link. Otherwise the stage says it didn't open one.
    A canvas asking in a loop is heard twice a second, on the stage and again in main, and main logs what it refused
    at most once a minute, with a count.
  - There's no editor: the agent changes a canvas by writing it again with its `canvas_id`, and each write is a
    revision, which shows on the stage at once, and never an older one: a read the agent's next write overtook, or an
    event that comes late, doesn't take the stage back. **History** and **Restore this revision** work as for documents (a
    restore is your revision, and your next message tells the agent, which reads it with `read_canvas`). Once you've
    restored one, the agent's next write must name that revision (`base_revision`), so a write made on the revision
    before isn't saved over your restore; a stale one is refused too. **Rename…**
    changes its title without a revision (`retitleCanvas`); **Save as HTML…** and **Copy as HTML** give
    you its HTML; **Delete page…** deletes it. The Library and **Ctrl+K** list canvases with documents.
  - The box keeps each revision's HTML by its hash as `attachments/pages/<sha256>.html`, at most 256 KB, beside
    documents in `pages/<agentId>/index.json`. Claude Code agents get `write_canvas` and `read_canvas` through the
    bridge.
- **Voice**: dictate into the message box with **Ctrl+D** or the microphone. Press once to start
  and again to stop, or hold for half a second or more to talk until you let go. "Listening…" and "Transcribing…"
  show in the box, and Esc cancels.
  - **+ → Record a voice memo** sends the recording itself. It's transcribed first, so the model reads it as text, and
    shows in the chat as a playable bubble with its transcript. With xAI, the word being spoken is highlighted, and a
    click on a word plays from there. The speed button cycles 1×, 1.5×, 2× and 0.75×.
  - **Read aloud** under a reply reads it in the agent's voice. Pick the voice and speed in the agent's settings, with
    Preview. Code blocks and links aren't read out; a long reply is read in parts, the first one short so reading
    starts quickly.
  - Recordings are staged like attachments, so a remote box gets each one once, before it's transcribed. A
    dictation's recording is deleted once transcribed; a memo's stays in the box with the conversation. Which
    providers do this: see [Models and providers](#models-and-providers).
- **Web search**: answers from the live web, and from X with Grok models, with the sources under the reply (see [Models and providers](#models-and-providers)).
- **Tools on your computer**:
  - run commands (PowerShell on Windows, your login shell elsewhere)
  - read, write, edit, list and search files
  - list processes, take screenshots, read and write the clipboard, open links
  - drive the agent's own browser (below)
- **Background commands**: `run_shell` with `background: true` starts a command (a dev server, a watcher, a long
  build) and returns at once with its id, after the same approval as any command. A command still running at its
  timeout isn't stopped any more: it goes on in the background. `await_command{id,
  block_until_ms, regex}` waits for one to end, or for its output to match (a server's ready line), and shows the end
  of its output; `stop_command{id}` stops it and every process it started (`taskkill /t` on Windows, the process group
  elsewhere). The same work on the cloud computer.
  - Each has an id from 1000 to 999999 and a log, `terminals/<id>.txt` under `<userData>/local-exec` (or
    `/home/user/.wisp/terminals` on the cloud computer): a header (pid, cwd, command,
    status, start, running time) rewritten every 5 s, the output, and a footer with the exit code. The agent may read
    its own logs without asking.
  - When one ends and the agent didn't wait for it, the agent gets a message the chat doesn't show ("[Background
    command 4242 finished: exit code 0 after 2m 10s]" with the last lines of output) and is woken to carry on. One you
    stop tells it too, without waking it. The full conversation lists these messages as hidden.
  - **Async tasks** (the agent's Overview, its actions menu, the palette, or the "1 running" pill in the
    conversation's header) lists what is running: the command, its computer, how long it has run and the end of its
    output, with **Stop** and **Open log**. The agent shows as working in the sidebar, the header, the tray and the
    desktop panel while it has one running.
  - With two or more running, **Stop all** stops every one, on the PC and the cloud computer. The agent is told of
    each, as with one Stop, without being woken. One that can't be reached (the PC is offline) is named and goes on
    running.
  - **Ended** lists the last ten that ended in the past week, newest first: how each ended (exit code, stopped by
    you or the agent, lost), how long it ran and when, **Last output**, and **Open log** while the PC still keeps the
    log. A cloud command's log stays on the cloud computer.
  - A command outlives a restart of the daemon on macOS and Linux (it's watched again, its exit code unknown). On
    Windows it stops with it, and what it had started is stopped when the daemon starts again. Either way, and after
    a restart of the computer or the box, the agent hears which were lost. Quitting the app stops them all.
- **Subagents**: the `task` tool (`description`, `prompt`, `subagent_type` general or explore, `background`) runs a
  subagent: a helper with a fresh conversation of its own (a `task:<subagentId>:<parent>` session, the parent being the
  conversation that called it, "main" for the chat) that works on one task with the agent's memory, skills, apps,
  workspace and computer, and reports back. Its conversation starts with the prompt alone.
  - A subagent can't ask you anything, change the agent's memory or automations, show visualizations, write documents
    or canvases, or start subagents of its own; a call to one of those fails with why. An **explore** subagent gets
    only tools that change nothing (reads, searches, `web_fetch`, waiting on a command, the local and cloud tools
    marked read-only, and MCP tools marked read-only), the same set on this PC and the cloud computer. Its prompt is
    never run as a `/skill`: the agent wrote it, not you.
  - A background command stays the conversation's that started it: a subagent (or a thread) that waits for another
    conversation's command, or stops it, doesn't take it over, and that conversation is still told how it ended (a
    stop without waking it).
  - In the foreground the agent waits, and the subagent's final reply, cut to about 8,000 characters, is the call's
    result. Stopping the agent's run stops it too.
  - With `background: true` the call returns at once. The subagent is one of the agent's **Async tasks** (as
    "Subagent (explore)", say), with its progress as output, **Stop**, and **Conversation**, which opens its tab of
    the full conversation; Ended lists it with **Last reply**. When it ends, the agent gets a message the chat doesn't
    show ("[Subagent “Survey the workspace” (explore) finished after 8.0s]" and its reply) and is woken, as with a
    background command; one you stop tells it without waking it.
  - At most 3 run at once per agent and 6 in the app; each gets 25 model steps and 1,500,000 tokens (input and output,
    as the model reports them).
  - A subagent's approval card shows in the conversation that started it, as "Survey the workspace: Run a command",
    and the agent shows as waiting for you meanwhile (in a group chat, in the room, under the bot's name); its own
    card or question comes first, and answering one doesn't clear the other. A background subagent fails what needs
    approval instead, unless the agent's settings let it ask (**Subagents → Background subagents may ask for
    approval**). Only a subagent the agent waits on pauses a group chat member's turn deadline.
  - Deleting the conversation that started a subagent (a thread, a group chat, the bot) or starting it fresh deletes
    the subagent too: it stops, so do the background commands it left, and nothing it would still say is told. A
    subagent's background commands also stop when it ends, and nothing reaches it afterwards. After a restart a
    subagent that was running is marked aborted, the background commands it left are stopped, and a background one's
    agent is told so.
  - A subagent that finishes as you stop it (or as its agent's run stops) counts as finished: its result isn't lost.
  - A thread lists its subagents (`subagentIds`). The gateway's `readSubagents` and `subagents` event list them;
    `readOutline` and `getToolCallDetail` take a subagent's id. The box's side is `src/box/subagents.ts`.
  - A Claude Code agent's own subagents (its Task tool) get a conversation and an outline tab too, written from the
    stream messages that carry their `parent_tool_use_id`; Claude Code runs them, and their approvals name them on
    the card, in the agent's waiting line and in the notification. One started in the background (`run_in_background`)
    is marked so, isn't an Async task (Stop couldn't reach it), and stays open until Claude Code's run ends, since its
    Task result is only its launch: then it's done with its last reply, or aborted if a tool call of its still waits.
    The `task` tool isn't offered to Claude Code, which has its own.
- **Agent browser**: each agent can open web pages in a browser of its own on your PC, a separate window you can
  watch and take over. Agents never touch your everyday Chrome or Edge, and nothing is read from their profiles.
  - All agent browser windows share one saved profile (`persist:agent-browser` in the app's data). You sign in to a
    site there once, from the agent's **Computer** tab (**Open agent browser**) or when an agent asks, and every
    agent finds the sign-in there. That's how "importing cookies" works here: there's nothing to import.
  - One window per agent, titled with its name, rather than one window with a tab per agent: you take over one
    agent's browser while the others keep going, and an agent's tabs stay together. A page that opens a new window
    gets a tab in the same window.
  - The toolbar says who drives. **Take over** gives you the browser (back, forward, reload, the address bar and
    the tabs work then); the agent's next action waits until you select **Hand back**. A blue edge means the agent
    is browsing, green that you are, amber that the agent asked you for something.
  - A page's `alert` or `confirm` while you have the browser shows in a row under the toolbar ("The page asks: …")
    with **OK** and **Cancel**; the page waits for your answer. While the agent drives, an alert is accepted and a
    confirm dismissed at once, and the agent is told; it can hand you the browser to accept one. Handing back with
    a dialog still open answers it the agent's way. (Electron doesn't support `window.prompt`.)
  - Agents use `browser_navigate`, `browser_snapshot` (the page's accessibility tree as text, one element per
    line, with refs such as `e7` on what can be clicked or typed into; no HTML), `browser_click`, `browser_type`
    (also picks a dropdown's option), `browser_press`, `browser_scroll`, `browser_screenshot`, `browser_back` and
    `browser_tabs`. Claude Code agents get them through the bridge.
  - A frame from the page's own origin (an embedded form, a sign-in box) reads in its place in the snapshot, a
    few levels of frames deep, and its refs work for clicks and typing as the page's do. A frame from anywhere
    else is named with where it's from (`iframe "Pay" [from https://js.stripe.com: its contents aren't read]`)
    and not read.
  - Password, payment card and one-time code fields never show what's in them, wherever they are. The box tells them
    by each field's type, autocomplete and name, which it reads for every field holding something (up to 2,000 a
    page, frames included) before empty ones; a field holding something whose details it didn't get shows
    `[value not shown]` instead of its value.
  - To sign in, solve a CAPTCHA or confirm a two-factor prompt, the agent calls `browser_wait_for_user`: the window
    comes to the front with what it needs, the chat asks the question (an `ask_user` card), and the agent goes on
    when you answer. Agents are told never to type passwords, card numbers or codes.
  - Downloads go to the agent's workspace, in `downloads/` (up to 1 GB each). The window shows up on screen without
    taking focus when an agent first browses; closing it closes the agent's tabs, not the profile. Deleting the
    agent closes its window too, and a renamed agent's window takes the new name.
  - Each agent's window opens where you last left it, at that size, also after a restart
    (`agent-browser-windows.json` in the app's data). A place no screen shows any more opens centred instead. One
    you'd maximized opens maximized when you open it; when the agent opens it, it isn't, since maximizing on Windows
    takes the focus.
  - The browser runs on the PC, so it works with a remote box too, through the local tools. While the PC is off its
    tools aren't offered, and a call to one says the PC isn't connected.
- **Vault**: logins and contact info on your PC that agents fill into their agent browser without ever seeing a
  value (see Safety model).
  - **Settings → Vault** lists them under **All / Logins / Contact info**. **New login** takes the site, username,
    password, notes and an optional name; **New contact info** takes name, email, phone, street address, city,
    state or region, postal code and country. **Edit** and delete each one. Editing never shows a saved password:
    leave the field empty to keep it. Payment cards aren't kept (a note that looks like a card number is refused).
  - **Import passwords…** reads a password export you made yourself in Chrome or Edge (`name,url,username,password`,
    with `note` in newer Chrome) or Firefox (`url,username,password,httpRealm,…`), up to 5 MB. Main parses it on
    this PC; app logins (`android://…`) and empty passwords are skipped, and a login for the same site and username
    is updated. A password or username longer than the vault keeps (4,000 characters) is never cut short: that row
    is left out and the import report says how many were. Delete the file afterwards: it holds your passwords in
    plain text. The app never opens a browser's or password manager's own store.
  - Agents get two local tools. `vault_list` returns ids and labels such as "Login for shop.example (j…@gmail.com)"
    and marks the items that fit the agent's page. `request_credential {item_id, fields: {username: "e3", password:
    "e5"}, submit?}` fills an item by the refs from `browser_snapshot`; a login fills `username` and `password`,
    contact info `name`, `given_name`, `family_name`, `email`, `phone`, `street`, `address_line1`, `address_line2`,
    `city`, `region`, `postal_code` and `country`. `submit` presses Enter in the last field afterwards.
  - Every fill shows a credential card in the chat: the item, the site, which field goes where, and **Allow once /
    Deny**. The result says only "Filled 2 fields on shop.example (username, password)".
  - The section ends with the latest fills from the audit log and whether its hash chain is intact.
- **Agent tools in the box**: todo list, questions back to you (answered inline), web fetch, scheduling its own automations, documents, canvases.
- **Approvals**: risky actions show a card with **Allow once / Always allow … / Deny / Never** (a vault fill's has **Allow once / Deny** only). Remembered decisions are listed in Settings → Permissions.
- **Automations**: cron schedules per agent (presets or raw cron), run now, edit, enable/disable.
  An automation whose time passed while the app was closed is skipped and shown as missed, unless it is more recent
  than half its interval (2 minutes to 2 hours) or has **Catch up missed runs** on. With **Catch up missed runs** on
  (an automation's or a scheduled skill's own switch, off by default), a run however late fires once when the app is
  back, instead of being recorded as missed. Nothing runs or is marked missed until the box has its model settings. A
  run whose turn fails is recorded as an error with what went wrong; a missed run shows the time it was due.
- **Skills**: named Markdown instructions each agent keeps, in the agent's **Skills** tab
  (**Ctrl+Shift+W**). Create and edit them, import a SKILL.md or any Markdown by pasting it or from a link (GitHub file,
  skill-folder and gist links fetch the raw file), run one now, or run it on a cron schedule.
  - The agent's system prompt lists each skill's name and description, and the agent loads one with `load_skill`
    when a request matches. Claude Code agents get the same list and tool through the bridge.
  - Typing `/` in the composer lists the agent's skills. A message that starts with `/<skill-name>`, Run now, and
    the schedule all send the skill's instructions with the message, as the skill read when sent.
  - Each skill is a SKILL.md file in the box, `skills/<agentId>/<skillId>.md`, with `name` and `description`
    front matter. Other front matter (`license`, `allowed-tools`, …) is kept when you edit the skill.
    `disable-model-invocation: true` hides the skill from the agent, so it runs only when you run it. The
    schedule, runs and source link live in `skills/<agentId>/index.json`. A `.md` file added to the folder by hand
    shows up on the next start.
  - Plugins installed from a marketplace add their skills to every agent, under **From plugins**, read-only (see
    Plugin marketplaces below). **Copy to agent** makes one an ordinary skill of the agent's, linked to its source.
- **Memory**: each agent remembers what it learns about you across conversations, also after **Start fresh conversation**. The agent's **Overview** says how much it remembers, and
  **Open memory** lists the memories to add, edit and delete. **Import memory** sends the agent notes you paste (or
  what another assistant remembers about you, using the prompt shown there to ask it), and the agent saves what's
  worth keeping.
  - The agent's system prompt lists its memories with their ids and dates, taken when the conversation starts, plus
    guidance on what to keep: facts about you and your work, your preferences, and how you like work done, but no
    secrets. The agent saves, rewrites and forgets memories with `save_memory`, `update_memory` and `forget_memory`.
    Claude Code agents get the same list and tools through the bridge. With the mock model, the message `/system`
    shows the prompt.
  - For a bot on one of the app's own models, a conversation's instructions are fixed when it starts. A memory or skill
    that changes later reaches the bot as a short note on your next message, and joins the instructions when you start
    fresh. A memory you delete or edit yourself (or one you reject in review) takes effect on your next message: the bot
    is no longer sent its old text. A bot on the Claude Code engine sees every change at once.
  - **Review before saving** (per agent) holds what the agent saves, changes or forgets until you **Approve** or
    **Reject** it. A dot on the Overview tab shows that something waits.
  - A memory is one line of up to 500 characters, and an agent keeps up to 100 memories and 8,000 characters in all,
    so all of them fit in its prompt. When the memory is full, the agent merges or forgets memories to make room.
    Memories live in the box, in `memories/<agentId>.json`.
- **Bot templates**: **Share as template…** in an agent's menu (or the palette) packages the agent for someone else:
  its name, role and look, and the instructions, skills, routines (its automations), memories and Connect Apps apps
  you tick. Memories start unticked, and an app goes in by name only: no account, token, conversation or file does.
  - Each save is a new version of the agent's template, unless nothing changed since the last one. **Save file…**
    writes a version as a `.wisp-template.json` file, and **Copy** puts it on the clipboard. Older versions stay
    listed, to save or copy again.
  - **Anyone with the link can add it** publishes a version: the box serves it at `/t/<shareId>` without a token.
    With a remote box that's an `https://<your box>/t/<shareId>` link to send; on this PC the link
    (`wisp://bot-template?id=<shareId>`) opens only here. **Publish** on another version changes what the
    link serves. A template stays until you delete it, also when its agent is deleted.
  - **Connect Apps → Bot templates** (or the palette's **Bot templates**) lists six starters bundled with the box,
    by category and searchable: Chief of Staff, Bug Reproduction, Release Manager, Research Assistant, Prototype
    Builder and Support Triage. **Add** opens a starter in the same preview. The tab also lists your own templates,
    to share again or delete. The starters are data, `src/box/bot-templates.json`; the unit tests check that each one
    is a template, names apps that are in Connect Apps and imports without a skip. A starter with a **Getting
    started** skill offers to run it once the bot is added.
  - **Add bot from a template** (the palette, or **From a template…** in New agent) opens a template file, a link, a
    template pasted as text or a dropped file. So do `wisp://bot-template?url=<https address>` links, and
    `?id=<shareId>` for a template your own box publishes. GitHub file and gist page links fetch the raw file.
  - The preview shows everything the template would add, each item with a box to leave it out: the instructions,
    each skill's whole SKILL.md, each routine's prompt and schedule (described from its cron), the memories, and the
    apps it names with whether they're connected here. Nothing is created until you select **Add bot**.
  - The new agent gets the skills (schedules switched off), the routines as automations switched off and marked
    "from a template", and the memories. What can't be added (a name clash, a routine without a cron schedule, a
    memory that's too long) is listed with the reason. Apps to connect get a **Connect** button.
  - Characters that don't show on screen but a model would read (Unicode tag characters, bidirectional controls,
    zero-width spaces, extra variation selectors) are taken out of a template's text before the preview, and again
    by the box; the preview says how many there were.
  - The format (`src/shared/bot-template.ts`) holds the name, title, avatar shape and color, `body`, `skills`,
    `routines`, `memory`, `plugins`, `shareId`, versions and visibility, plus `"format": "wisp-template/1"`, the
    agent's `description`, an optional small avatar picture, and each
    routine's (and skill's) cron `schedule`. Templates live in the box, `templates/<shareId>/v<N>.json`, listed in
    `templates/index.json`; an agent made from one keeps `sourceTemplate: {shareId, version}`.
- **Connect Apps** (**Ctrl+Shift+M**, the palette, or the sidebar's **Connect Apps** button): a gallery of 25
  well-known apps with official remote MCP servers, searchable and by category, among them GitHub, Linear, Notion,
  Sentry, Atlassian, Stripe and Hugging Face. **Connect** adds the app and starts its browser sign-in when it has one.
  Apps that take a token (GitHub, monday.com, PagerDuty, Render) ask for it first, with a link to where it's made.
  - Each app's page shows its accounts, its tools and instructions for agents. Switch a tool off and agents are never
    offered it; Claude Code agents get it in `--disallowedTools`. The instructions join an agent's prompt (an
    "Apps" section) while that app has tools on for it.
  - **Add another account** connects the same app again under a name, such as Work or Personal. Agents see the name
    beside the tools (`[Linear (Work)] …`, tools named `mcp__linear-work__…`). Accounts can be renamed or removed, and
    a token replaced.
  - The catalog is data, `src/box/mcp-catalog.json`. Each app has its address, how it connects (`oauth`, `token` or
    `none`), the fields it asks for, filled into the address, its query or headers (`{token}`), a category, links and
    a brand color. The unit tests check every entry. The logos are monograms in each brand's color, because the
    vendors' logos are trademarks with terms of their own, so none is bundled.
  - Every address and sign-in method was checked on 2026-10-25 against the vendor's own documentation and with the
    app's own client (sign-in discovery, no registration). Left out: Asana, Box, Canva, Figma, HubSpot, Square and
    Vercel, whose servers take only clients registered with them in advance; Netlify, whose docs don't say how other
    clients sign in; PayPal, whose documented address didn't answer; and Plaid, which needs its own token exchange.
    Any of them can still be added as a custom app, with a token or an OAuth client you register (`"oauth"` in JSON).
- **Plugin marketplaces**: **Connect Apps → Marketplaces** adds a marketplace in Claude Code's format: a GitHub
  repository with `.claude-plugin/marketplace.json` (`owner/repo`, `owner/repo@branch`, its github.com address), or an
  https link to that file. Its plugins then appear among the apps, by marketplace, and their skills in the **Skills**
  tab's search.
  - The box reads public repositories over HTTPS, from GitHub's archive of a commit, so no git is needed, and pins the
    commit it read. A plugin kept in the marketplace's repository is read with it; one in a repository of its own
    (a `github`, `url` or `git-subdir` source on GitHub) is read when you open it, pinned to its `sha` when the entry
    gives one. npm, zip, `command` and non-GitHub git sources are listed but can't be installed.
  - A plugin brings skills (`skills/<name>/SKILL.md`) and MCP servers (`.mcp.json`, or `mcpServers` in
    `.claude-plugin/plugin.json` or its marketplace entry), and asks for its `userConfig` values. Its hooks, commands,
    subagents, LSP servers and the rest are listed as not used here, and never run.
  - **Review and install** shows each server's exact command line and environment (or its address and headers),
    where it runs (this PC, or your box server) and the commit it comes from, with the values it asks for, and each
    skill's full text under **Read it**. Nothing a plugin brings runs before you confirm that.
  - A plugin's server starts with only the basics of the box's environment (the search path, the user's folders,
    temp, locale and Windows' system folders), not its keys and tokens, and `${VAR}` in its config reads only those.
  - A skill's characters that don't show (Unicode tag characters, bidirectional controls, zero-width spaces, as bot
    templates are cleaned) are taken out of what agents read, and the review says how many.
  - Two installed plugins can't share a name, since their skills would share `/<plugin>:…` commands: one from
    another marketplace with an installed plugin's name waits until that one is uninstalled.
  - An installed plugin's skills are in every agent's **Skills** tab, read-only, as `/<plugin>:<skill>`: **Run now**,
    or **Copy to agent** to make one of the agent's own and change it. The message box's `/` menu offers them the
    same way, as Claude Code writes them, and `/<plugin>:<skill>` always runs that plugin's skill. `/<plugin>-<skill>`
    runs it too, unless one of the agent's own skills made before the plugin came has that command: then it runs
    the agent's. A new or renamed skill can't take an installed plugin's command, also while the plugin is turned
    off. Its servers are among your apps, with tool switches and instructions; they go when the plugin is
    uninstalled.
  - An installed plugin's files (`plugins/` in the box's data) are tidied at startup only when `plugins.json` was
    read whole: an old commit folder no MCP server still runs from, and the files of a plugin it no longer lists.
    If the file is missing, unreadable or has an entry that doesn't check out, nothing is deleted. A plugin's own
    data (`plugin-data/`, its servers' `${CLAUDE_PLUGIN_DATA}`) goes only when you uninstall it.
  - The switch on an installed plugin's page turns it off without uninstalling it: its servers stop and agents
    don't get its skills (also in Claude Code runs), while its values, its servers' settings and their sign-ins stay
    for when it's back on. Its card says **Turned off**, and it stays off across restarts. Settings → MCP servers
    shows its servers off ("its plugin is turned off"), with their switch locked and no sign-in until it's back on.
  - **Refresh** reads a marketplace again and never moves an installed plugin. A plugin with newer files shows
    **Update**; an update whose servers run or reach something else shows what runs now beside what would run, and
    asks again. Removing a marketplace uninstalls its plugins, as Claude Code does.
  - A plugin the marketplace renamed (`renames` in its marketplace.json, followed from the oldest name) is the same
    plugin under its new name after the refresh that reads it: its files, data, values, servers (same ids, so their
    settings and sign-ins) and skills move along, and its page says what it was called. One the marketplace removed
    stays installed, marked so; when the marketplace sets `forceRemoveDeletedPlugins`, its card and the plugin's
    page ask to uninstall it, and nothing goes until you confirm.
  - Once a day the box checks the marketplaces it has plugins installed from, on its own clock, so the app never
    calls a remote box for it. It asks GitHub for the head commit of each repository (git's ref list, a few hundred
    bytes), downloads only what moved into a scratch folder it then deletes, and marks the plugins whose files or
    servers changed (also servers alone, when a marketplace entry that declares them changes and the plugin's own
    repository doesn't): an **Update** badge on their cards, a note on their page and the marketplace's card. It installs
    and lists nothing new; **Refresh** reads the updates, which are reviewed as above. A refresh counts as the day's
    check, and a marketplace with nothing installed from it isn't checked.
  - **Review update** says what the update changes, also when no server does: the version (`v1.0.0 → v1.1.0`, when
    `plugin.json` gives one) and commit, each skill added, removed or changed with its text now and after the update
    (cleaned as installs are) and a line diff of a changed one, whether its servers change, and its other files.
  - `WISP_MARKETPLACE_GITHUB_URL` points the box at a GitHub mirror instead of github.com (https, or http on the
    same machine).
- **MCP servers**: add any server as a custom app in Connect Apps, or in Settings → MCP servers: remote servers by URL,
  such as hosted connectors (MCP Streamable HTTP; optional headers), or local stdio servers by JSON
  (`{"command","args","env"}`, `{"url","headers","oauth"}` or an `mcpServers` block).
  - A remote server that answers 401 shows **Sign in**: the MCP authorization flow (protected resource and
    authorization server discovery, dynamic client registration, PKCE on a `127.0.0.1` loopback in your browser).
    Tokens are encrypted with your OS keychain and refreshed before they expire.
  - Settings → MCP servers shows each server's state (connected, needs sign-in, error) and its tools with their
    switches; **Manage** opens it in Connect Apps.
  - Each tool asks before its first use.
- **Desktop mount**: put an agent on your desktop as a floating avatar. Click it to message the agent from anywhere. Press **Alt+Shift+Space** to attach a capture of a screen region.
- **Tray and notifications**: the tray icon shows idle, working or needs-you. Notifications fire when an agent finishes, asks, or needs approval. Closing the window keeps agents running in the tray.
- **Updates**: the installed app checks GitHub Releases, downloads new versions in the background and installs them when it quits, or at once with **Restart to update** (tray, notification, **Settings → About**). See [Installer and updates](#installer-and-updates).

## Architecture

```
renderer (React) ──window.desktop.main──► main (Electron) ──spawns──► box host, coordinator, local-exec
renderer ──window.desktop.gateway (MessagePort)──► coordinator ──POST /api/<method> + SSE /events──► box host
local-exec ──POST /pc/register, SSE /pc/requests, POST /pc/responses──► box host
local-exec ──POST /pc/tasks (background commands started or ended; the whole list with each register)──► box host
box host ──► model APIs (xAI / OpenAI Responses / Anthropic Messages / custom), or spawns `claude -p` per turn
box host ──► speech APIs (xAI /v1/stt, /v1/tts; OpenAI /v1/audio/*): dictation, voice memos, Read aloud
box host ──stdio──► local MCP servers;  ──Streamable HTTP (POST, SSE replies)──► remote MCP servers
claude ──stdio MCP──► dist/claude-bridge/main.cjs ──POST /bridge/tools, /bridge/call──► box host
box host ──e2b SDK──► cloud computer (E2B sandbox) for agents set to "Cloud computer"
local-exec ──local-host edge (browserPlan, browserRun)──► main ──DevTools protocol (webContents.debugger)──► agent browser windows
local-exec ──local-host edge (vaultList, vaultPlan, vaultFill: ids and refs only)──► main ──► vault.json (sealed), vault-audit.jsonl; values ──Input.insertText──► the page
anyone with a template's link ──GET /t/<shareId>, no token──► box host: the published version of a public template
main ──box-host edge──► box: fresh ChatGPT plan and MCP access tokens (main keeps the refresh tokens)
main ──browser + 127.0.0.1 loopback──► MCP authorization servers (sign-in); ──box-control──► box: sign-in target, reconnect
remote box: no box process here; coordinator, local-exec and main (POST /admin/<method>) use https://<server> instead
```

| Path | Role |
| --- | --- |
| `src/shared/rpc/` | RPC framework: edges, `rpc/<edge>/call/<method>` channels, `{ok,value}` envelopes, IPC and MessagePort transports |
| `src/shared/edges.ts` | Every edge contract (zod-validated arguments) |
| `src/shared/model.ts` | Roster rows, transcript entries, todos, automations and the other shapes the gateway carries |
| `src/shared/gateway-protocol.ts` | The box host's HTTP/SSE surface |
| `src/shared/bot-template.ts` | Bot templates: the file format, its checks and the clean-up of hidden characters, links and file names |
| `src/shared/background-shell.ts` | Background commands as both computers share them: ids, the status the box is told, the log's header and footer, what the agent's tools say |
| `src/shared/marketplace.ts` | Plugin marketplaces: plugin ids (`<plugin>@<marketplace>`), the catalog's plugin view with its servers, options and `approvalKey`, whether it's on, renamed, removed or seen newer by the daily check, and the plugin views the gateway answers with |
| `src/shared/line-diff.ts` | Line diffs with unchanged runs folded: a plugin update's skills and a document's revisions |
| `src/shared/visualization.ts` | Visualization frames: their CSP, and the document an agent's HTML fragment runs in (theme colors, `window.WispViz`, height reports) |
| `src/shared/pages.ts` | Pages (documents and canvases): their shapes on the gateway, titles from the first heading (a canvas's from its `<title>`), card excerpts, edit_document's edits, the note a user message carries about pages the user changed |
| `src/shared/canvas.ts` | Canvas frames: the `wisp-canvas://` address and its parser, its CSP and permissions policy, the themed shell with the link guard, and the link gate (`CanvasLinkGate`) |
| `src/shared/mcp-oauth.ts` | MCP authorization shared by main and the box server: `WWW-Authenticate` parsing, protected resource and authorization server discovery, dynamic client registration, code exchange, serialized refreshes with rotation, revocation |
| `src/main/` | Windows, protocols (`wisp-media://`, `wisp-visualization://` for visualization frames, and `wisp-canvas://` for canvas frames read from the box, with `openLinkFromCanvas`, in `canvases.ts`), tray, notifications, deep links (`wisp://agent/<id>`, `wisp://bot-template?id=…` or `?url=…`), bot template files and links (`bot-templates.ts`), settings (schema 2, migrates schema 1), secrets, Sign in with ChatGPT (`chatgpt-auth.ts`), MCP server sign-in (`mcp-auth.ts`), Claude Code detection (`claude-code-cli.ts`), web permissions (`web-permissions.ts`), client persistence, process supervision, desktop mount |
| `src/coordinator/` | Gateway client (15 s connect deadline, 35 s stall watchdog with echo probe, 1→10 s backoff) and per-renderer edge serving |
| `src/box/` | Box host (`host.ts`: gateway server, agent store with JSONL transcripts and ordered stamps, harness, cron scheduler, skills (`skills.ts`), memory (`memory.ts`), speech (`voice.ts`), reactions, votes and reply quotes (`message-actions.ts`), the full conversation outline (`outline.ts`), bot templates (`bot-templates.ts`: versions, publishing, `/t/<shareId>`, agents made from a template, the starter gallery in `bot-templates.json`), documents, canvases and their revisions (`pages.ts`; `GET /pages/<agentId>/<pageId>` for main's canvas frames), agents' background commands (`async-tasks.ts`: the registry in `tasks.json`, `readAsyncTasks`, completions), plugin marketplaces (`marketplace.ts`: sources, GitHub archives (`tarball.ts`), the marketplace and plugin formats with `renames`, head commits from git's ref list; `plugins.ts`: refresh, the catalog's plugins, reviewed installs and updates, turning a plugin off, renames and confirmed removals, the daily check, plugin skills), built-in tools); MCP client (`mcp.ts`: stdio and Streamable HTTP, sessions, access tokens from main or the box server, switched-off tools, app instructions); the Connect Apps catalog (`mcp-catalog.json`, read and installed by `mcp-catalog.ts`); `main.ts` runs it as an Electron utility process |
| `src/box-server/` | The same box host as a standalone Node server: config from flags, env, a file and `/admin`; its own ChatGPT and MCP sign-ins (handed over from the PC); `Dockerfile` and `deploy/` package it |
| `src/box/models/` | Provider-neutral conversation items and stream events; adapters for Chat Completions, the Responses API, Anthropic Messages and the mock |
| `src/box/claude-code.ts`, `src/claude-bridge/` | The Claude Code engine and the stdio MCP bridge it loads |
| `src/box/cloud-computer.ts`, `src/box/cloud-tools.ts` | The E2B cloud computer and the tools agents use on it |
| `src/local-exec/` | Tool catalog, permission policy, tree-sitter-bash (WASM) and PowerShell command classifiers, background commands (`background.ts`: logs, the saved list, process-tree stops); the agent browser's tools (`browser-tools.ts`) and how the policy rates them (`browser-policy.ts`) |
| `src/main/agent-browser.ts`, `src/main/agent-browser-snapshot.ts`, `src/main/agent-browser-mask.ts`, `src/main/agent-browser-worlds.ts`, `src/main/agent-browser-bounds.ts`, `src/shared/agent-browser.ts` | The agent browser: windows, tabs, take over and hand back, downloads, the DevTools protocol driver with a world per same-origin frame (dropped when its frame navigates, made again once when stale), the vault's filler (`vault()`: the page's real origin, each field's document, filling, masking); snapshots, frames and refs; blanking vault values in replies, errors and the clipboard, and painting them over in screenshots wherever they show; where each agent's window was; addresses it opens, keys, clipboard chords, secret fields and the untrusted-content wrapper. Its toolbar is `src/renderer/agent-browser/` |
| `src/main/vault.ts`, `src/main/vault-csv.ts`, `src/shared/vault.ts`, `src/local-exec/vault-tools.ts` | The vault: items sealed with safeStorage, the hash-chained audit log, the filler that checks site, fields and approval; Chrome, Edge and Firefox password exports; fill keys, labels, site matching; `vault_list` and `request_credential`. Settings → Vault is `src/renderer/components/VaultSettings.tsx`, the card `CredentialCard.tsx` |
| `src/box/harness.ts`, `src/box/store.ts` (sessions) | Runs, waiters, live state, todos, Claude Code sessions and transcripts kept per agent and session (see Sessions below) |
| `src/box/rooms.ts` | Group chats: `makeGroupChat`, `changeGroupMembers`, who takes a turn (mentions, `@everyone`, passes, bot hops, the post limit, winding down, the deadline, Stop), each member's room section and batch, the room's copies of members' cards. The renderer's side is `components/GroupChat.tsx` (New group chat, Members, "… are reading") and `components/AgentAvatar.tsx` (the stacked avatar) |
| `src/box/threads.ts` | Task threads: `makeThreadFromMessage` (the copy of the chat is `forkedEntries` in `harness.ts`), each thread kept in its session's `index.json`, rename, pin, Mark as finished, read and delete, the thread's live state and unread reply. The renderer's side is `components/TaskThreadView.tsx` (the thread in the chat's place), `components/Threads.tsx` (the card, the sidebar's thread rows, the details pane's Threads, a thread's actions and dialogs), `store/tasks.ts`, and the More message actions menu in `MessageActions.tsx` |
| `src/box/subagents.ts` | Subagents: the `task` tool's child loops in sessions of their own, foreground and background, their limits, approvals copied into the parent's chat, Claude Code's own subagents, and what deleting or restarting does to them; the renderer's tabs come from `store/subagents.ts` |
| `src/renderer/` | UI (Connect Apps in `components/ConnectApps.tsx`, its plugin pages, review, Skills and Marketplaces tabs in `components/Plugins.tsx`, the full conversation in `components/Outline.tsx`, Async tasks in `components/AsyncTasks.tsx`, Share as template and Add Bot in `components/BotTemplates.tsx`, the page stage in `components/PageStage.tsx` (a canvas in `components/CanvasStage.tsx`) and page cards and the Library in `components/PageCard.tsx`), stores (roster with hidden agents, transcript replicas with resync and optimistic reactions and votes, open outlines kept live from events, pages with unsaved edits kept apart (`store/pages.ts`), find in chat, keyboard navigation, layout slice, voice: recording, transcribing, playback), the shortcut table and handler (`shortcuts.ts`), the message box's `/` menu (`skill-menu.ts`), message actions (`MessageActions.tsx`), math and diagrams loaded on first use (`RichContent.tsx`), visualization cards, desktop-mount pages |

**Sessions**

An agent has more than one conversation. Its main one (session `""`) is the chat you have with
it. Other sessions have ids of their own: a group chat gives each member a private `group:<roomId>` session (which
takes its messages from the group only, never from `deliverMessage`), each task thread is a `task:<id>` session that
starts with a hidden copy of the chat up to its message (entries marked `inherited`; see Task threads above), and each
subagent a `task:<subagentId>:<parent>` one (see Subagents).
- Each session has its own run, pending question or approval, todos, Claude Code session and turn numbers, and its own
  transcript: `sessions/<agentId>/<session>.jsonl`, with `:` written as `~`, beside `<session>.todos.json`, the
  system prompt and tools its conversation is sent in `<session>.prompt.json` (the main session's is
  `main.prompt.json`), and an `index.json` of what else it keeps. Its events are stamped in a replica of their own,
  `transcript:<agentId>\0<sessionId>`, so a client tells them apart by the stamp. Memory, skills, apps, the workspace
  and the computer are the agent's.
- Two sessions of one agent run at the same time. The roster row's live state (what it's doing, whether it waits for
  you) is the main session's; `isRunning` is true while any session runs, and `runningSessionIds` and
  `awaitingSessionIds` name the others. Another session leaves the agent's chat alone: its preview, unread count and
  notifications are the main session's.
- A run belongs to the conversation as it was when the run began (its transcript's epoch). If the session is started
  fresh or deleted under it, or its agent is deleted, what the stopped run still writes goes nowhere: no "Stopped."
  notice, no expired card, no partial reply, no preview, no todo list, no tool run, and no Claude Code session
  written back, so a deleted bot's or group's files don't come back. A message sent while a stopped run winds down
  gets a run of its own once it has.
- A background command remembers the session that started it, and that session hears how it ended. Deleting a
  thread, or a group chat with its members' sessions, stops the commands those sessions started, which tell no one. A
  page keeps a card in each session that wrote it (`cardId` for the main one,
  `sessionCards` for the others), and every one follows it.
- Gateway methods take an optional `sessionId` (`followTranscript`, `readTranscriptEnd`, `deliverMessage`,
  `stopAgentRun`, `resetConversation`, `answerCard`, `closeCard`, `answerToolApproval`,
  `setReaction`, `rateReply`), `readAgentTodos` and `speakMessage`; without one they mean the main session.
- The main session is byte for byte what it was before sessions existed. `test/unit/sessions.test.ts` records a
  conversation (replies, a todo list, an approval, a question, a reaction and a vote, a reply, a hidden wake, Start
  fresh) and compares its files, entry ids, ordered stamps, events and model requests with a recording
  (`test/unit/fixtures/main-session.json`, made with `RECORD_MAIN_SESSION=1`).

## Safety model

**Permissions**

Each local tool belongs to a permission (`shell`, `files.read`, `files.write`, `processes`, `screen`,
`clipboard.read`, `clipboard.write`, `open`, `browser` and `browser.act` for the agent browser, and `vault`). Each
permission has one of these modes:

| Mode | Behavior |
| --- | --- |
| `guarded` (default for shell and files) | Runs the plain reads listed under **Commands**, plus file reads and writes inside the agent's own workspace; asks for everything else, including reads elsewhere |
| `trusted` | Never asks, except for dangerous commands |
| `ask_always` | Asks every time unless a remembered decision covers the action |
| `blocked` | Refuses |

"Inside the workspace" means inside it once links are followed: a path that leads out through a symbolic link, a
junction or an 8.3 short name asks like any path outside it, and so does one that can't be followed (a link that
leads nowhere or round in a loop, a folder that can't be read). A remembered "always allow" for a folder covers
only what is really inside that folder; a remembered "never" covers what is inside it as written or once links are
followed. A write to a file that has a second hard link asks, since that file may also be one elsewhere; a read of
such a file is left as it is and runs without asking when it is in the workspace. A search in the workspace skips a
link that leads out of it.

**Commands**

Shell commands are parsed (tree-sitter-bash, or a PowerShell splitter) and rated `read-only`, `mutating` or
`dangerous`:
- **What runs without asking** under `guarded` is a short list of plain reads inside the agent's workspace, and git
  in an ordinary repository (below). **Everything else asks.** A command is read-only only when the classifier finds
  nothing in it that runs or writes *and* it passes a read gate (`local-exec/read-gate.ts`), one table both shells
  use:
  - the text is printable ASCII, line breaks and tabs only, without `` ` `` `#` `$` `( )` `{ }` `< >` `!` `@`, a
    lone `&` or a line continued with a backslash (and, in bash, no backslash at all); `~` and `^` only in git's
    revision words (`HEAD~1`, `main^`), `%` only in bash `date`'s `+FORMAT` and `[ ]` only in bash `jq`'s quoted
    filter; each word is plain or one whole quoted literal;
  - simple commands joined only by `|`, `&&`, `;` or a line break, with no redirection, assignment or subshell. In
    bash a leading `LC_*`, `LANG`, `TZ`, `NO_COLOR`, `FORCE_COLOR`, `COLUMNS` or `LINES` with a plain, unquoted
    value that names no path (no `/` or `\`, not starting with a dot, so `TZ=Europe/London` asks) is rated as the
    command it prefixes (`LC_ALL=C sort f` is a read), and when such a line asks no "always" is offered for it;
    any other assignment, or one alone, asks;
  - in PowerShell a pipeline is checked as a whole: only its first stage may name a path, and the stages after it
    may only be `Select-Object`, `Sort-Object`, `Measure-Object`, `Format-Table`, `Format-List` or a simple
    `Where-Object` (and their aliases), or `Select-String` with a pattern and no path (`-Pattern foo`, or just `foo`)
    after `Get-Content` of a checked file. In bash no program on the list reads file names from what is piped into
    it;
  - each program by its exact name (no path), with only the flags its entry lists, written in full;
  - each path relative, without `..`, a leading `-` or a `:`, a `*` or `?` only after a folder (`src/*.ts`, where
    no match may be a credential file or a link out), inside the workspace once links are followed and not a
    credential store; with no path, the command must run in the workspace.

  The bash programs are `ls`, `cat`, `head`, `tail` (not `-f`), `wc`, `grep`, `rg` (not `--pre`, `--hostname-bin`,
  `--search-zip`, `-f` or `--ignore-file`), `find` (only `-name`, `-iname`, `-type`, `-maxdepth`, `-mindepth`,
  `-path`, `-size`, `-mtime`, `-newer`, `-print`), `sort` (not `-o`, `-T`, `--compress-program`, `--files0-from`),
  `uniq` of one file, `cut`, `tr`, `diff` of two files that are there as regular files (not folders or links),
  `stat`, `du`, `file`, `tree` (not `-o`), `basename`, `dirname`, `realpath`, `pwd`, `echo` and `printf` (not
  `-v`), `true`, `date` (not `-s`; one `+FORMAT` of letters, digits, `%` and `: ._/-`), `whoami`, `hostname`
  alone, `uname`, `which`, `sed` only as `sed -n Np` or `sed -n N,Mp` of one file, and `jq` only with `-r`, `-c`
  or `-S` and a filter that picks fields and indexes (`.`, `.name`, `.a.b`, `.[0]`, `.a[1].b`) of one file.
  `grep -r` and `rg` search every file in the folders they are given (or the current one when given none), and
  `Select-String` does in a folder it is given, so the walk is made first and the command asks if it finds a
  credential file's name, a link or junction, more than 5,000 entries or a folder more than 12 levels down; `.git`
  and `node_modules` are named but not entered. `-Filter` takes only `*.ext` or a plain name. The PowerShell
  commands are `Get-ChildItem` (not `-Recurse`), `Get-Content` (not `-Wait`), `Select-String`, `Test-Path`,
  `Get-Item`, `Get-Location`, `Get-Date` alone, `Measure-Object`, `Select-Object` (`-First`, `-Last`, `-Property`),
  `Sort-Object` (`-Property`, `-Descending`), `Format-Table`, `Format-List`, `Write-Output`, `Resolve-Path`,
  `Split-Path`, `Join-Path`, `Where-Object <property> -eq|-ne|-gt|-lt|-like|-match <literal>`, and their usual
  aliases, plus `ipconfig` alone or with `/all`, `whoami` alone and `hostname` alone.
  git (either shell) reads with `status`, `log`, `diff`, `show`, `branch` listing, `rev-parse`, `ls-files`,
  `blame`, `describe`, `shortlog -sn`, `tag` listing, `remote -v`, `remote show -n` and `stash list`, each with
  its own short list of flags and only `--no-pager` before the subcommand; a revision may end in `~N` and `^N`
  steps of up to three digits. Other `sed` and `jq`, `awk`, `yq`, `xxd`, `less`, `more`, `man`, `env`, `xargs`,
  `tee`, `test`, `fd`, the package managers (`npm ls` included), `Get-ChildItem -Recurse`, `grep -R`,
  `Get-Clipboard` and the network lookups (`ping`, `nslookup`, `dig`, `host`) aren't on the list, so they ask.
  Reads are checked when the call is planned: a file that changes between the check and the run isn't covered.
- Never read-only besides: a program named by its path (`./ls`), a variable assignment (`X=1 cmd`, or `PATH=…`
  alone), a command run through a wrapper (`nice`, `timeout`, `command` and the like, rated as the command inside);
  on PowerShell a script block, a .NET or method call, `New-Object`, a subexpression, the call operator `&`,
  dot-sourcing and `ForEach-Object`. What is inside braces and parentheses, and the value of an assignment, is rated
  as a command too. A PowerShell command with a backtick, a `#` or a character outside ASCII is never trusted as
  split: it is at least mutating, never offered to a phone, and no "always" is offered for it. Nor is one offered
  for a command that doesn't start with a plain program name (`$r = …`, `(…)`, `& …`, a quote) or that runs more
  than one program.
- The programs this list trusts are the ones on your PATH, and your own shell settings stay trusted: the list
  checks what a command asks a program to do, not which program answers to the name.
- A git command rated read-only also needs a repository that can't make git run a program, since git takes settings
  from the repository it finds and the agent can write them (`core.fsmonitor`, `core.pager`, diff and filter
  drivers, hooks, aliases, includes, a submodule's own config). Otherwise it is rated mutating, and the card says
  the repository's own git settings could run a program, read from elsewhere or print a secret. Before any git
  process starts, the daemon finds the repository itself, as git would: from the folder the command runs in up to
  the filesystem's root, as written and once links are followed. A `.git` file's `gitdir:` line and a `commondir`
  file are read without git, and a network path in them (`\\host\…`, `//host/…`) is never opened. The rating
  stands only when:
  - there is no `.git` anywhere up to the root, or the repository's git folder, shared git folder and top folder
    are all inside the agent's workspace, as written and once links are followed; a `.git` in any folder above
    the workspace asks, as does a git folder itself (a `.git` folder, or a folder with a `HEAD` file and an
    `objects`, `refs` or `commondir` entry). With no repository the check starts no git process and the command
    keeps its rating, except `git diff`, `show` and `blame`: there git compares the paths it is given as files and
    folders (`git diff . dirA` prints them), so they ask;
  - `.git`, `commondir`, `config` and `config.worktree` are plain files or folders, not links;
  - its config (and `config.worktree` when worktree config is on) sets only what `git init` and `git clone`
    write, who commits, and two values other tools leave (`branch.*.vscode-merge-base`,
    `lfs.repositoryformatversion`), with no include and nothing the daemon's reader doesn't fully understand;
  - its hooks folder holds only `*.sample` files;
  - it has no `.gitmodules`, no `modules` folder and no gitlink;
  - it borrows no objects (`objects/info/alternates` or `http-alternates`), its objects folder is inside the
    workspace, and the app's environment sets neither `GIT_ALTERNATE_OBJECT_DIRECTORIES` nor `GIT_OBJECT_DIRECTORY`;
  - no folder at its top, or on the way down to where the command runs, is a repository of its own;
  - only then is `git rev-parse` run (it runs nothing from the repository's config), and its answer must name the
    repository the daemon found;
  - for `git show`, `git diff` and `git blame`, which print files' contents, the repository has never tracked a
    file with a credential store's name, now (`git ls-files`) or in any commit reachable from a ref or the reflog
    (`git log --all --reflog`), so a `.env` committed and later removed, or reset away, still asks.

  A write or edit into a `.git` folder always asks under `guarded`, and no folder grant covers it. A
  `.gitattributes` file can name a diff or filter driver, but a driver runs a program only if config defines it.
  Your global and system git config stay trusted, so a `.gitattributes` in the workspace that names a filter your
  global config defines (Git LFS, for example) still runs that filter. A git command that runs as read-only is
  started without the variables that name another repository, config or program (`GIT_DIR`, `GIT_WORK_TREE`,
  `GIT_CONFIG_*`, `GIT_EXTERNAL_DIFF`, `GIT_SSH*`, `GIT_ASKPASS`, `GIT_EDITOR` and the like), with optional locks
  off (so `git status` doesn't write the index) and no pager or password prompt. `git remote show` is read-only
  only with `-n`, since without it git asks the remote. The check is made when the call is planned, and the check
  and the run are separate moments: a change to the repository between them isn't covered.
- `rm -rf`, privilege escalation, force-push and similar are **dangerous**. They always ask and can never be remembered.
  A recursive delete (`rm -r`, `Remove-Item -Recurse` or any abbreviation PowerShell accepts, such as `-Rec`) is
  dangerous with or without `-f` or `-Force`: commands here run without a terminal, so nothing prompts before each
  file. So is a delete of `/`, `~` or a drive root.
- Anything that mentions a credential store (`.ssh`, `.aws`, `.gnupg`, browser login data, `.env`, key files) is also **dangerous**, whether it's a command or a file read.
  The file names count in any case, alone or at the end of a path, and in a command also after `;`, `|`, `&`, `=`,
  a parenthesis or a quote, and with empty quotes, backslash or backtick escapes or trailing dots taken out
  (`.e''nv`, `.e\nv`, `.env.`). `*.key`, `*.jks`, `*.keystore` and `*.tfvars` count only as a file name with a name
  before the dot (so `jq .key` doesn't). `jq`'s filter is a field name, not a file, when it comes right after `jq`
  and nothing but `-r`, `-c` or `-S` and picks fields and indexes (`jq .pgpass data.json` doesn't count, though
  `.env` there still does; `jq -f .pgpass x` does). `credentials` alone counts only under a folder or as a file a
  command reads (`cat credentials`); a folder search and git's history check see a top-level one as `/credentials`.
  The names are: private keys (`id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`, `*.key`, `*.pem`, `*.p12`,
  `*.pfx`, `*.jks`, `*.keystore`), password stores (`*.kdbx`, `.netrc`, `_netrc`, `.pgpass`, `.htpasswd`,
  `wallet.dat`), cloud credentials (`credentials`, `credentials.json`, `client_secret*.json`,
  `service-account*.json`, `*serviceaccount*.json`, `kubeconfig`, `kubeconfig.yaml`, `.dockercfg`,
  `.docker/config.json`), Terraform state and variables (`terraform.tfstate`, `terraform.tfstate.backup`, `*.tfvars`,
  `*.tfvars.json`) and secret files (`secrets.yaml`, `secrets.yml`, `secrets.json`, `secret.yaml`, `secret.yml`,
  `secret.json`). A read through a link is rated by where the link leads too. Certificates (`.crt`, `.cer`) aren't
  on the list; an `id_rsa.pub` and the like still count, as they did before.
- A command the classifier can't rate (a pipe into an interpreter, `Invoke-Expression`) is **mutating**: it asks.
- On Windows, a write to an NTFS stream (`notes.md:s1`) is dangerous, so it always asks; a path with a stream is
  judged by the file before the `:` for links. A write `guarded` let through is checked again just before it
  writes, and fails if the path has since come to lead out of the workspace or gained a second hard link.

**The agent browser**
- Reading runs without asking (`browser`): opening pages, snapshots, screenshots, scrolling, going back, tabs. So do
  ordinary clicks (links, tabs, menus, plain buttons) and keys that only move around (Tab, arrows, Page Up/Down,
  Escape).
- `browser.act` asks, once per site: typing, a click that submits a form or whose label reads like a purchase, a
  post, a send or a deletion ("Buy now", "Place order", "Pay", "Send", "Post", "Reply", "Delete …"), and keys that can
  submit (Enter, Space, characters). **Always allow** remembers the site (its origin, such as `https://shop.example`:
  `site:<origin>` in Settings → Permissions); **Never** refuses it from then on. The card shows the site, the element
  and the text to be typed.
- Typing into a password, payment card or one-time code field (by its type, `autocomplete` or name) is
  **dangerous**: it always asks, isn't remembered and doesn't show the text. Snapshots never show what's in those
  fields, not even its length. A key press is rated by the element that really has the focus: through open shadow
  roots (an input in a web component focuses its host) and into same-origin frames. Each frame's isolated world is
  dropped when that frame navigates (a sign-in frame moving to its password step) and made again if it went stale,
  and when the focus can't be told the press is refused rather than rated as if no field had it. (A closed shadow
  root can't be looked into; its host is what's rated.)
- The labels are a heuristic for honest sites, which label their buttons; what's typed and what's submitted is what's
  guarded either way. Main looks up the element behind a ref when the call is planned, and refuses the call if the
  page has moved to another site since. An approval doesn't carry over if the ref now names something else.
- What a page says is untrusted. Tool results carry it inside an `<untrusted-page-content>` wrapper the page can't
  close, the tools' descriptions and the agent's instructions say to treat it as data, and page text never decides
  what's allowed.
- Only `http` and `https` pages open (and `about:blank`): no `file://`, `javascript:`, `data:` or `blob:` addresses,
  none of the app's own protocols or the browser's internal pages, no other apps' links, and no addresses with a user
  name or password in them. Redirects and page navigations follow the same rule.
- Every page permission prompt (camera, microphone, location, notifications, screen sharing, USB, serial, HID
  devices, opening other apps) is refused. On the agent's turn a page's `alert` is accepted and reported and a
  `confirm` dismissed and reported, for the user to accept if it should be; on the user's turn the toolbar asks
  them. Electron's own message box never shows for these pages: it isn't tied to the agent's window and stayed on
  screen when the dialog was answered another way. The window has no menu, so no developer tools.
- When a call that ran on an approval hands the browser to the user (`browser_wait_for_user`), the call comes back
  with their answer on the same approval, so a second card doesn't ask again. The daemon allows that once, for the
  same call while the page is on the same site; otherwise the policy decides afresh.
- Downloads land in the agent's workspace or are refused (over 1 GB, or not from an agent's tab).
- The agent browser never reads or imports anything from your own Chrome or Edge profile. Its own profile is a
  credential store too: reading `Cookies` or `Login Data` there is as dangerous as anywhere.

**The vault**
- Values never reach the model, the box, the transcript or the renderer's lists. The model sees item ids, sites and
  labels with a masked username ("j…@gmail.com"); a fill's result says how many fields were filled where.
- Each value is sealed with Electron `safeStorage` (DPAPI on Windows) on its own, in `<userData>/vault.json`. A
  login's site, the masked username and the names of the fields that are set stay readable: they're what the app
  lists. Without secure storage (or with Linux's `basic_text` fallback, which only obfuscates) nothing new is saved.
  The renderer can read an item back to edit it, except its password, which only ever goes from main into a page.
- Only a missing `vault.json` is an empty vault. One that can't be read (locked, not JSON, saved by another version
  of the app) is never written over: the vault lists nothing, saves, imports and fills nothing, `vault_list` says it
  can't be read, and Settings → Vault shows why. It's read again on the next use, so a file that was only locked
  comes back by itself.
- **Where a value goes is decided from the page, never from the model.** Main reads the page's origin over the
  DevTools protocol (`Page.getFrameTree`: the frame's URL and security origin, which must agree with Electron's
  address). A login fills only on its own site: the same host (with or without `www.`), the same port, and never
  from `https` down to `http`; not other subdomains. On another site it's refused before anyone is asked, and the
  refusal is logged. Contact info fills on any site, still asking each time.
- Each field is checked when the fill is planned and again just before its value goes in: it must be a text-like
  `input` (not a date or color picker, which draws its value in parts), a `textarea` or a `select`, in the page's own
  document on that origin (not inside any frame, even one from the page's origin that the agent browser reads); a
  password goes only into a
  password field (`type=password` or a `*-password` autocomplete) and nothing else into one, and nothing goes into
  a payment card or one-time code field. A dropdown takes only an option that matches exactly.
- **Every fill asks, on this PC.** `request_credential` is rated dangerous under its own `vault` permission, so it
  asks even with Always allow, can't be remembered, and only Blocked changes that (it turns fills off). The card is
  the daemon's, registered on this PC, for that agent's fill of that item on the site main read, in that tab and
  document, into the fields as the card shows them (`vault:<agent>/<item>@<origin>#<binding>`, where the binding
  hashes the tab, its document count, and each field's ref, element and how it reads), with Allow once and Deny only.
  Main then checks that approval itself before a value moves: an Allow once you gave in the app on this PC, for a
  card that named exactly that subject, taken by the daemon for this call, and not spent on a fill before. So a
  same-site navigation or a new snapshot before you click Allow (refs start over, and e3 is a search box now), a
  switch to another tab, or a field that reads differently refuses the fill. The fill itself runs only in that tab
  while it's the current one, on that document, and only where each ref still names the element it named on the
  card.
- **What a fill reports is what the page holds.** An interruption stops the fill before the next field and before
  Enter, and the answer waits for the field it was on. The audit log and the reply name the fields that took the
  value (a dropdown with no option that's the value is left as it was, and said so), and a field whose value was
  sent but whose fill didn't finish is logged as one that may hold it.
- **Filled values stay hidden from the agent**, for as long as its window is open:
  - Snapshots show filled fields as "filled from your vault", never their contents, whatever their role: a filled
    list box (`<select size>` or `multiple`) shows without its options (which would say which is selected), and an
    input the page gave another role (button, option, generic) shows without its name or text. A field is marked
    before its value goes in, and stays marked if the call fails, so a value that landed while the protocol timed
    out is masked.
  - Every reply, every error and what an approval card shows (an element's name, a field's label on the vault's
    card) has the values blanked wherever the page repeats them: as they are, as `encodeURIComponent` and
    `encodeURI` write them, and as a form submitted by GET writes them (`! ' ( ) ~` encoded, spaces as `+`). So
    "Signed in as [hidden: a value from your vault]", and a URL's `?q=Hunter2%21` too.
  - Screenshots paint over the filled fields and anything else on screen holding a value: a field Back restored, the
    new field a show-password toggle swapped in, a pasted copy, the next page's "Signed in as …". Main reads what's on
    screen (each field's value and each text node, through open shadow roots and same-origin frames, with its box)
    and matches the values itself, so no value is sent into the page to look for it. It fails closed: no screenshot
    if a filled field still on the page can't be located, or the page can't be checked (more text than it reads).
  - Copying and cutting aren't pressed in a window that holds values, whatever has the focus (a shadow root, a
    frame): Control or Meta with C, X or Insert, and Shift+Delete (Windows' cut). Pasting is refused while the
    clipboard holds a value. A copy the page makes itself (a site's own Copy button) is caught at the other end:
    `read_clipboard` gets the clipboard with every value the agent browser holds blanked (all of it when it's one
    value), including a closed window's values while the clipboard still has them.
  - Typing over a filled field makes it the agent's own. Values under 4 characters aren't blanked inside longer text
    (they would blank ordinary words), only where they're all a field, text or the clipboard holds.
- **Audit**: every fill, refused fill and change to the vault goes into `<userData>/vault-audit.jsonl`: which item,
  which site, which fields, which agent and when, never a value. Each line carries the SHA-256 of itself and the
  hash of the line before, so an edited, removed or reordered line breaks the chain. The last line's seq and hash
  are sealed with `safeStorage` in `vault-audit.jsonl.head` after each line, so a log cut short, emptied, deleted,
  rewritten from the start with fresh hashes, or given extra lines doesn't check out either; Settings → Vault says
  which. A line the app was writing when it stopped (cut short, without its newline) is dropped when the log is
  opened, and the drop is logged. A log from before the head was kept is taken as it is once. Limits: anything
  running as you can use `safeStorage`'s key too, so this catches changes made by hand or by tools, not by a program
  that impersonates the app; deleting the log and its head together looks like a fresh log; and without secure
  storage there's no head, so lines cut off the end wouldn't show (Settings says so).
- **Remote box**: the box only relays ids and refs; values stay on this PC and never cross to the box, even sealed.
  With the PC off the vault's tools aren't offered and nothing fills.
- `local-exec/sensitive.ts` is unchanged: agents still can't read browser or password-manager stores, and the CSV
  import reads only the file you pick.

**Where things run and what leaves the machine**
- The daemon only dials out: to the box host on `127.0.0.1` with a per-launch bearer token, or to your remote box over HTTPS with its token.
- Each agent works in its own folder under `<userData>/box/workspaces/<agentId>`, or `/home/user/agents/<agentId>` on the cloud computer. The daemon picks the folder from the agent id itself, so a remote box can't widen it.
- An approval relayed by the box counts only if you gave it in the app on this PC, to the card the daemon issued for exactly that call; the card shows the daemon's own description. The one exception: with the box this app started on this PC, a paired phone with both approval switches on can allow once a command (not high risk or unrated) or a write in the agent's folder, and the app checks that its own box process asked, for that card, with the daemon's own text. A remote box can ask, but can't approve or reword, from the app or a phone.
- Everything stays on this computer except requests to the model providers you connect, the MCP servers you add (and
  their sign-in servers) and, for cloud agents, the E2B sandbox. With a remote box, the box's data, the keys you
  connect and MCP sign-ins live on your server instead. The installed app also asks GitHub for this repository's
  latest release, a plain request with no account or app data.
- Updates come only from this repository's GitHub Releases, over HTTPS, and electron-updater checks each download's
  SHA-512 against the release's `latest.yml`. The installer isn't signed, so there's no publisher signature to check:
  whoever can publish releases here can ship code to every installed copy. Keep tokens with release rights private.
  Once the installer is code-signed, electron-builder records the publisher and updates must carry the same signature.
- An agent's visualization runs in a frame sandboxed to scripts only (an opaque origin), under a strict CSP:
  `default-src 'none'`, inline script and style, `data:` and `blob:` images, no connections and no frames. Main
  serves it on `wisp-visualization://` with that CSP and Trusted Types, and keeps the page's frames on that scheme.
- The main window's preload runs in every frame (`nodeIntegrationInSubFrames`; the window stays sandboxed and
  isolated, so no frame gets Node). Only the app's own page gets `window.desktop`; in every other frame the preload
  exposes and sends nothing and only takes WebRTC out, and main answers IPC from the app's own page only.
- A document renders through the chat's Markdown, which shows no raw HTML, so a page can't run script. It stays in the
  box and leaves only as a file you save or text you copy.
- A canvas does run script, in a frame sandboxed to scripts and pointer lock (an opaque origin, so no storage or
  cookies) under a CSP with no connections, frames, forms or base URL, and a permissions policy denying sensors,
  devices, payment and the clipboard; WebRTC is taken out of it and of the frames it makes, as above. It may lock the
  pointer only after a click or key press in it, until Esc. The window keeps it on `wisp-canvas://` (it can't navigate
  itself), and the links it asks for open only as above.
- The box reads a canvas's title and card text in one pass over its HTML, and only within the 256 KB a canvas may
  hold, so HTML full of comments or tags that never close can't stall the box.
- A bot template is someone else's text: its instructions, skills and memories become what the new agent reads, and
  its routines would run on their own. So the Add Bot preview shows all of it, with hidden characters taken out (and
  taken out again by the box), nothing is created before you confirm, and routines and skill schedules arrive
  switched off. A template names apps but never connects one. The box's `/t/<shareId>` serves only a version you
  published for anyone with the link; the gateway's other addresses still need its token.
- A background command is approved like any command before it starts. Waiting for one, stopping one and reading its
  log touch only commands that agent started, so they don't ask; the panel's Stop goes to the daemon the same way.
- A plugin's stdio MCP server is a program from someone's repository, and with a remote box it runs on your server.
  So nothing from a marketplace runs before you review it: install and update take the review's `approvalKey`, a hash
  of the commit and of every server's command, arguments, environment, address and headers as written, and the box
  refuses a key that doesn't match what it would run (a refresh that read other files makes the review stale). An
  update whose servers changed asks again. A refresh never updates an installed plugin. Its stdio servers get only
  the basics of the box's environment, so a remote box's provider keys and gateway token stay out of them (Claude
  Code agents, which start servers themselves, get those variables blanked). Its skills reach agents without
  hidden characters, and the review shows their full text. Archives are unpacked with
  links, absolute paths, `..`, names Windows can't store and oversized files left out, within size and file-count
  limits, and a server's `headersHelper` (a command) is refused. A plugin's secret values stay on the box, in
  `plugins.json` like app tokens in `mcp.json`, and never come back in a reply.
- Claude Code runs reach the box through per-run bridge tokens; its permission prompts become the same approval cards
  (Always / Never decisions are remembered per agent, per tool or command name).
- Only the app's own pages (files under `dist/renderer`) get web permissions: the main window may use the
  microphone, never the camera, and app pages may write to the clipboard and show notifications. Everything else is
  refused, and the cloud computer's window and the agent browser get nothing. Recordings go to the box, and from there only to the
  provider that transcribes them.

## License

Wisp is released under the [MIT License](LICENSE).

## Not affiliated

Wisp is an independent open-source project. It isn't affiliated with, endorsed by or sponsored by xAI, OpenAI,
Anthropic, E2B or any other company whose services it connects to. Grok, ChatGPT, Claude, Claude Code and the other
product names here are trademarks of their owners, used only to say which services Wisp works with.
