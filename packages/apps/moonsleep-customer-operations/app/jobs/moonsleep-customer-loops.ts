import type { JobScriptContext } from "./runtime.js";
import {
  MOONSLEEP_CUSTOMER_LOOP_PROFILE,
  type MoonSleepCounterpartyClass,
  type MoonSleepLoopBall,
} from "./moonsleep-customer-loops-contract.js";
import {
  ensureLoopBasis,
  ensureLoopStateFacetDefinition,
  loopStateAttachmentId,
  LOOP_RUNTIME_METHODS as MOONSLEEP_LOOP_RUNTIME_METHODS,
  mergeLoopEvent,
  readLoopState,
  recordLoopEvent,
  updateLoopState,
  type LoopBasis,
  type LoopEventInput,
  type LoopEventResult,
  type LoopState,
  type LoopStatePatch,
} from "./operations-loops.js";

/**
 * Loop bookkeeping on the Core Graph for Customer Operations: the shared operations substrate
 * (operations-loops.ts) bound to the Customer Operations loop profile. Called by the
 * intake (open or update a loop on every non-noise message), the polls and the investigation
 * (record triage and who acts next). Every call is idempotent per source record or turn. Nothing here
 * is a business effect. A failure here is reported on the job output and never blocks admission.
 */
export { MOONSLEEP_LOOP_RUNTIME_METHODS };

type Invoke = JobScriptContext["invoke"];

export type MoonSleepLoopBasis = LoopBasis;
export type MoonSleepLoopState = LoopState<MoonSleepCounterpartyClass, MoonSleepLoopBall>;
export type MoonSleepLoopEventInput = LoopEventInput<MoonSleepCounterpartyClass>;
export type MoonSleepLoopEventResult = LoopEventResult<
  MoonSleepCounterpartyClass,
  MoonSleepLoopBall
>;
export type MoonSleepLoopStatePatch = LoopStatePatch<MoonSleepCounterpartyClass, MoonSleepLoopBall>;

const PROFILE = MOONSLEEP_CUSTOMER_LOOP_PROFILE;

/** The one governed-configuration receipt every loop write cites; registered once, replayed after. */
export function ensureMoonSleepLoopBasis(
  invoke: Invoke,
  actorEntityId: string,
): Promise<MoonSleepLoopBasis> {
  return ensureLoopBasis(invoke, PROFILE, actorEntityId);
}

/** The state facet definition, registered once per version. */
export function ensureMoonSleepLoopStateFacetDefinition(
  invoke: Invoke,
  basis: MoonSleepLoopBasis,
): Promise<void> {
  return ensureLoopStateFacetDefinition(invoke, PROFILE, basis);
}

/** The one state attachment a loop has; its id is deterministic so it is read by id. */
export const moonSleepLoopStateAttachmentId = loopStateAttachmentId;

/** Current working state, or null when the loop has none yet. */
export function readMoonSleepLoopState(
  invoke: Invoke,
  loopId: string,
): Promise<MoonSleepLoopState | null> {
  return readLoopState(invoke, PROFILE, loopId);
}

/** Fold one message into the loop state. Pure. */
export function mergeMoonSleepLoopEvent(
  previous: MoonSleepLoopState | null,
  input: MoonSleepLoopEventInput,
  counterpartyClass: MoonSleepCounterpartyClass,
  loopId: string,
): MoonSleepLoopState {
  return mergeLoopEvent(PROFILE, previous, input, counterpartyClass, loopId);
}

/** Open the loop for a message or update it; idempotent per record id in any order. */
export function recordMoonSleepLoopEvent(
  ctx: Pick<JobScriptContext, "invoke">,
  input: MoonSleepLoopEventInput,
): Promise<MoonSleepLoopEventResult> {
  return recordLoopEvent(ctx, PROFILE, input);
}

/** Record what a turn learned on the loop. Idempotent per run. */
export function updateMoonSleepLoopState(
  ctx: Pick<JobScriptContext, "invoke">,
  params: {
    loopId: string;
    agentEntityId: string;
    patch: MoonSleepLoopStatePatch;
    evidenceRecordId: string;
    idempotencyKey: string;
  },
): Promise<MoonSleepLoopState | null> {
  return updateLoopState(ctx, PROFILE, params);
}
