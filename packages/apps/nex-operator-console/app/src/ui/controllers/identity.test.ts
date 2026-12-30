import { describe, expect, it, vi } from "vitest";
import {
  clearIdentityEntityDetail,
  clearIdentityGroupDetail,
  loadIdentitySurface,
  loadIdentityEntityDetail,
  loadIdentityGroupDetail,
  resolveIdentityMergeCandidate,
  type IdentityEntity,
  type IdentityChannel,
  type IdentityContact,
  type IdentityGroup,
  type IdentityGroupMember,
  type IdentityMergeCandidate,
  type IdentityPolicy,
} from "./identity.ts";

function createState(request: (method: string, params?: unknown) => Promise<unknown>) {
  return {
    client: {
      request: request as <T>(method: string, params?: unknown) => Promise<T>,
    },
    connected: true,
    identityLoading: false,
    identityPanelErrors: {},
    identityError: null as string | null,
    identityMergeBusyId: null as string | null,
    identityEntities: [] as IdentityEntity[],
    identityContacts: [] as IdentityContact[],
    identityChannels: [] as IdentityChannel[],
    identityGroups: [] as IdentityGroup[],
    identityPolicies: [] as IdentityPolicy[],
    identityMergeCandidates: [] as IdentityMergeCandidate[],
    identitySelectedEntityId: null as string | null,
    identitySelectedEntity: null as IdentityEntity | null,
    identitySelectedEntityContacts: [] as IdentityContact[],
    identityEntityDetailLoading: false,
    identitySelectedGroupId: null as string | null,
    identitySelectedGroup: null as IdentityGroup | null,
    identityGroupMembers: [] as IdentityGroupMember[],
    identityGroupDetailLoading: false,
    requestUpdate: vi.fn(),
  };
}

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("identity controller", () => {
  it("shares all six pending reads and starts a fresh batch after completion", async () => {
    const batch = deferred();
    const request = vi.fn(() => batch.promise);
    const state = createState(request);
    const first = loadIdentitySurface(state);
    const second = loadIdentitySurface(state);
    expect(second).toBe(first);
    expect(request).toHaveBeenCalledTimes(6);
    expect(state.identityLoading).toBe(true);

    batch.resolve({ entities: [{ id: "shared" }] });
    await second;
    expect(state.identityEntities).toEqual([{ id: "shared" }]);
    expect(state.identityLoading).toBe(false);
    await loadIdentitySurface(state);
    expect(request).toHaveBeenCalledTimes(12);
  });

  it("refreshes after a merge even when a pre-merge batch is still pending", async () => {
    const before = deferred();
    let merged = false;
    const request = vi.fn(async (method: string) => {
      if (method === "entities.merge.resolve") {
        merged = true;
        return {};
      }
      if (!merged) return before.promise;
      if (method === "acl.policies.list") throw new Error("new policy error");
      return { entities: [{ id: "merged" }], candidates: [] };
    });
    const state = createState(request);
    const old = loadIdentitySurface(state);
    await resolveIdentityMergeCandidate(state, "candidate", "approved");
    expect(request).toHaveBeenCalledTimes(13);
    expect(state.identityLoading).toBe(false);

    before.resolve({ entities: [{ id: "old" }] });
    await old;
    expect(state.identityEntities).toEqual([{ id: "merged" }]);
    expect(state.identityPanelErrors).toEqual({ policies: "new policy error" });
  });

  it.each(["success", "failure"])("ignores late pre-approval detail %s", async (outcome) => {
    const before = deferred();
    const after = deferred();
    const write = deferred();
    const request = vi.fn((method: string) =>
      method === "entities.merge.resolve" ? write.promise : before.promise,
    );
    const state = createState(request);
    state.identitySelectedEntity = { id: "e", name: "before" };
    state.identitySelectedEntityContacts = [{ id: "old-contact" }];
    state.identitySelectedGroup = { id: "g", name: "before" };
    state.identityGroupMembers = [{ id: "old-member" }];
    state.identityPanelErrors = { entityContacts: "old contacts", groupMembers: "old members" };
    const old = Promise.all([loadIdentityEntityDetail(state, "e"), loadIdentityGroupDetail(state, "g")]);
    const merge = resolveIdentityMergeCandidate(state, "candidate", "approved");
    request.mockReturnValue(after.promise);
    write.resolve({});
    await write.promise;

    expect(state).toMatchObject({
      identitySelectedEntityId: "e", identitySelectedEntity: null, identitySelectedEntityContacts: [],
      identitySelectedGroupId: "g", identitySelectedGroup: null, identityGroupMembers: [],
      identityLoading: true, identityEntityDetailLoading: true,
      identityGroupDetailLoading: true, identityMergeBusyId: "candidate",
    });
    expect(state.identityPanelErrors).toEqual({});
    expect(request.mock.calls.slice(-4)).toEqual([
      ["entities.get", { id: "e" }],
      ["contacts.list", { entity_id: "e", limit: 200 }],
      ["groups.get", { id: "g" }],
      ["groups.members.list", { group_id: "g" }],
    ]);

    after.resolve({
      entity: { id: "e", name: "after" }, contacts: [{ id: "fresh-contact" }],
      group: { id: "g", name: "after" }, members: [{ id: "fresh-member" }],
    });
    await merge;
    if (outcome === "failure") before.reject(new Error("obsolete"));
    else before.resolve({
      entity: { id: "e", name: "old" }, contacts: [{ id: "stale-contact" }],
      group: { id: "g", name: "old" }, members: [{ id: "stale-member" }],
    });
    await old;
    expect(state.identityPanelErrors).toEqual({});
    expect(state).toMatchObject({
      identitySelectedEntity: { id: "e", name: "after" },
      identitySelectedEntityContacts: [{ id: "fresh-contact" }],
      identitySelectedGroup: { id: "g", name: "after" },
      identityGroupMembers: [{ id: "fresh-member" }],
      identityError: null, identityLoading: false,
      identityEntityDetailLoading: false, identityGroupDetailLoading: false, identityMergeBusyId: null,
    });
    expect(request.mock.calls.filter(([method]) => method === "entities.merge.resolve")).toHaveLength(1);
  });

  it("uses selections at approval and respects a subsequent switch and clear", async () => {
    const write = deferred();
    const refresh = deferred();
    const latest = deferred();
    const request = vi.fn((method: string) =>
      method === "entities.merge.resolve" ? write.promise : refresh.promise,
    );
    const state = createState(request);
    state.identitySelectedEntityId = "original";
    const merge = resolveIdentityMergeCandidate(state, "candidate", "approved");
    state.identitySelectedEntityId = "e";
    state.identitySelectedGroupId = "g";
    write.resolve({});
    await write.promise;
    expect(request).toHaveBeenCalledWith("entities.get", { id: "e" });
    expect(request).toHaveBeenCalledWith("groups.get", { id: "g" });

    request.mockReturnValue(latest.promise);
    const selection = loadIdentityEntityDetail(state, "next");
    clearIdentityGroupDetail(state);
    refresh.resolve({
      entity: { id: "e" }, contacts: [{ id: "old" }], group: { id: "g" }, members: [{ id: "old" }],
    });
    await merge;
    expect(state).toMatchObject({
      identitySelectedEntityId: "next", identitySelectedEntity: null, identitySelectedEntityContacts: [],
      identitySelectedGroupId: null, identitySelectedGroup: null, identityGroupMembers: [],
      identityEntityDetailLoading: true, identityGroupDetailLoading: false,
    });
    latest.resolve({ entity: { id: "next" }, contacts: [{ id: "new" }] });
    await selection;
    expect(state.identitySelectedEntity).toEqual({ id: "next" });
    expect(state.identitySelectedEntityContacts).toEqual([{ id: "new" }]);
  });

  it.each(["write", "refresh"])("ignores a replaced client's pending %s", async (phase) => {
    const write = deferred();
    const refresh = deferred();
    const request = vi.fn((method: string) =>
      method === "entities.merge.resolve" ? write.promise : refresh.promise,
    );
    const state = createState(request);
    state.identitySelectedEntityId = "e";
    state.identitySelectedGroupId = "g";
    const old = resolveIdentityMergeCandidate(state, "candidate", "approved");
    if (phase === "refresh") {
      write.resolve({});
      await write.promise;
    }

    const next = deferred();
    const replacement = vi.fn(() => next.promise);
    state.client = createState(replacement).client;
    const current = Promise.all([
      loadIdentitySurface(state), loadIdentityEntityDetail(state, "e"), loadIdentityGroupDetail(state, "g"),
      resolveIdentityMergeCandidate(state, "candidate", "rejected"),
    ]);
    state.identityError = "new client error";
    write.resolve({});
    if (phase === "refresh") refresh.reject(new Error("stale read"));
    await old;
    expect(request).toHaveBeenCalledTimes(phase === "write" ? 1 : 11);
    expect(replacement).toHaveBeenCalledTimes(11);
    expect(state.identityPanelErrors).toEqual({});
    expect(state).toMatchObject({
      identityError: "new client error", identityMergeBusyId: "candidate",
      identityLoading: true, identityEntityDetailLoading: true, identityGroupDetailLoading: true,
    });
    next.resolve({ entity: { id: "e" }, group: { id: "g" } });
    await current;
    expect(state.identityMergeBusyId).toBeNull();
    expect(state.identitySelectedEntity).toEqual({ id: "e" });
    expect(state.identitySelectedGroup).toEqual({ id: "g" });
  });

  it.each(["write", "refresh"])("drops a disconnected client's pending %s", async (phase) => {
    const write = deferred();
    const refresh = deferred();
    const request = vi.fn((method: string) =>
      method === "entities.merge.resolve" ? write.promise : refresh.promise,
    );
    const state = createState(request);
    state.identitySelectedGroupId = "g";
    const merge = resolveIdentityMergeCandidate(state, "candidate", "approved");
    if (phase === "refresh") {
      write.resolve({});
      await write.promise;
    }
    state.connected = false;
    state.identityError = "disconnected";
    write.resolve({});
    refresh.resolve({ entities: [{ id: "old" }], group: { id: "g" }, members: [{ id: "old" }] });
    await merge;
    expect(request).toHaveBeenCalledTimes(phase === "write" ? 1 : 9);
    expect(state).toMatchObject({
      identityError: "disconnected", identityMergeBusyId: null, identityEntities: [],
      identitySelectedGroup: null, identityGroupMembers: [], identityLoading: false,
      identityEntityDetailLoading: false, identityGroupDetailLoading: false,
    });
  });

  it.each(["rejected", "failed"])("preserves selected details for a %s merge", async (outcome) => {
    const request = vi.fn(async (method: string) => {
      if (method === "entities.merge.resolve" && outcome === "failed") throw new Error("denied");
      return { entities: [{ id: "fresh" }] };
    });
    const details = {
      identitySelectedEntityId: "e", identitySelectedEntity: { id: "e" },
      identitySelectedEntityContacts: [{ id: "contact" }],
      identitySelectedGroupId: "g", identitySelectedGroup: { id: "g" },
      identityGroupMembers: [{ id: "member" }], identityPanelErrors: { groupMembers: "existing" },
    };
    const state = Object.assign(createState(request), structuredClone(details));
    const failed = outcome === "failed";
    await resolveIdentityMergeCandidate(state, "candidate", failed ? "approved" : "rejected");
    expect(request.mock.calls.filter(([method]) => method === "entities.merge.resolve")).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(failed ? 1 : 7);
    expect(state).toMatchObject({
      ...details, identityMergeBusyId: null, identityError: failed ? "denied" : null,
      identityEntities: failed ? [] : [{ id: "fresh" }],
    });
  });

  it("coalesces trimmed IDs and protects a reselected entity from both earlier requests", async () => {
    const first = deferred();
    const middle = deferred();
    const last = deferred();
    const request = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(middle.promise)
      .mockReturnValueOnce(middle.promise)
      .mockReturnValue(last.promise);
    const state = createState(request);
    const a = loadIdentityEntityDetail(state, "A");
    expect(loadIdentityEntityDetail(state, " A ")).toBe(a);
    const b = loadIdentityEntityDetail(state, "B");
    const latest = loadIdentityEntityDetail(state, "A");
    expect(request).toHaveBeenCalledTimes(6);

    middle.resolve({ entity: { id: "B" } });
    await b;
    expect(state.identityEntityDetailLoading).toBe(true);
    expect(state.identitySelectedEntity).toBeNull();
    last.resolve({ entity: { id: "A", name: "new" }, contacts: [{ id: "new" }] });
    await latest;
    first.resolve({ entity: { id: "A", name: "old" }, contacts: [] });
    await a;
    expect(state.identitySelectedEntity?.name).toBe("new");
    expect(state.identitySelectedEntityContacts).toEqual([{ id: "new" }]);
    expect(state.identityEntityDetailLoading).toBe(false);
  });

  it("retires a cleared group read before reopening the same group", async () => {
    const batch = deferred();
    const request = vi.fn()
      .mockReturnValueOnce(batch.promise)
      .mockRejectedValueOnce(new Error("stale members"))
      .mockResolvedValue({ group: { id: "g" }, members: [{ id: "new" }] });
    const state = createState(request);
    const old = loadIdentityGroupDetail(state, "g");
    expect(loadIdentityGroupDetail(state, " g ")).toBe(old);
    clearIdentityGroupDetail(state);
    await loadIdentityGroupDetail(state, "g");
    batch.resolve({ group: { id: "stale" } });
    await old;
    expect(state.identitySelectedGroup).toEqual({ id: "g" });
    expect(state.identityGroupMembers).toEqual([{ id: "new" }]);
    expect(state.identityPanelErrors).toEqual({});
  });

  it("drops old client data and errors without clearing the replacement's loading flags", async () => {
    const old = deferred();
    const next = deferred();
    const state = createState(async (method) => {
      if (method === "groups.members.list") throw new Error("stale members");
      return old.promise;
    });
    const surface = loadIdentitySurface(state);
    const group = loadIdentityGroupDetail(state, "g");
    const entity = loadIdentityEntityDetail(state, "e");
    state.client = createState(() => next.promise).client;
    const fresh = loadIdentitySurface(state);
    const detail = loadIdentityGroupDetail(state, "g");
    old.resolve({ entities: [{ id: "stale" }], group: { id: "stale" }, entity: { id: "e" } });
    await Promise.all([surface, group, entity]);
    expect(state.identitySelectedEntity).toBeNull();
    expect(state.identityEntityDetailLoading).toBe(false);
    expect(state.identityLoading).toBe(true);
    expect(state.identityGroupDetailLoading).toBe(true);
    expect(state.identityEntities).toEqual([]);
    expect(state.identitySelectedGroup).toBeNull();
    expect(state.identityPanelErrors).toEqual({});

    next.resolve({ entities: [{ id: "new" }], group: { id: "g" } });
    await Promise.all([fresh, detail]);
    expect(state.identityEntities).toEqual([{ id: "new" }]);
    expect(state.identitySelectedGroup).toEqual({ id: "g" });
    expect(state.identityLoading).toBe(false);
    expect(state.identityGroupDetailLoading).toBe(false);
  });

  it("discards disconnected results even without a newer request and permits retry", async () => {
    const request = vi.fn(async () => ({ entities: [{ id: "e" }], entity: { id: "e" } }));
    const state = createState(request);
    const surface = loadIdentitySurface(state);
    const detail = loadIdentityEntityDetail(state, "e");
    state.connected = false;
    await Promise.all([surface, detail]);
    expect(state.identityEntities).toEqual([]);
    expect(state.identitySelectedEntity).toBeNull();
    expect(state.identityLoading).toBe(false);
    expect(state.identityEntityDetailLoading).toBe(false);
    await loadIdentitySurface(state);
    expect(request).toHaveBeenCalledTimes(8);
    expect(state.identityError).toBe("Runtime not connected.");

    state.connected = true;
    await loadIdentitySurface(state);
    expect(state.identityEntities).toEqual([{ id: "e" }]);
    expect(state.identityError).toBeNull();
  });

  it("clears only the retried panel errors across concurrent surface and detail reads", async () => {
    let denied = true;
    const state = createState(async (method) => {
      if (denied && method === "acl.policies.list") throw new Error("policies denied");
      if (denied && method === "groups.members.list") throw new Error("members denied");
      return { policies: [{ id: "p" }], group: { id: "g" }, members: [{ id: "m" }] };
    });
    await Promise.all([loadIdentitySurface(state), loadIdentityGroupDetail(state, "g")]);
    expect(state.identityPanelErrors).toEqual({
      policies: "policies denied",
      groupMembers: "members denied",
    });
    expect(state.identitySelectedGroup).toEqual({ id: "g" });
    expect(state.identityError).toBeNull();

    denied = false;
    await loadIdentitySurface(state);
    expect(state.identityPanelErrors).toEqual({ groupMembers: "members denied" });
    expect(state.identityPolicies).toEqual([{ id: "p" }]);
    await loadIdentityGroupDetail(state, "g");
    expect(state.identityGroupMembers).toEqual([{ id: "m" }]);
    expect(state.identityPanelErrors).toEqual({});
  });

  it("loads canonical identity surfaces together", async () => {
    const request = vi.fn(async (method: string) => {
      switch (method) {
        case "entities.list":
          return { entities: [{ id: "entity-1", name: "Operator", type: "person" }] };
        case "contacts.list":
          return { contacts: [{ id: "contact-1", contact_name: "Operator" }] };
        case "channels.list":
          return { channels: [{ id: "channel-1", platform: "slack" }] };
        case "groups.list":
          return { groups: [{ id: "group-1", name: "Operators", member_count: 2 }] };
        case "acl.policies.list":
          return { policies: [{ id: "policy-1", name: "Allow Ops", enabled: true }] };
        case "entities.merge.candidates":
          return { candidates: [{ id: "merge-1", source_entity_id: "a", target_entity_id: "b" }] };
        default:
          throw new Error(`unexpected method: ${method}`);
      }
    });

    const state = createState(request);
    await loadIdentitySurface(state);

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "entities.list",
      "contacts.list",
      "channels.list",
      "groups.list",
      "acl.policies.list",
      "entities.merge.candidates",
    ]);
    expect(state.identityEntities).toHaveLength(1);
    expect(state.identityContacts).toHaveLength(1);
    expect(state.identityChannels).toHaveLength(1);
    expect(state.identityGroups).toHaveLength(1);
    expect(state.identityPolicies).toHaveLength(1);
    expect(state.identityMergeCandidates).toHaveLength(1);
    expect(state.identityError).toBeNull();
    expect(state.identityLoading).toBe(false);
  });

  it("approves without detail reads when nothing is selected", async () => {
    const request = vi.fn(async (method: string) => {
      switch (method) {
        case "entities.merge.resolve":
          return { candidate: { id: "merge-1", status: "approved" }, merged: true };
        case "entities.list":
          return { entities: [{ id: "entity-1", name: "Operator", type: "person" }] };
        case "contacts.list":
          return { contacts: [{ id: "contact-1", contact_name: "Operator" }] };
        case "channels.list":
          return { channels: [{ id: "channel-1", platform: "slack" }] };
        case "groups.list":
          return { groups: [{ id: "group-1", name: "Operators", member_count: 2 }] };
        case "acl.policies.list":
          return { policies: [{ id: "policy-1", name: "Allow Ops", enabled: true }] };
        case "entities.merge.candidates":
          return { candidates: [] };
        default:
          throw new Error(`unexpected method: ${method}`);
      }
    });

    const state = createState(request);
    await resolveIdentityMergeCandidate(state, "merge-1", "approved");

    expect(request.mock.calls).toEqual([
      ["entities.merge.resolve", { id: "merge-1", status: "approved" }],
      ["entities.list", { limit: 100 }],
      ["contacts.list", { limit: 100 }],
      ["channels.list", { limit: 100 }],
      ["groups.list", { limit: 100 }],
      ["acl.policies.list", {}],
      ["entities.merge.candidates", { limit: 100 }],
    ]);
    expect(state.identityMergeBusyId).toBeNull();
    expect(state.identityMergeCandidates).toEqual([]);
    expect(state.identityError).toBeNull();
  });

  it("loads entity detail with canonical contacts", async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      switch (method) {
        case "entities.get":
          return { entity: { id: "entity-1", name: "Operator", type: "person" } };
        case "contacts.list":
          expect(params).toEqual({ entity_id: "entity-1", limit: 200 });
          return {
            contacts: [
              {
                id: "contact-1",
                canonical_entity_id: "entity-1",
                observed_entity_id: "entity-1",
                platform: "imessage",
                contact_id: "synthetic-contact-1",
              },
            ],
          };
        default:
          throw new Error(`unexpected method: ${method}`);
      }
    });

    const state = createState(request);
    await loadIdentityEntityDetail(state, "entity-1");

    expect(state.identitySelectedEntityId).toBe("entity-1");
    expect(state.identitySelectedEntity?.name).toBe("Operator");
    expect(state.identitySelectedEntityContacts).toHaveLength(1);
    expect(state.identityEntityDetailLoading).toBe(false);
  });

  it("loads group detail with members", async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      switch (method) {
        case "groups.get":
          expect(params).toEqual({ id: "group-owner" });
          return { group: { id: "group-owner", name: "Owner", member_count: 2 } };
        case "groups.members.list":
          expect(params).toEqual({ group_id: "group-owner" });
          return {
            members: [
              {
                id: "member-1",
                group_id: "group-owner",
                entity_id: "entity-1",
                entity_name: "Operator",
                entity_type: "person",
                role: "owner",
              },
            ],
          };
        default:
          throw new Error(`unexpected method: ${method}`);
      }
    });

    const state = createState(request);
    await loadIdentityGroupDetail(state, "group-owner");

    expect(state.identitySelectedGroupId).toBe("group-owner");
    expect(state.identitySelectedGroup?.name).toBe("Owner");
    expect(state.identityGroupMembers).toHaveLength(1);
    expect(state.identityGroupDetailLoading).toBe(false);
  });

  it("clears selected identity detail", () => {
    const state = createState(vi.fn());
    state.identitySelectedEntityId = "entity-1";
    state.identitySelectedEntity = { id: "entity-1", name: "Operator" };
    state.identitySelectedEntityContacts = [{ id: "contact-1" }];
    state.identitySelectedGroupId = "group-owner";
    state.identitySelectedGroup = { id: "group-owner", name: "Owner" };
    state.identityGroupMembers = [{ id: "member-1" }];

    clearIdentityEntityDetail(state);
    clearIdentityGroupDetail(state);

    expect(state.identitySelectedEntityId).toBeNull();
    expect(state.identitySelectedEntity).toBeNull();
    expect(state.identitySelectedEntityContacts).toEqual([]);
    expect(state.identitySelectedGroupId).toBeNull();
    expect(state.identitySelectedGroup).toBeNull();
    expect(state.identityGroupMembers).toEqual([]);
  });
});
