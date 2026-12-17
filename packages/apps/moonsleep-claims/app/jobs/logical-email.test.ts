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
