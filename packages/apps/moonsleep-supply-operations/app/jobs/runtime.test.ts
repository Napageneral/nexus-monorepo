import { expect, it, vi } from "vitest";
import { sessionAccess, type JobScriptContext } from "./runtime.js";
import { ensureMoonSleepSupplyAgentSession } from "./moonsleep-supply-turn.js";
import { turnInputsSnapshot } from "./moonsleep-supply-agent.js";

const binding = {
  id: "session:moonsleep-supply-operations:main",
  entity_id: "reader",
  workspace_id: "supply",
  role_config_id: "inspect",
  model_config_id: "model",
  status: "active",
};
function context(invoke: JobScriptContext["invoke"]) {
  return {
    job: {
      id: "turn",
      name: "moonsleep.supply_operations.turn_v1",
      description: null,
      config: {
        agent_entity_id: "reader",
        workspace_id: "supply",
        role_config_id: "inspect",
        model_config_id: "model",
      },
    },
    run: { id: "run", created_at: new Date(0).toISOString(), trigger_source: null },
    now: new Date(0),
    input: {},
    abortSignal: new AbortController().signal,
    log: { warn: vi.fn(), info: vi.fn() },
    invoke,
  } satisfies JobScriptContext;
}

it("rolls the manager after 120 conversation messages using only roles", async () => {
  const invoke = vi.fn(async (method, params) => {
    switch (method) {
      case "moonsleep.supply_operations.sessions.list":
        return { sessions: [binding] };
      case "moonsleep.supply_operations.sessions.roles":
        return { roles: Array(120).fill("assistant") };
      case "moonsleep.supply_operations.sessions.bind":
        return { session_id: params.session.id };
      default:
        throw new Error(method);
    }
  });
  const session = await ensureMoonSleepSupplyAgentSession({
    store: sessionAccess(context(invoke as JobScriptContext["invoke"])),
    agentEntityId: "reader",
    workspaceId: "supply",
    roleConfigId: "inspect",
    modelConfigId: "model",
    nowMs: 100,
  });
  expect(session).toBe(binding.id + ":2");
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("refuses a different workspace, an unreviewed role and a mismatched binding receipt", async () => {
  const invoke = vi.fn().mockResolvedValue({ session_id: "wrong" });
  const access = sessionAccess(context(invoke));
  await expect(access.upsertAgentSession({ ...binding, workspace_id: "other" })).rejects.toThrow(
    "owner",
  );
  await expect(access.upsertAgentSession({ ...binding, role_config_id: "sender" })).rejects.toThrow(
    "reader",
  );
  expect(invoke).not.toHaveBeenCalled();
  await expect(access.upsertAgentSession({ ...binding, extra: "omit" })).rejects.toThrow(
    "mismatch",
  );
  expect(invoke.mock.calls[0][1].session).not.toHaveProperty("extra");
});

it("does not start a turn on a missing snapshot receipt", async () => {
  const invoke = vi.fn().mockResolvedValueOnce({ inputs: null }).mockResolvedValueOnce({});
  await expect(
    turnInputsSnapshot(context(invoke), async () => ({ read: "ok", note: "", stalled: [] })),
  ).rejects.toThrow("not sealed");
});
