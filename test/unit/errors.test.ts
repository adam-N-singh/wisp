import assert from "node:assert/strict";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { toModelError } from "../../src/box/models/anthropic";
import { classifyModelError, parseRetryAfter } from "../../src/box/models/errors";
import { ModelError } from "../../src/box/models/types";

const TOO_LONG = "The conversation is too long for this model.";
const USED_UP = "This account has used up its allowance with the model provider.";
const RATE_LIMITED = "The model provider's rate limit was reached.";
const TOO_SLOW = "The model took too long to answer.";
const BUSY = "The model provider is busy.";
const SIGN_IN = "The model provider refused the sign-in. Check it in Settings → Models.";
const UNREACHABLE = "The model provider couldn't be reached.";

test("a context-length error asks for compaction, not a retry", () => {
  const c = classifyModelError(new ModelError(400, "This model's maximum context length is 16000 tokens", null, "custom"));
  assert.deepEqual([c.kind, c.retry, c.compact, c.fallback], ["context-too-long", false, true, false]);
});

test("context too long: the code at any status, or a 400, 413 or 422 whose body says so", () => {
  const expected = { kind: "context-too-long", retry: false, compact: true, fallback: false, message: TOO_LONG, retryAfterMs: null };
  assert.deepEqual(classifyModelError(new ModelError(400, "bad", "context_length_exceeded", "openai")), expected);
  assert.deepEqual(classifyModelError(new ModelError(413, "Request too large for this model", null, "xai")), expected);
  assert.deepEqual(classifyModelError(new ModelError(422, "prompt is too long: 210000 tokens > 200000 maximum", null, "custom")), expected);
  assert.deepEqual(classifyModelError(new ModelError(400, "input is too long for the context window", null, "Anthropic")), expected);
  // A body that only mentions the context outside a 400, 413 or 422 is not enough.
  assert.equal(classifyModelError(new ModelError(500, "context window warming up", null, "custom")).kind, "overloaded");
});

test("an in-stream context-length error with status 500 is still too long, not busy", () => {
  assert.deepEqual(classifyModelError(new ModelError(500, "Your input exceeds the context window of this model.", "context_length_exceeded", "OpenAI")), {
    kind: "context-too-long",
    retry: false,
    compact: true,
    fallback: false,
    message: TOO_LONG,
    retryAfterMs: null,
  });
});

test("a used-up plan goes to the fallback without retries", () => {
  const c = classifyModelError(new ModelError(429, "limit", "subscription_sharing_usage_limit_exceeded", "openai"));
  assert.deepEqual([c.kind, c.retry, c.fallback], ["rate-limit", false, true]);
  assert.deepEqual(classifyModelError(new ModelError(429, "You exceeded your current quota", "insufficient_quota", "openai", 3_000)), {
    kind: "rate-limit",
    retry: false,
    compact: false,
    fallback: true,
    message: USED_UP,
    retryAfterMs: 3_000,
  });
});

test("a plain 429 retries and carries retry-after", () => {
  const c = classifyModelError(new ModelError(429, "slow down", null, "xai", 7_000));
  assert.deepEqual([c.kind, c.retry, c.retryAfterMs], ["rate-limit", true, 7_000]);
  assert.deepEqual(classifyModelError(new ModelError(429, "slow down", "rate_limit_error", "Anthropic")), {
    kind: "rate-limit",
    retry: true,
    compact: false,
    fallback: true,
    message: RATE_LIMITED,
    retryAfterMs: null,
  });
});

test("a 408, a stall or no first event is a timeout", () => {
  const expected = { kind: "timeout", retry: true, compact: false, fallback: true, message: TOO_SLOW, retryAfterMs: null };
  assert.deepEqual(classifyModelError(new ModelError(408, "Request Timeout", null, "custom")), expected);
  assert.deepEqual(classifyModelError(new ModelError(500, "no tokens for 90 seconds", "stall", "xai")), expected);
  assert.deepEqual(classifyModelError(new ModelError(500, "no answer", "first-event-timeout", "xai")), expected);
});

test("a 500, 502, 503, 504 or 529 means the provider is busy", () => {
  for (const status of [500, 502, 503, 504, 529]) {
    assert.deepEqual(classifyModelError(new ModelError(status, "Overloaded", null, "Anthropic", 2_000)), {
      kind: "overloaded",
      retry: true,
      compact: false,
      fallback: true,
      message: BUSY,
      retryAfterMs: 2_000,
    });
  }
});

test("a 401 or 403 is a refused sign-in", () => {
  for (const status of [401, 403]) {
    assert.deepEqual(classifyModelError(new ModelError(status, "invalid x-api-key", "authentication_error", "Anthropic")), {
      kind: "auth",
      retry: false,
      compact: false,
      fallback: true,
      message: SIGN_IN,
      retryAfterMs: null,
    });
  }
});

test("any other 4xx is a bad request with the body, cut to 300 characters", () => {
  assert.deepEqual(classifyModelError(new ModelError(400, "tools[0].name: invalid", "invalid_request_error", "Anthropic")), {
    kind: "bad-request",
    retry: false,
    compact: false,
    fallback: false,
    message: "tools[0].name: invalid",
    retryAfterMs: null,
  });
  const long = classifyModelError(new ModelError(404, "x".repeat(500), null, "custom"));
  assert.equal(long.kind, "bad-request");
  assert.equal(long.message, "x".repeat(300));
});

test("a dropped connection is a network error", () => {
  const c = classifyModelError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }));
  assert.deepEqual([c.kind, c.retry, c.fallback], ["network", true, true]);
  const expected = { kind: "network", retry: true, compact: false, fallback: true, message: UNREACHABLE, retryAfterMs: null };
  assert.deepEqual(classifyModelError(Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" })), expected);
  assert.deepEqual(classifyModelError(new Error("socket hang up")), expected);
  assert.deepEqual(classifyModelError(Object.assign(new Error("terminated"), { cause: { code: "UND_ERR_SOCKET" } })), expected);
});

test("anything else is unknown, with the error's message", () => {
  assert.deepEqual(classifyModelError(new Error("something odd")), {
    kind: "unknown",
    retry: false,
    compact: false,
    fallback: false,
    message: "something odd",
    retryAfterMs: null,
  });
  assert.equal(classifyModelError("plain string").message, "plain string");
  assert.deepEqual(classifyModelError(new ModelError(501, "Not Implemented", null, "custom")), {
    kind: "unknown",
    retry: false,
    compact: false,
    fallback: false,
    message: "custom request failed (501): Not Implemented",
    retryAfterMs: null,
  });
});

test("an Anthropic connection failure is a network error, and its timeout a timeout", () => {
  const network = classifyModelError(toModelError(new Anthropic.APIConnectionError({ message: "Connection error." })));
  assert.deepEqual(network, { kind: "network", retry: true, compact: false, fallback: true, message: UNREACHABLE, retryAfterMs: null });
  const timeout = classifyModelError(toModelError(new Anthropic.APIConnectionTimeoutError({ message: "Request timed out." })));
  assert.deepEqual(timeout, { kind: "timeout", retry: true, compact: false, fallback: true, message: TOO_SLOW, retryAfterMs: null });
});

test("an Anthropic API error carries its retry-after header", () => {
  const error = Anthropic.APIError.generate(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "529 Overloaded", new Headers({ "retry-after": "4" }));
  const failure = toModelError(error);
  assert.ok(failure instanceof ModelError);
  assert.equal(failure.retryAfterMs, 4_000);
  assert.deepEqual(classifyModelError(failure), { kind: "overloaded", retry: true, compact: false, fallback: true, message: BUSY, retryAfterMs: 4_000 });
});

test("parseRetryAfter", () => {
  assert.equal(parseRetryAfter("7", 0), 7_000);
  assert.equal(parseRetryAfter("600", 0), 120_000);
  assert.equal(parseRetryAfter(new Date(5_000).toUTCString(), 0), 5_000);
  assert.equal(parseRetryAfter(null, 0), null);
  assert.equal(parseRetryAfter("soon", 0), null);
  assert.equal(parseRetryAfter("1.5", 0), 1_500);
  assert.equal(parseRetryAfter(new Date(1_000).toUTCString(), 10_000), 0);
});

test("parseRetryAfter takes only plain seconds or a real date", () => {
  assert.equal(parseRetryAfter("-5", 0), null, "Date.parse alone reads this as a date in 2001");
  assert.equal(parseRetryAfter("12abc", 0), null);
  assert.equal(parseRetryAfter("1e3", 0), null);
  assert.equal(parseRetryAfter("", 0), null);
  assert.equal(parseRetryAfter("2026-01-01", 0), null);
  assert.equal(parseRetryAfter(" 3 ", 0), 3_000);
  assert.equal(parseRetryAfter("Thu, 01 Jan 1970 00:00:09 GMT", 4_000), 5_000);
});

test("parseRetryAfter reads the HTTP date formats and nothing else Date.parse would take", () => {
  assert.equal(parseRetryAfter("May 5", 0), null);
  assert.equal(parseRetryAfter("x -5", 0), null);
  assert.equal(parseRetryAfter("Thu, 01 Jan 1970 00:00:09", 0), null, "IMF-fixdate ends in GMT");
  assert.equal(parseRetryAfter("1 Jan 1970 00:00:09 GMT", 0), null);
  assert.equal(parseRetryAfter("Thursday, 01-Jan-70 00:00:09 GMT", 4_000), 5_000, "the obsolete RFC 850 form");
  assert.equal(parseRetryAfter("Thu Jan  1 00:00:09 1970", 4_000), 5_000, "the obsolete asctime form, in GMT");
});

test("Anthropic's 400 for a used-up credit balance is a used-up plan: no retry, the fallback may answer", () => {
  const body = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
  assert.deepEqual(classifyModelError(new ModelError(400, body, "invalid_request_error", "Anthropic")), {
    kind: "rate-limit",
    retry: false,
    compact: false,
    fallback: true,
    message: USED_UP,
    retryAfterMs: null,
  });
});

test("a used-up ChatGPT plan keeps the link to manage its usage", () => {
  const c = classifyModelError(new ModelError(429, "limit", "subscription_sharing_usage_limit_exceeded", "ChatGPT plan"));
  assert.equal(c.message, "You've reached the usage limit for ChatGPT plan requests in this app. Manage usage: https://chatgpt.com/settings/usage");
});

test("an exception from the Anthropic adapter that isn't the SDK's error is left as it is, and not retried", () => {
  const bug = new TypeError("Cannot read properties of undefined (reading 'content')");
  const failure = toModelError(bug);
  assert.equal(failure, bug);
  assert.deepEqual(classifyModelError(failure), { kind: "unknown", retry: false, compact: false, fallback: false, message: bug.message, retryAfterMs: null });
});
