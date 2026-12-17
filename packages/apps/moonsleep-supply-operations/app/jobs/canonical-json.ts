import { createHash } from "node:crypto";

function normalizeCanonicalJson(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("canonical JSON does not support non-finite numbers");
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeCanonicalJson(entry));
  }
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(source).toSorted()) {
      const entry = source[key];
      if (entry !== undefined) {
        normalized[key] = normalizeCanonicalJson(entry);
      }
    }
    return normalized;
  }
  throw new TypeError(`canonical JSON does not support ${typeof value}`);
}

export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(normalizeCanonicalJson(value));
}

export function canonicalJsonSha256(value: unknown): string {
  return createHash("sha256").update(canonicalJsonString(value), "utf8").digest("hex");
}
