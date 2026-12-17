import {
  MOONSLEEP_SUPPLY_ALIBABA_OUR_IDS,
  MOONSLEEP_SUPPLY_ALIBABA_SUPPLIERS,
} from "./moonsleep-supply-inputs-contract.js";

/**
 * One Alibaba Messenger post, as a reader wants it. The site's capture writes a file post as
 * several Records (read live on fatman 2026-09-18, message 4313751854174): the message row
 * (`alibaba.message`, sender = the person, content "<file name> <size>" or the no-text
 * placeholder) and one or more attachment rows (`alibaba.attachment`, sender = the conversation,
 * content "[Alibaba attachment: …]") that carry the file and name their message in
 * `payload.source_metadata.provider_payload.source_message_id`; a re-extracted file is a second
 * attachment row under the same provider record id. Left unfolded, the attachment rows took a
 * third of a thread window and the triggering message carried no file at all (the 16:51Z probe
 * spent three reads finding its PDF). Folding gives each message its files, each file with the
 * Record that holds it: that Record id is what `focus=attachment` reads.
 */
type Row = Record<string, unknown>;

function asObject(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}
function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function sourceRecordType(record: Row): string {
  return (
    asString(record.source_record_type) ||
    asString(asObject(record.metadata).source_record_type) ||
    asString(asObject(record.payload).source_record_type)
  );
}

/** The provider's id of a Record: `provider_record_id` on records.get, `record_id` on the runtime view. */
function providerRecordIdOf(record: Row): string {
  const viewId = asString(record.record_id);
  return (
    asString(record.provider_record_id) ||
    asString(asObject(record.payload).provider_record_id) ||
    (viewId.startsWith("record_") ? "" : viewId)
  );
}

/** An attachment row of the capture: it carries a file for a message, it is not a message. */
export function isAlibabaAttachmentRecord(record: Row): boolean {
  return sourceRecordType(record) === "alibaba.attachment";
}

/** A message row of the capture: the only kind of Record an attachment row can belong to. */
export function isAlibabaMessageRecord(record: Row): boolean {
  const type = sourceRecordType(record);
  return type === "alibaba.message" || (!type && asString(record.platform) === "alibaba");
}

/** The provider message id of a message row ("message:<id>"), else "". */
export function alibabaMessageId(record: Row): string {
  const meta = asObject(record.metadata);
  const direct = asString(meta.message_id);
  if (direct) {
    return direct;
  }
  const providerRecordId = providerRecordIdOf(record);
  return providerRecordId.startsWith("message:") ? providerRecordId.slice("message:".length) : "";
}

/** The message an attachment row belongs to, as the capture linked it, else "". */
export function alibabaSourceMessageId(record: Row): string {
  const sourceMetadata = asObject(asObject(record.payload).source_metadata);
  return (
    asString(asObject(sourceMetadata.provider_payload).source_message_id) ||
    asString(asObject(record.metadata).source_message_id)
  );
}

export type FoldedAlibabaRecord<T extends Row> = {
  /** The message (or, when its message is not in the window, the first attachment row). */
  record: T;
  /** The attachment rows folded into it, newest revision first. */
  companions: T[];
};

/**
 * Fold attachment rows into their messages, keeping the input order (the callers list newest
 * first). An attachment row joins the message it names and no other: when that message is not in
 * the window it stands alone, its re-extractions folded into it, never lent to a neighbour. Only a
 * row that names no message joins the one Alibaba message of its instant. Records of another
 * platform pass through untouched and never own a file.
 */
export function foldAlibabaAttachmentRecords<T extends Row>(
  records: readonly T[],
): FoldedAlibabaRecord<T>[] {
  const byMessageId = new Map<string, FoldedAlibabaRecord<T>>();
  const byTimestamp = new Map<number, FoldedAlibabaRecord<T>[]>();
  const entries = new Map<T, FoldedAlibabaRecord<T>>();
  for (const record of records) {
    if (isAlibabaAttachmentRecord(record)) {
      continue;
    }
    const entry: FoldedAlibabaRecord<T> = { record, companions: [] };
    entries.set(record, entry);
    if (!isAlibabaMessageRecord(record)) {
      continue;
    }
    const messageId = alibabaMessageId(record);
    if (messageId && !byMessageId.has(messageId)) {
      byMessageId.set(messageId, entry);
    }
    const timestamp = Number(record.timestamp) || 0;
    if (timestamp > 0) {
      byTimestamp.set(timestamp, [...(byTimestamp.get(timestamp) ?? []), entry]);
    }
  }
  const orphans = new Map<string, FoldedAlibabaRecord<T>>();
  for (const record of records) {
    if (!isAlibabaAttachmentRecord(record)) {
      continue;
    }
    const sourceMessageId = alibabaSourceMessageId(record);
    const sameInstant = byTimestamp.get(Number(record.timestamp) || 0) ?? [];
    const owner = sourceMessageId
      ? byMessageId.get(sourceMessageId)
      : sameInstant.length === 1
        ? sameInstant[0]
        : undefined;
    if (owner) {
      owner.companions.push(record);
      continue;
    }
    const orphanKey = sourceMessageId || providerRecordIdOf(record) || asString(record.id);
    const existing = orphans.get(orphanKey);
    if (existing) {
      existing.companions.push(record);
      continue;
    }
    const entry: FoldedAlibabaRecord<T> = { record, companions: [] };
    orphans.set(orphanKey, entry);
    entries.set(record, entry);
  }
  return records.flatMap((record) => {
    const entry = entries.get(record);
    return entry ? [entry] : [];
  });
}

/**
 * The files of a folded message, each under the Record that holds it, without repeats: the
 * message's own attachments first, then its attachment rows'. Two revisions of one file share the
 * attachment id or the content hash; the first (newest) wins.
 */
export function foldedAttachments<T extends Row, A extends { id: string }>(
  entry: FoldedAlibabaRecord<T>,
  attachmentsOf: (record: T) => A[],
  contentKey: (attachment: A) => string | null = () => null,
): Array<A & { record_id: string }> {
  const seen = new Set<string>();
  const out: Array<A & { record_id: string }> = [];
  for (const record of [entry.record, ...entry.companions]) {
    const recordId = asString(record.id);
    for (const attachment of attachmentsOf(record)) {
      const keys = [`id:${attachment.id}`];
      const content = contentKey(attachment);
      if (content) {
        keys.push(`content:${content}`);
      }
      if (keys.some((key) => seen.has(key))) {
        continue;
      }
      for (const key of keys) {
        seen.add(key);
      }
      out.push({ ...attachment, record_id: recordId });
    }
  }
  return out;
}

/** True when the sender is one of our own Alibaba identities (the capture flags every group post incoming). */
export function isOurAlibabaSender(sender: string, ourIds?: readonly string[]): boolean {
  const ids = ourIds && ourIds.length > 0 ? ourIds : MOONSLEEP_SUPPLY_ALIBABA_OUR_IDS;
  return Boolean(sender) && ids.includes(sender);
}

/**
 * Who spoke on an Alibaba thread when the capture has no name for the sender: us, the
 * conversation's supplier, or the bare id. A captured person name always wins (the caller passes
 * it); this only replaces the numeric id a reader cannot place.
 */
export function alibabaSpeakerLabel(params: {
  sender: string;
  conversationId: string;
  capturedName: string;
  ourIds?: readonly string[];
  suppliers?: Readonly<Record<string, string>>;
}): string {
  if (isOurAlibabaSender(params.sender, params.ourIds)) {
    return "MoonSleep";
  }
  if (params.capturedName) {
    return params.capturedName;
  }
  const supplier = (params.suppliers ?? MOONSLEEP_SUPPLY_ALIBABA_SUPPLIERS)[params.conversationId];
  if (supplier && params.sender && params.sender !== params.conversationId) {
    return `${supplier.charAt(0).toUpperCase()}${supplier.slice(1)} (${params.sender})`;
  }
  return params.sender || "unknown";
}

/** The attachment rows' placeholder line is capture noise; the file name and size after it are the content. */
export function alibabaAttachmentRowText(content: string): string {
  return content
    .replaceAll(/\[Alibaba attachment:[^\]]*\]/gu, "")
    .replaceAll(/\n{2,}/gu, "\n")
    .trim();
}

/**
 * The oldest instant of a full raw window. A message and its attachment rows share one provider
 * timestamp and sort together, so a full window can cut only its oldest group: the caller reads
 * that instant whole and merges it, and no retained message reports fewer files than it has.
 */
export function oldestInstantOf(records: ReadonlyArray<Row>): number | null {
  let oldest: number | null = null;
  for (const record of records) {
    const timestamp = Number(record.timestamp) || 0;
    if (timestamp > 0 && (oldest === null || timestamp < oldest)) {
      oldest = timestamp;
    }
  }
  return oldest;
}

/** Merge rows read separately (a window and one instant read whole), first occurrence wins. */
export function mergeRecordsById<T extends Row>(...lists: ReadonlyArray<readonly T[]>): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const list of lists) {
    for (const record of list) {
      const id = asString(record.id);
      if (id && seen.has(id)) {
        continue;
      }
      seen.add(id);
      out.push(record);
    }
  }
  return out;
}
