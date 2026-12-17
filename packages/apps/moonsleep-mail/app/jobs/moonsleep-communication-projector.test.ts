import { describe, expect, it, vi } from "vitest";
import { asObject, asString, nonRetryable } from "./mail-evidence.js";
import type { MailWorker } from "./runtime.js";
import executeMoonSleepCommunicationProjector, {
  moonSleepCommunicationProjectionIds,
  moonSleepHandoffMailbox,
} from "./moonsleep-communication-projector.js";

const sourceId = "gmail:message-observation:provider-1:observation-1";
const classifierId = "derived-classifier-1";

function context(records: Record<string, Record<string, unknown>>): MailWorker {
  return {
    job: { id: "projector-job", name: "moonsleep.communications.message_projector_v1", config: {} },
    input: {
      event: {
        type: "record.ingested",
        properties: { platform: "nex-derived", record_id: classifierId },
      },
    },
    invoke: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "communications.messages.observe") {
        return {
          created: true,
          replayed: false,
          became_current: true,
          observation_id: `observation-${String(params.projection_record_id)}`,
        };
      }
      if (method === "records.get") {
        const record = records[String(params.id)];
        if (record) {
          return { record };
        }
        if (String(params.id).includes("projection")) {
          return {
            record: {
              id: String(params.id),
              platform: "nex-derived",
              timestamp: 1_721_234_567_200,
              received_at: 1_721_234_567_201,
            },
          };
        }
        throw new Error("record not found");
      }
      throw new Error(`unexpected method ${method}`);
    }),
    models: { generateStructured: vi.fn() },
    derivedRecords: { lookup: vi.fn().mockResolvedValue(null), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn() },
  };
}

function classifierRecord(): Record<string, unknown> {
  return {
    id: classifierId,
    platform: "nex-derived",
    payload: {
      derivation: {
        producer_id: "moonsleep.communications.gmail_classifier",
        producer_version: "2026-07-22.1.2026-07-22.2",
        source_record_id: sourceId,
      },
      assertion: {
        classification: {
          helpdesk_relevance: "include",
          issue_summary: "Damaged item replacement",
          tags: [
            { tag: "relationship:customer_support", confidence: 0.99, rationale: "support" },
            { tag: "issue:damaged_item", confidence: 0.98, rationale: "damage" },
          ],
        },
      },
    },
  };
}

function sourceRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: sourceId,
    platform: "gmail",
    content: "Customer message",
    sender_contact_id: "Customer@Example.com",
    receiver_contact_id: "casey@moonsleep.co",
    recipients: ["casey@moonsleep.co"],
    timestamp: 1_721_234_567_000,
    received_at: 1_721_234_567_100,
    metadata: {
      direction: "inbound",
      thread_id: "gmail-thread-1",
      headers: {
        message_id: "<reply-1@example.com>",
        references: "<root@example.com> <parent@example.com>",
      },
    },
    ...overrides,
  };
}

describe("MoonSleep communication projector", () => {
  it("keeps object identity, trims only strings and marks invalid input as permanent", () => {
    const record = { id: "  mail-1  " };
    expect(asObject(record)).toBe(record);
    expect(asString(record.id)).toBe("mail-1");
    for (const value of [null, ["mail-1"], 42]) {
      expect(asObject(value)).toEqual({});
      expect(asString(value)).toBe("");
    }
    expect(asString(record)).toBe("");
    expect(nonRetryable("bad input")).toMatchObject({ message: "bad input", retryable: false });
  });

  it("deduplicates mailbox copies by RFC Message-ID and groups exact transport contacts", async () => {
    const first = context({ [classifierId]: classifierRecord(), [sourceId]: sourceRecord() });
    const secondSourceId = "gmail:message-observation:provider-2:observation-2";
    const secondClassifierId = "derived-classifier-2";
    const secondClassifier = classifierRecord();
    secondClassifier.id = secondClassifierId;
    (
      secondClassifier.payload as { derivation: { source_record_id: string } }
    ).derivation.source_record_id = secondSourceId;
    const secondRecord = sourceRecord({
      id: secondSourceId,
      receiver_contact_id: "tyler@moonsleep.co",
      metadata: {
        direction: "inbound",
        thread_id: "a-different-mailbox-thread",
        headers: { message_id: "<reply-1@example.com>", references: "<root@example.com>" },
      },
    });
    const second = context({
      [secondClassifierId]: secondClassifier,
      [secondSourceId]: secondRecord,
    });
    second.input = {
      event: {
        type: "record.ingested",
        properties: { platform: "nex-derived", record_id: `  ${secondClassifierId}  ` },
      },
    };
    const assertions: Array<Record<string, unknown>> = [];
    first.derivedRecords.commit = vi.fn(async (request) => {
      assertions.push(request.assertion);
      return { record_id: "projection-1" };
    });
    second.derivedRecords.commit = vi.fn(async (request) => {
      assertions.push(request.assertion);
      return { record_id: "projection-2" };
    });
    await executeMoonSleepCommunicationProjector(first);
    await executeMoonSleepCommunicationProjector(second);
    const left = assertions[0]?.projection as Record<string, unknown>;
    const right = assertions[1]?.projection as Record<string, unknown>;
    expect(left.logical_message_id).toBe(
      "logical_email_b4a06aa4c6b258ebf8d3e9ff8acea86da909ed4416970fefba0811cd8dfaa777",
    );
    expect(left.conversation_id).toBe(
      "email_conversation_3b541005146620924aa75686a695ef46cb37558b3e83e1fd10ec2a7a70f6d0f6",
    );
    expect(right.logical_message_id).toBe(left.logical_message_id);
    expect(right.conversation_id).toBe(left.conversation_id);
    expect(right.communication_stream_id).toBe(left.communication_stream_id);
  });

  it("uses an exact website-form email as a transport anchor", async () => {
    const formClassification = classifierRecord();
    const classification = (
      (formClassification.payload as Record<string, unknown>).assertion as Record<string, unknown>
    ).classification as { tags: Array<Record<string, unknown>> };
    classification.tags.push({
      tag: "relationship:automated_notification",
      confidence: 1,
      rationale: "Known website form transport",
    });
    const ctx = context({
      [classifierId]: formClassification,
      [sourceId]: sourceRecord({
        sender_contact_id: "notify@web3forms.com",
        content: "name : Peyton\nemail : Peyton.Customer+Support@Example.com\nmessage : Help",
      }),
    });
    let assertion: Record<string, unknown> | undefined;
    ctx.derivedRecords.commit = vi.fn(async (request) => {
      assertion = request.assertion;
      return { record_id: "projection-form" };
    });
    const result = await executeMoonSleepCommunicationProjector(ctx);
    expect(result.helpdesk_candidate).toBe(true);
    expect(assertion?.projection).toMatchObject({
      external_participant_email: "peyton.customer+support@example.com",
      stream_basis: "exact_email_transport_anchor",
    });
    expect(assertion?.helpdesk_admission).toEqual({
      recognized_website_support_form: true,
      automated_notification: true,
      gmail_draft: false,
      moonsleep_automatic_reply: false,
      web3forms_relay_address: false,
      classifier_relevance: "include",
      policy_version: "2026-07-23.8",
    });
  });

  it("uses the submitted field, never an address in the subject, message or signature", () => {
    const body =
      "Name: Jo\r\nEmail: Jo+Case@example.com\r\nTopic: Help\r\n\r\nEmail: other@example.com";
    const form = {
      sender_contact_id: "contact@mail.moonsleep.co",
      content: "Subject: MoonSleep Contact\r\n\r\n" + body,
    };
    for (const metadata of [
      { direction: "inbound" },
      { body_text: body, headers: { reply_to: "Jo <jo+case@example.com>" } },
      { body_text: body, reply_to: "Jo+Case@EXAMPLE.com", headers: { reply_to: "" } },
    ]) {
      const projection = moonSleepCommunicationProjectionIds(
        sourceRecord({ ...form, metadata }),
        sourceId,
      );
      expect(projection).toMatchObject({
        stream_basis: "exact_email_transport_anchor",
        external_participant_email: "jo+case@example.com",
        canonical_customer_identity: false,
      });
    }
    const ordinary = sourceRecord({ content: body });
    expect(moonSleepCommunicationProjectionIds(ordinary, sourceId).external_participant_email).toBe(
      "customer@example.com",
    );
  });

  it("keeps a legacy form out of the relay stream even with a malformed Reply-To", () => {
    const submission = sourceRecord({
      sender_contact_id: "notify@web3forms.com",
      metadata: { direction: "inbound", headers: { reply_to: "someone.else@example.com" } },
      content: "name : Peyton\nemail : peyton@example.com\nmessage : Help",
    });
    expect(
      moonSleepCommunicationProjectionIds(submission, sourceId).external_participant_email,
    ).toBeNull();
  });

  it("accepts a single matching Reply-To across both saved representations", () => {
    const fields = "Name: Jo\nEmail: jo@example.com\nTopic: Order Support\n\nI need help.";
    const record = sourceRecord({
      sender_contact_id: "contact@mail.moonsleep.co",
      content: "Subject: Order\n\n" + fields,
      metadata: {
        direction: "inbound",
        body_text: fields.replaceAll("\n", "\r\n"),
        headers: { "Reply-To": "Jo <JO@example.com>" },
        reply_to: "jo@example.com",
      },
    });
    expect(moonSleepCommunicationProjectionIds(record, sourceId).external_participant_email).toBe(
      "jo@example.com",
    );
  });

  it("keeps submissions without a usable field separate even on the same relay", async () => {
    const streams = new Set<string>();
    for (const [message, sender, content] of [
      ["one", "contact@mail.moonsleep.co", "Name: Jo\nTopic: Help\n\nNo address"],
      [
        "two",
        "contact@mail.moonsleep.co",
        "Name: Jo\nEmail: \nTopic: Help\n\nEmail: other@example.com",
      ],
      ["three", "notify@web3forms.com", "message : quoted\nemail : unrelated@example.com"],
    ] as const) {
      const ctx = context({
        [classifierId]: classifierRecord(),
        [sourceId]: sourceRecord({
          sender_contact_id: sender,
          content,
          metadata: { direction: "inbound", message_id: "<" + message + "@example.com>" },
        }),
      });
      ctx.derivedRecords.commit = vi.fn().mockResolvedValue({ record_id: "projection-form" });
      const result = await executeMoonSleepCommunicationProjector(ctx);
      expect(result.helpdesk_candidate).toBe(false);
      expect(ctx.invoke).toHaveBeenCalledWith(
        "communications.messages.observe",
        expect.objectContaining({
          external_participant_email: null,
          communication_stream_id: expect.stringMatching(/^email_stream_unresolved_/u),
        }),
      );
      streams.add(String(result.communication_stream_id));
    }
    expect(streams.size).toBe(3);
  });

  it("gives each customer of MoonSleep's own contact form their own stream", async () => {
    const formBody = (name: string, email: string) =>
      `Name: ${name}\nEmail: ${email}\nTopic: Order Support\n\nWhere is my pillow?\n\n` +
      "Sent from the contact form on www.moonsleep.co. Reply to this email to answer the customer.";
    const project = async (name: string, email: string) => {
      const ctx = context({
        [classifierId]: classifierRecord(),
        [sourceId]: sourceRecord({
          sender_contact_id: "contact@mail.moonsleep.co",
          content: formBody(name, email),
        }),
      });
      let assertion: Record<string, unknown> | undefined;
      ctx.derivedRecords.commit = vi.fn(async (request) => {
        assertion = request.assertion;
        return { record_id: `projection-${name}` };
      });
      const result = await executeMoonSleepCommunicationProjector(ctx);
      return { result, projection: assertion?.projection as Record<string, unknown>, assertion };
    };
    const leomi = await project("Leomi", "Leomi.Customer@Example.com");
    const jannine = await project("Jannine", "jannine@example.com");
    expect(leomi.result.helpdesk_candidate).toBe(true);
    expect(leomi.projection).toMatchObject({
      external_participant_email: "leomi.customer@example.com",
    });
    expect(jannine.projection).toMatchObject({ external_participant_email: "jannine@example.com" });
    expect(leomi.projection.communication_stream_id).not.toBe(
      jannine.projection.communication_stream_id,
    );
    expect(leomi.assertion?.helpdesk_admission).toMatchObject({
      recognized_website_support_form: true,
    });
  });

  it("withholds an automated reminder even when the classifier also tags customer support", async () => {
    const reminderClassification = classifierRecord();
    const classification = (
      (reminderClassification.payload as Record<string, unknown>).assertion as Record<
        string,
        unknown
      >
    ).classification as { tags: Array<Record<string, unknown>> };
    classification.tags.push({
      tag: "relationship:automated_notification",
      confidence: 1,
      rationale: "Superhuman reminder transport",
    });
    const ctx = context({
      [classifierId]: reminderClassification,
      [sourceId]: sourceRecord({
        sender_contact_id: "reminder@superhuman.com",
        content: "Reminder: damaged pillow response",
      }),
    });
    let assertion: Record<string, unknown> | undefined;
    ctx.derivedRecords.commit = vi.fn(async (request) => {
      assertion = request.assertion;
      return { record_id: "projection-reminder" };
    });

    const result = await executeMoonSleepCommunicationProjector(ctx);

    expect(result.helpdesk_candidate).toBe(false);
    expect(assertion?.projection).toMatchObject({
      external_participant_email: "reminder@superhuman.com",
    });
    expect(assertion?.helpdesk_admission).toEqual({
      recognized_website_support_form: false,
      automated_notification: true,
      gmail_draft: false,
      moonsleep_automatic_reply: false,
      web3forms_relay_address: false,
      classifier_relevance: "include",
      policy_version: "2026-07-23.8",
    });
    expect(ctx.invoke).toHaveBeenCalledWith(
      "communications.messages.observe",
      expect.objectContaining({ helpdesk_candidate: false }),
    );
  });

  it("keeps a customer-tagged excluded message in evidence without admitting it to Helpdesk", async () => {
    const excludedClassification = classifierRecord();
    const classification = (
      (excludedClassification.payload as Record<string, unknown>).assertion as Record<
        string,
        unknown
      >
    ).classification as Record<string, unknown>;
    classification.helpdesk_relevance = "exclude";
    const ctx = context({
      [classifierId]: excludedClassification,
      [sourceId]: sourceRecord({ content: "Thanks, the delivery arrived." }),
    });
    let assertion: Record<string, unknown> | undefined;
    ctx.derivedRecords.commit = vi.fn(async (request) => {
      assertion = request.assertion;
      return { record_id: "projection-excluded-customer-message" };
    });

    const result = await executeMoonSleepCommunicationProjector(ctx);

    expect(result.helpdesk_candidate).toBe(false);
    expect(assertion?.effective_tags).toContain("relationship:customer_support");
    expect(assertion?.helpdesk_admission).toMatchObject({
      classifier_relevance: "exclude",
      policy_version: "2026-07-23.8",
    });
    expect(ctx.invoke).toHaveBeenCalledWith(
      "communications.messages.observe",
      expect.objectContaining({ helpdesk_candidate: false }),
    );
  });

  it("withholds generated Web3Forms relay addresses from the customer queue", async () => {
    const ctx = context({
      [classifierId]: classifierRecord(),
      [sourceId]: sourceRecord({
        sender_contact_id: "casey@moonsleep.co",
        recipients: [
          "0100019f8b9b68ba-67165b39-9f2e-4bc9-80f2-a41a293349c0-000000@app.web3forms.com",
        ],
        metadata: {
          direction: "outbound",
          thread_id: "gmail-thread-relay",
          headers: { message_id: "<relay-reply@moonsleep.co>" },
        },
      }),
    });
    let assertion: Record<string, unknown> | undefined;
    ctx.derivedRecords.commit = vi.fn(async (request) => {
      assertion = request.assertion;
      return { record_id: "projection-web3forms-relay" };
    });

    const result = await executeMoonSleepCommunicationProjector(ctx);

    expect(result.helpdesk_candidate).toBe(false);
    expect(assertion?.projection).toMatchObject({
      external_participant_email:
        "0100019f8b9b68ba-67165b39-9f2e-4bc9-80f2-a41a293349c0-000000@app.web3forms.com",
    });
    expect(assertion?.helpdesk_admission).toMatchObject({
      web3forms_relay_address: true,
      classifier_relevance: "include",
      policy_version: "2026-07-23.8",
    });
  });

  it("infers an inbound direction from exact participants when Gmail direction is unverified", async () => {
    const ctx = context({
      [classifierId]: classifierRecord(),
      [sourceId]: sourceRecord({
        sender_contact_id: "customer@example.com",
        receiver_contact_id: "casey@moonsleep.co",
        recipients: ["casey@moonsleep.co"],
        metadata: {
          direction: "unknown",
          thread_id: "gmail-thread-unknown-inbound",
          headers: { message_id: "<unknown-inbound@example.com>" },
        },
      }),
    });
    let assertion: Record<string, unknown> | undefined;
    ctx.derivedRecords.commit = vi.fn(async (request) => {
      assertion = request.assertion;
      return { record_id: "projection-inferred-inbound" };
    });

    const result = await executeMoonSleepCommunicationProjector(ctx);

    expect(result.helpdesk_candidate).toBe(true);
    expect(assertion).toMatchObject({
      message_direction: "inbound",
      projection: {
        external_participant_email: "customer@example.com",
        stream_basis: "exact_email_transport_anchor",
      },
    });
  });

  it("withholds operator-only mail that has no external participant anchor", async () => {
    const ctx = context({
      [classifierId]: classifierRecord(),
      [sourceId]: sourceRecord({
        sender_contact_id: "hello@moonsleep.co",
        receiver_contact_id: "casey@moonsleep.co",
        recipients: ["casey@moonsleep.co"],
        metadata: {
          direction: "outbound",
          thread_id: "gmail-thread-operator-only",
          headers: { message_id: "<operator-only@moonsleep.co>" },
        },
      }),
    });
    let assertion: Record<string, unknown> | undefined;
    ctx.derivedRecords.commit = vi.fn(async (request) => {
      assertion = request.assertion;
      return { record_id: "projection-operator-only" };
    });

    const result = await executeMoonSleepCommunicationProjector(ctx);

    expect(result.helpdesk_candidate).toBe(false);
    expect(assertion?.projection).toMatchObject({
      external_participant_email: null,
      stream_basis: "unresolved_message",
    });
    expect(ctx.invoke).toHaveBeenCalledWith(
      "communications.messages.observe",
      expect.objectContaining({ helpdesk_candidate: false }),
    );
  });

  it("keeps Gmail drafts out of the customer queue and response clock", async () => {
    const ctx = context({
      [classifierId]: classifierRecord(),
      [sourceId]: sourceRecord({
        sender_contact_id: "casey@moonsleep.co",
        receiver_contact_id: "customer@example.com",
        recipients: ["customer@example.com"],
        metadata: {
          direction: "draft",
          gmail_draft_label: true,
          label_ids: ["DRAFT"],
          thread_id: "gmail-thread-draft",
          headers: { message_id: "<draft@example.com>" },
        },
      }),
    });
    let assertion: Record<string, unknown> | undefined;
    ctx.derivedRecords.commit = vi.fn(async (request) => {
      assertion = request.assertion;
      return { record_id: "projection-draft" };
    });

    const result = await executeMoonSleepCommunicationProjector(ctx);

    expect(result.helpdesk_candidate).toBe(false);
    expect(assertion).toMatchObject({
      helpdesk_admission: {
        gmail_draft: true,
        policy_version: "2026-07-23.8",
      },
      projection: {
        external_participant_email: "customer@example.com",
      },
    });
    expect(ctx.invoke).toHaveBeenCalledWith(
      "communications.messages.observe",
      expect.objectContaining({ helpdesk_candidate: false }),
    );
  });

  it("keeps MoonSleep automatic replies in evidence but out of the Helpdesk queue", async () => {
    const ctx = context({
      [classifierId]: classifierRecord(),
      [sourceId]: sourceRecord({
        sender_contact_id: "casey@moonsleep.co",
        receiver_contact_id: "customer@example.com",
        recipients: ["customer@example.com"],
        content: "Hi there! I'm traveling right now (this is an automated reply).",
        metadata: {
          direction: "outbound",
          from: "Casey at MoonSleep <casey@moonsleep.co>",
          to: "customer@example.com",
          subject: "MoonSleep- I've got your message! Re: Where is my order?",
          label_ids: ["SENT"],
          thread_id: "gmail-thread-auto-reply",
          headers: { message_id: "<auto-reply@moonsleep.co>" },
        },
      }),
    });
    let assertion: Record<string, unknown> | undefined;
    ctx.derivedRecords.commit = vi.fn(async (request) => {
      assertion = request.assertion;
      return { record_id: "projection-auto-reply" };
    });

    const result = await executeMoonSleepCommunicationProjector(ctx);

    expect(result.helpdesk_candidate).toBe(false);
    expect(assertion).toMatchObject({
      helpdesk_admission: {
        moonsleep_automatic_reply: true,
        policy_version: "2026-07-23.8",
      },
      projection: {
        external_participant_email: "customer@example.com",
      },
    });
    expect(ctx.invoke).toHaveBeenCalledWith(
      "communications.messages.observe",
      expect.objectContaining({
        helpdesk_candidate: false,
        message_direction: "outbound",
      }),
    );
  });

  it("materializes a previously committed projection during replay", async () => {
    const ctx = context({ [classifierId]: classifierRecord(), [sourceId]: sourceRecord() });
    const assertion = {
      source_record_id: sourceId,
      helpdesk_candidate: true,
      issue_summary: "Shipping ETA",
      message_direction: "inbound",
      effective_tags: ["relationship:customer_support", "issue:shipping_eta"],
      projection: {
        logical_message_id: "logical-existing",
        conversation_id: "conversation-existing",
        communication_stream_id: "stream-existing",
        external_participant_email: "customer@example.com",
      },
    };
    ctx.derivedRecords.lookup = vi.fn().mockResolvedValue({
      record_id: "projection-existing",
      assertion,
    });
    const commit = vi.fn();
    ctx.derivedRecords.commit = commit;
    const result = await executeMoonSleepCommunicationProjector(ctx);
    expect(commit).not.toHaveBeenCalled();
    expect(ctx.invoke).toHaveBeenCalledWith(
      "communications.messages.observe",
      expect.objectContaining({
        projection_record_id: "projection-existing",
        logical_message_id: "logical-existing",
      }),
    );
    expect(result).toMatchObject({
      reused_existing: true,
      projection_record_id: "projection-existing",
      materialization_replayed: false,
    });
  });

  it("applies append-only operator tag corrections in observed order", async () => {
    const correctionAdd = {
      id: "correction-1",
      platform: "moonsleep-communication",
      payload: {
        record_family: "tag_correction",
        source_record_id: sourceId,
        action: "add",
        tag: "issue:replacement",
        actor_id: "tyler",
        observed_at: "2026-07-22T12:00:00Z",
      },
    };
    const correctionRemove = {
      id: "correction-2",
      platform: "moonsleep-communication",
      payload: {
        record_family: "tag_correction",
        source_record_id: sourceId,
        action: "remove",
        tag: "issue:damaged_item",
        actor_id: "casey",
        observed_at: "2026-07-22T12:01:00Z",
      },
    };
    const ctx = context({
      [classifierId]: classifierRecord(),
      [sourceId]: sourceRecord(),
      "correction-1": correctionAdd,
      "correction-2": correctionRemove,
    });
    ctx.input = {
      ...ctx.input,
      correction_record_ids: ["correction-2", "correction-1"],
    };
    let assertion: Record<string, unknown> | undefined;
    ctx.derivedRecords.commit = vi.fn(async (request) => {
      assertion = request.assertion;
      return { record_id: "projection-corrected" };
    });
    const result = await executeMoonSleepCommunicationProjector(ctx);
    expect(result.effective_tags).toEqual(["issue:replacement", "relationship:customer_support"]);
    expect(assertion?.correction_record_ids).toEqual(["correction-1", "correction-2"]);
  });

  it("rejects a correction for another source record", async () => {
    const ctx = context({
      [classifierId]: classifierRecord(),
      [sourceId]: sourceRecord(),
      "correction-wrong": {
        id: "correction-wrong",
        platform: "moonsleep-communication",
        payload: {
          record_family: "tag_correction",
          source_record_id: "gmail:message:someone-else",
          action: "add",
          tag: "issue:replacement",
          actor_id: "tyler",
          observed_at: "2026-07-22T12:00:00Z",
        },
      },
    });
    ctx.input = { ...ctx.input, correction_record_ids: ["correction-wrong"] };
    await expect(executeMoonSleepCommunicationProjector(ctx)).rejects.toMatchObject({
      message: "invalid MoonSleep tag correction record: correction-wrong",
      retryable: false,
    });
  });

  it("names Tyler's mailbox only when Casey's send to a customer copies him (2026-09-23 hand-offs)", () => {
    const send = (sender: string, recipients: string[]) => ({
      sender_contact_id: sender,
      recipients: recipients.map((id) => ({ id, name: null })),
      metadata: { direction: "outbound" },
    });
    // "Hi Kellie! Adding Tyler to help get that canceled and refunded for you!"
    expect(
      moonSleepHandoffMailbox(
        send("casey@moonsleep.co", ["kellie@example.com", "tyler@moonsleep.co"]),
      ),
    ).toBe("tyler@moonsleep.co");
    expect(
      moonSleepHandoffMailbox(
        send("hello@moonsleep.co", ["kim@example.com", "Tyler@MoonSleep.co"]),
      ),
    ).toBe("tyler@moonsleep.co");
    // Casey's reply that does not copy Tyler, and Tyler's own reply copying Casey, are ordinary sends.
    expect(moonSleepHandoffMailbox(send("casey@moonsleep.co", ["kellie@example.com"]))).toBeNull();
    expect(
      moonSleepHandoffMailbox(
        send("tyler@moonsleep.co", ["kellie@example.com", "casey@moonsleep.co"]),
      ),
    ).toBeNull();
    // A customer's message copying both of us is inbound, never a hand-off.
    expect(
      moonSleepHandoffMailbox({
        sender_contact_id: "kellie@example.com",
        recipients: [{ id: "casey@moonsleep.co" }, { id: "tyler@moonsleep.co" }],
        metadata: { direction: "inbound" },
      }),
    ).toBeNull();
  });
});
