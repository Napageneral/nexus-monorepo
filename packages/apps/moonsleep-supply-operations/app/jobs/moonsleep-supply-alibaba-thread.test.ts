import { describe, expect, it } from "vitest";
import {
  foldAlibabaAttachmentRecords,
  foldedAttachments,
} from "./moonsleep-supply-alibaba-thread.js";

const conversation = "$2$41442601924$PNM@icbu";
const rep = "2215891521413";

function message(
  id: string,
  messageId: string,
  timestamp: number,
  sender: string,
  content: string,
) {
  return {
    id: `record_${id}`,
    platform: "alibaba",
    source_record_type: "alibaba.message",
    record_id: `message:${messageId}`,
    timestamp,
    sender_contact_id: sender,
    container_id: conversation,
    thread_id: conversation,
    content,
    metadata: { message_id: messageId, direction: "incoming" },
    payload: { attachments: [] },
  };
}

function attachmentRow(
  id: string,
  sourceMessageId: string | null,
  timestamp: number,
  file: { id: string; filename: string; sha?: string },
) {
  return {
    id: `record_${id}`,
    platform: "alibaba",
    source_record_type: "alibaba.attachment",
    record_id: `attachment:${file.id}`,
    timestamp,
    sender_contact_id: conversation,
    container_id: conversation,
    thread_id: conversation,
    content: `[Alibaba attachment: 13ed-${file.filename}]\n\n${file.filename} 70.29 K`,
    metadata: { family: "attachment" },
    payload: {
      source_metadata: sourceMessageId
        ? { provider_payload: { source_message_id: sourceMessageId } }
        : {},
      attachments: [
        {
          id: `alibaba:attachment:${file.id}`,
          filename: file.filename,
          content_type: "application/pdf",
          byte_count: 71_972,
          content_sha256: file.sha ?? null,
        },
      ],
    },
  };
}

const filesOf = (record: Record<string, unknown>) =>
  ((record.payload as { attachments?: Array<Record<string, unknown>> }).attachments ?? []).map(
    (row) => ({
      id: String(row.id),
      filename: String(row.filename),
      sha: (row.content_sha256 as string | null) ?? null,
    }),
  );

describe("Alibaba thread folding", () => {
  // The live shape (fatman 2026-09-18, message 4313751854174): a message row and two revisions of
  // its attachment row, all at one provider timestamp, listed newest first.

  it("never guesses between two messages of one instant, and keeps an orphan file as its own entry", () => {
    const folded = foldAlibabaAttachmentRecords([
      message("m1", "1", 1000, rep, "one"),
      message("m2", "2", 1000, rep, "two"),
      attachmentRow("a1", null, 1000, { id: "f1", filename: "photo.jpg" }),
      attachmentRow("a2", "99", 900, { id: "f2", filename: "old.pdf", sha: "s2" }),
      attachmentRow("a3", "99", 900, { id: "f2b", filename: "old.pdf", sha: "s2" }),
    ]);
    expect(folded.map((entry) => entry.record.id)).toEqual([
      "record_m1",
      "record_m2",
      "record_a1",
      "record_a2",
    ]);
    // Two revisions with different attachment ids are one file when the content hash agrees.
    expect(foldedAttachments(folded[3], filesOf, (file) => file.sha)).toEqual([
      { id: "alibaba:attachment:f2", filename: "old.pdf", sha: "s2", record_id: "record_a2" },
    ]);
  });

  it("never lends a file that names a message outside the window to the message beside it", () => {
    const folded = foldAlibabaAttachmentRecords([
      message("b", "2", 1000, rep, "the only message of this instant"),
      attachmentRow("a1", "1", 1000, { id: "f1", filename: "belongs-to-message-1.pdf" }),
    ]);
    expect(folded.map((entry) => entry.record.id)).toEqual(["record_b", "record_a1"]);
    expect(folded[0].companions).toEqual([]);
  });

  it("never gives an Alibaba file to another platform's Record of the same instant", () => {
    const gmail = {
      id: "record_g1",
      platform: "gmail",
      timestamp: 1000,
      payload: { attachments: [] },
    };
    const folded = foldAlibabaAttachmentRecords([
      gmail,
      attachmentRow("a1", null, 1000, { id: "f1", filename: "photo.jpg" }),
    ]);
    expect(folded.map((entry) => entry.record.id)).toEqual(["record_g1", "record_a1"]);
    expect(folded[0].companions).toEqual([]);
  });
});

it("preserves the holding record for a shared attachment ID on separate messages", () => {
  const shared = { id: "same", filename: "invoice.pdf", sha: "same-content" };
  const folded = foldAlibabaAttachmentRecords([
    message("m2", "2", 2000, rep, "replacement"),
    attachmentRow("f2", "2", 2000, shared),
    attachmentRow("f1-reextracted", "1", 1000, shared),
    attachmentRow("f1", "1", 1000, shared),
    message("m1", "1", 1000, rep, "first"),
  ]);
  const occurrences = folded.map((entry) =>
    foldedAttachments(entry, filesOf, (file) => file.sha).map((file) => [file.record_id, file.id]),
  );
  expect(occurrences).toEqual([
    [["record_f2", "alibaba:attachment:same"]],
    [["record_f1-reextracted", "alibaba:attachment:same"]],
  ]);
});
