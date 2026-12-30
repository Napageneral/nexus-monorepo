import { asRecord } from "./nex-runtime-lists.js";
import { createHash } from "node:crypto";
import type { JobScriptContext } from "../../../../../nex/src/api/server-work.js";
import type { EffectIdentity } from "../../../../../nex/src/storage/effect-journal-contract.js";

type RuntimeRow = Record<string, unknown>;

const INPUT_KEYS = [
  "accepted_order_receipt_id",
  "accepted_order_revision_id",
  "accepted_order_revision_sha256",
  "contract_id",
  "observation_receipt_id",
  "projection_work_id",
  "projector_run_ids",
  "record_ids",
  "shopify_order_id",
  "source_run_id",
  "work_root_id",
] as const;
const PROVIDERS = ["google_ads", "meta", "pinterest", "tiktok"] as const;
const ACCEPTED_ORDER_RECEIPT_ID_RE = /^acceptance_[0-9a-f]{32}$/;
const WORK_ROOT_ID_RE = /^shopify:accepted-order-receipt:acceptance_[0-9a-f]{32}$/;
const OBSERVATION_RECEIPT_ID_RE = /^channelobs_[0-9a-f]{32}$/;
const PROJECTION_WORK_ID_RE = /^channelprojection_[0-9a-f]{32}$/;
const RECORD_ID_RE = /^record_[0-9a-f]{64}$/;

type PaidOrderEffectsInput = Readonly<{
  contract_id: "moonsleep-commerce.shopify-paid-order-effects-input.v1";
  work_root_id: string;
  shopify_order_id: string;
  accepted_order_receipt_id: string;
  accepted_order_revision_id: string;
  accepted_order_revision_sha256: string;
  observation_receipt_id: string;
  projection_work_id: string;
  source_run_id: string;
  projector_run_ids: readonly string[];
  record_ids: readonly string[];
}>;

type PaidOrderEffectsContext = Pick<JobScriptContext, "input" | "run" | "runtime">;

function unwrapPayload(value: unknown): RuntimeRow {
  const row = asRecord(value);
  if (row.ok === false) {
    const error = asRecord(row.error);
    throw new Error(exactString(error.message) || "shopify_paid_order_effect_reservation_failed");
  }
  const payload = asRecord(row.payload);
  return Object.keys(payload).length > 0 ? payload : row;
}

function exactString(value: unknown, maximum = 512): string {
  return typeof value === "string" && value === value.trim() && value.length <= maximum
    ? value
    : "";
}

function exactUniqueStrings(value: unknown, pattern: RegExp, maximum: number): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > maximum) return null;
  const strings = value.map((entry) => exactString(entry));
  if (strings.some((entry) => !pattern.test(entry)) || new Set(strings).size !== strings.length) {
    return null;
  }
  return strings.toSorted();
}

function parseInput(value: unknown): PaidOrderEffectsInput {
  const input = asRecord(value);
  const keys = Object.keys(input).toSorted();
  const projectorRunIds = exactUniqueStrings(input.projector_run_ids, /^jobrun_\S+$/, 100);
  const recordIds = exactUniqueStrings(input.record_ids, RECORD_ID_RE, 1_000);
  const workRootId = exactString(input.work_root_id, 533);
  const shopifyOrderId = exactString(input.shopify_order_id, 64);
  const acceptedOrderReceiptId = exactString(input.accepted_order_receipt_id, 43);
  const acceptedOrderRevisionId = exactString(input.accepted_order_revision_id, 240);
  const acceptedOrderRevisionSha256 = exactString(input.accepted_order_revision_sha256, 64);
  if (
    keys.join(",") !== [...INPUT_KEYS].toSorted().join(",") ||
    input.contract_id !== "moonsleep-commerce.shopify-paid-order-effects-input.v1" ||
    !WORK_ROOT_ID_RE.test(workRootId) ||
    workRootId !== `shopify:accepted-order-receipt:${acceptedOrderReceiptId}` ||
    !ACCEPTED_ORDER_RECEIPT_ID_RE.test(acceptedOrderReceiptId) ||
    !acceptedOrderRevisionId ||
    !/^[0-9a-f]{64}$/.test(acceptedOrderRevisionSha256) ||
    !/^[1-9][0-9]{0,63}$/.test(shopifyOrderId) ||
    !OBSERVATION_RECEIPT_ID_RE.test(exactString(input.observation_receipt_id, 43)) ||
    !PROJECTION_WORK_ID_RE.test(exactString(input.projection_work_id, 50)) ||
    !/^jobrun_\S+$/.test(exactString(input.source_run_id)) ||
    projectorRunIds === null ||
    recordIds === null
  ) {
    throw new Error("shopify_paid_order_effects_input_invalid");
  }
  return {
    contract_id: input.contract_id,
    work_root_id: workRootId,
    shopify_order_id: shopifyOrderId,
    accepted_order_receipt_id: acceptedOrderReceiptId,
    accepted_order_revision_id: acceptedOrderRevisionId,
    accepted_order_revision_sha256: acceptedOrderRevisionSha256,
    observation_receipt_id: input.observation_receipt_id as string,
    projection_work_id: input.projection_work_id as string,
    source_run_id: input.source_run_id as string,
    projector_run_ids: projectorRunIds,
    record_ids: recordIds,
  };
}

function stableJsonValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as RuntimeRow)
        .filter((entry) => entry[1] !== undefined)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableJsonValue(entry)]),
    );
  }
  throw new Error("shopify_paid_order_effects_input_invalid");
}

function sha256(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(stableJsonValue(value)), "utf8")
    .digest("hex");
}

function terminalReceipt(value: unknown, expected: EffectIdentity): RuntimeRow {
  const result = asRecord(value);
  const receipt = asRecord(result.receipt);
  const effect = asRecord(receipt.resultingEffect);
  if (
    result.provider_write_authorized !== false ||
    receipt.action !== "reserve" ||
    receipt.effectId !== expected.effectId ||
    !/^effectreceipt_[0-9a-f]{32}$/.test(exactString(receipt.receiptId, 46)) ||
    !/^[0-9a-f]{64}$/.test(exactString(receipt.readbackSha256, 64)) ||
    Object.entries(expected).some(([field, value]) => effect[field] !== value) ||
    effect.status !== "reserved"
  ) {
    throw new Error("shopify_paid_order_effect_reservation_invalid");
  }
  return receipt;
}

export default async function shopifyPaidOrderEffectsJob(
  context: PaidOrderEffectsContext,
): Promise<RuntimeRow> {
  const input = parseInput(context.input);
  const runId = exactString(context.run?.id);
  const requestedAt = exactString(context.run?.created_at, 64);
  if (!/^jobrun_\S+$/.test(runId) || Number.isNaN(Date.parse(requestedAt))) {
    throw new Error("shopify_paid_order_effects_run_invalid");
  }
  const rootDigest = sha256(input.work_root_id).slice(0, 32);
  const effects: RuntimeRow[] = [];
  for (const provider of PROVIDERS) {
    const effectId = `effect_shopify_paid_${sha256({ provider, runId }).slice(0, 32)}`;
    const effectKey = `shopify-paid-order:${rootDigest}:${provider}`;
    const requestDigestSha256 = sha256({
      contract_id: "moonsleep-commerce.shopify-paid-order-provider-intent.v1",
      provider,
      shopify_order_id: input.shopify_order_id,
      accepted_order_receipt_id: input.accepted_order_receipt_id,
      accepted_order_revision_id: input.accepted_order_revision_id,
      accepted_order_revision_sha256: input.accepted_order_revision_sha256,
      work_root_id: input.work_root_id,
      source_run_id: input.source_run_id,
      projector_run_ids: input.projector_run_ids,
      record_ids: input.record_ids,
    });
    const effect = Object.freeze({
      effectId,
      runId,
      effectKey,
      requestDigestSha256,
      providerId: provider,
      providerIdempotencyKey: `shopify-paid-order:${input.shopify_order_id}:${provider}`,
      providerIdempotencySupport: "required",
    });
    const receipt = terminalReceipt(
      unwrapPayload(
        await context.runtime.callMethod("jobs.effects.perform", {
          request: {
            action: "reserve",
            transitionId: `shopify-paid-order:${rootDigest}:${provider}:reserve`,
            transitionIdempotencyKey: `shopify-paid-order:${rootDigest}:${provider}:reserve`,
            requestedAt,
            effect,
            maxDispatches: 1,
          },
        }),
      ),
      effect,
    );
    effects.push({
      provider,
      effect_id: effectId,
      effect_key: effectKey,
      request_digest_sha256: requestDigestSha256,
      receipt_id: exactString(receipt.receiptId, 46),
      receipt_sha256: exactString(receipt.readbackSha256, 64),
      status: "reserved",
    });
  }
  return {
    contract_id: "moonsleep-commerce.shopify-paid-order-effects-result.v1",
    work_root_id: input.work_root_id,
    shopify_order_id: input.shopify_order_id,
    accepted_order_receipt_id: input.accepted_order_receipt_id,
    accepted_order_revision_id: input.accepted_order_revision_id,
    accepted_order_revision_sha256: input.accepted_order_revision_sha256,
    run_id: runId,
    source_run_id: input.source_run_id,
    projector_run_ids: input.projector_run_ids,
    record_ids: input.record_ids,
    effects,
    provider_write_authority: false,
    provider_write_count: 0,
  };
}
