import { describe, expect, it } from "vitest";
import { moonSleepClaimsLogicalEmail as identity, validateMoonSleepClaimsLogicalEmail as validate } from "./logical-email.js";

describe("Claims evidence identity", () => {
  const raw = {
    id: "gmail:message:a", content: "parcel", metadata: { rfc_message_id: " <A@EXAMPLE.TEST> " },
  };

  it("normalizes RFC brackets and case without discarding differing evidence", () => {
    const copy = { ...raw, id: "gmail:message-observation:a:1", metadata: { rfc_message_id: "a@example.test" } };
    const first = identity(raw);
    expect(identity(copy).logical_email_id).toBe(first.logical_email_id);
    expect(identity({ ...copy, content: "changed" }).logical_email_id).not.toBe(first.logical_email_id);
    expect(validate(first, raw)).toEqual(first);
    expect(() => validate(first, copy)).toThrow("does not match");
    expect(() => validate({ ...first, source_record_ids: [raw.id, copy.id] }, raw)).toThrow("does not match");
    expect(() => validate({ ...first, evidence_sha256: "0".repeat(64) }, raw)).toThrow("does not match");
  });

  it("keeps evidence keys stable across key order and intervening malformed inputs", () => {
    const metadata = { ...raw.metadata, subject: " delay ", body_text: "  " };
    const attachment = { size: -1.75, filename: " tag " };
    const expected = {
      logical_email_id: "logical_email_7bce83d46920a5edff3365ca28cfc35c277f83df90b2c74b2392e8b5dfc32c7b",
      evidence_sha256: "b4a76911052082a553bab904e076cd941deecba9397abaef374dd641873511b7",
      identity_basis: "rfc_message_id_and_evidence",
      source_record_ids: [raw.id],
    };
    expect(identity({ ...raw, metadata, attachments: [null, [], attachment] })).toEqual(expected);
    for (const value of [null, [], "", "  ", 42, NaN, Infinity]) {
      expect(identity({ ...raw, metadata: value })).toEqual(identity({ id: raw.id, content: "parcel" }));
      expect(() => identity({ id: value })).toThrow(/^Claims logical email requires a source record id$/);
    }
    expect(validate(expected, {
      attachments: [{}, {}, { filename: "tag", size: -1.75 }],
      metadata: { subject: "delay", rfc_message_id: "a@example.test" },
      content: " parcel ", id: " gmail:message:a ",
    })).toEqual(expected);
  });

  it("keeps mailbox scope, chooses the sender for outbound mail and falls back to source", () => {
    const metadata = { message_id: "m", to: "Ops <A@EXAMPLE.TEST>", from: "b@example.test" };
    const inbound = identity({ ...raw, metadata });
    expect(inbound.identity_basis).toBe("mailbox_gmail_message");
    const outbound = (from: string) => identity({
      ...raw, metadata: { ...metadata, direction: "outbound", from },
    }).logical_email_id;
    expect(outbound("a@example.test")).toBe(inbound.logical_email_id);
    expect(outbound("b@example.test")).not.toBe(inbound.logical_email_id);
    expect(identity({ id: raw.id, metadata: { rfc_message_id: "a\0b" } }).identity_basis).toBe("source_record");
    expect(() => identity({})).toThrow("source record id");
  });
});
