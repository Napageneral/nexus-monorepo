import type { RuntimeBrowserClient } from "../runtime.ts";
import type { AgentsListResult } from "../types.ts";

export type AgentsState = {
  client: RuntimeBrowserClient | null;
  connected: boolean;
  agentsLoading: boolean;
  agentsError: string | null;
  agentsList: AgentsListResult | null;
  agentsSelectedId: string | null;
};

export async function loadAgents(state: AgentsState) {
  if (!state.client || !state.connected || state.agentsLoading) {
    return;
  }
  const client = state.client;
  state.agentsLoading = true;
  state.agentsError = null;
  try {
    const res = await client.request<AgentsListResult>("agents.list", {});
    if (state.client !== client || !state.connected) return;
    if (res) {
      state.agentsList = res;
      const selected = state.agentsSelectedId;
      const known = res.agents.some((entry) => entry.id === selected);
      if (!selected || !known) {
        state.agentsSelectedId = res.defaultId ?? res.agents[0]?.id ?? null;
      }
    }
  } catch (err) {
    if (state.client === client && state.connected) state.agentsError = String(err);
  } finally {
    state.agentsLoading = false;
  }
}

export function deriveAgentWorkspaceBindingId(name: string): string {
  const id = name.trim().toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return id.slice(0, 64) || "agent";
}

export async function createAgent(
  state: AgentsState,
  params: {
    name: string;
    model?: string;
    description?: string;
    memory?: string;
    workspace?: string;
    emoji?: string;
    avatar?: string;
  },
): Promise<string | null> {
  if (!state.client || !state.connected || state.agentsLoading) return null;
  const client = state.client;
  state.agentsLoading = true;
  state.agentsError = null;
  let result;
  try {
    result = await client.request<{ agentId?: string; id?: string }>("agents.create", params);
  } catch (err) {
    if (state.client === client && state.connected) {
      state.agentsError = err instanceof Error ? err.message : String(err);
    }
    return null;
  } finally {
    state.agentsLoading = false;
  }
  if (state.client !== client || !state.connected) return null;
  await loadAgents(state);
  return result?.agentId ?? result?.id ?? null;
}

async function changeAgent(
  state: AgentsState,
  request: (client: RuntimeBrowserClient) => Promise<unknown>,
): Promise<boolean> {
  if (!state.client || !state.connected) return false;
  try {
    await request(state.client);
    await loadAgents(state);
    return true;
  } catch (err) {
    state.agentsError = err instanceof Error ? err.message : String(err);
    return false;
  }
}

export function updateAgent(state: AgentsState, agentId: string, params: Record<string, unknown>): Promise<boolean> {
  return changeAgent(state, (client) => client.request("agents.update", { agentId, ...params }));
}

export function deleteAgent(state: AgentsState, agentId: string): Promise<boolean> {
  return changeAgent(state, (client) => client.request("agents.delete", { agentId }));
}
