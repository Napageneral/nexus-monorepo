import type { JobScriptContext } from "./runtime.js";
import { MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID } from "./runtime.js";
import { cohortTimingView, customerDigestView } from "./moonsleep-customer-cohort-timing-view.js";
import { MOONSLEEP_CUSTOMER_INPUTS_PROFILE } from "./moonsleep-customer-input-cursor.js";
import { MOONSLEEP_CUSTOMER_LOOP_PROFILE } from "./moonsleep-customer-loops-contract.js";
import {
  diffDigestViews,
  executeDigestPoll,
  DIGEST_POLL_CURSOR_METHODS as MOONSLEEP_DIGEST_POLL_CURSOR_METHODS,
  stableDigestView,
  type DigestPollKinds,
} from "./operations-digest-poll.js";

/**
 * A digest poll over one inspect focus whose answer is a table (cohort timing, node counts): the
 * shared operations digest poll bound to the Customer Operations profiles and inspect capability.
 * One job definition per input; the focus is job config.
 */
export const MOONSLEEP_CUSTOMER_DIGEST_POLL_RUNTIME_METHOD_ALLOWLIST: readonly string[] = [
  ...MOONSLEEP_DIGEST_POLL_CURSOR_METHODS,
  MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID,
].toSorted((a, b) => a.localeCompare(b));

export { cohortTimingView, diffDigestViews, stableDigestView };

/** The closed kinds of the two digest inputs. */
const DIGEST_KINDS: DigestPollKinds = {
  cohort_timing: {
    first_seen: "cohort_timing_first_seen",
    changed: "cohort_timing_changed",
  },
  node_counts: {
    first_seen: "node_counts_first_seen",
    changed: "node_counts_changed",
  },
};

export function executeMoonSleepCustomerDigestPoll(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  return executeDigestPoll(ctx, {
    loops: MOONSLEEP_CUSTOMER_LOOP_PROFILE,
    inputs: MOONSLEEP_CUSTOMER_INPUTS_PROFILE,
    inspectOperationId: MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID,
    inspectActorParam: "customer_entity_id",
    kinds: DIGEST_KINDS,
    agentLabel: "customer",
    // Cohort timing is digested as the timing this agent consumes, never the table's parcels.
    digestView: customerDigestView,
  });
}
