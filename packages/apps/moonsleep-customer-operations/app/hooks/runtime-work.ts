import { MOONSLEEP_CUSTOMER_INVESTIGATION_RUNTIME_METHOD_ALLOWLIST as INVESTIGATE } from "../jobs/moonsleep-customer-investigation.js";
import { INTERNAL_MOONSLEEP_CUSTOMER_INVESTIGATION_JOB_ID } from "../jobs/moonsleep-customer-investigation-contract.js";
import { MOONSLEEP_CUSTOMER_CLOSE_LOOPS_RUNTIME_METHOD_ALLOWLIST as CLOSE } from "../jobs/moonsleep-customer-close-loops.js";
import { MOONSLEEP_CUSTOMER_DIGEST_POLL_RUNTIME_METHOD_ALLOWLIST as DIGEST } from "../jobs/moonsleep-customer-digest-poll.js";
import { MOONSLEEP_CUSTOMER_SHOPIFY_POLL_RUNTIME_METHOD_ALLOWLIST as SHOPIFY } from "../jobs/moonsleep-customer-shopify-poll.js";
import { MOONSLEEP_CUSTOMER_WATCH_RUNTIME_METHOD_ALLOWLIST as WATCH_BASE } from "../jobs/moonsleep-customer-watch.js";
import { LOOP_RUNTIME_METHODS } from "../jobs/operations-loops.js";
import manifest from "../app.nexus.json" with { type: "json" };
import type { JobScriptContext, Row } from "../jobs/runtime.js";
import { MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID as INSPECT } from "../jobs/runtime.js";

export const work = manifest.definitions.runtimeWork;
export type JobName = keyof typeof work.jobs;

const INVESTIGATION = "moonsleep.customer_operations.investigate_no_effect_v1";
const WATCH = "moonsleep.customer_operations.watch_open_loops_v1";
const INTAKE = "moonsleep.customer_operations.intake_v1";

const REVIEW = "moonsleep.customer_operations.daily_review_v1";
const TURN = "moonsleep.customer_operations.agent_turn_v1";
const session = [
  "agents.sessions.history",
  "agents.sessions.send",
  "agents.wait",
  "jobs.list",
  "jobs.runs.get",
  "jobs.runs.list",
  "runtime.health",
];

// Existing operator grants, kept separate from the host capabilities still
// needed for extraction. Adding a grant to the manifest alone cannot widen them.
const grants: Record<JobName, readonly string[]> = {
  [INTAKE]: [
    "communications.messages.observe",
    "contacts.observe",
    "jobs.invoke",
    "jobs.runs.list",
    "records.get",
    ...LOOP_RUNTIME_METHODS,
  ],
  "moonsleep.customer_operations.build_situation_v1": [
    "communications.streams.get",
    "entities.get",
    "facets.attachments.get",
    "facets.attachments.list",
    "jobs.invoke",
    "jobs.runs.list",
    "records.get",
    INSPECT,
  ],
  [INVESTIGATION]: INVESTIGATE,
  [WATCH]: [...WATCH_BASE, "jobs.invoke", "jobs.runs.get"],
  "moonsleep.customer_operations.close_loops_v1": CLOSE,
  [REVIEW]: [...session, INSPECT, "moonsleep.customer_operations.inbox.list"],
  "moonsleep.customer_operations.cohort_timing_poll_v1": DIGEST,
  "moonsleep.customer_operations.node_counts_poll_v1": DIGEST,
  "moonsleep.customer_operations.shopify_poll_v1": SHOPIFY,
  "moonsleep.customer_operations.agent_draft_v1": ["jobs.runs.get"],
  "moonsleep.customer_operations.agent_events_v1": ["jobs.invoke", "jobs.runs.list"],
  [TURN]: [...session, INSPECT, "jobs.invoke"],
};
const binding = ["agents.sessions.bound.list", "agents.sessions.bound.ensure"];
const host: Partial<Record<JobName, string[]>> = {
  [INVESTIGATION]: binding,
  [REVIEW]: binding,
  [TURN]: [
    ...binding,
    "agents.sessions.bound.get",
    "agents.sessions.workspace.check",
    "agents.sessions.workspace.prepare",
    "agents.sessions.workspace.outbox",
    "agents.sessions.workspace.read_marker",
  ],
};

function same(actual: string[], expected: readonly string[]) {
  return JSON.stringify(actual) === JSON.stringify(expected.toSorted());
}

export function validateRuntimeWork(plan = work): void {
  const entries = Object.entries(plan.jobs);
  const scheduled = entries.filter(([, job]) => "schedule" in job);
  if (
    entries.length !== 12 ||
    scheduled.length !== 6 ||
    plan.subscriptions.length ||
    plan.paired_intake_subscription_count !== 8
  )
    throw new Error("unexpected runtime work");
  for (const [name, job] of entries) {
    if (
      !Object.hasOwn(grants, name) ||
      job.status !== "inactive" ||
      ("schedule" in job && job.schedule.enabled !== false) ||
      job.script_path !== "./jobs/index.ts" ||
      !job.runtime_method_allowlist.length
    ) {
      throw new Error("refusing active or unknown definition " + name);
    }
    const key = name as JobName;
    if (
      !same(job.runtime_method_allowlist, grants[key]) ||
      !same("required_host_methods" in job ? job.required_host_methods : [], host[key] ?? []) ||
      !same(
        "derived_records" in job ? job.derived_records : [],
        name === INTAKE ? ["lookup", "commit"] : [],
      )
    ) {
      throw new Error("unsafe worker grant for " + name);
    }
  }
}

// Stage 1 has no owned definitions or triggers. In particular old-version
// deactivate must never disable the incumbent's intake during upgrade. With
// zero lifecycle writes the rollback set is empty even on abort or validation failure.
export async function preserveRuntimeWork(ctx: { app: { id: string }; abortSignal: AbortSignal }) {
  ctx.abortSignal.throwIfAborted();
  if (ctx.app.id !== manifest.id) throw new Error("unexpected app owner");
  validateRuntimeWork();
}

export function scopedInvoke(name: JobName, ctx: JobScriptContext): JobScriptContext["invoke"] {
  const job = work.jobs[name];
  const methods = new Set([
    ...job.runtime_method_allowlist,
    ...("required_host_methods" in job ? job.required_host_methods : []),
  ]);
  const config = ctx.job.config;
  if (name === WATCH && !config.situation_job_id) {
    methods.delete("jobs.invoke");
    methods.delete("jobs.runs.get");
  }
  return async <T>(method: string, params: Row): Promise<T> => {
    if (!methods.has(method)) throw new Error(name + " refused runtime method " + method);
    if (method === "agents.sessions.send" && params.deliver !== false) {
      throw new Error("external delivery refused");
    }
    if (
      method === "agents.dispatch" &&
      (!Array.isArray(params.tool_allowlist) ||
        params.tool_allowlist.length !== 1 ||
        params.tool_allowlist[0] !== INSPECT ||
        params.role_config_id !== config.role_config_id)
    ) {
      throw new Error("investigator requires the bound inspect-only role");
    }
    if (method === "jobs.invoke") {
      const target = params.job_id;
      const targets: Partial<Record<JobName, unknown[]>> = {
        [INTAKE]: [ctx.job.id, config.situation_job_id],
        [WATCH]: [config.situation_job_id],
        "moonsleep.customer_operations.build_situation_v1": [
          config.investigation_job_id || INTERNAL_MOONSLEEP_CUSTOMER_INVESTIGATION_JOB_ID,
        ],
        "moonsleep.customer_operations.agent_turn_v1": [config.draft_job_id],
        "moonsleep.customer_operations.agent_events_v1": [config.turn_job_id],
      };
      if (typeof target !== "string" || !target || !targets[name]?.includes(target)) {
        throw new Error("unbound downstream job");
      }
    }
    return ctx.invoke<T>(method, params);
  };
}
