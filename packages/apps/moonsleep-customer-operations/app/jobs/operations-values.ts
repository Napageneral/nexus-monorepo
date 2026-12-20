export function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function jobLimit(
  config: Record<string, unknown>,
  key: string,
  minimum: 0 | 1 = 1,
): number | undefined {
  const raw = config[key];
  if (raw === undefined) return undefined;
  const value = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw Object.assign(new Error(`${key} must be a ${minimum ? "positive" : "non-negative"} integer`), {
      retryable: false,
    });
  }
  return value;
}
