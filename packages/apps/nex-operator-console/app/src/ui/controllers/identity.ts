export type IdentityEntity = {
  id: string;
  name?: string | null;
  type?: string | null;
  origin?: string | null;
  is_user?: boolean;
  is_agent?: boolean;
  created_at?: number | null;
  updated_at?: number | null;
};

export type IdentityContact = {
  id: string;
  entity_id?: string | null;
  observed_entity_id?: string | null;
  canonical_entity_id?: string | null;
  platform?: string | null;
  contact_id?: string | null;
  contact_name?: string | null;
  origin?: string | null;
  created_at?: number | null;
};

export type IdentityChannel = {
  id: string;
  platform?: string | null;
  connection_id?: string | null;
  space_name?: string | null;
  container_id?: string | null;
  container_kind?: string | null;
  container_name?: string | null;
  thread_id?: string | null;
  thread_name?: string | null;
  created_at?: number | null;
};

export type IdentityGroup = {
  id: string;
  name?: string | null;
  description?: string | null;
  parent_group_id?: string | null;
  member_count?: number | null;
  created_at?: number | null;
  updated_at?: number | null;
};

export type IdentityGroupMember = {
  id: string;
  group_id?: string | null;
  entity_id?: string | null;
  role?: string | null;
  entity_name?: string | null;
  entity_type?: string | null;
  created_at?: number | null;
  updated_at?: number | null;
};

export type IdentityPolicy = {
  id: string;
  name?: string | null;
  description?: string | null;
  effect?: string | null;
  priority?: number | null;
  is_builtin?: boolean;
  enabled?: boolean;
};

export type IdentityMergeCandidate = {
  id: string;
  source_entity_id?: string | null;
  target_entity_id?: string | null;
  confidence?: number | null;
  reason?: string | null;
  status?: string | null;
  created_at?: number | null;
};

type IdentityClient = { request: <T>(method: string, params?: unknown) => Promise<T> };

type IdentityPanel =
  | "entities" | "contacts" | "channels" | "groups" | "policies" | "mergeCandidates"
  | "entity" | "entityContacts" | "group" | "groupMembers";

type IdentityState = {
  client: IdentityClient | null;
  connected?: boolean;
  identityLoading: boolean;
  identityError: string | null;
  identityPanelErrors?: Partial<Record<IdentityPanel, string>>;
  identityMergeBusyId: string | null;
  identityEntities: IdentityEntity[];
  identityContacts: IdentityContact[];
  identityChannels: IdentityChannel[];
  identityGroups: IdentityGroup[];
  identityPolicies: IdentityPolicy[];
  identityMergeCandidates: IdentityMergeCandidate[];
  identitySelectedEntityId?: string | null;
  identitySelectedEntity?: IdentityEntity | null;
  identitySelectedEntityContacts?: IdentityContact[];
  identityEntityDetailLoading?: boolean;
  identitySelectedGroupId?: string | null;
  identitySelectedGroup?: IdentityGroup | null;
  identityGroupMembers?: IdentityGroupMember[];
  identityGroupDetailLoading?: boolean;
  requestUpdate?: () => void;
};

type LoadingFlag = "identityLoading" | "identityEntityDetailLoading" | "identityGroupDetailLoading";
type PendingRead = { client: IdentityClient; key: string; promise: Promise<void> };
const pending = new WeakMap<IdentityState, Partial<Record<LoadingFlag, PendingRead>>>();
const busyMerge = new WeakMap<IdentityState, symbol>();

function hasClient(state: IdentityState): state is IdentityState & { client: IdentityClient } {
  if (state.client && state.connected !== false) return true;
  const reads = pending.get(state);
  if (reads) {
    for (const flag of Object.keys(reads) as LoadingFlag[]) {
      delete reads[flag];
      state[flag] = false;
    }
    pending.delete(state);
  }
  state.identityError = "Runtime not connected.";
  return false;
}

function panelValue<T>(state: IdentityState, panel: IdentityPanel, result: PromiseSettledResult<T>) {
  const errors = (state.identityPanelErrors ??= {});
  if (result.status === "rejected") {
    errors[panel] = result.reason instanceof Error ? result.reason.message : String(result.reason);
    return undefined;
  }
  delete errors[panel];
  return result.value;
}

function readIdentity(
  state: IdentityState,
  flag: LoadingFlag,
  key: string,
  run: (client: IdentityClient, current: () => boolean) => Promise<void>,
): Promise<void> {
  if (!hasClient(state)) return Promise.resolve();

  const client = state.client;
  const reads = pending.get(state) ?? {};
  pending.set(state, reads);
  const previous = reads[flag];
  if (previous?.client === client && previous.key === key) return previous.promise;

  const current = (): boolean =>
    reads[flag] === read && state.client === client && state.connected !== false;
  const read: PendingRead = {
    client,
    key,
    promise: run(client, current)
      .catch((error) => {
        if (current()) state.identityError = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        if (reads[flag] !== read) return;
        delete reads[flag];
        state[flag] = false;
        if (flag !== "identityLoading") state.requestUpdate?.();
      }),
  };
  reads[flag] = read;
  state[flag] = true;
  if (flag !== "identityLoading") state.requestUpdate?.();
  return read.promise;
}

export function loadIdentitySurface(state: IdentityState) {
  return readIdentity(state, "identityLoading", "", async (client, current) => {
    state.identityError = null;
    const results = await Promise.allSettled([
      client.request<{ entities?: IdentityEntity[] }>("entities.list", { limit: 100 }),
      client.request<{ contacts?: IdentityContact[] }>("contacts.list", { limit: 100 }),
      client.request<{ channels?: IdentityChannel[] }>("channels.list", { limit: 100 }),
      client.request<{ groups?: IdentityGroup[] }>("groups.list", { limit: 100 }),
      client.request<{ policies?: IdentityPolicy[] }>("acl.policies.list", {}),
      client.request<{ candidates?: IdentityMergeCandidate[] }>("entities.merge.candidates", {
        limit: 100,
      }),
    ]);

    if (!current()) return;
    const [entities, contacts, channels, groups, policies, merges] = results;
    state.identityEntities = panelValue(state, "entities", entities)?.entities ?? [];
    state.identityContacts = panelValue(state, "contacts", contacts)?.contacts ?? [];
    state.identityChannels = panelValue(state, "channels", channels)?.channels ?? [];
    state.identityGroups = panelValue(state, "groups", groups)?.groups ?? [];
    state.identityPolicies = panelValue(state, "policies", policies)?.policies ?? [];
    state.identityMergeCandidates = panelValue(state, "mergeCandidates", merges)?.candidates ?? [];

    // A page-level error replaces every table, including successful ones.
    if (results.every((result) => result.status === "rejected")) {
      state.identityError = "Unable to load any identity panels.";
    }
  });
}

export async function resolveIdentityMergeCandidate(
  state: IdentityState,
  id: string,
  status: "approved" | "rejected",
) {
  if (!hasClient(state)) return;

  const trimmed = id.trim();
  if (!trimmed) {
    return;
  }

  const client = state.client;
  const merge = Symbol();
  busyMerge.set(state, merge);
  state.identityMergeBusyId = trimmed;
  state.identityError = null;
  try {
    await client.request("entities.merge.resolve", { id: trimmed, status });
    if (state.client !== client || state.connected === false) return;
    // Retire pre-merge reads before the loaders can coalesce with them.
    delete pending.get(state)?.identityLoading;
    if (status === "rejected") {
      await loadIdentitySurface(state);
      return;
    }

    resetEntityDetail(state);
    resetGroupDetail(state);
    await Promise.all([
      loadIdentitySurface(state),
      state.identitySelectedEntityId && loadIdentityEntityDetail(state, state.identitySelectedEntityId),
      state.identitySelectedGroupId && loadIdentityGroupDetail(state, state.identitySelectedGroupId),
    ]);
  } catch (error) {
    if (state.client === client && state.connected !== false) {
      state.identityError = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (busyMerge.get(state) === merge) {
      busyMerge.delete(state);
      if (state.identityMergeBusyId === trimmed) state.identityMergeBusyId = null;
    }
  }
}

function resetEntityDetail(state: IdentityState) {
  delete pending.get(state)?.identityEntityDetailLoading;
  delete state.identityPanelErrors?.entity;
  delete state.identityPanelErrors?.entityContacts;
  state.identitySelectedEntity = null;
  state.identitySelectedEntityContacts = [];
  state.identityEntityDetailLoading = false;
}

export function clearIdentityEntityDetail(state: IdentityState) {
  state.identitySelectedEntityId = null;
  resetEntityDetail(state);
  state.requestUpdate?.();
}

export function loadIdentityEntityDetail(state: IdentityState, id: string) {
  return loadIdentityDetail(state, id, "entity");
}

function resetGroupDetail(state: IdentityState) {
  delete pending.get(state)?.identityGroupDetailLoading;
  delete state.identityPanelErrors?.group;
  delete state.identityPanelErrors?.groupMembers;
  state.identitySelectedGroup = null;
  state.identityGroupMembers = [];
  state.identityGroupDetailLoading = false;
}

export function clearIdentityGroupDetail(state: IdentityState) {
  state.identitySelectedGroupId = null;
  resetGroupDetail(state);
  state.requestUpdate?.();
}

export function loadIdentityGroupDetail(state: IdentityState, id: string) {
  return loadIdentityDetail(state, id, "group");
}

function loadIdentityDetail(state: IdentityState, id: string, target: "entity" | "group") {
  const trimmed = id.trim();
  if (!trimmed) {
    if (target === "entity") clearIdentityEntityDetail(state);
    else clearIdentityGroupDetail(state);
    return Promise.resolve();
  }

  const selected = target === "entity" ? "identitySelectedEntityId" : "identitySelectedGroupId";
  const loading = target === "entity" ? "identityEntityDetailLoading" : "identityGroupDetailLoading";
  return readIdentity(state, loading, trimmed, async (client, current) => {
    state[selected] = trimmed;
    if (target === "entity") {
      const [entityRes, contactsRes] = await Promise.allSettled([
        client.request<{ entity?: IdentityEntity }>("entities.get", { id: trimmed }),
        client.request<{ contacts?: IdentityContact[] }>("contacts.list", {
          entity_id: trimmed,
          limit: 200,
        }),
      ]);
      if (!current() || state[selected] !== trimmed) return;
      state.identitySelectedEntity = panelValue(state, "entity", entityRes)?.entity ?? null;
      state.identitySelectedEntityContacts =
        panelValue(state, "entityContacts", contactsRes)?.contacts ?? [];
    } else {
      const [groupRes, membersRes] = await Promise.allSettled([
        client.request<{ group?: IdentityGroup }>("groups.get", { id: trimmed }),
        client.request<{ members?: IdentityGroupMember[] }>("groups.members.list", {
          group_id: trimmed,
        }),
      ]);
      if (!current() || state[selected] !== trimmed) return;
      state.identitySelectedGroup = panelValue(state, "group", groupRes)?.group ?? null;
      state.identityGroupMembers =
        panelValue(state, "groupMembers", membersRes)?.members ?? [];
    }
  });
}
