import type { ChannelsState } from "./channels.types.ts";
import type { ChannelsStatusSnapshot } from "../types.ts";

export type { ChannelsState };

type AdapterConnectionEntry = {
  connectionId: string;
  adapter: string;
  name: string;
  status: "connected" | "disconnected" | "error" | "expired";
  account: string | null;
  lastSync: number | null;
  error: string | null;
};

export async function loadChannels(state: ChannelsState, probe: boolean) {
  if (!state.client || !state.connected || state.channelsLoading) {
    return;
  }
  state.channelsLoading = true;
  state.channelsError = null;
  try {
    const { connections } = await state.client.request<{ connections: AdapterConnectionEntry[] }>(
      "adapters.connections.list",
      {},
    );
    if (!Array.isArray(connections)) {
      throw new Error("Invalid adapters.connections.list response");
    }

    const grouped = new Map<string, AdapterConnectionEntry[]>();
    for (const entry of connections) {
      const group = grouped.get(entry.adapter);
      if (group) {
        group.push(entry);
      } else {
        grouped.set(entry.adapter, [entry]);
      }
    }

    const snapshot: ChannelsStatusSnapshot = {
      ts: Date.now(),
      channelOrder: [...grouped.keys()],
      channelLabels: Object.create(null),
      channelMeta: [],
      channels: Object.create(null),
      channelAccounts: Object.create(null),
      channelDefaultAccountId: Object.create(null),
    };
    for (const [adapter, entries] of grouped) {
      const label = entries[0].name;
      snapshot.channelLabels[adapter] = label;
      snapshot.channelMeta?.push({ id: adapter, label, detailLabel: label });
      // Nex also lists available adapters with an empty connectionId and no account.
      const accounts = entries
        .filter((entry) => entry.connectionId)
        .map((entry) => ({
          accountId: entry.connectionId,
          name: entry.account,
          configured: true,
          running: entry.status === "connected",
          connected: entry.status === "connected",
          lastError: entry.error,
          lastInboundAt: entry.lastSync ?? undefined,
        }));
      snapshot.channelAccounts[adapter] = accounts;
      const connected = accounts.find((account) => account.connected);
      const preferred = connected ?? accounts[0];
      if (preferred) {
        snapshot.channelDefaultAccountId[adapter] = preferred.accountId;
      }
      snapshot.channels[adapter] = {
        configured: accounts.length > 0,
        running: Boolean(connected),
        connected: Boolean(connected),
        lastError: accounts.find((account) => account.lastError)?.lastError ?? null,
      };
    }
    state.channelsSnapshot = snapshot;
    state.channelsLastSuccess = Date.now();
  } catch (err) {
    state.channelsError = String(err);
  } finally {
    state.channelsLoading = false;
  }
}

function resetWhatsAppLogin(state: ChannelsState, message: string) {
  state.whatsappLoginMessage = message;
  state.whatsappLoginQrDataUrl = null;
  state.whatsappLoginConnected = null;
}

export async function startWhatsAppLogin(state: ChannelsState, force: boolean) {
  void force;
  resetWhatsAppLogin(state, "Use Integrations to configure WhatsApp.");
}

export async function waitWhatsAppLogin(state: ChannelsState) {
  resetWhatsAppLogin(state, "Use Integrations to configure WhatsApp.");
}

export async function logoutWhatsApp(state: ChannelsState) {
  resetWhatsAppLogin(state, "Use Integrations to manage account sessions.");
}

export function configureChannel(
  state: ChannelsState,
  channel: string,
  config: Record<string, unknown>,
): Promise<boolean> {
  return changeChannel(state, "channels.configure", channel, config);
}

export function enableChannel(state: ChannelsState, channel: string): Promise<boolean> {
  return changeChannel(state, "channels.enable", channel);
}

export function disableChannel(state: ChannelsState, channel: string): Promise<boolean> {
  return changeChannel(state, "channels.disable", channel);
}

async function changeChannel(
  state: ChannelsState,
  method: "channels.configure" | "channels.enable" | "channels.disable",
  channel: string,
  config?: Record<string, unknown>,
): Promise<boolean> {
  if (!state.client || !state.connected) return false;
  try {
    await state.client.request(method, { channel, ...config });
    return true;
  } catch (err) {
    state.channelsError = err instanceof Error ? err.message : String(err);
    return false;
  }
}
