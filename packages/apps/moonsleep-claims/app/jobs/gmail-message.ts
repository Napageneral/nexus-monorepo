import { asObject, asString } from "./mail-evidence.js";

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
  if (asString(record.platform) !== "gmail") {
    return false;
  }
  if (!/^record_[0-9a-f]{64}$/.test(sourceRecordId)) {
    return (
      sourceRecordId.startsWith("gmail:message:") ||
      sourceRecordId.startsWith("gmail:message-observation:")
    );
  }
  return GMAIL_MESSAGE_SOURCE_RECORD_TYPES.has(
    asString(record.source_record_type).toLowerCase(),
  );
}

export function isMoonSleepGmailDraftRecord(record: GmailRecord): boolean {
  const metadata = asObject(record.metadata);
  const labelIds = Array.isArray(metadata.label_ids)
    ? metadata.label_ids.map((value) => asString(value).toUpperCase())
    : [];
  return (
    metadata.gmail_draft_label === true ||
    asString(metadata.direction).toLowerCase() === "draft" ||
    labelIds.includes("DRAFT")
  );
}
