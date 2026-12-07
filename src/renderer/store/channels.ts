// The phone channel's state (Settings → Reach, and whether the automation editor offers the phone):
// read from the box when the app connects to it (and again on every reconnect, since events may have
// been missed meanwhile), and replaced by each "channels" event. Kept in memory only: it holds the
// QR string and the pairing code while they live, so it is never persisted, logged or put in a title.
import type { ChannelsState } from "../../shared/channels";
import { gateway } from "../bridge";
import { Store } from "./store";

export const channels = new Store<ChannelsState | null>(null);

/** Bumped by each event, so a read the event overtook on its way is dropped. */
let version = 0;

export async function refreshChannels(): Promise<void> {
  const asked = version;
  try {
    const state = await gateway.channelsState({});
    if (asked === version) channels.set(state);
  } catch {
    // the box is out of reach or restarting; the next connect or event brings the state
  }
}

let started = false;
export function startChannels(): void {
  if (started) return;
  started = true;
  gateway.subscribe({
    channels: (state) => {
      version++;
      channels.set(state);
    },
    "gateway-link": ({ state }) => {
      if (state === "connected") void refreshChannels();
    },
  });
  void refreshChannels();
}

/** Whether a phone is paired, so an automation's result can be sent to it. */
export const hasPairedPhone = (state: ChannelsState | null): boolean => (state?.owners.length ?? 0) > 0;
