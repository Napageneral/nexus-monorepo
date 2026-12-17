import manifest from "../app.nexus.json" with { type: "json" };
import type { JobScriptContext } from "../jobs/runtime.js";
import { asObject, asString } from "../jobs/operations-values.js";
import {
  INTERNAL_MOONSLEEP_SUPPLY_INTAKE_JOB_NAME as intake,
  INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_NAME as situation,
} from "../jobs/moonsleep-supply-inputs-contract.js";
import { INTERNAL_MOONSLEEP_SUPPLY_TURN_JOB_NAME as turn } from "../jobs/moonsleep-supply-turn-contract.js";
import {
  MOONSLEEP_SUPPLY_AGENT_TURN_JOB_NAME as agentTurn,
  MOONSLEEP_SUPPLY_AGENT_DECISION_JOB_NAME as decision,
  MOONSLEEP_SUPPLY_AGENT_EVENTS_JOB_NAME as events,
} from "../jobs/moonsleep-supply-agent-contract.js";

type Name = keyof typeof manifest.definitions;
type Handler = (ctx: JobScriptContext) => Promise<Record<string, unknown>>;
const names: Name[] = [intake, situation, turn, agentTurn, decision, events];

// A package definition describes a candidate module, never a jobs.create request.
// No lifecycle hook takes a runtime client. Even deactivation before a failed upgrade
// must leave the internal owner's definitions, receipts and triggers exactly as found.
export async function checkInertPackage(ctx: { app: { id: string }; abortSignal: AbortSignal }) {
  ctx.abortSignal.throwIfAborted();
  if (
    ctx.app.id !== manifest.id ||
    Object.keys(manifest.definitions).length !== names.length ||
    names.some((name) => manifest.definitions[name]?.status !== "inactive")
  ) {
    throw new Error("Expected the inert Supply Operations package");
  }
}

function childTarget(name: Name, ctx: JobScriptContext, trigger: unknown) {
  const config = ctx.job.config;
  if (name === intake && trigger === "moonsleep_supply_intake_batch") return ctx.job.id;
  if (name === intake && trigger === "moonsleep_supply_message_admitted")
    return asString(config.situation_job_id);
  if (
    name === situation &&
    (trigger === "moonsleep_supply_situation_ready" ||
      trigger === "moonsleep_supply_situation_reread")
  )
    return asString(config.turn_job_id);
  if (name === events && trigger === "moonsleep_supply_agent_events")
    return asString(config.turn_job_id);
  if (name === agentTurn && trigger === "moonsleep_supply_agent_turn")
    return asString(config.decision_job_id);
  return null;
}

// The manifest is an inventory, not a grant. The worker must independently authorize
// every call and bind each configured child id to the reviewed definition at cutover.
export function supplyJob(name: Name, execute: Handler): Handler {
  const allowed = new Set(manifest.definitions[name].runtime_method_allowlist);
  return async (ctx) => {
    if (ctx.job.name !== name) throw new Error("Supply job name mismatch");
    const invoke: JobScriptContext["invoke"] = async (method, params) => {
      if (!allowed.has(method)) throw new Error(`Supply job refuses ${method}`);
      if (method === "jobs.invoke") {
        const target = childTarget(name, ctx, params.trigger_source);
        if (!target || params.job_id !== target || !asString(params.idempotency_key)) {
          throw new Error("Unrecognized supply admission");
        }
      }
      if (
        method === "agents.sessions.history" &&
        !asString(params.session_id).startsWith("session:moonsleep-supply-operations:")
      ) {
        throw new Error("Expected supply session history");
      }
      if (
        method === "agents.sessions.send" &&
        (params.deliver !== false ||
          asObject(params.runContext).no_effect !== true ||
          !asString(params.sessionId).startsWith("session:moonsleep-supply-operations:"))
      ) {
        throw new Error("Supply turns require a non-delivering reader session");
      }
      if (method === "moonsleep.supply_operations.inspect" && params.focus !== "inputs") {
        throw new Error("Expected the supply inputs health read");
      }
      return ctx.invoke(method, params);
    };
    const { job, run, now, abortSignal, input, log } = ctx;
    return execute({ job, run, now, abortSignal, input, log, invoke });
  };
}
