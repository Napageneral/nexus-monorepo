const GMAIL_MESSAGE_SOURCE_RECORD_TYPES = new Set([
  "message",
  "message_observation",
  "gmail.message",
  "gmail.message_observation",
  "gmail_message",
  "gmail_message_observation",
]);

export type MoonSleepGmailClassifierRecord = {
  id?: unknown;
  platform?: unknown;
  source_record_type?: unknown;
  content?: unknown;
  sender_contact_id?: unknown;
  receiver_contact_id?: unknown;
  metadata?: unknown;
};

type GmailRecord = MoonSleepGmailClassifierRecord;

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseAddresses(value: unknown): string[] {
  const text = asTrimmedString(value).toLowerCase();
  if (!text) {
    return [];
  }
  return Array.from(text.matchAll(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+/g), (match) =>
    match[0].replace(/[>,;]+$/g, ""),
  );
}

export function isMoonSleepGmailMessageSourceRecordId(sourceRecordId: string): boolean {
  return (
    /^record_[0-9a-f]{64}$/.test(sourceRecordId) ||
    sourceRecordId.startsWith("gmail:message:") ||
    sourceRecordId.startsWith("gmail:message-observation:")
  );
}

export function isMoonSleepGmailMessageRecord(
  sourceRecordId: string,
  record: GmailRecord,
): boolean {
  if (asTrimmedString(record.platform) !== "gmail") {
    return false;
  }
  if (!/^record_[0-9a-f]{64}$/.test(sourceRecordId)) {
    return (
      sourceRecordId.startsWith("gmail:message:") ||
      sourceRecordId.startsWith("gmail:message-observation:")
    );
  }
  return GMAIL_MESSAGE_SOURCE_RECORD_TYPES.has(
    asTrimmedString(record.source_record_type).toLowerCase(),
  );
}

export function isMoonSleepGmailDraftRecord(record: GmailRecord): boolean {
  const metadata = asObject(record.metadata);
  const labelIds = Array.isArray(metadata.label_ids)
    ? metadata.label_ids.map((value) => asTrimmedString(value).toUpperCase())
    : [];
  return (
    metadata.gmail_draft_label === true ||
    asTrimmedString(metadata.direction).toLowerCase() === "draft" ||
    labelIds.includes("DRAFT")
  );
}

export function isMoonSleepAutomaticReplyRecord(record: GmailRecord): boolean {
  const metadata = asObject(record.metadata);
  const subject = asTrimmedString(metadata.subject).toLowerCase();
  const senders = [...parseAddresses(metadata.from), ...parseAddresses(record.sender_contact_id)];
  const isAutomaticReplySubject =
    subject.startsWith("moonsleep- slow to respond") ||
    subject.startsWith("moonsleep- i've got your message!") ||
    subject.startsWith("moonsleep- i’ve got your message!");
  return (
    isAutomaticReplySubject &&
    senders.some(
      (address) => address.endsWith("@moonsleep.co") || address === "tyler@intent-systems.com",
    )
  );
}
