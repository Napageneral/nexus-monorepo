import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { SessionStore } from "./session-store.js";
import type { Principal } from "./types.js";

const pathsToCleanup = new Set<string>();

const principal: Principal = {
  userId: "user-owner",
  serverId: "tenant-dev",
  tenantId: "tenant-dev",
  entityId: "entity-owner",
  username: "owner",
  roles: ["operator"],
  scopes: ["*"],
  amr: ["pwd"],
};

afterEach(async () => {
  for (const cleanupPath of pathsToCleanup) {
    await rm(cleanupPath, { force: true, recursive: true });
    pathsToCleanup.delete(cleanupPath);
  }
});

describe("session store", () => {
  it.each(["lookup", "rotate", "revoke"])(
    "rejects a truncated stored principal during %s without affecting other sessions",
    async (operation) => {
      const tempDir = await mkdtemp(path.join(os.tmpdir(), "nexus-frontdoor-session-store-"));
      pathsToCleanup.add(tempDir);
      const sqlitePath = path.join(tempDir, "sessions.db");
      const store = new SessionStore(3_600, 86_400, { sqlitePath });
      const db = new DatabaseSync(sqlitePath);
      try {
        const broken = store.createSession(principal);
        const token = store.issueRefreshToken(broken.id);
        const healthy = store.createSession(principal);
        db.prepare("UPDATE frontdoor_sessions SET principal_json = ? WHERE session_id = ?")
          .run('{"userId":', broken.id);

        if (operation === "lookup") {
          expect(store.getSession(broken.id)).toBeNull();
        } else if (operation === "rotate") {
          expect(store.rotateRefreshToken(token)).toBeNull();
        } else {
          expect(store.revokeRefreshToken(token)).toBe(false);
        }
        expect(store.getSession(healthy.id)?.principal).toEqual(principal);
      } finally {
        db.close();
        store.close();
      }
    },
  );

  it("persists sessions and refresh tokens in sqlite across restarts", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "nexus-frontdoor-session-store-"));
    pathsToCleanup.add(tempDir);
    const sqlitePath = path.join(tempDir, "sessions.db");

    const firstStore = new SessionStore(3_600, 86_400, { sqlitePath });
    const session = firstStore.createSession(principal);
    const refresh = firstStore.issueRefreshToken(session.id);
    firstStore.close();

    const secondStore = new SessionStore(3_600, 86_400, { sqlitePath });
    const loadedSession = secondStore.getSession(session.id);
    expect(loadedSession).not.toBeNull();
    expect(loadedSession?.principal.entityId).toBe("entity-owner");

    const rotated = secondStore.rotateRefreshToken(refresh);
    expect(rotated).not.toBeNull();
    expect(rotated?.nextRefreshToken).toBeTruthy();
    expect(rotated?.nextRefreshToken).not.toBe(refresh);

    const revoked = secondStore.revokeRefreshToken(String(rotated?.nextRefreshToken));
    expect(revoked).toBe(true);
    const refreshAfterRevoke = secondStore.rotateRefreshToken(String(rotated?.nextRefreshToken));
    expect(refreshAfterRevoke).toBeNull();
    secondStore.close();
  });
});
