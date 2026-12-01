// Each agent's subagents (readSubagents), for the outline's tabs: read when a panel needs them and
// kept live from "subagents" events, which carry an agent's whole list. A read that an event
// overtook on its way is dropped.
import type { SubagentInfo } from "../../shared/model";
import { gateway } from "../bridge";
import { Store } from "./store";

export const subagents = new Store<Record<string, SubagentInfo[]>>({});

/** Per agent: bumped by each event, so a read can tell it came too late. */
const versions = new Map<string, number>();

export async function loadSubagents(agentId: string): Promise<void> {
  const version = versions.get(agentId) ?? 0;
  try {
    const list = await gateway.readSubagents({ id: agentId });
    if ((versions.get(agentId) ?? 0) !== version) return;
    subagents.set((state) => ({ ...state, [agentId]: list }));
  } catch {
    // offline, or a box from before subagents: the panel shows Main alone
  }
}

let started = false;
export function startSubagents(): void {
  if (started) return;
  started = true;
  gateway.subscribe({
    subagents: ({ parentAgentId, subagents: list }) => {
      versions.set(parentAgentId, (versions.get(parentAgentId) ?? 0) + 1);
      subagents.set((state) => ({ ...state, [parentAgentId]: list }));
    },
    // Events may have been missed while the box was out of reach.
    "gateway-link": ({ state }) => {
      if (state !== "connected") return;
      for (const agentId of Object.keys(subagents.get())) void loadSubagents(agentId);
    },
  });
}
