import type { RuntimeBrowserClient } from "../runtime.ts";

export type IngressCredential = {
  id: string;
  entityId: string;
  role: string;
  scopes: string[];
  label: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
};

type IngressCredentialsListPayload = {
  tokens?: unknown;
  credentials?: unknown;
};

type IngressCredentialsCreatePayload = {
  ok?: boolean;
  token?: string;
};

type IngressCredentialsRotatePayload = {
  ok?: boolean;
  token?: string;
};

export type IngressCredentialsState = {
  client: RuntimeBrowserClient | null;
  connected: boolean;
  ingressCredentialsLoading: boolean;
  ingressCredentialsError: string | null;
  ingressCredentials: IngressCredential[];
  ingressCredentialsEntityIdFilter: string;
  ingressCredentialCreateEntityId: string;
  ingressCredentialCreateRole: string;
  ingressCredentialCreateScopes: string;
  ingressCredentialCreateLabel: string;
  ingressCredentialCreateExpiresAt: string;
  ingressCredentialCreating: boolean;
  ingressCredentialBusyId: string | null;
};

function normalizeScopes(value: string): string[] {
  const scopes = value
    .split(/[\s,]+/g)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return [...new Set(scopes)];
}

function parseExpiresAt(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return Math.floor(parsed);
}

function normalizeCredentials(payload: unknown): IngressCredential[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return [];
  }
  const rec = payload as IngressCredentialsListPayload;
  const rows = rec.tokens === undefined ? rec.credentials : rec.tokens;
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .filter((entry): entry is IngressCredential => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return false;
      }
      const candidate = entry as { id?: unknown; entityId?: unknown; role?: unknown };
      return (
        typeof candidate.id === "string" &&
        candidate.id.trim().length > 0 &&
        typeof candidate.entityId === "string" &&
        candidate.entityId.trim().length > 0 &&
        typeof candidate.role === "string" &&
        candidate.role.trim().length > 0
      );
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

function revealToken(label: string, token: string) {
  if (!token.trim()) {
    return;
  }
  window.prompt(`${label} (copy and store securely):`, token);
}

type PendingRead = { client: RuntimeBrowserClient; entityId: string };
const pendingReads = new WeakMap<IngressCredentialsState, PendingRead>();

export async function loadIngressCredentials(
  state: IngressCredentialsState,
  opts?: { quiet?: boolean; force?: boolean },
) {
  const client = state.client;
  if (!client || !state.connected) {
    return;
  }
  const entityId = state.ingressCredentialsEntityIdFilter.trim();
  const previous = pendingReads.get(state);
  if (!opts?.force && previous?.client === client && previous.entityId === entityId) {
    return;
  }
  const read = { client, entityId };
  pendingReads.set(state, read);
  const ownsRequest = () => pendingReads.get(state) === read;
  const current = () =>
    ownsRequest() &&
    state.connected &&
    state.client === client &&
    state.ingressCredentialsEntityIdFilter.trim() === entityId;
  state.ingressCredentialsLoading = true;
  if (!opts?.quiet) {
    state.ingressCredentialsError = null;
  }
  try {
    const res = await client.request<IngressCredentialsListPayload>("auth.tokens.list", {
      entityId: entityId || undefined,
      includeRevoked: false,
      includeExpired: false,
      limit: 500,
      offset: 0,
    });
    if (current()) {
      state.ingressCredentials = normalizeCredentials(res);
    }
  } catch (err) {
    if (current() && !opts?.quiet) {
      state.ingressCredentialsError = String(err);
    }
  } finally {
    if (ownsRequest()) {
      pendingReads.delete(state);
      state.ingressCredentialsLoading = false;
    }
  }
}

export async function createIngressCredential(state: IngressCredentialsState) {
  if (!state.client || !state.connected) {
    return;
  }
  if (state.ingressCredentialCreating) {
    return;
  }
  const entityId = state.ingressCredentialCreateEntityId.trim();
  if (!entityId) {
    state.ingressCredentialsError = "Entity ID is required.";
    return;
  }
  const role = state.ingressCredentialCreateRole.trim();
  const label = state.ingressCredentialCreateLabel.trim();
  const scopes = normalizeScopes(state.ingressCredentialCreateScopes);
  const expiresAt = parseExpiresAt(state.ingressCredentialCreateExpiresAt);
  if (expiresAt === null) {
    state.ingressCredentialsError = "Expires at must be a valid date/time.";
    return;
  }
  state.ingressCredentialCreating = true;
  state.ingressCredentialsError = null;
  try {
    const res = await state.client.request<IngressCredentialsCreatePayload>("auth.tokens.create", {
      entityId,
      role: role || undefined,
      scopes: scopes.length > 0 ? scopes : undefined,
      label: label || undefined,
      expiresAt,
    });
    if (res?.ok === true && typeof res.token === "string" && res.token.trim()) {
      revealToken("New ingress token", res.token);
    }
    state.ingressCredentialCreateLabel = "";
    state.ingressCredentialCreateScopes = "";
    state.ingressCredentialCreateExpiresAt = "";
    await loadIngressCredentials(state, { quiet: true, force: true });
  } catch (err) {
    state.ingressCredentialsError = String(err);
  } finally {
    state.ingressCredentialCreating = false;
  }
}

async function updateIngressCredential(
  state: IngressCredentialsState,
  id: string,
  action: "Revoke" | "Rotate",
) {
  if (!state.client || !state.connected) {
    return;
  }
  const tokenId = id.trim();
  if (!tokenId) {
    return;
  }
  if (state.ingressCredentialBusyId) {
    return;
  }
  if (!window.confirm(`${action} ingress credential ${tokenId}?`)) {
    return;
  }
  state.ingressCredentialBusyId = tokenId;
  state.ingressCredentialsError = null;
  try {
    if (action === "Revoke") {
      await state.client.request("auth.tokens.revoke", { id: tokenId });
    } else {
      const res = await state.client.request<IngressCredentialsRotatePayload>("auth.tokens.rotate", {
        id: tokenId,
      });
      if (res?.ok === true && typeof res.token === "string" && res.token.trim()) {
        revealToken("Rotated ingress token", res.token);
      }
    }
    await loadIngressCredentials(state, { quiet: true, force: true });
  } catch (err) {
    state.ingressCredentialsError = String(err);
  } finally {
    state.ingressCredentialBusyId = null;
  }
}

export function revokeIngressCredential(state: IngressCredentialsState, id: string) {
  return updateIngressCredential(state, id, "Revoke");
}

export function rotateIngressCredential(state: IngressCredentialsState, id: string) {
  return updateIngressCredential(state, id, "Rotate");
}
