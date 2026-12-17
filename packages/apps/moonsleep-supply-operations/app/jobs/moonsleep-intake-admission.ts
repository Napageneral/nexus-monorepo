import type { JobScriptContext } from "./runtime.js";
import {
  ensureInputCursorFacetDefinition,
  readInputCursor,
  writeInputCursor,
  type OperationsInputsProfile,
} from "./operations-input-cursor.js";
import {
  loopConfigurationReceipt,
  type OperationsLoopProfile,
} from "./operations-loops-contract.js";
import { ensureLoopBasis } from "./operations-loops.js";
import { asString } from "./operations-values.js";

type Admission = { admitted: boolean; situationRunId: string | null; replayed: boolean };

// Core Graph writers wait for one advisory lock with a client checked out.
// The holder needs another client to revalidate the actor. Let only one local
// claim per domain enter at a time, before checkout. The create-only cursor
// still arbitrates across processes. Never hold this through jobs.invoke.
const claimWriters = new Map<string, Promise<Admission | null>>();

async function withClaimWriter(domain: string, claim: () => Promise<Admission | null>) {
  const previous = claimWriters.get(domain);
  // Even after a failure, the next caller must read the durable cursor for itself.
  const result = previous ? previous.then(claim, claim) : claim();
  claimWriters.set(domain, result);
  try {
    return await result;
  } finally {
    if (claimWriters.get(domain) === result) {
      claimWriters.delete(domain);
    }
  }
}

async function existingSituation(ctx: JobScriptContext, key: string) {
  // The job acceptance receipt is indexed by the caller's exact key. No builder
  // configuration, status, recent-run window or substring match is needed.
  const { runs } = await ctx.invoke<{ runs: { id: string }[] }>("jobs.runs.list", {
    idempotency_key: key,
    limit: 1,
  });
  if (!Array.isArray(runs) || (runs.length && !asString(runs[0]?.id))) {
    throw new Error("Invalid intake admission history");
  }
  return runs[0]?.id ?? null;
}

/**
 * Both modes arbitrate on one create-only input cursor AFTER per-record evidence.
 * Its identity survives actor changes. Only the same intake run may resume after
 * a lost acknowledgement: attempts share one output row, mailbox copies do not.
 */
export async function admitMoonSleepInput(
  ctx: JobScriptContext,
  options: {
    key: string;
    actor: string;
    profile: OperationsLoopProfile;
    inputs: OperationsInputsProfile;
    place?: boolean;
    trigger: "moonsleep_logical_message_admitted" | "moonsleep_supply_message_admitted";
    input: Record<string, unknown>;
  },
): Promise<Admission> {
  const { key, actor, profile } = options;
  // The Nex setting takes precedence over the staged package spelling.
  const { skip_inactive_situation_dispatch, skip_situation_dispatch } = ctx.job.config;
  const skip = (skip_inactive_situation_dispatch ?? skip_situation_dispatch) === true;
  const jobId = asString(ctx.job.config.situation_job_id);
  if (!skip && !jobId) {
    const domain = options.trigger === "moonsleep_logical_message_admitted" ? "customer" : "supply";
    throw Object.assign(
      new Error(`${domain} intake requires situation_job_id in job configuration`),
      { retryable: false },
    );
  }
  // The actor is the subject of the facet, never part of the deduplication key.
  const inputs = { ...options.inputs, cursorAttachmentId: () => key };
  const readOwner = async () => {
    const row = await readInputCursor(ctx.invoke, inputs, actor, key);
    if (!row) {
      return null;
    }
    const owner = asString(row.cursor.intake_run_id);
    if (row.attachment_id !== key || row.input !== key || !owner) {
      throw new Error("Invalid intake admission cursor");
    }
    return owner;
  };
  const situationRunId = await existingSituation(ctx, key);
  const claim = async (): Promise<Admission | null> => {
    const owner = await readOwner();
    if (situationRunId || (owner && owner !== ctx.run.id)) {
      return { admitted: owner === ctx.run.id, situationRunId, replayed: true };
    }
    if (!owner && !actor && skip) {
      throw new Error("Intake admission without dispatch requires a loop actor");
    }
    if (owner || !actor) {
      return null;
    }
    // Loop bookkeeping already registered this basis. Place mail opens no loop.
    const receipt = loopConfigurationReceipt(profile, actor);
    const basis = options.place
      ? await ensureLoopBasis(ctx.invoke, profile, actor)
      : {
          basis_type: "governed_configuration" as const,
          actor_entity_id: actor,
          policy_ref: profile.policyRef,
          reason: profile.policyReason,
          configuration_receipt_id: receipt.id,
          configuration_receipt_sha256: receipt.sha256,
        };
    await ensureInputCursorFacetDefinition(ctx.invoke, inputs, basis);
    try {
      const revision = await writeInputCursor(ctx.invoke, inputs, actor, key, {
        previous: null,
        cursor: { intake_run_id: ctx.run.id },
        digest: null,
        summary: {},
        updatedAt: Date.parse(ctx.run.created_at),
        basis,
        idempotencyKey: key,
      });
      if (revision !== 1) {
        throw new Error("Unconfirmed intake admission");
      }
    } catch (error) {
      // Concurrent create or lost reply. Never infer a winner from an error.
      const winner = await readOwner();
      if (!winner) {
        throw error;
      }
      if (winner !== ctx.run.id) {
        return {
          admitted: false,
          situationRunId: await existingSituation(ctx, key),
          replayed: true,
        };
      }
    }
    return null;
  };
  const prior =
    actor && !situationRunId ? await withClaimWriter(inputs.domainScope, claim) : await claim();
  if (prior) {
    return prior;
  }
  if (skip) {
    return { admitted: true, situationRunId: null, replayed: false };
  }

  // Legacy Customer installations without a loop actor still use the keyed job
  // acceptance as their only claim. Keep the original dispatch payload intact.
  try {
    const invoked = await ctx.invoke<{ run: { id: string }; replayed?: boolean }>("jobs.invoke", {
      job_id: jobId,
      trigger_source: options.trigger,
      input: options.input,
      max_attempts: 4,
      idempotency_key: key,
    });
    return {
      admitted: invoked.replayed !== true,
      situationRunId: invoked.run.id,
      replayed: invoked.replayed === true,
    };
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("idempotency_key_payload_mismatch"))) {
      throw error;
    }
    return { admitted: false, situationRunId: await existingSituation(ctx, key), replayed: true };
  }
}
