import type { JobScriptContext } from "./runtime.js";
import type { OperationsLoopProfile } from "./operations-loops-contract.js";
import { loopActorEntityId } from "./operations-loops-contract.js";
import {
  ensureLoopBasis,
  listLoopStates,
  readLoopState,
  writeLoopState,
} from "./operations-loops.js";
import { asObject, asString, asNumber, errorMessage } from "./operations-values.js";

/** Manual prefix close. The watch and review read the state facet without loop read access. */
export const CLOSE_LOOPS_RUNTIME_METHODS = [
  "facets.attachments.get",
  "facets.attachments.list",
  "facets.attachments.revise",
  "graph.configurations.register",
  "loops.get",
  "loops.transition",
] as const;

const DEFAULT_MAX_LOOPS = 200;

export async function executeCloseLoops(
  ctx: JobScriptContext,
  deps: { loops: OperationsLoopProfile; policyVersion: string },
): Promise<Record<string, unknown>> {
  const profile = deps.loops;
  const config = asObject(ctx.job.config);
  const input = asObject(ctx.input);
  const actor = loopActorEntityId(config);
  const subjectPrefix = asString(input.subject_prefix) || asString(config.subject_prefix);
  const resolution = asString(input.resolution) || asString(config.resolution) || "withdrawn";
  const dryRun = input.dry_run !== false;
  if (!actor || !subjectPrefix) {
    throw Object.assign(
      new Error(
        "close loops requires loop_actor_entity_id in the job configuration and a subject_prefix",
      ),
      { retryable: false },
    );
  }
  if (!["answered", "withdrawn", "duplicate", "otherwise_resolved"].includes(resolution)) {
    throw Object.assign(new Error(`unknown loop resolution ${resolution}`), {
      retryable: false,
    });
  }
  const maxLoops = input.max_loops === undefined ? DEFAULT_MAX_LOOPS : Number(input.max_loops);
  if (!Number.isSafeInteger(maxLoops) || maxLoops < 1) {
    throw Object.assign(new Error("max_loops must be a positive integer"), { retryable: false });
  }
  const invoke = ctx.invoke;
  const now = ctx.now.getTime();
  const { states } = await listLoopStates(invoke, profile);
  const matches = states
    .filter(({ state }) => state.state === "open" && state.subject.startsWith(subjectPrefix))
    .slice(0, maxLoops);
  const closed: string[] = [];
  const errors: string[] = [];
  if (!dryRun && matches.length) {
    const basis = await ensureLoopBasis(invoke, profile, actor);
    for (const { loopId, state, updatedAt } of matches) {
      try {
        const got = asObject(await invoke("loops.get", { id: loopId }));
        const loop = asObject(got.loop);
        const revision = asNumber(loop.revision);
        const current = await readLoopState(invoke, profile, loopId);
        if (
          !current ||
          current.attachment_id !== state.attachment_id ||
          current.attachment_revision !== state.attachment_revision ||
          current.state !== "open" ||
          !current.last_event_record_id ||
          current.last_event_record_id !== state.last_event_record_id ||
          current.subject !== state.subject ||
          loop.id !== loopId ||
          revision === null ||
          !Number.isSafeInteger(revision) ||
          revision < 1
        ) {
          throw new Error("Loop or working state changed since selection");
        }
        if (loop.lifecycle_state === "open") {
          const result = asObject(
            await invoke("loops.transition", {
              id: loopId,
              expected_revision: revision,
              target_state: "closed",
              operations_state: {
                expected_revision: current.attachment_revision,
                last_event_record_id: current.last_event_record_id,
                idempotency_key: `${loopId}:close-state:${deps.policyVersion}`,
              },
              closed_at: now,
              closure_basis: {
                resolution,
                observation_id: null,
                configuration_receipt_id: basis.configuration_receipt_id,
              },
              basis,
              idempotency_key: `${loopId}:close:${deps.policyVersion}`,
            }),
          );
          const transitioned = asObject(result.loop);
          if (
            transitioned.id !== loopId ||
            transitioned.lifecycle_state !== "closed" ||
            transitioned.revision !== revision + 1
          ) {
            throw new Error("Loop closure was not confirmed");
          }
        } else {
          // A retry may finish our own interrupted close only for unchanged, older state.
          const closure = asObject(loop.closure_basis);
          const closedAt = asNumber(loop.closed_at);
          if (
            loop.lifecycle_state !== "closed" ||
            closedAt === null ||
            updatedAt === null ||
            updatedAt >= closedAt ||
            current.last_event_at > closedAt ||
            closure.resolution !== resolution ||
            closure.configuration_receipt_id !== basis.configuration_receipt_id
          ) {
            throw new Error("Existing loop closure does not cover the selected state");
          }
          // Only pre-atomic closures can leave an open facet. Never retry on a newer revision.
          await writeLoopState(invoke, profile, {
            state: { ...current, state: "closed" },
            basis,
            evidenceRecordId: current.last_event_record_id,
            idempotencyKey: `${loopId}:close-state:${deps.policyVersion}`,
          });
        }
        const confirmed = await readLoopState(invoke, profile, loopId);
        if (
          !confirmed ||
          confirmed.attachment_id !== current.attachment_id ||
          confirmed.state !== "closed" ||
          confirmed.attachment_revision !== Number(current.attachment_revision) + 1 ||
          confirmed.last_event_record_id !== current.last_event_record_id
        ) {
          throw new Error("Loop state closure was not confirmed");
        }
        closed.push(loopId);
      } catch (error) {
        errors.push(`${loopId}: ${errorMessage(error)}`);
      }
    }
  }
  return {
    ok: errors.length === 0,
    no_effect: true,
    policy_version: deps.policyVersion,
    dry_run: dryRun,
    subject_prefix: subjectPrefix,
    resolution,
    matched: matches.length,
    matched_loops: matches.slice(0, 200).map(({ loopId, state }) => ({
      loopId,
      subject: state.subject,
      lastEventRecordId: state.last_event_record_id,
    })),
    closed: closed.length,
    closed_loop_ids: closed.slice(0, 200),
    errors: errors.slice(0, 50),
  };
}
