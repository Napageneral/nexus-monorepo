import type { JobScriptContext } from "./runtime.js";
import type { MoonSleepLoopBasis } from "./moonsleep-customer-loops.js";
import {
  MOONSLEEP_CUSTOMER_INPUTS_POLICY_VERSION,
  MOONSLEEP_INPUT_CURSOR_ATTRIBUTES,
  MOONSLEEP_INPUT_CURSOR_FACET_ID,
  MOONSLEEP_INPUT_CURSOR_FACET_VERSION,
  MOONSLEEP_INPUT_CURSOR_SLOT,
  moonSleepInputCursorAttachmentId,
} from "./moonsleep-customer-inputs-contract.js";
import {
  MOONSLEEP_LOOP_OWNER_PACKAGE,
  MOONSLEEP_LOOP_STATE_DOMAIN_SCOPE,
} from "./moonsleep-customer-loops-contract.js";
import {
  ensureInputCursorFacetDefinition,
  readInputCursor,
  writeInputCursor,
  type InputCursor,
  type OperationsInputsProfile,
} from "./operations-input-cursor.js";

/**
 * Cursor and digest state of one polled Customer Operations input, kept as a facet on the loop
 * actor Entity: the shared operations cursor bound to the customer inputs profile.
 */
export type MoonSleepInputCursor = InputCursor;

/** The Customer Operations agent's inputs profile: the cursor facet the shared polls write. */
export const MOONSLEEP_CUSTOMER_INPUTS_PROFILE: OperationsInputsProfile = {
  policyVersion: MOONSLEEP_CUSTOMER_INPUTS_POLICY_VERSION,
  domainScope: MOONSLEEP_LOOP_STATE_DOMAIN_SCOPE,
  ownerPackage: MOONSLEEP_LOOP_OWNER_PACKAGE,
  cursorFacet: {
    id: MOONSLEEP_INPUT_CURSOR_FACET_ID,
    version: MOONSLEEP_INPUT_CURSOR_FACET_VERSION,
    slot: MOONSLEEP_INPUT_CURSOR_SLOT,
    name: "Customer Operations input cursor",
    attributes: MOONSLEEP_INPUT_CURSOR_ATTRIBUTES,
  },
  cursorAttachmentId: moonSleepInputCursorAttachmentId,
};

type Invoke = JobScriptContext["invoke"];

export function ensureMoonSleepInputCursorFacetDefinition(
  invoke: Invoke,
  basis: MoonSleepLoopBasis,
): Promise<void> {
  return ensureInputCursorFacetDefinition(invoke, MOONSLEEP_CUSTOMER_INPUTS_PROFILE, basis);
}

export function readMoonSleepInputCursor(
  invoke: Invoke,
  actorEntityId: string,
  input: string,
): Promise<MoonSleepInputCursor | null> {
  return readInputCursor(invoke, MOONSLEEP_CUSTOMER_INPUTS_PROFILE, actorEntityId, input);
}

export function writeMoonSleepInputCursor(
  invoke: Invoke,
  actorEntityId: string,
  input: string,
  params: {
    previous: MoonSleepInputCursor | null;
    cursor: Record<string, unknown>;
    digest: string | null;
    summary: Record<string, unknown>;
    updatedAt: number;
    basis: MoonSleepLoopBasis;
    idempotencyKey: string;
  },
): Promise<number | null> {
  return writeInputCursor(invoke, MOONSLEEP_CUSTOMER_INPUTS_PROFILE, actorEntityId, input, params);
}
