import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { RuntimeBrowserClient } from "../runtime";
import { loadAclRequests, type AclPermissionRequest, type AclRequestsState } from "./acl-requests";
import {
  clearIdentityGroupDetail,
  loadIdentityEntityDetail,
  loadIdentityGroupDetail,
  loadIdentitySurface,
} from "./identity";
import {
  loadIngressCredentials,
  revokeIngressCredential,
  rotateIngressCredential,
  type IngressCredential,
  type IngressCredentialsState,
} from "./ingress-credentials";

afterEach(() => {
  vi.restoreAllMocks();
});

const token = {
  id: "old",
  entityId: "operator",
  role: "reader",
  scopes: [],
  label: null,
  createdAt: 1,
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
} satisfies IngressCredential;
const second = { ...token, id: "second", createdAt: 2 };

function clientWith(request: ReturnType<typeof vi.fn>) {
  return Object.assign(new RuntimeBrowserClient({ url: "ws://example.invalid" }), { request });
}

function inventory(request: ReturnType<typeof vi.fn>): IngressCredentialsState {
  return {
    client: clientWith(request),
    connected: true,
    ingressCredentialsLoading: false,
    ingressCredentialsError: null,
    ingressCredentials: [token],
    ingressCredentialsEntityIdFilter: " operator ",
    ingressCredentialBusyId: null,
    ingressCredentialCreateEntityId: "",
    ingressCredentialCreateRole: "",
    ingressCredentialCreateScopes: "",
    ingressCredentialCreateLabel: "",
    ingressCredentialCreateExpiresAt: "",
    ingressCredentialCreating: false,
  };
}

it("loads valid tokens newest first without requiring an audience or preferring legacy rows", async () => {
  const request = vi.fn().mockResolvedValue({
    tokens: [token, { ...token, id: " " }, second],
    credentials: [],
  });
  const state = inventory(request);
  await loadIngressCredentials(state);
  expect(state.ingressCredentials).toEqual([second, token]);
  expect(state.ingressCredentialsError).toBeNull();
});

it.each([
  ["revoke", revokeIngressCredential],
  ["rotate", rotateIngressCredential],
] as const)("refreshes the filtered token inventory after %s", async (action, update) => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const request = vi
    .fn()
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ tokens: [second] });
  const state = inventory(request);
  await update(state, "old");
  expect(request.mock.calls).toEqual([
    [`auth.tokens.${action}`, { id: "old" }],
    [
      "auth.tokens.list",
      { entityId: "operator", includeRevoked: false, includeExpired: false, limit: 500, offset: 0 },
    ],
  ]);
  expect(state.ingressCredentials).toEqual([second]);
  expect(state.ingressCredentialBusyId).toBeNull();
});

it("passes the pending ACL rows through using the wire field names", async () => {
  expectTypeOf<AclPermissionRequest["requestType"]>().toEqualTypeOf<string | null>();
  expectTypeOf<AclPermissionRequest["sessionId"]>().toEqualTypeOf<string | null>();
  const requests = [{ id: "approval", requestType: "tool", sessionId: "session" }];
  const request = vi.fn().mockResolvedValue({ requests });
  const state: AclRequestsState = {
    client: clientWith(request),
    connected: true,
    aclRequestsLoading: false,
    aclRequestsError: null,
    aclRequests: [],
    aclRequestsResolvingId: null,
  };
  await loadAclRequests(state);
  expect(request).toHaveBeenCalledWith("acl.requests.list", { status: "pending", limit: 200 });
  expect(state.aclRequests).toBe(requests);
});

function identity(responses: Record<string, unknown>): Parameters<typeof loadIdentitySurface>[0] {
  return {
    client: {
      async request<T>(method: string) {
        if (!(method in responses)) throw new Error("denied");
        return responses[method] as T;
      },
    },
    identityLoading: false,
    identityError: null,
    identityMergeBusyId: null,
    identityEntities: [],
    identityContacts: [],
    identityChannels: [],
    identityGroups: [],
    identityPolicies: [{ id: "stale" }],
    identityMergeCandidates: [],
  };
}

it("keeps all five healthy panels when policies fail and clears the error on retry", async () => {
  const responses: Record<string, unknown> = {
    "entities.list": { entities: [{ id: "entity" }] },
    "contacts.list": { contacts: [{ id: "contact" }] },
    "channels.list": { channels: [{ id: "channel" }] },
    "groups.list": { groups: [{ id: "group" }] },
    "entities.merge.candidates": { candidates: [{ id: "merge" }] },
  };
  const state = identity(responses);
  await loadIdentitySurface(state);
  expect(state.identityEntities).toEqual([{ id: "entity" }]);
  expect(state.identityContacts).toEqual([{ id: "contact" }]);
  expect(state.identityChannels).toEqual([{ id: "channel" }]);
  expect(state.identityGroups).toEqual([{ id: "group" }]);
  expect(state.identityMergeCandidates).toEqual([{ id: "merge" }]);
  expect(state.identityPolicies).toEqual([]);
  expect(state.identityPanelErrors).toEqual({ policies: "denied" });
  expect(state.identityError).toBeNull();
  expect(state.identityLoading).toBe(false);
  responses["acl.policies.list"] = { policies: [{ id: "new" }] };
  await loadIdentitySurface(state);
  expect(state.identityPanelErrors).toEqual({});
  expect(state.identityPolicies).toEqual([{ id: "new" }]);
});

it("keeps the entity when its contacts fail without leaking stale contacts", async () => {
  const state = identity({ "entities.get": { entity: { id: "entity" } } });
  state.identitySelectedEntityContacts = [{ id: "stale" }];
  await loadIdentityEntityDetail(state, "entity");
  expect(state.identitySelectedEntity).toEqual({ id: "entity" });
  expect(state.identitySelectedEntityContacts).toEqual([]);
  expect(state.identityPanelErrors).toEqual({ entityContacts: "denied" });
  expect(state.identityEntityDetailLoading).toBe(false);
});

it("keeps the group when its members fail without leaking stale members", async () => {
  const state = identity({ "groups.get": { group: { id: "group" } } });
  state.identityGroupMembers = [{ id: "stale" }];
  await loadIdentityGroupDetail(state, "group");
  expect(state.identitySelectedGroup).toEqual({ id: "group" });
  expect(state.identityGroupMembers).toEqual([]);
  expect(state.identityPanelErrors).toEqual({ groupMembers: "denied" });
  expect(state.identityGroupDetailLoading).toBe(false);
});

it("retains successful members when group lookup fails", async () => {
  const state = identity({ "groups.members.list": { members: [{ id: "member" }] } });
  await loadIdentityGroupDetail(state, "group");
  expect(state.identityGroupMembers).toEqual([{ id: "member" }]);
  expect(state.identitySelectedGroup).toBeNull();
  expect(state.identityPanelErrors).toEqual({ group: "denied" });
});

it("ignores late detail and partial errors after the selection is cleared", async () => {
  const state = identity({ "groups.get": { group: { id: "old" } } });
  const pending = loadIdentityGroupDetail(state, "old");
  clearIdentityGroupDetail(state);
  await pending;
  expect(state.identitySelectedGroup).toBeNull();
  expect(state.identityGroupDetailLoading).toBe(false);
  expect(state.identityError).toBeNull();
  expect(state.identityPanelErrors?.groupMembers).toBeUndefined();
});

it("reports a page failure and all six errors when every panel fails", async () => {
  const state = identity({});
  await loadIdentitySurface(state);
  expect(state.identityError).toBeTruthy();
  expect(Object.keys(state.identityPanelErrors ?? {})).toHaveLength(6);
  expect(state.identityLoading).toBe(false);
});
