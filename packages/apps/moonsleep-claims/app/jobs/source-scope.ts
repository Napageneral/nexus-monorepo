import { asObject, asString } from "./mail-evidence.js";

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

function normalizedDomain(value: unknown): string {
  const domain = asString(value).toLowerCase().replace(/^@+/u, "");
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?\.[a-z]{2,63}$/u.test(domain)) {
    return "";
  }
  return domain;
}

function senderDomains(record: GmailRecord): string[] {
  const text = asString(asObject(record.metadata).from).toLowerCase();
  const matches = text.matchAll(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([a-z0-9.-]+)/g);
  return Array.from(matches, (match) => normalizedDomain(match[1])).filter(Boolean);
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
  const admit = (
    admission_basis: MoonSleepClaimsAdmissionBasis,
    admission_reference: string,
  ): MoonSleepClaimsSourceAdmission => ({
    admission_basis,
    admission_reference,
    source_record_id: sourceRecordId,
    gmail_thread_id: threadId || null,
  });
  if (scope.includedSourceRecordIds.has(sourceRecordId)) {
    return admit("explicit_source_record", sourceRecordId);
  }
  if (threadId && scope.includedThreadIds.has(threadId)) {
    return admit("explicit_thread", threadId);
  }
  const matchedDomain = senderDomains(record).find((senderDomain) =>
    [...scope.partnerSenderDomains].some(
      (partnerDomain) =>
        senderDomain === partnerDomain || senderDomain.endsWith(`.${partnerDomain}`),
    ),
  );
  return matchedDomain ? admit("partner_sender_domain", matchedDomain) : null;
}
