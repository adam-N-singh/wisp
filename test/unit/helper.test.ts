import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { callHelper, helperRef } from "../../src/box/helper";
import type { BoxModelConfig } from "../../src/shared/edges";
import { type ScriptedModel, type ScriptedReply, type ScriptedRequest, startScriptedModel, until } from "./scripted-model";

const resolveDeps = { chatGptToken: async () => "unused" };
const request = (extra: { maxOutputChars?: number } = {}) => ({ system: "S", user: "U", signal: new AbortController().signal, ...extra });

/** A scripted model closed when the test ends, however it ends: a failed assertion fails the test instead of leaving the run hanging. */
async function scriptedFor(t: TestContext, script: (request: ScriptedRequest) => ScriptedReply): Promise<ScriptedModel> {
  const scripted = await startScriptedModel(script);
  t.after(() => scripted.close());
  return scripted;
}

/** A raw HTTP endpoint, closed when the test ends; its base URL. */
async function serverFor(t: TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const customAt = (baseUrl: string): BoxModelConfig => ({ defaultModel: { provider: "custom", model: "scripted-1" }, reasoningEffort: "default", temperature: null, xai: null, openai: null, anthropic: null, custom: { baseUrl, apiKey: "" }, claudeCode: null });

test("callHelper uses the helper model when one is set", async (t) => {
  const scripted = await scriptedFor(t, () => ({ text: "summary", usage: { input: 10, output: 3 } }));
  const models = { ...scripted.models, defaultModel: { provider: "mock" as const, model: "mock-1" }, helperModel: { provider: "custom" as const, model: "scripted-1" } };
  const result = await callHelper({ models: () => models, resolveDeps }, { provider: "mock", model: "mock-1" }, request());
  assert.equal(result.text, "summary");
  assert.deepEqual(result.model, { provider: "custom", model: "scripted-1" });
  assert.deepEqual([result.inputTokens, result.outputTokens], [10, 3]);
  assert.equal(scripted.requests.length, 1);
  assert.equal(scripted.requests[0].system, "S");
  assert.equal(scripted.requests[0].lastUser, "U");
  assert.equal(scripted.requests[0].body.tools, undefined);
});

test("callHelper turns the provider's own search off", async (t) => {
  // xAI with web search on goes to its Responses API with web and X search; without it, to Chat Completions with no tools.
  // The scripted model can't parse a Responses request, so this endpoint records any request and answers as Chat Completions.
  const seen: Array<{ path: string; body: any }> = [];
  const baseUrl = await serverFor(t, (incoming, response) => {
    let raw = "";
    incoming.on("data", (chunk) => (raw += chunk));
    incoming.on("end", () => {
      seen.push({ path: incoming.url ?? "", body: JSON.parse(raw) });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "summary" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  const models: BoxModelConfig = {
    defaultModel: { provider: "mock", model: "mock-1" },
    reasoningEffort: "default",
    temperature: null,
    xai: { baseUrl, apiKey: "k" },
    openai: null,
    anthropic: null,
    custom: null,
    claudeCode: null,
    webSearch: true,
    xSearch: true,
    helperModel: { provider: "xai", model: "grok-small" },
  };
  const result = await callHelper({ models: () => models, resolveDeps }, { provider: "mock", model: "mock-1" }, { ...request(), signal: AbortSignal.timeout(5_000) });
  assert.equal(result.text, "summary");
  assert.equal(seen.length, 1);
  assert.match(seen[0].path, /\/chat\/completions$/);
  assert.equal(seen[0].body.tools, undefined);
  assert.equal(models.webSearch, true, "the caller's config is left as it was");
});

test("callHelper falls back to the bot's model", async (t) => {
  const scripted = await scriptedFor(t, () => ({ text: "from the bot's model" }));
  const result = await callHelper({ models: () => ({ ...scripted.models, helperModel: null }), resolveDeps }, { provider: "custom", model: "scripted-1" }, request());
  assert.equal(result.text, "from the bot's model");
  assert.deepEqual(result.model, { provider: "custom", model: "scripted-1" });
  assert.equal(scripted.requests.length, 1);
});

test("callHelper falls back to the bot's model when the helper model is Claude Code", async (t) => {
  const scripted = await scriptedFor(t, () => ({ text: "fallback" }));
  const models = { ...scripted.models, claudeCode: { executable: "claude" }, helperModel: { provider: "claude-code" as const, model: "haiku" } };
  const result = await callHelper({ models: () => models, resolveDeps }, { provider: "custom", model: "scripted-1" }, request());
  assert.equal(result.text, "fallback");
  assert.equal(scripted.requests.length, 1);
});

test("callHelper falls back when the helper model's provider isn't connected", async (t) => {
  const scripted = await scriptedFor(t, () => ({ text: "fallback" }));
  const models = { ...scripted.models, helperModel: { provider: "anthropic" as const, model: "claude-haiku" } };
  const result = await callHelper({ models: () => models, resolveDeps }, { provider: "custom", model: "scripted-1" }, request());
  assert.equal(result.text, "fallback");
});

test("callHelper refuses when only Claude Code is available", async (t) => {
  const scripted = await scriptedFor(t, () => ({ text: "never" }));
  const models = { ...scripted.models, custom: null, claudeCode: { executable: "claude" }, helperModel: null };
  await assert.rejects(callHelper({ models: () => models, resolveDeps }, { provider: "claude-code", model: "default" }, request()), /No model is available/);
  await assert.rejects(callHelper({ models: () => null, resolveDeps }, { provider: "custom", model: "scripted-1" }, request()), /No model is available/);
  assert.equal(scripted.requests.length, 0);
});

test("callHelper cuts the text to maxOutputChars", async (t) => {
  const scripted = await scriptedFor(t, () => ({ text: "abcdefghij" }));
  const result = await callHelper({ models: () => scripted.models, resolveDeps }, { provider: "custom", model: "scripted-1" }, request({ maxOutputChars: 4 }));
  assert.equal(result.text, "abcd");
});

test("helperRef names the model callHelper uses", () => {
  const config: BoxModelConfig = { defaultModel: { provider: "custom", model: "scripted-1" }, reasoningEffort: "default", temperature: null, xai: null, openai: null, anthropic: null, custom: { baseUrl: "http://127.0.0.1:1", apiKey: "" }, claudeCode: { executable: "claude" } };
  const bot = { provider: "custom" as const, model: "scripted-1" };
  assert.deepEqual(helperRef({ ...config, helperModel: { provider: "custom", model: "helper-1" } }, bot), { provider: "custom", model: "helper-1" });
  assert.deepEqual(helperRef({ ...config, helperModel: { provider: "anthropic", model: "claude-haiku" } }, bot), bot, "not connected: the bot's model");
  assert.deepEqual(helperRef({ ...config, helperModel: { provider: "claude-code", model: "haiku" } }, bot), bot, "Claude Code: the bot's model");
  assert.equal(helperRef({ ...config, custom: null }, { provider: "claude-code", model: "default" }), null);
  assert.equal(helperRef(null, bot), null);
});

test("callHelper says when the answer was cut for length, and asks for no more than it keeps", async (t) => {
  let finish: string | undefined;
  const scripted = await scriptedFor(t, () => ({ text: "abcdefghij", finish }));
  const deps = { models: () => scripted.models, resolveDeps };
  const bot = { provider: "custom" as const, model: "scripted-1" };

  const whole = await callHelper(deps, bot, request());
  assert.equal(whole.truncated, false);
  assert.equal(scripted.requests[0].body.max_tokens, undefined, "no limit asked for, none sent");

  finish = "length";
  const cut = await callHelper(deps, bot, request());
  assert.equal(cut.text, "abcdefghij");
  assert.equal(cut.truncated, true, "the provider stopped it at its output limit");

  finish = undefined;
  const capped = await callHelper(deps, bot, request({ maxOutputChars: 4 }));
  assert.equal(capped.text, "abcd");
  assert.equal(capped.truncated, true, "the character cap removed some of it");
  assert.equal(scripted.requests[2].body.max_tokens, 1, "the cap is sent as tokens, at four characters each");

  const fits = await callHelper(deps, bot, request({ maxOutputChars: 400 }));
  assert.equal(fits.truncated, false);
  assert.equal(scripted.requests[3].body.max_tokens, 100);
});

test("callHelper asks the provider for its own output limit when one is given apart from the character cap", async (t) => {
  const scripted = await scriptedFor(t, () => ({ text: "abcdefghij" }));
  const bot = { provider: "custom" as const, model: "scripted-1" };
  const result = await callHelper({ models: () => scripted.models, resolveDeps }, bot, { ...request({ maxOutputChars: 400 }), maxOutputTokens: 200 });
  assert.equal(result.truncated, false);
  assert.equal(scripted.requests[0].body.max_tokens, 200, "room for reasoning tokens above the text's cap");
});

test("callHelper retries a failure a retry may fix, and reports each attempt's usage", async (t) => {
  let calls = 0;
  const scripted = await scriptedFor(t, () => (++calls === 1 ? { error: { status: 503, message: "busy" } } : { text: "summary", usage: { input: 10, output: 3 } }));
  const usage: Array<[unknown, unknown]> = [];
  const result = await callHelper({ models: () => scripted.models, resolveDeps, retryDelaysMs: [0] }, { provider: "custom", model: "scripted-1" }, { ...request(), onUsage: (used, ref) => usage.push([used, ref]) });
  assert.equal(result.text, "summary");
  assert.equal(scripted.requests.length, 2);
  assert.deepEqual(usage, [[{ input: 10, output: 3, cached: 0 }, { provider: "custom", model: "scripted-1" }]], "the failed attempt reported no usage");
});

test("callHelper stops retrying when its retries run out, and never retries what a retry can't fix", async (t) => {
  const busy = await scriptedFor(t, () => ({ error: { status: 503, message: "busy" } }));
  await assert.rejects(callHelper({ models: () => busy.models, resolveDeps, retryDelaysMs: [0, 0] }, { provider: "custom", model: "scripted-1" }, request()), /503/);
  assert.equal(busy.requests.length, 3, "the first try and two retries");

  const bad = await scriptedFor(t, () => ({ error: { status: 400, message: "bad field" } }));
  await assert.rejects(callHelper({ models: () => bad.models, resolveDeps, retryDelaysMs: [0, 0] }, { provider: "custom", model: "scripted-1" }, request()), /bad field/);
  assert.equal(bad.requests.length, 1);

  const none = await scriptedFor(t, () => ({ error: { status: 503, message: "busy" } }));
  await assert.rejects(callHelper({ models: () => none.models, resolveDeps, retryDelaysMs: [] }, { provider: "custom", model: "scripted-1" }, request()), /503/);
  assert.equal(none.requests.length, 1, "no waits, no retry");
});

test("callHelper never waits longer than its planned delay: a longer Retry-After ends the call", async (t) => {
  const later = await scriptedFor(t, () => ({ error: { status: 429, message: "slow down", retryAfterSeconds: 30 } }));
  const started = Date.now();
  await assert.rejects(callHelper({ models: () => later.models, resolveDeps, retryDelaysMs: [2_000] }, { provider: "custom", model: "scripted-1" }, request()), /slow down/);
  assert.ok(Date.now() - started < 1_500, "it did not wait the 30 seconds asked for, nor its own 2");
  assert.equal(later.requests.length, 1);

  // A Retry-After within the planned delay is waited for.
  let calls = 0;
  const soon = await scriptedFor(t, () => (++calls === 1 ? { error: { status: 429, message: "slow down", retryAfterSeconds: 0 } } : { text: "summary" }));
  assert.equal((await callHelper({ models: () => soon.models, resolveDeps, retryDelaysMs: [2_000] }, { provider: "custom", model: "scripted-1" }, request())).text, "summary");
  assert.equal(soon.requests.length, 2);
});

test("callHelper ends a helper that sends nothing, under the watchdog, without retrying the timeout", async (t) => {
  const scripted = await scriptedFor(t, () => ({ hang: true }));
  const started = Date.now();
  await assert.rejects(
    callHelper({ models: () => scripted.models, resolveDeps, retryDelaysMs: [0], watchdog: { firstEventMs: 50, idleMs: 50 } }, { provider: "custom", model: "scripted-1" }, request()),
    (error: any) => error.status === 408 && error.code === "first-event-timeout",
  );
  assert.ok(Date.now() - started < 2_000);
  assert.equal(scripted.requests.length, 1, "a retry was left, but a timeout is not retried");

  // A provider's own 408 is a timeout too.
  const slow = await scriptedFor(t, () => ({ error: { status: 408, message: "request timeout" } }));
  await assert.rejects(callHelper({ models: () => slow.models, resolveDeps, retryDelaysMs: [0] }, { provider: "custom", model: "scripted-1" }, request()), /408/);
  assert.equal(slow.requests.length, 1);

  // Other failures a retry may fix still are retried.
  let calls = 0;
  const flaky = await scriptedFor(t, () => (++calls === 1 ? { error: { status: 500, message: "oops" } } : { text: "summary" }));
  assert.equal((await callHelper({ models: () => flaky.models, resolveDeps, retryDelaysMs: [0] }, { provider: "custom", model: "scripted-1" }, request())).text, "summary");
  assert.equal(flaky.requests.length, 2);
});

test("callHelper keeps its answer when onUsage throws", async (t) => {
  const scripted = await scriptedFor(t, () => ({ text: "summary", usage: { input: 10, output: 3 } }));
  let called = 0;
  const onUsage = () => {
    called++;
    throw new Error("usage log is broken");
  };
  const result = await callHelper({ models: () => scripted.models, resolveDeps }, { provider: "custom", model: "scripted-1" }, { ...request(), onUsage });
  assert.equal(result.text, "summary");
  assert.equal(called, 1);
});

test("callHelper stops at once when its signal aborts, also while it waits to retry", async (t) => {
  const scripted = await scriptedFor(t, () => ({ error: { status: 503, message: "busy" } }));
  const abort = new AbortController();
  const started = Date.now();
  const call = callHelper({ models: () => scripted.models, resolveDeps, retryDelaysMs: [60_000] }, { provider: "custom", model: "scripted-1" }, { ...request(), signal: abort.signal });
  await until(() => scripted.requests.length === 1);
  abort.abort();
  await assert.rejects(call);
  assert.ok(Date.now() - started < 2_000);
  assert.equal(scripted.requests.length, 1);

  // Stopped while the answer streams: what came so far is not returned as an answer.
  let seen = 0;
  const baseUrl = await serverFor(t, (_request, response) => {
    seen++;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`);
  });
  const stop = new AbortController();
  const pending = callHelper({ models: () => customAt(baseUrl), resolveDeps }, { provider: "custom", model: "scripted-1" }, { ...request(), signal: stop.signal });
  await until(() => seen === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  stop.abort();
  await assert.rejects(pending);
});

test("callHelper throws when the model refuses", async (t) => {
  // The scripted model only finishes with stop or tool_calls; this endpoint finishes with a refusal.
  const baseUrl = await serverFor(t, (_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "I can't" }, finish_reason: "refusal" }] })}\n\ndata: [DONE]\n\n`);
  });
  await assert.rejects(callHelper({ models: () => customAt(baseUrl), resolveDeps }, { provider: "custom", model: "scripted-1" }, request()), /refused/);
});
