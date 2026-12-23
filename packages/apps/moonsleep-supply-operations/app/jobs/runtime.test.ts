import { expect, it, vi } from "vitest";
import { turnInputsSnapshot } from "./moonsleep-supply-agent.js";
import { sessionAccess, type JobScriptContext } from "./runtime.js";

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

it("refuses missing listings and foreign sessions returned by the owner", async () => {
  const query = { workspace_id: "supply", entity_id: "reader", limit: 1000 };
  const invoke = vi.fn().mockResolvedValueOnce({});
  const access = sessionAccess(context(invoke));
  await expect(access.listAgentSessions(query)).rejects.toThrow("Missing supply sessions");
  for (const patch of [{ id: "foreign" }, { entity_id: "other" }, { workspace_id: "other" }]) {
    invoke.mockResolvedValueOnce({ sessions: [{ ...binding, ...patch }] });
    await expect(access.listAgentSessions(query)).rejects.toThrow("owner");
  }
});

it("never replaces a corrupt snapshot with a fresh read", async () => {
  const read = vi.fn();
  const invoke = vi.fn().mockResolvedValueOnce({ inputs: { stalled: [] } });
  await expect(turnInputsSnapshot(context(invoke), read)).rejects.toThrow("Invalid Supply inputs");
  expect(read).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(1);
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
