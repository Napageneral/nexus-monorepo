import type { JobScriptContext } from "./runtime.js";
import { MOONSLEEP_CUSTOMER_INPUTS_POLICY_VERSION } from "./moonsleep-customer-inputs-contract.js";
import { MOONSLEEP_CUSTOMER_LOOP_PROFILE } from "./moonsleep-customer-loops-contract.js";
import {
  executeCloseLoops,
  CLOSE_LOOPS_RUNTIME_METHODS as MOONSLEEP_CLOSE_LOOPS_RUNTIME_METHODS,
} from "./operations-close-loops.js";

/**
 * Close our loops whose subject starts with a prefix: the shared one-shot operator job bound to
 * the Customer Operations loop profile (see operations-close-loops.ts). Invoked by hand,
 * never scheduled, dry run first. No business effect.
 */
export const MOONSLEEP_CUSTOMER_CLOSE_LOOPS_RUNTIME_METHOD_ALLOWLIST: readonly string[] = [
  ...MOONSLEEP_CLOSE_LOOPS_RUNTIME_METHODS,
].toSorted((a, b) => a.localeCompare(b));

export function executeMoonSleepCustomerCloseLoops(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  return executeCloseLoops(ctx, {
    loops: MOONSLEEP_CUSTOMER_LOOP_PROFILE,
    policyVersion: MOONSLEEP_CUSTOMER_INPUTS_POLICY_VERSION,
  });
}
