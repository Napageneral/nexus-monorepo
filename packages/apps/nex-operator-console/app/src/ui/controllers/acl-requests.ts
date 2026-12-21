import type { RuntimeBrowserClient } from "../runtime.ts";

export type AclPermissionRequestStatus = "pending" | "approved" | "denied" | "expired";

export type AclPermissionRequest = {
  id: string;
  status: AclPermissionRequestStatus;
  createdAtMs: number;
  expiresAtMs: number;
  requesterId: string | null;
  requesterChannel: string | null;
  requestType: string | null;
  toolName: string | null;
  toolCallId: string | null;
  sessionId: string | null;
  nexusRequestId: string | null;
  summary: string | null;
  reason: string | null;
  resources: string[];
  context?: unknown;
  responder: string | null;
  responseAtMs: number | null;
  responseChannel: string | null;
  grantId: string | null;
};

export type AclRequestApproveMode = "once" | "day" | "forever";

export type AclRequestsState = {
  client: RuntimeBrowserClient | null;
  connected: boolean;
  aclRequestsLoading: boolean;
  aclRequestsError: string | null;
  aclRequests: AclPermissionRequest[];
  aclRequestsResolvingId: string | null;
};

function normalizeRequests(payload: unknown): AclPermissionRequest[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return [];
  }
  const rec = payload as { requests?: unknown };
  return Array.isArray(rec.requests) ? (rec.requests as AclPermissionRequest[]) : [];
}

export async function loadAclRequests(state: AclRequestsState) {
  if (!state.client || !state.connected) {
    return;
  }
  if (state.aclRequestsLoading) {
    return;
  }
  state.aclRequestsLoading = true;
  state.aclRequestsError = null;
  try {
    const res = await state.client.request<{ requests: AclPermissionRequest[] }>(
      "acl.requests.list",
      {
        status: "pending",
        limit: 200,
      },
    );
    state.aclRequests = normalizeRequests(res);
  } catch (err) {
    state.aclRequestsError = String(err);
  } finally {
    state.aclRequestsLoading = false;
  }
}
