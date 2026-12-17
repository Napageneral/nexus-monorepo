export const MOONSLEEP_CLAIMS_DEFAULT_PARTNER_SENDER_DOMAINS = [
  "fedex.com",
  "ups.com",
  "wwex.com",
] as const;

export type MoonSleepClaimsAdmissionBasis =
  | "partner_sender_domain"
  | "explicit_thread"
  | "explicit_source_record";

export type MoonSleepClaimsSourceScope = {
  partnerSenderDomains: ReadonlySet<string>;
  includedThreadIds: ReadonlySet<string>;
  includedSourceRecordIds: ReadonlySet<string>;
};

export type MoonSleepClaimsSourceAdmission = {
  admission_basis: MoonSleepClaimsAdmissionBasis;
  admission_reference: string;
  source_record_id: string;
  gmail_thread_id: string | null;
};

type GmailRecord = {
  id?: unknown;
  thread_id?: unknown;
  container_id?: unknown;
  metadata?: unknown;
};

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizedDomain(value: unknown): string {
  const domain = asString(value).toLowerCase().replace(/^@+/u, "");
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?\.[a-z]{2,63}$/u.test(domain)) {
    return "";
  }
  return domain;
}

function parseAddresses(value: unknown): string[] {
  const text = asString(value).toLowerCase();
  if (!text) {
    return [];
  }
  return Array.from(text.matchAll(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+/g), (match) =>
    match[0].replace(/[>,;]+$/g, ""),
  );
}

function senderDomains(record: GmailRecord): string[] {
  const metadata = asObject(record.metadata);
  return parseAddresses(metadata.from)
    .map((address) => address.slice(address.lastIndexOf("@") + 1))
    .map(normalizedDomain)
    .filter(Boolean);
}

export function moonSleepClaimsGmailThreadId(record: GmailRecord): string {
  const metadata = asObject(record.metadata);
  return (
    asString(metadata.thread_id) || asString(record.thread_id) || asString(record.container_id)
  );
}

export function normalizeMoonSleepClaimsPartnerDomains(value: unknown): Set<string> {
  const values = Array.isArray(value)
    ? value
    : [...MOONSLEEP_CLAIMS_DEFAULT_PARTNER_SENDER_DOMAINS];
  const domains = new Set(values.map(normalizedDomain).filter(Boolean));
  if (domains.size === 0) {
    throw new Error("partner_sender_domains must contain at least one valid domain");
  }
  return domains;
}

export function normalizeMoonSleepClaimsReferenceSet(value: unknown, label: string): Set<string> {
  if (value === undefined) {
    return new Set();
  }
  if (!Array.isArray(value) || value.length > 100_000) {
    throw new Error(`${label} must be an array with at most 100000 entries`);
  }
  const references = new Set(value.map(asString).filter(Boolean));
  if (references.size !== value.length) {
    throw new Error(`${label} must contain unique non-empty strings`);
  }
  return references;
}

export function moonSleepClaimsSourceAdmission(
  record: GmailRecord,
  scope: MoonSleepClaimsSourceScope,
): MoonSleepClaimsSourceAdmission | null {
  const sourceRecordId = asString(record.id);
  if (!sourceRecordId) {
    return null;
  }
  const threadId = moonSleepClaimsGmailThreadId(record);
  if (scope.includedSourceRecordIds.has(sourceRecordId)) {
    return {
      admission_basis: "explicit_source_record",
      admission_reference: sourceRecordId,
      source_record_id: sourceRecordId,
      gmail_thread_id: threadId || null,
    };
  }
  if (threadId && scope.includedThreadIds.has(threadId)) {
    return {
      admission_basis: "explicit_thread",
      admission_reference: threadId,
      source_record_id: sourceRecordId,
      gmail_thread_id: threadId,
    };
  }
  const matchedDomain = senderDomains(record).find((senderDomain) =>
    [...scope.partnerSenderDomains].some(
      (partnerDomain) =>
        senderDomain === partnerDomain || senderDomain.endsWith(`.${partnerDomain}`),
    ),
  );
  return matchedDomain
    ? {
        admission_basis: "partner_sender_domain",
        admission_reference: matchedDomain,
        source_record_id: sourceRecordId,
        gmail_thread_id: threadId || null,
      }
    : null;
}
