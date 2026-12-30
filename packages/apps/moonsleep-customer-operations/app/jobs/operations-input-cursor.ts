import type { JobScriptContext } from "./runtime.js";
import type { LoopStateAttribute } from "./operations-loops-contract.js";
import {
  ensureOperationsFacetDefinition,
  writeOperationsFacet,
  type LoopBasis,
} from "./operations-loops.js";
import { asObject, asString, asNumber, errorMessage } from "./operations-values.js";

/**
 * Cursor and digest state of one polled input, kept as a facet on the agent's loop actor Entity:
 * the scan sequence a record poll resumes from, the rotation cursor of a watch, the digest a table
 * poll compares against, the event-time floor that keeps a first run from backfilling history.
 * Shared by every operations agent; the facet definition and its ids come from the agent's inputs
 * profile, so two agents never share a cursor even on the same input name.
 */
export type OperationsInputsProfile = {
  policyVersion: string;
  /** The facet domain scope and owner package (the agent's, as on its loop profile). */
  domainScope: string;
  ownerPackage: string;
  cursorFacet: {
    id: string;
    version: number;
    slot: string;
    name: string;
    attributes: ReadonlyArray<LoopStateAttribute>;
  };
  cursorAttachmentId: (actorEntityId: string, input: string) => string;
};

type Invoke = JobScriptContext["invoke"];

function isNotFound(error: unknown): boolean {
  return /not_found|not found/iu.test(errorMessage(error));
}

export type InputCursor = {
  attachment_id: string | null;
  revision: number | null;
  input: string;
  cursor: Record<string, unknown>;
  digest: string | null;
  summary: Record<string, unknown>;
  updated_at: number;
};

export function ensureInputCursorFacetDefinition(
  invoke: Invoke,
  inputs: OperationsInputsProfile,
  basis: LoopBasis,
) {
  return ensureOperationsFacetDefinition(
    invoke,
    basis,
    { domain: inputs.domainScope, ownerPackage: inputs.ownerPackage },
    inputs.cursorFacet,
    "cursor",
  );
}

export async function readPollAttachment<T>(
  invoke: Invoke,
  getId: () => string,
  decode: (values: Record<string, unknown>) => T,
) {
  try {
    const got = asObject(await invoke("facets.attachments.get", { id: getId() }));
    const attachment = asObject(got.attachment);
    if (Object.keys(attachment).length === 0) return null;
    return {
      attachment_id: asString(attachment.id) || null,
      revision: asNumber(attachment.revision),
      ...decode(asObject(attachment.values)),
    };
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

function parseCursorField(
  values: Record<string, unknown>,
  field: "cursor_json" | "summary_json",
): Record<string, unknown> {
  const raw = values[field];
  if (raw === undefined || raw === null || raw === "") return {};

  // A parser error can include private cursor data. Report only the field.
  const message = `Invalid ${field} in saved input cursor`;
  if (typeof raw !== "string") throw new Error(message);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(message);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(message);
  }
  return parsed as Record<string, unknown>;
}

export async function readInputCursor(
  invoke: Invoke,
  inputs: OperationsInputsProfile,
  actorEntityId: string,
  input: string,
): Promise<InputCursor | null> {
  return readPollAttachment(invoke, () => inputs.cursorAttachmentId(actorEntityId, input), (values) => {
    return {
      input: asString(values.input) || input,
      cursor: parseCursorField(values, "cursor_json"),
      digest: asString(values.digest) || null,
      summary: parseCursorField(values, "summary_json"),
      updated_at: asNumber(values.updated_at) ?? 0,
    };
  });
}

export async function writeInputCursor(
  invoke: Invoke,
  inputs: OperationsInputsProfile,
  actorEntityId: string,
  input: string,
  params: {
    previous: InputCursor | null;
    cursor: Record<string, unknown>;
    digest: string | null;
    summary: Record<string, unknown>;
    updatedAt: number;
    basis: LoopBasis;
    idempotencyKey: string;
  },
): Promise<number | null> {
  const values: Record<string, string | number> = {
    input,
    cursor_json: JSON.stringify(params.cursor),
    summary_json: JSON.stringify(params.summary),
    updated_at: params.updatedAt,
    policy_version: inputs.policyVersion,
  };
  if (params.digest) {
    values.digest = params.digest;
  }
  return writeOperationsFacet(invoke, params.previous, {
    id: inputs.cursorAttachmentId(actorEntityId, input),
    facet_definition_id: inputs.cursorFacet.id,
    definition_version: inputs.cursorFacet.version,
    subject_class: "nex.entity",
    subject_id: actorEntityId,
    domain_scope: inputs.domainScope,
    attachment_slot: inputs.cursorFacet.slot,
    instance_key: input,
    effective_from: params.updatedAt,
    values,
    observation_refs: [],
    basis: params.basis,
    idempotency_key: params.idempotencyKey,
  });
}
