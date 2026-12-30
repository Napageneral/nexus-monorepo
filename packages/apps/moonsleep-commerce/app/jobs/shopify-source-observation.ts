import { asRecord, asString } from "./nex-runtime-lists.js";
import { createHash } from "node:crypto";

type RuntimeRow = Record<string, unknown>;

type SourceRecord = { routing: RuntimeRow; payload: RuntimeRow };
type SourceRequest = { connection_id: string; family: string };
type CaptureRequest = SourceRequest & { capture_id: string };

type ShopifySourceJobContext = {
  job: {
    config: RuntimeRow;
  };
  input: RuntimeRow;
  nex: {
    shopify: {
      source: {
        capture(params: SourceRequest & { observation?: unknown }): Promise<unknown>;
        commit(params: CaptureRequest): Promise<unknown>;
        abort(params: CaptureRequest): Promise<unknown>;
      };
    };
    record: {
      ingest(record: SourceRecord): Promise<unknown>;
      ingest_many(params: { records: SourceRecord[] }): Promise<unknown>;
    };
  };
  log: {
    info(message: string): void;
    warn(message: string): void;
  };
};

const SOURCE_FAMILIES = new Set([
  "orders.delta",
  "customers.delta",
  "inventory.hot",
  "inventory.reconcile",
  "fulfillment.delta",
  "discounts.delta",
  "finance.transactions",
  "disputes.delta",
  "products.delta",
  "catalog.delta",
  "marketing.delta",
  "payouts.delta",
]);
const CAPTURE_ID_RE = /^[0-9a-f]{32}$/;
const RECORD_ID_RE = /^record_[0-9a-f]{64}$/;
const BATCH_SOURCE_RECORD_TYPES = new Set([
  "shopify.customer",
  "shopify.inventory",
  "shopify.order",
  "shopify.line_item",
]);
const ORDERS_MAX_PAGES_PER_RUN = 10;

function isPlainRecord(value: unknown): value is RuntimeRow {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function unwrap(value: unknown): RuntimeRow {
  const row = asRecord(value);
  if (row.ok === false) {
    throw new Error(asString(asRecord(row.error).message) || "Nex operation failed");
  }
  const payload = asRecord(row.payload);
  return Object.keys(payload).length > 0 ? payload : row;
}

function requireString(row: RuntimeRow, field: string): string {
  const value = asString(row[field]);
  if (!value) {
    throw new Error(`Shopify source job requires ${field}`);
  }
  return value;
}

function matchesOptionalCount(value: unknown, expected: boolean): boolean {
  return value === undefined || value === expected || value === Number(expected);
}

function requireIngestOutcome(value: unknown): "inserted" | "replayed" {
  const envelope = asRecord(value);
  const receipt = envelope.payload === undefined ? envelope : asRecord(envelope.payload);
  const rows = [receipt, asRecord(receipt.result)];
  const inserted = rows.some(
    (row) => asString(row.status) === "completed" || row.inserted === true || row.inserted === 1,
  );
  const replayed = rows.some(
    (row) =>
      asString(row.status) === "skipped"
      || row.inserted === false
      || row.replayed === true
      || row.replayed === 1,
  );

  // A wrapper cannot prove ingestion, but it must agree with the receipt.
  if (receipt !== envelope) rows.push(envelope);
  const status = inserted ? "completed" : "skipped";
  if (
    inserted === replayed
    || rows.some(
      (row) =>
        row.ok === false
        || (row.status !== undefined && asString(row.status) !== status)
        || !matchesOptionalCount(row.inserted, inserted)
        || !matchesOptionalCount(row.replayed, replayed),
    )
  ) {
    throw new Error("Shopify Record ingest returned an invalid receipt");
  }
  return inserted ? "inserted" : "replayed";
}

function requireBatchRecordIds(value: unknown, expected: number): string[] {
  if (!Array.isArray(value) || value.length !== expected) {
    throw new Error("Shopify Record batch ingest returned incomplete Record ids");
  }
  const ids = value.map((entry) => asString(entry));
  if (ids.some((id) => !RECORD_ID_RE.test(id)) || new Set(ids).size !== ids.length) {
    throw new Error("Shopify Record batch ingest returned invalid Record ids");
  }
  return ids;
}

function exactMetadataField(params: {
  metadata: RuntimeRow;
  field: "provider_account_ref" | "source_record_type" | "provider_version_ref";
  value: unknown;
}): void {
  if (params.value === undefined) {
    return;
  }
  const current = params.metadata[params.field];
  if (current !== undefined && JSON.stringify(current) !== JSON.stringify(params.value)) {
    throw new Error(`Shopify Record ${params.field} custody disagrees with metadata`);
  }
  params.metadata[params.field] = params.value;
}

function recordIngestParams(record: RuntimeRow): SourceRecord {
  const routing = { ...asRecord(record.routing) };
  const payload = { ...asRecord(record.payload) };
  const routingMetadata = { ...asRecord(routing.metadata) };
  const payloadMetadata = { ...asRecord(payload.metadata) };

  exactMetadataField({
    metadata: routingMetadata,
    field: "provider_account_ref",
    value: routing.provider_account_ref,
  });
  exactMetadataField({
    metadata: payloadMetadata,
    field: "source_record_type",
    value: payload.source_record_type,
  });
  exactMetadataField({
    metadata: payloadMetadata,
    field: "provider_version_ref",
    value: payload.provider_version_ref,
  });
  delete routing.provider_account_ref;
  delete payload.source_record_type;
  delete payload.provider_version_ref;
  if (Object.keys(routingMetadata).length > 0) {
    routing.metadata = routingMetadata;
  }
  if (Object.keys(payloadMetadata).length > 0) {
    payload.metadata = payloadMetadata;
  }
  return { routing, payload };
}

function canUseShopifySourceBatch(records: SourceRecord[]): boolean {
  let sharedRoute = "";
  return records.every(({ routing, payload }, index) => {
    const sourceRecordType = asString(asRecord(payload.metadata).source_record_type);
    const route = JSON.stringify({
      adapter: routing.adapter ?? null,
      platform: routing.platform ?? null,
      connection_id: routing.connection_id ?? null,
      sender_id: routing.sender_id ?? null,
      receiver_id: routing.receiver_id ?? null,
      space_id: routing.space_id ?? null,
    });
    if (index === 0) sharedRoute = route;
    return BATCH_SOURCE_RECORD_TYPES.has(sourceRecordType) && route === sharedRoute;
  });
}

function sourceJobConfig(ctx: ShopifySourceJobContext): {
  family: string;
  connectionId: string;
} {
  const family = asString(ctx.input.family) || asString(ctx.job.config.family);
  const connectionId = asString(ctx.input.connection_id) || asString(ctx.job.config.connection_id);
  if (!SOURCE_FAMILIES.has(family)) {
    throw new Error("Shopify source job received an unsupported family");
  }
  if (!connectionId) {
    throw new Error("Shopify source job requires connection_id");
  }
  return { family, connectionId };
}

async function abortCapture(params: {
  ctx: ShopifySourceJobContext;
  family: string;
  connectionId: string;
  captureId: string;
}): Promise<void> {
  try {
    await params.ctx.nex.shopify.source.abort({
      connection_id: params.connectionId,
      family: params.family,
      capture_id: params.captureId,
    });
  } catch (error) {
    params.ctx.log.warn(
      `Shopify source capture abort failed after ingest error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export default async function shopifySourceObservationJob(
  ctx: ShopifySourceJobContext,
): Promise<RuntimeRow> {
  const { family, connectionId } = sourceJobConfig(ctx);
  const observation = asRecord(ctx.input.observation);
  const isImmutableObservation = Object.keys(observation).length > 0;
  const maxPages =
    family === "orders.delta" && !isImmutableObservation ? ORDERS_MAX_PAGES_PER_RUN : 1;
  let inserted = 0;
  let replayed = 0;
  let recordCount = 0;
  let recordIds: string[] = [];
  let pages = 0;
  let currentCaptureId = "";
  let currentCaptureCommitted = false;
  let lastCommit: RuntimeRow = {};
  const familyCounts: RuntimeRow = {};

  try {
    while (pages < maxPages) {
      const capture = unwrap(
        await ctx.nex.shopify.source.capture({
          connection_id: connectionId,
          family,
          ...(isImmutableObservation ? { observation } : {}),
        }),
      );
      currentCaptureId = requireString(capture, "capture_id");
      currentCaptureCommitted = false;
      if (
        !CAPTURE_ID_RE.test(currentCaptureId)
        || requireString(capture, "family") !== family
      ) {
        throw new Error("Shopify source capture returned an invalid receipt");
      }
      const records = capture.records;
      if (!Array.isArray(records)) {
        throw new Error("Shopify source capture returned an invalid records list");
      }
      let pageInserted = 0;
      let pageReplayed = 0;
      let pageRecordIds: string[] = [];
      const ingestRecords: SourceRecord[] = [];
      for (const record of records) {
        if (!isPlainRecord(record)) {
          throw new Error("Shopify source capture returned an invalid record");
        }
        if (asString(record.operation) !== "record.ingest") {
          throw new Error("Shopify source capture returned an unsupported operation");
        }
        const { routing, payload } = recordIngestParams(record);
        if (Object.keys(routing).length === 0 || Object.keys(payload).length === 0) {
          throw new Error("Shopify source capture returned an incomplete record envelope");
        }
        const metadata = asRecord(payload.metadata);
        const recordFamily = asString(metadata.family) || asString(routing.container_id);
        if (!recordFamily) {
          throw new Error("Shopify source capture returned a Record without a family");
        }
        familyCounts[recordFamily] = Number(familyCounts[recordFamily] || 0) + 1;
        ingestRecords.push({ routing, payload });
      }
      if (ingestRecords.length > 0 && canUseShopifySourceBatch(ingestRecords)) {
        const result = unwrap(await ctx.nex.record.ingest_many({ records: ingestRecords }));
        pageInserted = Number(result.inserted);
        pageReplayed = Number(result.replayed);
        if (
          !Number.isSafeInteger(pageInserted)
          || pageInserted < 0
          || !Number.isSafeInteger(pageReplayed)
          || pageReplayed < 0
          || pageInserted + pageReplayed !== ingestRecords.length
        ) {
          throw new Error("Shopify Record batch ingest returned invalid counts");
        }
        pageRecordIds = requireBatchRecordIds(result.record_ids, ingestRecords.length);
      } else {
        for (const record of ingestRecords) {
          const outcome = requireIngestOutcome(await ctx.nex.record.ingest(record));
          if (outcome === "replayed") {
            pageReplayed += 1;
          } else {
            pageInserted += 1;
          }
        }
      }
      const commit = unwrap(
        await ctx.nex.shopify.source.commit({
          connection_id: connectionId,
          family,
          capture_id: currentCaptureId,
        }),
      );
      if (requireString(commit, "capture_id") !== currentCaptureId) {
        throw new Error("Shopify source commit returned a different capture id");
      }
      currentCaptureCommitted = true;
      pages += 1;
      recordCount += records.length;
      inserted += pageInserted;
      replayed += pageReplayed;
      recordIds = recordIds.concat(pageRecordIds);
      lastCommit = commit;
      ctx.log.info(
        `Shopify source ${family} committed page ${pages} with ${records.length} records (${pageInserted} inserted, ${pageReplayed} replayed)`,
      );
      if (commit.complete === true) {
        break;
      }
    }

    if (lastCommit.complete !== true && pages === maxPages) {
      ctx.log.warn(
        `Shopify source ${family} reached its ${maxPages}-page run bound with a continuation pending`,
      );
    }
    const sortedFamilyCounts = Object.fromEntries(
      Object.entries(familyCounts).sort(([left], [right]) => left.localeCompare(right)),
    );
    const terminal = {
      ok: true,
      status: recordCount > 0 && inserted === 0 ? "replay" : "completed",
      family,
      connection_id: connectionId,
      capture_id: currentCaptureId,
      pages,
      records: recordCount,
      family_counts: sortedFamilyCounts,
      ...(recordIds.length > 0 ? { record_ids: recordIds } : {}),
      inserted,
      replayed,
      complete: lastCommit.complete === true,
      cursor_iso: asString(lastCommit.cursor_iso) || null,
      page_cursor_present: Boolean(asString(lastCommit.page_cursor)),
      ...(isImmutableObservation
        ? {
            projection_work_id: asString(observation.projection_work_id),
            observation_receipt_id: asString(observation.observation_receipt_id),
          }
        : {}),
      provider_write_authority: false,
    };
    return {
      ...terminal,
      result_sha256: createHash("sha256").update(JSON.stringify(terminal), "utf8").digest("hex"),
    };
  } catch (error) {
    if (currentCaptureId && !currentCaptureCommitted) {
      await abortCapture({ ctx, family, connectionId, captureId: currentCaptureId });
    }
    throw error;
  }
}
