import type { ChannelsState } from "./channels.types.ts";
import type { ChannelsStatusSnapshot } from "../types.ts";

export type { ChannelsState };

type AdapterConnectionEntry = {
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
    const res = await state.client.request<{ adapters?: AdapterConnectionEntry[] }>(
      "adapter.connections.list",
      {},
    );
    const adapters = Array.isArray(res.adapters) ? res.adapters : [];
    const byAdapter = <T>(value: (entry: AdapterConnectionEntry) => T) =>
      Object.fromEntries(adapters.map((entry) => [entry.adapter, value(entry)]));
    const status = (entry: AdapterConnectionEntry) => ({
      configured: Boolean(entry.account),
      running: entry.status === "connected",
      connected: entry.status === "connected",
    });
    const snapshot: ChannelsStatusSnapshot = {
      ts: Date.now(),
      channelOrder: adapters.map((entry) => entry.adapter),
      channelLabels: byAdapter((entry) => entry.name),
      channelMeta: adapters.map((entry) => ({
        id: entry.adapter,
        label: entry.name,
        detailLabel: entry.name,
      })),
      channels: byAdapter((entry) => ({
        ...status(entry),
        lastError: entry.error ?? null,
      })),
      channelAccounts: byAdapter((entry) => [
        {
          accountId: entry.account ?? "default",
          name: entry.account,
          ...status(entry),
          lastError: entry.error,
          lastInboundAt: entry.lastSync ?? undefined,
        },
      ]),
      channelDefaultAccountId: byAdapter((entry) => entry.account ?? "default"),
    };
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
