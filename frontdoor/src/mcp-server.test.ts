import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { FrontdoorStore } from "./frontdoor-store.js";
import { createMcpServer, type McpContext, type McpToolResult } from "./mcp-server.js";

describe("nexus.servers.list", () => {
  it.each([
    { count: 0, args: { status: "running" }, batches: [] },
    { count: 1, args: {}, batches: [1] },
    { count: 501, args: { status: "running" }, batches: [500, 1] },
  ])("batches installs for exactly $count visible servers", async ({ count, args, batches }) => {
    const dir = mkdtempSync(join(tmpdir(), "frontdoor-mcp-"));
    const file = join(dir, "store.db");
    const store = new FrontdoorStore(file);
    onTestFinished(() => {
      vi.restoreAllMocks();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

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
