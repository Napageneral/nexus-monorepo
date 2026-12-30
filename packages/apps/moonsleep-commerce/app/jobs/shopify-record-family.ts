import { asRecord, asString } from "./nex-runtime-lists.js";

type RuntimeRow = Record<string, unknown>;

export type ShopifyRecordFamily = "customer" | "order" | "line_item";
export type ShopifyRecordSourceContract =
  | "canonical"
  | "legacy_current_prefix"
  | "legacy_double_prefix";

export function validateShopifyRecordBatch(
  recordIds: readonly string[],
  records: unknown,
  batch: string,
): { recordId: string; record: RuntimeRow }[] {
  if (!Array.isArray(records) || records.length !== recordIds.length) {
    throw new Error(`${batch} did not load every immutable Record`);
  }

  const pending = new Map(recordIds.map((id, index) => [id, index]));
  const ordered: { recordId: string; record: RuntimeRow }[] = [];
  for (const record of records) {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new Error(`${batch} returned a malformed Record`);
    }
    const recordId = record.id;
    if (typeof recordId !== "string" || !recordId.trim()) {
      throw new Error(`${batch} returned a Record without an id`);
    }
    const index = pending.get(recordId);
    if (index === undefined) {
      throw new Error(`${batch} returned a duplicate or unexpected Record id`);
    }
    pending.delete(recordId);
    ordered[index] = { recordId, record };
  }
  return ordered;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const object = value as RuntimeRow;
    return `{${Object.keys(object)
      .sort((left, right) => left.localeCompare(right))
      .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

export function shopifyRecordSourceMetadata(recordValue: unknown): RuntimeRow {
  const record = asRecord(recordValue);
  const compatibilityMetadata = asRecord(record.metadata);
  const sourceMetadata = asRecord(asRecord(record.payload).source_metadata);

  for (const field of ["family", "connection_id", "row", "provider_ids"] as const) {
    if (
      compatibilityMetadata[field] !== undefined &&
      sourceMetadata[field] !== undefined &&
      stableJson(compatibilityMetadata[field]) !== stableJson(sourceMetadata[field])
    ) {
      throw new Error(`Shopify Record ${field} metadata disagrees with immutable payload`);
    }
  }

  return { ...compatibilityMetadata, ...sourceMetadata };
}

export function assertShopifyRecordFamily(
  recordValue: unknown,
  family: ShopifyRecordFamily,
  options: { allowLegacyText?: boolean } = {},
): ShopifyRecordSourceContract {
  const record = asRecord(recordValue);
  if (asString(record.platform) !== "shopify") {
    throw new Error("Shopify projector only accepts Shopify records");
  }
  const metadata = shopifyRecordSourceMetadata(record);
  if (asString(metadata.family) !== family) {
    throw new Error(`Shopify projector expected ${family} record`);
  }
  if (asString(record.source_record_type) === `shopify.${family}`) {
    return "canonical";
  }
  if (asString(record.source_record_type) !== "text" || options.allowLegacyText !== true) {
    throw new Error(`Shopify projector expected shopify.${family} Records`);
  }

  const connectionId = asString(metadata.connection_id);
  const shopDomain = asString(record.source_space_id);
  const providerAccountRef = asString(record.provider_account_ref);
  const providerRecordId = asString(record.provider_record_id);
  if (!connectionId || !shopDomain || !providerAccountRef || !providerRecordId) {
    throw new Error("Legacy Shopify Record is missing exact provider-family custody");
  }
  const currentPrefix = `shopify:${connectionId}:${family}:`;
  if (providerAccountRef === connectionId && providerRecordId.startsWith(currentPrefix)) {
    return "legacy_current_prefix";
  }
  const doublePrefix = `shopify:shopify:${connectionId}:${family}:`;
  if (providerAccountRef === shopDomain && providerRecordId.startsWith(doublePrefix)) {
    return "legacy_double_prefix";
  }
  throw new Error("Legacy Shopify Record does not match an exact provider-family contract");
}
