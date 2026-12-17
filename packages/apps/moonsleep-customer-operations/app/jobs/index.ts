import { scopedInvoke, validateRuntimeWork, work, type JobName } from "../hooks/runtime-work.js";
import type { JobScriptContext, Row } from "./runtime.js";
import {
  executeMoonSleepCustomerIntake,
  executeMoonSleepCustomerSituation,
} from "./moonsleep-customer-intake.js";
import { executeMoonSleepCustomerInvestigation } from "./moonsleep-customer-investigation.js";
import { executeMoonSleepCustomerWatch } from "./moonsleep-customer-watch.js";
import { executeMoonSleepCustomerCloseLoops } from "./moonsleep-customer-close-loops.js";
import { executeMoonSleepCustomerDailyReview } from "./moonsleep-customer-daily-review.js";
import { executeMoonSleepCustomerDigestPoll } from "./moonsleep-customer-digest-poll.js";
import { executeMoonSleepCustomerShopifyPoll } from "./moonsleep-customer-shopify-poll.js";
import {
  executeMoonSleepCustomerAgentDraft,
  executeMoonSleepCustomerAgentEvents,
  executeMoonSleepCustomerAgentTurn,
} from "./moonsleep-customer-agent.js";

const handlers: Record<JobName, (ctx: JobScriptContext) => Promise<Row>> = {
  "moonsleep.customer_operations.intake_v1": executeMoonSleepCustomerIntake,
  "moonsleep.customer_operations.build_situation_v1": executeMoonSleepCustomerSituation,
  "moonsleep.customer_operations.investigate_no_effect_v1": executeMoonSleepCustomerInvestigation,
  "moonsleep.customer_operations.watch_open_loops_v1": executeMoonSleepCustomerWatch,
  "moonsleep.customer_operations.close_loops_v1": executeMoonSleepCustomerCloseLoops,
  "moonsleep.customer_operations.daily_review_v1": executeMoonSleepCustomerDailyReview,
  "moonsleep.customer_operations.cohort_timing_poll_v1": executeMoonSleepCustomerDigestPoll,
  "moonsleep.customer_operations.node_counts_poll_v1": executeMoonSleepCustomerDigestPoll,
  "moonsleep.customer_operations.shopify_poll_v1": executeMoonSleepCustomerShopifyPoll,
  "moonsleep.customer_operations.agent_draft_v1": executeMoonSleepCustomerAgentDraft,
  "moonsleep.customer_operations.agent_events_v1": executeMoonSleepCustomerAgentEvents,
  "moonsleep.customer_operations.agent_turn_v1": executeMoonSleepCustomerAgentTurn,
};

// One module script. The worker's definition selects the job, never the event payload.
export default async function execute(ctx: JobScriptContext): Promise<Row> {
  validateRuntimeWork();
  const name = ctx.job.name as JobName;
  if (!Object.hasOwn(handlers, name)) throw new Error("unknown Customer Operations job");
  if (
    Object.keys(ctx.job.config).some((key) =>
      /^(database_url|postgres(?:ql)?_url|dsn|pgpassword|db_password|database_secret)$/i.test(key),
    )
  ) {
    throw new Error("database credentials are not job configuration");
  }
  const definition = work.jobs[name];
  const defaults = "config" in definition ? definition.config : {};
  if ("input" in defaults) {
    for (const [key, value] of Object.entries(defaults)) {
      if (Object.hasOwn(ctx.job.config, key) && ctx.job.config[key] !== value) {
        throw new Error("digest job and input do not match");
      }
    }
  }
  if (
    ["decided_by", "approved_by", "approval", "approve", "vector"].some((key) =>
      Object.hasOwn(ctx.input, key),
    )
  ) {
    throw new Error("jobs cannot approve proposals");
  }
  const { job, input, run, execution, log, now, abortSignal } = ctx;
  abortSignal.throwIfAborted();
  const denied = async (): Promise<never> => {
    throw new Error("derived record access refused");
  };
  return handlers[name]({
    job: { ...job, config: { ...defaults, ...job.config } },
    input,
    run,
    execution,
    log,
    now,
    abortSignal,
    invoke: scopedInvoke(name, ctx),
    derivedRecords:
      "derived_records" in definition ? ctx.derivedRecords : { lookup: denied, commit: denied },
  });
}
