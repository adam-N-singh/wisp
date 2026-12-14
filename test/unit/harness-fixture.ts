// A real Harness over a store in a new folder, for the tests that drive one: the harness's own
// tests and the channel router's. Every folder and store made here is removed after the tests.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import type { ClaudeCodeEngine } from "../../src/box/claude-code";
import { Harness, type HarnessDeps } from "../../src/box/harness";
import { McpManager } from "../../src/box/mcp";
import { BoxStore } from "../../src/box/store";
import type { BoxModelConfig } from "../../src/shared/edges";
import type { LocalMachine, LocalToolDescriptor } from "../../src/shared/gateway-protocol";
import type { AgentSummary } from "../../src/shared/model";

const dirs: string[] = [];
const stores: BoxStore[] = [];
after(() => {
  stores.forEach((store) => store.close());
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

/** A new folder, removed after the tests. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export function agent(id: string): AgentSummary {
  const now = Date.now();
  return {
    id, name: "Tester", description: "", path: "", origin: "user", isGroup: false, memberIds: [], isActive: false, createdAt: now, updatedAt: now,
    isRunning: false, isComposingMessage: false, awaitingUserResponse: null, hasUnread: false, lastMessageId: null, lastEntry: null,
    notificationsEnabled: true, notifyOnUpdatesEnabled: true, avatarDataUrl: null, instructions: "", model: null, isPinned: false,
  };
}

export const MOCK_MODELS: BoxModelConfig = {
  defaultModel: { provider: "mock", model: "mock-1" },
  reasoningEffort: "default",
  temperature: null,
  xai: null,
  openai: null,
  anthropic: null,
  custom: null,
  claudeCode: null,
};

/** A harness with agent a1 in a new folder, or (with `dir`) over a folder an earlier box left, as a box restart does. */
export function setup(
  models: BoxModelConfig = MOCK_MODELS,
  claudeCode: ClaudeCodeEngine | null = null,
  localMachine: LocalMachine | null = null,
  options: { localTools?: LocalToolDescriptor[]; dir?: string; contextCharBudget?: number } = {},
  extra: Partial<HarnessDeps> = {},
) {
  const dir = options.dir ?? tempDir("wisp-test-");
  const store = new BoxStore(dir);
  stores.push(store);
  if (options.dir == null) store.putAgent(agent("a1"));
  const events: Array<{ channel: string; payload: any }> = [];
  const harness = new Harness({
    store,
    models: () => models,
    resolveDeps: { chatGptToken: async () => "unused" },
    workspaceRoot: () => join(dir, "workspaces"),
    localTools: () => options.localTools ?? [],
    localMachine: () => localMachine,
    callLocalTool: async () => ({ kind: "error", message: "no local tools" }),
    mcp: new McpManager(() => undefined, () => undefined),
    claudeCode,
    cloud: null,
    cloudConfig: () => null,
    ...(options.contextCharBudget != null ? { contextCharBudget: options.contextCharBudget } : {}),
    emit: (channel, payload) => events.push({ channel, payload }),
    log: () => undefined,
    ...extra,
  });
  return { dir, store, harness, events };
}
