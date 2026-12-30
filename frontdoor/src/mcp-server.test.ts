import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { FrontdoorStore, type ServerClass, type ServerStatus } from "./frontdoor-store.js";
import { createMcpServer, type McpContext, type McpToolResult } from "./mcp-server.js";

function testStore() {
  const dir = mkdtempSync(join(tmpdir(), "frontdoor-mcp-"));
  const file = join(dir, "store.db");
  const store = new FrontdoorStore(file);
  onTestFinished(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, file };
}

describe("nexus.servers.list", () => {
  it.each([
    { count: 0, args: { status: "running" }, batches: [] },
    { count: 1, args: {}, batches: [1] },
    { count: 501, args: { status: "running" }, batches: [500, 1] },
  ])("batches installs for exactly $count visible servers", async ({ count, args, batches }) => {
    const { store, file } = testStore();

    function account(userId: string) {
      store.upsertUser({ userId, entityId: userId, disabled: false });
      return store.createAccount(userId, userId).accountId;
    }
    const accountId = account("owner");
    const foreign = account("other");
    for (const serverId of ["foreign", "destroyed", "provisioning"]) {
      if (serverId === "provisioning" && !args.status) continue;
      store.createServer({
        accountId: serverId === "foreign" ? foreign : accountId,
        serverId, tenantId: serverId, displayName: serverId, generatedName: serverId,
      });
      if (serverId !== "provisioning") {
        store.updateServer(serverId, { status: serverId === "destroyed" ? "destroyed" : "running" });
      }
    }

    // Inventory order follows display name, independent of server ID and insertion order.
    const servers = Array.from({ length: count }, (_, index) => ({
      serverId: `srv-${count - index}`,
      displayName: `Server ${String(index).padStart(3, "0")}`,
      generatedName: `name-${index}`,
      accountId,
      status: "running",
      plan: "cax21",
      appCount: 0,
      installedAppIds: [] as string[],
    }));
    for (const { serverId, displayName, generatedName, plan } of [...servers].reverse()) {
      store.createServer({ accountId, serverId, tenantId: serverId, displayName, generatedName, plan });
      store.updateServer(serverId, { status: "running" });
    }
    if (servers.length) {
      const first = servers[0];
      // createServer fills missing names. Simulate a legacy row with an empty name.
      const db = new DatabaseSync(file);
      try {
        db.prepare("UPDATE frontdoor_servers SET generated_name = '' WHERE server_id = ?").run(first.serverId);
      } finally {
        db.close();
      }
      first.generatedName = `fallback-${first.serverId}`;
      store.upsertServerAppInstall({ serverId: first.serverId, appId: "zulu", status: "installed" });
      store.upsertServerAppInstall({ serverId: first.serverId, appId: "removed", status: "not_installed" });
      store.upsertServerAppInstall({ serverId: first.serverId, appId: "alpha", status: "installed" });
      store.upsertServerAppInstall({ serverId: first.serverId, appId: "pending", status: "installing" });
      first.appCount = 4;
      first.installedAppIds = ["alpha", "zulu"];
    }
    if (servers.length > 500) {
      const last = servers[500];
      store.upsertServerAppInstall({ serverId: last.serverId, appId: "extra", status: "installed" });
      last.appCount = 1;
      last.installedAppIds = ["extra"];
    }

    const singleton = vi.spyOn(store, "getServerEffectiveAppInstalls");
    const bulk = vi.spyOn(store, "getEffectiveAppInstallsForServers");
    const all = vi.spyOn(StatementSync.prototype, "all");
    const get = vi.spyOn(StatementSync.prototype, "get");
    const response = await createMcpServer().handleRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nexus.servers.list", arguments: args } },
      {
        store,
        session: { principal: { userId: "owner" } },
        helpers: { deterministicServerNameFromId: (id: string) => `fallback-${id}` },
      } as McpContext,
    ) as { result: McpToolResult };

    expect(singleton).not.toHaveBeenCalled();
    expect(bulk.mock.calls).toEqual([[servers.map((server) => server.serverId)]]);
    expect(get).not.toHaveBeenCalled();
    // One membership-scoped inventory query followed by the install batches.
    expect(all.mock.calls[0]).toEqual(["owner"]);
    expect(all.mock.calls.slice(1).map((params) => params.length)).toEqual(batches);
    expect(response).toEqual({
      jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: expect.any(String) }] },
    });
    expect(JSON.parse(response.result.content[0].text)).toEqual({ servers });
  });
});

describe("nexus.account.usage", () => {
  function fixture() {
    const { store } = testStore();
    const userId = "owner";
    store.upsertUser({ userId, entityId: userId, disabled: false });
    const { accountId } = store.createAccount("Selected", userId);
    const expiresAt = store.getCreditBalance(accountId)!.freeTierExpiresAtMs!;

    function addServer(serverId: string, options: {
      accountId?: string;
      serverClass?: ServerClass;
      plan?: string;
      status?: ServerStatus;
    } = {}) {
      const { status = "running", ...server } = options;
      store.createServer({
        accountId, serverId, tenantId: serverId, displayName: serverId, generatedName: serverId,
        ...server,
      });
      store.updateServer(serverId, { status });
    }

    async function usage() {
      const response = await createMcpServer().handleRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nexus.account.usage", arguments: {} } },
        { store, session: { principal: { userId, accountId } } } as McpContext,
      ) as { result: McpToolResult };
      expect(response.result.isError).toBeFalsy();
      return JSON.parse(response.result.content[0].text);
    }

    return { store, userId, accountId, expiresAt, addServer, usage };
  }

  it("rounds each running server in the selected account with just two reads", async () => {
    const { store, userId, accountId, expiresAt, addServer, usage } = fixture();
    const other = store.createAccount("Other", userId);
    addServer("other", { accountId: other.accountId, serverClass: "compliant", plan: "cax31" });
    addServer("a");
    addServer("b");
    addServer("c", { serverClass: "compliant" });
    addServer("suspended", { status: "suspended" });
    addServer("destroyed", { status: "destroyed" });
    store.addCredits({ accountId, amountCents: 3200, type: "deposit", description: "Test balance" });
    vi.spyOn(Date, "now").mockReturnValue(expiresAt);

    const all = vi.spyOn(StatementSync.prototype, "all");
    const get = vi.spyOn(StatementSync.prototype, "get");
    expect(await usage()).toEqual({
      accountId,
      balanceCents: 3200,
      formattedBalance: "$32.00",
      freeTier: { active: false },
      activeServers: 4,
      runningServers: 3,
      hourlyBurnCents: 67, // 6 + 6 + 55. Rounding the combined price would give 66.
      estimatedDaysRemaining: 1,
      serverDetails: [
        { serverId: "a", plan: "cax11", status: "running" },
        { serverId: "b", plan: "cax11", status: "running" },
        { serverId: "c", plan: "cax11", status: "running" },
        { serverId: "suspended", plan: "cax11", status: "suspended" },
      ],
    });
    expect(all.mock.calls).toEqual([[userId]]);
    expect(get.mock.calls).toEqual([[accountId]]);
  });

  it.each([
    ["standard", "cax11", 6],
    ["standard", "cax21", 9],
    ["standard", "cax31", 14],
    ["standard", "unknown", 6],
    ["compliant", "cax11", 55],
    ["compliant", "cax21", 83],
    ["compliant", "cax31", 137],
    ["compliant", "unknown", 55],
  ] as const)("prices %s %s at %i cents per hour even with no balance", async (serverClass, plan, rate) => {
    const { addServer, expiresAt, usage } = fixture();
    addServer("running", { serverClass, plan });
    vi.spyOn(Date, "now").mockReturnValue(expiresAt);
    expect(await usage()).toMatchObject({
      balanceCents: 0, hourlyBurnCents: rate, estimatedDaysRemaining: null,
    });
  });

  it("reports zero burn and no estimate with only suspended servers", async () => {
    const { store, accountId, expiresAt, addServer, usage } = fixture();
    addServer("paused", { status: "suspended" });
    store.addCredits({ accountId, amountCents: 500, type: "deposit", description: "Test balance" });
    vi.spyOn(Date, "now").mockReturnValue(expiresAt);
    expect(await usage()).toMatchObject({
      activeServers: 1, runningServers: 0, hourlyBurnCents: 0, estimatedDaysRemaining: null,
    });
  });

  it("shows the rate during the free tier and estimates whole days only after expiry", async () => {
    const { store, accountId, expiresAt, addServer, usage } = fixture();
    addServer("running");
    store.addCredits({ accountId, amountCents: 143, type: "deposit", description: "Test balance" });
    const now = vi.spyOn(Date, "now").mockReturnValue(expiresAt - 1);
    expect(await usage()).toMatchObject({
      freeTier: { active: true, expiresAt: new Date(expiresAt).toISOString() },
      hourlyBurnCents: 6,
      estimatedDaysRemaining: null,
    });
    now.mockReturnValue(expiresAt);
    expect(await usage()).toMatchObject({ freeTier: { active: false }, estimatedDaysRemaining: 0 });
  });
});
