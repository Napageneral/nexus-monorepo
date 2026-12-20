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
  state.agentsLoading = true;
  state.agentsError = null;
  try {
    const res = await state.client.request<AgentsListResult>("agents.list", {});
    if (res) {
      state.agentsList = res;
      const selected = state.agentsSelectedId;
      const known = res.agents.some((entry) => entry.id === selected);
      if (!selected || !known) {
        state.agentsSelectedId = res.defaultId ?? res.agents[0]?.id ?? null;
      }
    }
  } catch (err) {
    state.agentsError = String(err);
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
  state: AgentsState & { agentsLoading: boolean },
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
  if (!state.client || !state.connected) return null;
  try {
    state.agentsLoading = true;
    const result = await state.client.request<{ agentId?: string; id?: string }>("agents.create", params);
    state.agentsLoading = false; // reset before refresh so loadAgents doesn't bail
    await loadAgents(state);
    return result?.agentId ?? result?.id ?? null;
  } catch (err) {
    state.agentsError = err instanceof Error ? err.message : String(err);
    return null;
  } finally {
    state.agentsLoading = false;
  }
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
