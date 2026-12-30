import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { randomToken, tokenHash } from "./crypto.js";
import type { Principal, RefreshTokenRecord, SessionRecord } from "./types.js";

type RefreshLookup = {
  sessionId: string;
  refreshId: string;
};

type SessionStoreOptions = {
  sqlitePath?: string;
};

function parseStoredPrincipal(raw: string): Principal | undefined {
  try {
    return JSON.parse(raw) as Principal;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export class SessionStore {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly refreshIndex = new Map<string, RefreshLookup>();
  private readonly db: DatabaseSync | null;
  private lastPruneAtMs = 0;
  private readonly pruneIntervalMs = 60_000;

  constructor(
    private readonly sessionTtlSeconds: number,
    private readonly refreshTtlSeconds: number,
    options: SessionStoreOptions = {},
  ) {
    const sqlitePath = options.sqlitePath?.trim();
    if (sqlitePath) {
      fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
      this.db = new DatabaseSync(sqlitePath);
      this.db.exec("PRAGMA busy_timeout=1000;");
      this.db.exec("PRAGMA journal_mode=WAL;");
      this.db.exec("PRAGMA foreign_keys=ON;");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS frontdoor_sessions (
          session_id TEXT PRIMARY KEY,
          principal_json TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS frontdoor_refresh_tokens (
          refresh_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          secret_hash TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          revoked_at_ms INTEGER,
          FOREIGN KEY(session_id) REFERENCES frontdoor_sessions(session_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_frontdoor_sessions_expires
          ON frontdoor_sessions(expires_at_ms);
        CREATE INDEX IF NOT EXISTS idx_frontdoor_refresh_session
          ON frontdoor_refresh_tokens(session_id);
        CREATE INDEX IF NOT EXISTS idx_frontdoor_refresh_expires
          ON frontdoor_refresh_tokens(expires_at_ms);
      `);
    } else {
      this.db = null;
    }
  }

  close(): void {
    this.db?.close();
  }

  createSession(principal: Principal, nowMs = Date.now()): SessionRecord {
    const sessionId = randomUUID();
    const session: SessionRecord = {
      id: sessionId,
      principal,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.sessionTtlSeconds * 1000,
      refreshTokens: new Map<string, RefreshTokenRecord>(),
    };
    if (!this.db) {
      this.sessions.set(sessionId, session);
      return session;
    }
    this.pruneIfNeeded(nowMs);
    this.db
      .prepare(
        `INSERT INTO frontdoor_sessions (session_id, principal_json, created_at_ms, expires_at_ms)
         VALUES (?, ?, ?, ?)`,
      )
      .run(session.id, JSON.stringify(session.principal), session.createdAtMs, session.expiresAtMs);
    return { ...session, refreshTokens: new Map() };
  }

  getSession(sessionId: string, nowMs = Date.now()): SessionRecord | null {
    if (!this.db) {
      const session = this.sessions.get(sessionId);
      if (!session) {
        return null;
      }
      if (session.expiresAtMs <= nowMs) {
        this.deleteSession(sessionId);
        return null;
      }
      return session;
    }

    this.pruneIfNeeded(nowMs);
    const row = this.db
      .prepare(
        `SELECT session_id, principal_json, created_at_ms, expires_at_ms
         FROM frontdoor_sessions
         WHERE session_id = ?`,
      )
      .get(sessionId) as
      | {
          session_id: string;
          principal_json: string;
          created_at_ms: number;
          expires_at_ms: number;
        }
      | undefined;
    if (!row) {
      return null;
    }
    if (row.expires_at_ms <= nowMs) {
      this.deleteSession(sessionId);
      return null;
    }
    const principal = parseStoredPrincipal(row.principal_json);
    if (principal === undefined) {
      return null;
    }
    return {
      id: row.session_id,
      principal,
      createdAtMs: row.created_at_ms,
      expiresAtMs: row.expires_at_ms,
      refreshTokens: new Map(),
    };
  }

  deleteSession(sessionId: string): void {
    if (!this.db) {
      const session = this.sessions.get(sessionId);
      if (!session) {
        return;
      }
      for (const record of session.refreshTokens.values()) {
        this.refreshIndex.delete(record.id);
      }
      this.sessions.delete(sessionId);
      return;
    }
    this.db
      .prepare(`DELETE FROM frontdoor_refresh_tokens WHERE session_id = ?`)
      .run(sessionId);
    this.db
      .prepare(`DELETE FROM frontdoor_sessions WHERE session_id = ?`)
      .run(sessionId);
  }

  updateSessionPrincipal(sessionId: string, principal: Principal): SessionRecord | null {
    const current = this.getSession(sessionId);
    if (!current) {
      return null;
    }
    const next: SessionRecord = {
      ...current,
      principal,
    };
    if (!this.db) {
      this.sessions.set(sessionId, next);
      return next;
    }
    this.db
      .prepare(
        `
        UPDATE frontdoor_sessions
        SET principal_json = ?
        WHERE session_id = ?
      `,
      )
      .run(JSON.stringify(principal), sessionId);
    return next;
  }

  issueRefreshToken(sessionId: string, nowMs = Date.now()): string {
    const session = this.getSession(sessionId, nowMs);
    if (!session) {
      throw new Error("session_not_found");
    }
    return this.insertRefreshToken(session, nowMs);
  }

  private insertRefreshToken(session: SessionRecord, nowMs: number): string {
    const refreshId = randomUUID();
    const secret = randomToken(24);
    const token = `rt_${refreshId}.${secret}`;
    const record: RefreshTokenRecord = {
      id: refreshId,
      hash: tokenHash(secret),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.refreshTtlSeconds * 1000,
    };
    if (!this.db) {
      session.refreshTokens.set(refreshId, record);
      this.refreshIndex.set(refreshId, { sessionId: session.id, refreshId });
      return token;
    }
    const { changes } = this.db
      .prepare(
        `INSERT INTO frontdoor_refresh_tokens (
           refresh_id, session_id, secret_hash, created_at_ms, expires_at_ms, revoked_at_ms
         ) VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .run(record.id, session.id, record.hash, record.createdAtMs, record.expiresAtMs);
    if (changes !== 1) {
      throw new Error("refresh_token_not_inserted");
    }
    return token;
  }

  rotateRefreshToken(token: string, nowMs = Date.now()): {
    session: SessionRecord;
    nextRefreshToken: string;
  } | null {
    return this.withRefreshTransaction(() => {
      const session = this.consumeRefreshToken(token, nowMs);
      if (!session) return null;
      return { session, nextRefreshToken: this.insertRefreshToken(session, nowMs) };
    });
  }

  revokeRefreshToken(token: string, nowMs = Date.now()): boolean {
    return this.withRefreshTransaction(() => this.consumeRefreshToken(token, nowMs) !== null);
  }

  private withRefreshTransaction<T>(operation: () => T): T {
    if (!this.db) return operation();

    const previousPruneAtMs = this.lastPruneAtMs;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      // A refusal can still have cleaned up an expired session.
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.lastPruneAtMs = previousPruneAtMs;
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private consumeRefreshToken(token: string, nowMs: number): SessionRecord | null {
    const [idPart, secret] = token.trim().split(".");
    if (!idPart?.startsWith("rt_") || !secret) {
      return null;
    }
    const refreshId = idPart.slice("rt_".length);
    if (!refreshId) {
      return null;
    }
    if (!this.db) {
      const lookup = this.refreshIndex.get(refreshId);
      if (!lookup) {
        return null;
      }
      const session = this.getSession(lookup.sessionId, nowMs);
      if (!session) {
        return null;
      }
      const record = session.refreshTokens.get(lookup.refreshId);
      if (!record) {
        return null;
      }
      if (record.expiresAtMs <= nowMs || record.revokedAtMs !== undefined) {
        return null;
      }
      if (record.hash !== tokenHash(secret)) {
        return null;
      }
      record.revokedAtMs = nowMs;
      return session;
    }

    this.pruneIfNeeded(nowMs);
    const row = this.db
      .prepare("SELECT session_id FROM frontdoor_refresh_tokens WHERE refresh_id = ?")
      .get(refreshId) as { session_id: string } | undefined;
    if (!row) return null;

    const session = this.getSession(row.session_id, nowMs);
    if (!session) return null;

    const { changes } = this.db
      .prepare(
        `UPDATE frontdoor_refresh_tokens
         SET revoked_at_ms = ?
         WHERE refresh_id = ? AND secret_hash = ?
           AND revoked_at_ms IS NULL AND expires_at_ms > ?`,
      )
      .run(nowMs, refreshId, tokenHash(secret), nowMs);
    return changes === 1 ? session : null;
  }

  private pruneIfNeeded(nowMs: number): void {
    if (!this.db) {
      return;
    }
    if (nowMs - this.lastPruneAtMs < this.pruneIntervalMs) {
      return;
    }
    this.lastPruneAtMs = nowMs;
    this.db
      .prepare(`DELETE FROM frontdoor_refresh_tokens WHERE expires_at_ms <= ?`)
      .run(nowMs);
    this.db
      .prepare(`DELETE FROM frontdoor_sessions WHERE expires_at_ms <= ?`)
      .run(nowMs);
  }
}
