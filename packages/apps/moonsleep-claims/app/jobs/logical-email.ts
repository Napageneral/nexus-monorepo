import { canonicalJson, sha256 } from "./mail-evidence.js";

export type MoonSleepClaimsLogicalEmail = {
  logical_email_id: string;
  identity_basis: "rfc_message_id_and_evidence" | "mailbox_gmail_message" | "source_record";
  evidence_sha256: string;
  source_record_ids: string[];
};

type GmailRecord = {
  id?: unknown;
  content?: unknown;
  attachments?: unknown;
  sender_contact_id?: unknown;
  receiver_contact_id?: unknown;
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

function normalizeRfcMessageId(value: unknown): string {
  const text = asString(value).toLowerCase();
  if (!text || text.includes("\u0000")) {
    return "";
  }
  return text.startsWith("<") && text.endsWith(">") ? text.slice(1, -1).trim() : text;
}

function normalizeMailbox(value: unknown): string {
  const text = asString(value).toLowerCase();
  const match = text.match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+/u);
  return match?.[0] ?? "";
}

function evidenceSha256(record: GmailRecord): string {
  const metadata = asObject(record.metadata);
  const attachments = Array.isArray(record.attachments)
    ? record.attachments.map((value) => {
        const attachment = asObject(value);
        return {
          filename: asString(attachment.filename),
          media_type: asString(attachment.media_type),
          mime_type: asString(attachment.mime_type),
          size:
            typeof attachment.size === "number" && Number.isFinite(attachment.size)
              ? attachment.size
              : null,
        };
      })
    : [];
  return sha256(
    canonicalJson({
      attachments,
      body_text: asString(metadata.body_text) || asString(record.content),
      cc: asString(metadata.cc),
      date: asString(metadata.date),
      direction: asString(metadata.direction),
      from: asString(metadata.from),
      reply_to: asString(metadata.reply_to),
      subject: asString(metadata.subject),
      to: asString(metadata.to),
    }),
  );
}

export function moonSleepClaimsLogicalEmail(record: GmailRecord): MoonSleepClaimsLogicalEmail {
  const sourceRecordId = asString(record.id);
  if (!sourceRecordId) {
    throw new Error("Claims logical email requires a source record id");
  }
  const metadata = asObject(record.metadata);
  const evidence = evidenceSha256(record);
  const rfcMessageId = normalizeRfcMessageId(metadata.rfc_message_id);
  let identityBasis: MoonSleepClaimsLogicalEmail["identity_basis"];
  let identity: string;
  if (rfcMessageId) {
    identityBasis = "rfc_message_id_and_evidence";
    identity = `rfc:${rfcMessageId}:${evidence}`;
  } else {
    const direction = asString(metadata.direction);
    const mailbox = normalizeMailbox(
      direction === "outbound"
        ? (metadata.sender_contact_id ?? record.sender_contact_id ?? metadata.from)
        : (metadata.receiver_contact_id ?? record.receiver_contact_id ?? metadata.to),
    );
    const gmailMessageId = asString(metadata.message_id);
    if (mailbox && gmailMessageId) {
      identityBasis = "mailbox_gmail_message";
      identity = `gmail:${mailbox}:${gmailMessageId}`;
    } else {
      identityBasis = "source_record";
      identity = `source:${sourceRecordId}`;
    }
  }
  return {
    logical_email_id: `logical_email_${sha256(identity)}`,
    identity_basis: identityBasis,
    evidence_sha256: evidence,
    source_record_ids: [sourceRecordId],
  };
}

export function validateMoonSleepClaimsLogicalEmail(
  claimed: unknown,
  record: GmailRecord,
): MoonSleepClaimsLogicalEmail {
  const expected = moonSleepClaimsLogicalEmail(record);
  const value = asObject(claimed);
  const sourceRecordIds = Array.isArray(value.source_record_ids)
    ? value.source_record_ids.map(asString).filter(Boolean)
    : [];
  if (
    asString(value.logical_email_id) !== expected.logical_email_id ||
    asString(value.identity_basis) !== expected.identity_basis ||
    asString(value.evidence_sha256) !== expected.evidence_sha256 ||
    sourceRecordIds.length !== 1 ||
    sourceRecordIds[0] !== expected.source_record_ids[0]
  ) {
    throw new Error("Claims logical email identity does not match the Gmail source record");
  }
  return expected;
}
