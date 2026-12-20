import { describe, expect, it, vi } from "vitest";
import { RuntimeBrowserClient } from "../runtime.ts";
import { loadChannels, type ChannelsState } from "./channels.ts";

function makeState() {
  const client = new RuntimeBrowserClient({ url: "ws://console.invalid" });
  const request = vi.spyOn(client, "request");
  const state: ChannelsState = {
    client,
    connected: true,
    channelsLoading: false,
    channelsSnapshot: null,
    channelsError: null,
    channelsLastSuccess: null,
    whatsappLoginMessage: null,
    whatsappLoginQrDataUrl: null,
    whatsappLoginConnected: null,
    whatsappBusy: false,
  };
  return { state, request };
}

const connection = {
  adapter: "mail",
  name: "Mail",
  connectionId: "mail-work",
  account: "shared",
  status: "connected",
  lastSync: 123,
  error: null,
};

describe("loadChannels", () => {
  it("accepts an empty aggregate inventory", async () => {
    const { state, request } = makeState();
    request.mockResolvedValue({ connections: [] });
    await loadChannels(state, false);

    expect(request).toHaveBeenCalledExactlyOnceWith("adapters.connections.list", {});
    expect(state.channelsSnapshot).toMatchObject({
      channelOrder: [],
      channelMeta: [],
      channelAccounts: {},
      channelDefaultAccountId: {},
    });
    expect(state.channelsLastSuccess).toBeTypeOf("number");
    expect(state.channelsError).toBeNull();
    expect(state.channelsLoading).toBe(false);
  });

  it("keeps distinct connection IDs even with matching account names and mixed health", async () => {
    const { state, request } = makeState();
    request.mockResolvedValue({
      connections: [
        { ...connection, connectionId: "mail-old", status: "expired", error: "renew" },
        {
          ...connection,
          adapter: "chat",
          name: "Chat",
          connectionId: "",
          account: null,
          status: "disconnected",
          lastSync: null,
        },
        connection,
        { ...connection, connectionId: "mail-other", status: "disconnected", account: null },
      ],
    });
    await loadChannels(state, true);

    const snapshot = state.channelsSnapshot!;
    expect(snapshot.channelOrder).toEqual(["mail", "chat"]);
    expect(snapshot.channelMeta?.map((entry) => entry.label)).toEqual(["Mail", "Chat"]);
    expect(snapshot.channelAccounts.mail).toMatchObject([
      { accountId: "mail-old", name: "shared", connected: false, lastError: "renew" },
      { accountId: "mail-work", name: "shared", connected: true, lastInboundAt: 123 },
      { accountId: "mail-other", name: null, configured: true, connected: false },
    ]);
    expect(snapshot.channelAccounts.chat).toEqual([]);
    expect(snapshot.channelDefaultAccountId).toEqual({ mail: "mail-work" });
    expect(snapshot.channels).toMatchObject({
      mail: { configured: true, connected: true, running: true, lastError: "renew" },
      chat: { configured: false, connected: false, running: false },
    });
  });

  it("retains the last good snapshot on RPC failure or a missing connections array", async () => {
    const { state, request } = makeState();
    request
      .mockResolvedValueOnce({ connections: [connection] })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ adapters: [] });
    await loadChannels(state, false);
    expect(state.channelsSnapshot?.channelAccounts.mail).toHaveLength(1);
    const previous = state.channelsSnapshot;
    const success = state.channelsLastSuccess;

    for (const message of ["offline", "Invalid adapters.connections.list response"]) {
      await loadChannels(state, false);
      expect(state.channelsError).toContain(message);
      expect(state.channelsLoading).toBe(false);
      expect(state.channelsSnapshot).toBe(previous);
      expect(state.channelsLastSuccess).toBe(success);
    }
  });
});
