import { once } from "node:events";
import { Worker } from "node:worker_threads";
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

async function sessionDatabase(): Promise<string> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "nexus-frontdoor-session-store-"));
  pathsToCleanup.add(tempDir);
  return path.join(tempDir, "sessions.db");
}

async function raceConsumers(sqlitePath: string, token: string, second: "rotate" | "revoke") {
  const ready = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const workers = ["rotate", second].map((operation) => new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { sqlitePath, token, operation, ready, source } = workerData;
    const { SessionStore } = require("tsx/cjs/api").require("./session-store.ts", source);
    const store = new SessionStore(3600, 86400, { sqlitePath });
    let result;
    try {
      // Both connections must be open before either attempts to consume the token.
      if (Atomics.add(ready, 0, 1) === 0) {
        if (Atomics.wait(ready, 0, 1, 3000) === "timed-out") throw new Error("missing peer");
      } else {
        Atomics.notify(ready, 0);
      }
      result = operation === "rotate"
        ? store.rotateRefreshToken(token)?.nextRefreshToken ?? null
        : store.revokeRefreshToken(token);
    } finally {
      store.close();
    }
    parentPort.postMessage(result);
  `, {
    eval: true,
    workerData: { sqlitePath, token, operation, ready, source: import.meta.url },
  }));
  try {
    return await Promise.all(workers.map(async (worker) => {
      const [result] = await once(worker, "message");
      return result as string | boolean | null;
    }));
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}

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
      const sqlitePath = await sessionDatabase();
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

  it("rolls back consumption if the successor insert aborts", async () => {
    const sqlitePath = await sessionDatabase();
    const store = new SessionStore(3_600, 86_400, { sqlitePath });
    const db = new DatabaseSync(sqlitePath);
    try {
      const token = store.issueRefreshToken(store.createSession(principal).id);
      db.exec(`
        CREATE TRIGGER abort_successor BEFORE INSERT ON frontdoor_refresh_tokens
        BEGIN SELECT RAISE(ABORT, 'successor failed'); END;
      `);
      expect(() => store.rotateRefreshToken(token)).toThrow("successor failed");
      db.exec("DROP TRIGGER abort_successor");

      const rotated = store.rotateRefreshToken(token);
      expect(rotated?.nextRefreshToken).toBeTruthy();
      expect(store.rotateRefreshToken(token)).toBeNull();
      expect(store.revokeRefreshToken(rotated!.nextRefreshToken)).toBe(true);
    } finally {
      db.close();
      store.close();
    }
  });

  it("refuses rotation and revocation when the consume update changes no row", async () => {
    const sqlitePath = await sessionDatabase();
    const store = new SessionStore(3_600, 86_400, { sqlitePath });
    const db = new DatabaseSync(sqlitePath);
    try {
      const token = store.issueRefreshToken(store.createSession(principal).id);
      db.exec(`
        CREATE TRIGGER skip_consume BEFORE UPDATE ON frontdoor_refresh_tokens
        BEGIN SELECT RAISE(IGNORE); END;
      `);
      expect(store.rotateRefreshToken(token)).toBeNull();
      expect(store.revokeRefreshToken(token)).toBe(false);
      expect(db.prepare("SELECT count(*) AS n FROM frontdoor_refresh_tokens").get()?.n).toBe(1);
    } finally {
      db.close();
      store.close();
    }
  });

  it.each(["rotate", "revoke"] as const)(
    "allows exactly one winner when rotation races another %s",
    async (second) => {
      const sqlitePath = await sessionDatabase();
      const store = new SessionStore(3_600, 86_400, { sqlitePath });
      const token = store.issueRefreshToken(store.createSession(principal).id);
      store.close();

      const results = await raceConsumers(sqlitePath, token, second);
      expect(results.filter(Boolean)).toHaveLength(1);
      const successor = results.find((result) => typeof result === "string");
      if (second === "rotate") {
        expect(successor).toBeTruthy();
        expect(results).toContain(null);
      } else {
        expect(results).toEqual(successor ? [successor, false] : [null, true]);
      }

      const db = new DatabaseSync(sqlitePath, { readOnly: true });
      try {
        const live = db.prepare(`
          SELECT refresh_id FROM frontdoor_refresh_tokens
          WHERE revoked_at_ms IS NULL AND expires_at_ms > ?
        `).all(Date.now());
        expect(live).toHaveLength(successor ? 1 : 0);
      } finally {
        db.close();
      }
      const reopened = new SessionStore(3_600, 86_400, { sqlitePath });
      try {
        expect(reopened.rotateRefreshToken(token)).toBeNull();
        if (successor) expect(reopened.revokeRefreshToken(successor)).toBe(true);
      } finally {
        reopened.close();
      }
    },
  );

  it.each(["memory", "sqlite"])("rejects invalid, consumed and expired tokens in %s", async (mode) => {
    const sqlitePath = mode === "sqlite" ? await sessionDatabase() : undefined;
    const store = new SessionStore(60, 1, { sqlitePath });
    try {
      const now = Date.now();
      const token = store.issueRefreshToken(store.createSession(principal, now).id, now);
      expect(store.rotateRefreshToken("invalid", now)).toBeNull();
      expect(store.revokeRefreshToken(token + "wrong", now)).toBe(false);
      const rotated = store.rotateRefreshToken(token, now);
      expect(rotated).not.toBeNull();
      expect(store.revokeRefreshToken(token, now)).toBe(false);
      expect(store.rotateRefreshToken(rotated!.nextRefreshToken, now + 1000)).toBeNull();
      expect(store.revokeRefreshToken(rotated!.nextRefreshToken, now + 1000)).toBe(false);
    } finally {
      store.close();
    }
  });

  it("deletes an expired session and its tokens between prune intervals", async () => {
    const sqlitePath = await sessionDatabase();
    const store = new SessionStore(1, 60, { sqlitePath });
    const db = new DatabaseSync(sqlitePath);
    try {
      const now = Date.now();
      const token = store.issueRefreshToken(store.createSession(principal, now).id, now);
      expect(store.rotateRefreshToken(token, now + 1000)).toBeNull();
      expect(db.prepare("SELECT * FROM frontdoor_sessions").get()).toBeUndefined();
      expect(db.prepare("SELECT * FROM frontdoor_refresh_tokens").get()).toBeUndefined();
    } finally {
      db.close();
      store.close();
    }
  });

  it("persists sessions and refresh tokens in sqlite across restarts", async () => {
    const sqlitePath = await sessionDatabase();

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
