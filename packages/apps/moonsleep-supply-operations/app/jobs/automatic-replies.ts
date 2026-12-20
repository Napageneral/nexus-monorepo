import { type MoonSleepCommunicationRuntimeRecord } from "./communication-identity.js";
import { asString, asObject } from "./operations-values.js";

function metadataValue(record: MoonSleepCommunicationRuntimeRecord, field: string): unknown {
  const metadata = asObject(record.metadata);
  const payload = asObject(record.payload);
  return metadata[field] ?? asObject(metadata.headers)[field] ?? payload[field];
}

export const AUTOMATIC_REPLY_SUBJECT_PREFIXES = Object.freeze([
  "automatic reply",
  "auto-reply",
  "auto reply",
  "autoreply",
  "automated response",
  "auto-response",
  "auto response",
  "out of office",
  "out-of-office",
]);
const AUTOMATIC_REPLY_HEADER_NAMES = ["x-autoreply", "x-autorespond", "x-auto-response-suppress"];
const AUTOMATIC_PRECEDENCE_VALUES = new Set(["auto_reply", "auto-reply", "bulk", "junk"]);

function lowerHeaderMap(value: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (Array.isArray(value)) {
    for (const entry of value) {
      const header = asObject(entry);
      const name = asString(header.name).toLowerCase();
      if (name && !map.has(name)) {
        map.set(name, asString(header.value));
      }
    }
    return map;
  }
  for (const [name, raw] of Object.entries(asObject(value))) {
    const key = name.toLowerCase();
    if (!map.has(key)) {
      map.set(key, Array.isArray(raw) ? raw.map(asString).join(", ") : asString(raw));
    }
  }
  return map;
}

/** The provider's own header list (Gmail: payload.headers[{name, value}]), when the Record carries it. */
function providerHeaderMap(record: MoonSleepCommunicationRuntimeRecord): Map<string, string> {
  const providerPayload = asObject(
    asObject(asObject(record.payload).source_metadata).provider_payload,
  );
  let providerObject: Record<string, unknown> = asObject(providerPayload.payload)
    ? providerPayload
    : {};
  const providerObjectJson = asString(providerPayload.provider_object_json);
  if (providerObjectJson) {
    try {
      providerObject = asObject(JSON.parse(providerObjectJson));
    } catch {
      providerObject = {};
    }
  }
  return lowerHeaderMap(asObject(providerObject.payload).headers);
}

/**
 * A customer's mail client answering by itself (out of office, "automatic reply", vacation
 * responders). MoonSleep's own auto-replies are caught separately; this covers inbound ones, which
 * carry an Auto-Submitted or vendor header, an automated precedence, or a tell-tale subject.
 */
/** The message's Auto-Submitted header, lowercased ("auto-replied", "auto-generated", "no"), or "". */
export function moonSleepAutoSubmittedValue(record: MoonSleepCommunicationRuntimeRecord): string {
  const headers = new Map<string, string>([
    ...providerHeaderMap(record),
    ...lowerHeaderMap(asObject(record.metadata).headers),
  ]);
  return headers.get("auto-submitted")?.trim().toLowerCase() ?? "";
}

export function isMoonSleepInboundAutomaticReplyRecord(
  record: MoonSleepCommunicationRuntimeRecord,
): boolean {
  const subject = asString(metadataValue(record, "subject")).toLowerCase();
  if (AUTOMATIC_REPLY_SUBJECT_PREFIXES.some((prefix) => subject.startsWith(prefix))) {
    return true;
  }
  const headers = new Map<string, string>([
    ...providerHeaderMap(record),
    ...lowerHeaderMap(asObject(record.metadata).headers),
  ]);
  const autoSubmitted = headers.get("auto-submitted")?.trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") {
    return true;
  }
  if (AUTOMATIC_REPLY_HEADER_NAMES.some((name) => headers.has(name))) {
    return true;
  }
  const precedence = headers.get("precedence")?.trim().toLowerCase();
  return Boolean(precedence && AUTOMATIC_PRECEDENCE_VALUES.has(precedence));
}
