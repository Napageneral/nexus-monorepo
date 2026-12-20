import { createHash } from "node:crypto";

export function claimAttachments(value: unknown, limit?: number) {
  if (!Array.isArray(value)) return [];
  const entries = limit === undefined ? value : value.slice(0, limit);
  return entries.map((item) => {
    const row = asObject(item);
    return {
      attachment_id: asString(row.id),
      filename: asString(row.filename),
      media_type: asString(row.media_type),
      mime_type: asString(row.mime_type),
      size_bytes: typeof row.size === "number" && Number.isFinite(row.size) ? row.size : null,
    };
  });
}

export function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function asInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

export function nonRetryable(message: string): Error & { retryable: false } {
  const error = new Error(message) as Error & { retryable: false };
  error.retryable = false;
  return error;
}

export function boundedInteger(params: {
  value: unknown;
  fallback: number;
  minimum: number;
  maximum: number;
  label: string;
}): number {
  const value = asInteger(params.value, params.fallback);
  if (value < params.minimum || value > params.maximum) {
    throw nonRetryable(`${params.label} must be between ${params.minimum} and ${params.maximum}`);
  }
  return value;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function truncateUtf8(value: string, maximumBytes: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maximumBytes) {
    return value;
  }
  return bytes
    .subarray(0, maximumBytes)
    .toString("utf8")
    .replace(/\uFFFD$/u, "");
}

// Mail evidence and retry keys already use localeCompare. Changing to the
// general canonical JSON ordering would give existing messages new identities.
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .toSorted((left, right) => left.localeCompare(right))
        .map((key) => [key, canonicalize(record[key])]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}
