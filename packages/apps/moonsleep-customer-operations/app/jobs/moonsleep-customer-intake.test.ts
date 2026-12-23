import { mockInvoke } from "./test-runtime.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./runtime.js";
import { canonicalJsonSha256 } from "./canonical-json.js";
import {
  INTERNAL_MOONSLEEP_CUSTOMER_INTAKE_JOB_ID,
  INTERNAL_MOONSLEEP_CUSTOMER_SITUATION_JOB_ID,
} from "./moonsleep-customer-intake-contract.js";
import execute from "./index.js";

const recordId = `record_${"a".repeat(64)}`;
const projectionRecordId = `record_${"b".repeat(64)}`;

function gmailRecord(direction: "inbound" | "outbound" = "inbound") {
  const inbound = direction === "inbound";
  return {
    id: recordId,
    platform: "gmail",
    source_record_type: "gmail.message",
    content: inbound ? "Where is my order?" : "We are checking on this.",
    connection_id: "gmail-connection-1",
    thread_id: "thread-1",
    sender_entity_id: inbound ? "customer@example.com" : "entity-operator-1",
    sender_contact_id: inbound ? "customer@example.com" : "casey@moonsleep.co",
    receiver_contact_id: inbound ? "casey@moonsleep.co" : "customer@example.com",
    recipients: [inbound ? "casey@moonsleep.co" : "customer@example.com"],
    timestamp: 1_700_000_000_000,
    received_at: 1_700_000_000_100,
    metadata: {
      direction,
      thread_id: "thread-1",
      headers: { message_id: "<message-1@example.com>" },
    } as {
      direction: string;
      thread_id: string;
      headers: Record<string, string>;
      [key: string]: unknown;
    },
  };
}

/** Loop bookkeeping answers for an intake fake: one open loop, one state facet, all idempotent. */
function loopRuntimeAnswers(
  state: {
    loops: Map<string, number>;
    attachments: Map<string, Record<string, unknown>>;
  },
  method: string,
  params: Record<string, unknown>,
): unknown {
  switch (method) {
    case "graph.configurations.register":
      return {
        basis: { basis_type: "governed_configuration" },
        replayed: false,
      };
    case "facets.definitions.get":
      return { definition: { id: params.id, definition_version: 1 } };
    case "loops.get": {
      const revision = state.loops.get(String(params.id));
      if (revision === undefined) {
        throw new Error("object_not_found");
      }
      return { loop: { id: params.id, revision, lifecycle_state: "open" } };
    }
    case "loops.create":
      state.loops.set(String(params.id), 1);
      return { loop: { id: params.id, revision: 1 }, replayed: false };
    case "graph.relationships.assert":
      return { relationship: { id: "rel" }, replayed: false };
    case "memory.evidence.foundation.create":
      return {
        episode: { episode_id: "episode-1" },
        facts: [{ item: { fact: { id: "fact_test" } }, reused: false }],
        sets: [{ set: { id: "evidence_set_test" }, reused: false }],
        reused: false,
      };
    case "memory.evidence.observations.head.get":
      return { item: null };
    case "memory.evidence.observations.commit":
      return {
        item: {
          observation: { id: "observation_test" },
          receipt: {
            receipt_id: "evidence_commit_receipt_test",
            new_head_id: "observation_test",
          },
        },
        reused: false,
      };
    case "facets.attachments.list": {
      const row = state.attachments.get(String(params.subject_id));
      return { attachments: row ? [row] : [] };
    }
    case "facets.attachments.get": {
      const row = state.attachments.get(String(params.id).replace(/:state$/u, ""));
      if (!row) {
        throw new Error("object_not_found: Facet Attachment not found");
      }
      return { attachment: row };
    }
    case "facets.attachments.create": {
      const row = {
        ...params,
        id: params.id,
        revision: 1,
        values: params.values,
        lifecycle_state: "active",
      };
      const key = String(params.attachment_slot === "cursor" ? params.id : params.subject_id);
      if (state.attachments.has(key)) throw new Error("already_exists");
      state.attachments.set(key, row);
      return { attachment: row, replayed: false };
    }
    case "facets.attachments.revise": {
      const row = state.attachments.get(String(params.subject_id)) ?? {};
      const revised = {
        ...row,
        revision: Number(row.revision ?? 1) + 1,
        values: params.values,
      };
      state.attachments.set(String(params.subject_id), revised);
      return { attachment: revised, replayed: false };
    }
    default:
      return undefined;
  }
}

function intakeContext(
  record = gmailRecord(),
  attachments = new Map<string, Record<string, unknown>>(),
): JobScriptContext {
  const loopState = {
    loops: new Map<string, number>(),
    attachments,
  };
  const invoke = mockInvoke(async (method: string, params: Record<string, unknown>) => {
    const loopAnswer = loopRuntimeAnswers(loopState, method, params);
    if (loopAnswer !== undefined) {
      return loopAnswer;
    }
    if (method === "records.get") {
      if (params.id === record.id) {
        return { record };
      }
      if (params.id === projectionRecordId) {
        return {
          record: {
            id: projectionRecordId,
            platform: "nex-derived",
            timestamp: 1_700_000_000_200,
            received_at: 1_700_000_000_200,
          },
        };
      }
    }
    if (method === "moonsleep.customer_operations.inspect") {
      return {
        focus: "brief",
        status: "unavailable",
        reason: "none published",
        references: [],
      };
    }
    if (method === "communications.messages.observe") {
      return {
        created: true,
        replayed: false,
        became_current: true,
        observation_id: "obs-1",
      };
    }
    if (method === "contacts.observe") {
      return { canonical_entity_id: "entity-customer-1", replayed: false };
    }
    if (method === "jobs.runs.list") {
      return { runs: [] };
    }
    if (method === "jobs.invoke") {
      return { run: { id: "jobrun-situation-1" }, replayed: false };
    }
    throw new Error(`unexpected method ${method}`);
  });
  return {
    job: {
      id: INTERNAL_MOONSLEEP_CUSTOMER_INTAKE_JOB_ID,
      name: "moonsleep.customer_operations.intake_v1",
      description: null,
      config: {
        situation_job_id: INTERNAL_MOONSLEEP_CUSTOMER_SITUATION_JOB_ID,
      },
    },
    run: {
      id: "jobrun-intake-1",
      trigger_source: "event",
      created_at: new Date(0).toISOString(),
    },
    execution: {} as JobScriptContext["execution"],
    abortSignal: new AbortController().signal,
    input: {
      events: [
        {
          id: "event-1",
          type: "record.ingested",
          properties: { platform: "gmail", record_id: record.id },
        },
      ],
    },
    invoke,
    derivedRecords: {
      lookup: vi.fn().mockResolvedValue(null),
      commit: vi.fn(async (request: import("./runtime.js").DerivedRecordCommitRequest) => ({
        record_id: projectionRecordId,
        assertion: request.assertion,
      })),
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    now: new Date("2026-09-01T03:00:00.000Z"),
  };
}

describe("MoonSleep continuous customer intake", () => {
  it("projects an inbound automatic reply for history without admitting it", async () => {
    const record = gmailRecord();
    record.metadata = {
      ...record.metadata,
      subject: "Order update",
      headers: { ...record.metadata.headers, "Auto-Submitted": "auto-replied" },
    };
    const ctx = intakeContext(record);

    await expect(execute(ctx)).resolves.toMatchObject({
      ok: true,
      admitted: false,
      skip_reason: "automatic_reply",
    });
    expect(vi.mocked(ctx.invoke).mock.calls.some(([method]) => method === "jobs.invoke")).toBe(
      false,
    );
    expect(vi.mocked(ctx.invoke).mock.calls.some(([method]) => method === "contacts.observe")).toBe(
      false,
    );

    const bySubject = gmailRecord();
    bySubject.metadata = {
      ...bySubject.metadata,
      subject: "Automatic reply: MoonSleep Contact",
    };
    await expect(execute(intakeContext(bySubject))).resolves.toMatchObject({
      admitted: false,
      skip_reason: "automatic_reply",
    });

    const byProvider = {
      ...gmailRecord(),
      payload: {
        source_metadata: {
          provider_payload: {
            provider_object_json: JSON.stringify({
              payload: {
                headers: [{ name: "X-Auto-Response-Suppress", value: "All" }],
              },
            }),
          },
        },
      },
    };
    await expect(execute(intakeContext(byProvider))).resolves.toMatchObject({
      admitted: false,
      skip_reason: "automatic_reply",
    });
  });

  it("projects mail from an automated sender for history without spending an investigation", async () => {
    // 2026-09-05 20:11Z: a sign-in notification from a no-reply mailbox went through intake,
    // Situation and a Codex turn before the agent classed it as non-customer mail.
    for (const sender of [
      "noreply@claude.ai",
      "no-reply@accounts.example.com",
      "do-not-reply+abc@shop.example",
      "MAILER-DAEMON@googlemail.com",
      "notifications@github.com",
      "receipts@shopify.com",
      "billing@stripe.com",
    ]) {
      const record = gmailRecord();
      record.sender_entity_id = sender;
      record.sender_contact_id = sender;
      record.metadata = {
        ...record.metadata,
        subject: "Your secure link is here",
      };
      const ctx = intakeContext(record);
      await expect(execute(ctx)).resolves.toMatchObject({
        ok: true,
        admitted: false,
        skip_reason: "automated_sender",
      });
      expect(vi.mocked(ctx.invoke).mock.calls.some(([method]) => method === "jobs.invoke")).toBe(
        false,
      );
    }
    // A person at a company mailbox is still a customer.
    const person = gmailRecord();
    person.sender_entity_id = "hello@smallshop.example";
    person.sender_contact_id = "hello@smallshop.example";
    const admitted = await execute(intakeContext(person));
    expect(admitted.skip_reason).not.toBe("automated_sender");
  });

  it("admits a MoonSleep contact-form message as the customer named on the form (2026-10-08)", async () => {
    // Every submission of workers/contact-form comes from contact@mail.moonsleep.co; before this
    // every form customer shared one stream and one Entity on the Customer Service page.
    const record = gmailRecord();
    record.sender_entity_id = "contact@mail.moonsleep.co";
    record.sender_contact_id = "contact@mail.moonsleep.co";
    record.receiver_contact_id = "tyler@moonsleep.co";
    record.recipients = ["hello@moonsleep.co"];
    record.content =
      "Name: Leomi\nEmail: Leomi.Customer@Example.com\nTopic: Order Support\n\nWrong colour arrived.";
    const ctx = intakeContext(record);
    await expect(execute(ctx)).resolves.toMatchObject({
      ok: true,
      admitted: true,
      customer_entity_id: "entity-customer-1",
    });
    const withoutBuilder = intakeContext(record);
    withoutBuilder.job.config = {
      loop_actor_entity_id: "entity-agent",
      skip_inactive_situation_dispatch: true,
    };
    await expect(execute(withoutBuilder)).resolves.toMatchObject({
      admitted: true,
      customer_entity_id: "entity-customer-1",
      situation_job_run_id: null,
    });
    expect(withoutBuilder.invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
    expect(ctx.invoke).toHaveBeenCalledWith(
      "contacts.observe",
      expect.objectContaining({ contact_id: "leomi.customer@example.com" }),
    );
    expect(ctx.invoke).not.toHaveBeenCalledWith(
      "contacts.observe",
      expect.objectContaining({ contact_id: "contact@mail.moonsleep.co" }),
    );
    expect(ctx.invoke).toHaveBeenCalledWith(
      "jobs.invoke",
      expect.objectContaining({
        input: expect.objectContaining({
          counterparty_class: "customer",
          loop_evidence: expect.objectContaining({
            counterparty_email: "leomi.customer@example.com",
          }),
        }),
      }),
    );
  });

  const form = (address: string) => "Name: Jo\nEmail: " + address + "\nTopic: Help\n\nHi";
  const submitted = form("a@example.com");
  it.each([
    ["no address", "Name: Jo\nTopic: Help\n\nHi", {}],
    ["quoted address", "Fwd: Help\n\nEmail: other@example.com", {}],
    ["two fields", form("a@example.com\nEmail: b@example.com"), {}],
    ["multiple addresses", form("a@example.com, b@example.com"), {}],
    ["malformed domain", form("a@bad..example"), {}],
    ["internal", form("a@ops.moonsleep.co"), {}],
    ["automated", form("no-reply+test@example.com"), {}],
    ["relay", form("robot@app.web3forms.com"), {}],
    ["mismatched Reply-To", submitted, { reply_to: "b@example.com" }],
    ["multiple replies", submitted, { headers: { reply_to: "A <a@example.com>, b@example.com" } }],
    [
      "conflicting copies",
      submitted,
      { reply_to: "a@example.com", headers: { reply_to: "b@example.com" } },
    ],
    ["unparseable Reply-To", submitted, { reply_to: "undisclosed" }],
    ["original Reply-To mismatch", submitted, { headers: { "Reply-To": "b@example.com" } }],
    ["mixed case Reply-To mismatch", submitted, { headers: { "reply-TO": "b@example.com" } }],
    [
      "another Reply-To field",
      submitted,
      { headers: { reply_to: "a@example.com", "reply-to": "b@example.com" } },
    ],
    ["a conflicting envelope", submitted, { replyTo: "b@example.com" }],
    ["contradictory submitted addresses", submitted, { body_text: form("b@example.com") }],
    ["a leading dot", form(".a@example.com"), {}],
    ["a trailing dot", form("a.@example.com"), {}],
    ["invalid domain end", form("a@example-.com"), {}],
    ["invalid domain start", form("a@other.-example.com"), {}],
    ["oversized field", form("x".repeat(250) + "@example.com"), {}],
    ["malformed Reply-To", submitted, { reply_to: "a@example.com <invalid>" }],
    ["conflicting body", submitted, { body_text: "Email: b@example.com" }],
  ] as const)(
    "keeps a form with %s out of contacts, loops and investigations",
    async (_, content, metadata) => {
      const record = gmailRecord();
      record.sender_contact_id = "contact@mail.moonsleep.co";
      record.content = content;
      Object.assign(record.metadata, metadata);
      const ctx = intakeContext(record);
      ctx.job.config = {
        ...ctx.job.config,
        loop_actor_entity_id: "entity_observed_" + "b".repeat(40),
      };
      await expect(execute(ctx)).resolves.toMatchObject({
        admitted: false,
        skip_reason: "identity_pending",
      });
      expect(ctx.invoke).toHaveBeenCalledWith(
        "communications.messages.observe",
        expect.objectContaining({
          external_participant_email: null,
          communication_stream_id: expect.stringMatching(/^email_stream_unresolved_/u),
        }),
      );
      for (const method of ["contacts.observe", "loops.create", "jobs.invoke"]) {
        expect(ctx.invoke).not.toHaveBeenCalledWith(method, expect.anything());
      }
    },
  );

  it("replays the saved observation without admitting a different form address", async () => {
    const record = gmailRecord();
    record.sender_contact_id = "contact@mail.moonsleep.co";
    record.content = submitted;
    const ctx = intakeContext(record);
    const commit = vi.fn();
    ctx.derivedRecords.commit = commit;
    ctx.derivedRecords.lookup = vi.fn().mockResolvedValue({
      record_id: projectionRecordId,
      assertion: {
        message_direction: "inbound",
        projection: {
          logical_message_id: "logical_email_saved",
          conversation_id: "email_conversation_saved",
          communication_stream_id: "email_stream_saved",
          external_participant_email: "previous@example.com",
        },
      },
    });
    await expect(execute(ctx)).resolves.toMatchObject({
      admitted: false,
      skip_reason: "identity_pending",
      communication_stream_id: "email_stream_saved",
    });
    expect(commit).not.toHaveBeenCalled();
    expect(ctx.invoke).toHaveBeenCalledWith(
      "communications.messages.observe",
      expect.objectContaining({
        external_participant_email: "previous@example.com",
      }),
    );
    expect(ctx.invoke).not.toHaveBeenCalledWith("contacts.observe", expect.anything());
    expect(ctx.invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it("holds mail from one of our own addresses as internal mail, not as a pending identity", async () => {
    // 2026-09-17: 570 of 48 hours' intake runs were casey@ / hello@ / tyler@ reaching another of
    // our mailboxes; they carried the name identity_pending while nothing was pending.
    const record = gmailRecord();
    record.sender_entity_id = "casey@moonsleep.co";
    record.sender_contact_id = "casey@moonsleep.co";
    const ctx = intakeContext(record);
    const result = await execute(ctx);
    expect(result).toMatchObject({ ok: true, admitted: false });
    expect(["internal_mail", "outbound_history_only"]).toContain(result.skip_reason);
    expect(result.skip_reason).not.toBe("identity_pending");
    expect(vi.mocked(ctx.invoke).mock.calls.some(([method]) => method === "jobs.invoke")).toBe(
      false,
    );
  });

  it("refuses a non-string record id before reading the source", async () => {
    const ctx = intakeContext();
    ctx.input = {
      event: { type: "record.ingested", properties: { platform: "gmail", record_id: 42 } },
    };
    await expect(execute(ctx)).rejects.toMatchObject({
      message: "customer intake event requires record_id",
      retryable: false,
    });
    expect(ctx.invoke).not.toHaveBeenCalled();
  });

  it("observes both mailbox copies and admits one logical message without a builder", async () => {
    const copy = gmailRecord();
    copy.id = `record_${"c".repeat(64)}`;
    copy.receiver_contact_id = "hello@moonsleep.co";
    copy.metadata.headers.message_id = "  <message-1@example.com>  ";
    const attachments = new Map<string, Record<string, unknown>>();
    const first = intakeContext(gmailRecord(), attachments);
    const second = intakeContext(copy, attachments);
    second.run.id = "another-run";
    for (const ctx of [first, second]) {
      ctx.job.config = {
        loop_actor_entity_id: "entity-agent",
        skip_inactive_situation_dispatch: true,
      };
    }
    const results = await Promise.all([first, second].map(execute));
    expect(results[0].logical_message_id).toBe(
      "logical_email_d0c5dc19131c49544815fd57f1c657a9a46eeba38b2e096a3b1f273b35309644",
    );
    expect(results[1].logical_message_id).toBe(results[0].logical_message_id);
    expect(results.filter((row) => row.admitted)).toHaveLength(1);
    for (const row of results) {
      expect(row.customer_entity_id).toBe("entity-customer-1");
    }
    const loop = [...attachments.values()].find((row) => row.subject_class === "nex.loop");
    expect(loop?.values).toMatchObject({ inbound_count: 2 });
    expect(results.find((row) => !row.admitted)).toMatchObject({ skip_reason: "already_admitted" });
    expect(results.find((row) => row.admitted)).toMatchObject({
      situation_job_run_id: null,
      counterparty_class: "customer",
    });
    for (const [invoke, id] of [
      [first.invoke, recordId],
      [second.invoke, copy.id],
    ] as const) {
      expect(invoke).toHaveBeenCalledWith(
        "communications.messages.observe",
        expect.objectContaining({ source_record_id: id }),
      );
      expect(invoke).toHaveBeenCalledWith("memory.evidence.observations.commit", expect.anything());
      expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
    }
  });

  it("recovers after observation and after loop write without counting the record twice", async () => {
    const ctx = intakeContext();
    ctx.job.config = {
      loop_actor_entity_id: "entity-agent",
      skip_inactive_situation_dispatch: true,
    };
    const invoke = vi.mocked(ctx.invoke);
    const original = invoke.getMockImplementation()!;
    let crash = "contacts.observe";
    invoke.mockImplementation(async (method, params) => {
      if (method === crash) {
        throw new Error("crash");
      }
      return original(method, params);
    });
    await expect(execute(ctx)).rejects.toThrow("crash");
    expect(invoke).toHaveBeenCalledWith("communications.messages.observe", expect.anything());
    const records = vi.mocked(ctx.derivedRecords);
    const saved = records.commit.mock.calls[0][0];
    records.lookup.mockResolvedValue({
      assertion: saved.assertion,
      record_id: projectionRecordId,
    });
    crash = "jobs.runs.list";
    await expect(execute(ctx)).rejects.toThrow("crash");
    crash = "";
    await expect(execute(ctx)).resolves.toMatchObject({
      admitted: true,
      loop: { replayed: true },
    });
    expect(records.commit.mock.calls).toHaveLength(1);
    expect(
      invoke.mock.calls.filter(([method]) => method === "memory.evidence.observations.commit"),
    ).toHaveLength(1);
    ctx.run.id = "duplicate";
    await expect(execute(ctx)).resolves.toMatchObject({
      admitted: false,
      skip_reason: "already_admitted",
    });
    expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it("looks up the historic exact key with no builder configured", async () => {
    const ctx = intakeContext();
    ctx.job.config = { skip_inactive_situation_dispatch: true };
    const original = vi.mocked(ctx.invoke).getMockImplementation()!;
    vi.mocked(ctx.invoke).mockImplementation(async (method, params) =>
      method === "jobs.runs.list" ? { runs: [{ id: "old-child" }] } : original(method, params),
    );
    const result = await execute(ctx);
    expect(result).toMatchObject({
      admitted: false,
      skip_reason: "already_admitted",
      existing_situation_run_id: "old-child",
    });
    expect(ctx.invoke).toHaveBeenCalledWith("jobs.runs.list", {
      idempotency_key: `moonsleep:customer-situation:2026-09-01.1:${String(result.logical_message_id)}`,
      limit: 1,
    });
    expect(ctx.invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it.each(["jobrun-situation-prev", null])(
    "looks up a replay by exact acceptance key and reports %s without scanning payloads",
    async (previousId) => {
      const ctx = intakeContext();
      const original = vi.mocked(ctx.invoke).getMockImplementation()!;
      let admissionKey = "";
      vi.mocked(ctx.invoke).mockImplementation(
        async (method: string, params: Record<string, unknown>) => {
          if (method === "jobs.invoke") {
            admissionKey = String(params.idempotency_key);
            throw new Error("jobs.invoke failed: Error: idempotency_key_payload_mismatch");
          }
          if (method === "jobs.runs.list") {
            return { runs: admissionKey && previousId ? [{ id: previousId }] : [] };
          }
          return await original(method, params);
        },
      );

      expect(await execute(ctx)).toMatchObject({
        ok: true,
        admitted: false,
        skip_reason: "already_admitted",
        existing_situation_run_id: previousId,
      });
      expect(admissionKey).toMatch(/^moonsleep:customer-situation:.*:logical_email_/);
      expect(ctx.invoke).toHaveBeenCalledWith("jobs.runs.list", {
        idempotency_key: admissionKey,
        limit: 1,
      });
    },
  );

  it("keeps admitting when loop bookkeeping is refused", async () => {
    const ctx = intakeContext();
    ctx.job.config = { ...ctx.job.config, agent_entity_id: "entity-agent" };
    const original = vi.mocked(ctx.invoke).getMockImplementation()!;
    vi.mocked(ctx.invoke).mockImplementation(
      async (method: string, params: Record<string, unknown>) => {
        if (method === "loops.create") {
          throw new Error("subject_not_found: nex.record");
        }
        return await original(method, params);
      },
    );

    await expect(execute(ctx)).resolves.toMatchObject({
      admitted: true,
      loop: {
        loop_id: expect.stringMatching(/^loop_[0-9a-f]{40}$/u),
        error: expect.stringContaining("subject_not_found"),
      },
    });
    expect(ctx.log.warn).toHaveBeenCalled();
  });

  it("opens loops as the configured loop actor, not the session's agent id", async () => {
    const ctx = intakeContext();
    ctx.job.config = {
      ...ctx.job.config,
      agent_entity_id: "1e799ba8-8d9d-41a5-ad9c-836531ce003b",
      loop_actor_entity_id: `entity_observed_${"b".repeat(40)}`,
    };

    await expect(execute(ctx)).resolves.toMatchObject({
      admitted: true,
      loop: { created: true, ball: "us" },
    });
    expect(ctx.invoke).toHaveBeenCalledWith(
      "graph.configurations.register",
      expect.objectContaining({
        actor_entity_id: `entity_observed_${"b".repeat(40)}`,
      }),
    );
    const created = vi.mocked(ctx.invoke).mock.calls.find((call) => call[0] === "loops.create");
    expect(created).toBeDefined();
    const relationships = (created![1] as { relationships: Array<{ target_id: string }> })
      .relationships;
    expect(relationships.map((r) => r.target_id)).toContain(`entity_observed_${"b".repeat(40)}`);
    expect(relationships.map((r) => r.target_id)).not.toContain(
      "1e799ba8-8d9d-41a5-ad9c-836531ce003b",
    );
  });

  it("keeps admitting when loop bookkeeping stalls past its budget", async () => {
    const ctx = intakeContext();
    ctx.job.config = {
      ...ctx.job.config,
      agent_entity_id: "entity-agent",
      loop_bookkeeping_budget_ms: 20,
    };
    const original = vi.mocked(ctx.invoke).getMockImplementation()!;
    vi.mocked(ctx.invoke).mockImplementation(
      async (method: string, params: Record<string, unknown>) => {
        if (method === "loops.get") {
          return await new Promise<never>(() => undefined);
        }
        return await original(method, params);
      },
    );

    await expect(execute(ctx)).resolves.toMatchObject({
      admitted: true,
      loop: {
        loop_id: expect.stringMatching(/^loop_[0-9a-f]{40}$/u),
        error: "loop bookkeeping exceeded 20 ms; admission continued",
      },
    });
    expect(ctx.invoke).toHaveBeenCalledWith(
      "jobs.invoke",
      expect.objectContaining({
        input: expect.objectContaining({
          loop_id: expect.stringMatching(/^loop_[0-9a-f]{40}$/u),
        }),
      }),
    );
  });

  it.each([
    "contact@mail.moonsleep.co",
    "notify@web3forms.com",
    "0100019f8b9b68ba-67165b39@app.web3forms.com",
  ])("records outbound history to %s without treating the relay as a person", async (relay) => {
    const record = gmailRecord("outbound");
    record.recipients = [relay];
    record.receiver_contact_id = relay;
    const ctx = intakeContext(record);
    ctx.job.config = {
      ...ctx.job.config,
      loop_actor_entity_id: "entity_observed_" + "b".repeat(40),
    };
    await expect(execute(ctx)).resolves.toMatchObject({
      admitted: false,
      skip_reason: "outbound_history_only",
    });
    expect(ctx.invoke).toHaveBeenCalledWith(
      "communications.messages.observe",
      expect.objectContaining({ message_direction: "outbound" }),
    );
    for (const method of ["contacts.observe", "loops.create", "jobs.invoke"]) {
      expect(ctx.invoke).not.toHaveBeenCalledWith(method, expect.anything());
    }
  });

  it("projects outbound mail for history without waking another Job", async () => {
    const ctx = intakeContext(gmailRecord("outbound"));

    await expect(execute(ctx)).resolves.toMatchObject({
      ok: true,
      admitted: false,
      skip_reason: "outbound_history_only",
    });
    expect(ctx.invoke).toHaveBeenCalledWith(
      "communications.messages.observe",
      expect.objectContaining({ message_direction: "outbound" }),
    );
    expect(vi.mocked(ctx.invoke).mock.calls.some(([method]) => method === "jobs.invoke")).toBe(
      false,
    );
    expect(vi.mocked(ctx.invoke).mock.calls.some(([method]) => method === "contacts.observe")).toBe(
      false,
    );
  });

  it("fans a PostgreSQL event batch into independently retryable per-Record Runs", async () => {
    const ctx = intakeContext();
    ctx.input = {
      events: [
        {
          id: "event-1",
          type: "record.ingested",
          properties: { platform: "gmail", record_id: recordId },
        },
        {
          id: "event-2",
          type: "record.ingested",
          properties: {
            platform: "gmail",
            record_id: `record_${"c".repeat(64)}`,
          },
        },
      ],
    };

    await expect(execute(ctx)).resolves.toMatchObject({
      ok: true,
      fanout_count: 2,
    });
    expect(ctx.invoke).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ctx.invoke).mock.calls.every(([method]) => method === "jobs.invoke")).toBe(
      true,
    );
  });

  it("marks a conversation Casey handed to Tyler from the thread's own sends (CS-P47, 2026-09-23)", async () => {
    const logicalMessageId = `logical_email_${"f".repeat(64)}`;
    const communicationStreamId = `email_stream_${"a".repeat(64)}`;
    const handoffRecord = {
      id: "record-handoff",
      platform: "gmail",
      sender_contact_id: "casey@moonsleep.co",
      recipients: [{ id: "customer@example.com" }, { id: "tyler@moonsleep.co" }],
      metadata: { direction: "outbound" },
    };
    const plainReply = {
      ...handoffRecord,
      id: "record-plain",
      recipients: [{ id: "customer@example.com" }],
    };
    const situationFor = async (outbound: Array<Record<string, unknown>>) => {
      const invoke = mockInvoke(async (method: string, params?: Record<string, unknown>) => {
        if (method === "communications.streams.get") {
          return {
            messages: [
              {
                logical_message_id: logicalMessageId,
                source_record_id: recordId,
                message_direction: "inbound",
                external_participant_email: "customer@example.com",
              },
              ...outbound.map((record) => ({
                logical_message_id: `lm-${String(record.id)}`,
                source_record_id: record.id,
                message_direction: "outbound",
              })),
            ],
          };
        }
        if (method === "records.get") {
          const found = outbound.find((record) => record.id === params?.id);
          return { record: found ?? gmailRecord() };
        }
        if (method === "jobs.runs.list") {
          return { runs: [] };
        }
        if (method === "entities.get") {
          return { entity: { id: "entity-customer-1", name: "Customer One", type: "person" } };
        }
        if (method === "moonsleep.customer_operations.inspect") {
          return { focus: "brief", status: "unavailable", reason: "none", references: [] };
        }
        if (method === "jobs.invoke") {
          return { run: { id: "jobrun-investigation-1" }, replayed: false };
        }
        throw new Error(`unexpected method ${method}`);
      });
      const ctx = {
        ...intakeContext(),
        job: {
          id: INTERNAL_MOONSLEEP_CUSTOMER_SITUATION_JOB_ID,
          name: "moonsleep.customer_operations.build_situation_v1",
          description: null,
          config: {},
        },
        input: {
          logical_message_id: logicalMessageId,
          communication_stream_id: communicationStreamId,
          customer_entity_id: "entity-customer-1",
        },
        invoke,
      };
      await execute(ctx);
      const call = invoke.mock.calls.find(([method]) => method === "jobs.invoke");
      if (!call) {
        throw new Error("Expected a situation to be issued");
      }
      const input = (call[1] as Record<string, unknown>).input as Record<string, unknown>;
      return input.situation as { channel: Record<string, unknown> };
    };
    expect((await situationFor([plainReply, handoffRecord])).channel).toMatchObject({
      handed_to: "tyler@moonsleep.co",
    });
    expect((await situationFor([plainReply])).channel).not.toHaveProperty("handed_to");
  });

  it("hydrates a bounded Situation and queues one sealed no-effect investigation", async () => {
    const source = {
      ...gmailRecord(),
      payload_json: "x".repeat(200_000),
      payload: {
        source_metadata: {
          provider_payload: { provider_object_json: "x".repeat(200_000) },
        },
      },
    };
    const logicalMessageId = `logical_email_${"d".repeat(64)}`;
    const communicationStreamId = `email_stream_${"e".repeat(64)}`;
    // A Situation replayed for an investigation admitted before investigations carried a
    // serialization key: the keyed request no longer matches that admission.
    let refuseAllAdmissions = false;
    const invoke = mockInvoke(async (method: string, params?: Record<string, unknown>) => {
      if (method === "communications.streams.get") {
        return {
          messages: [
            {
              logical_message_id: logicalMessageId,
              source_record_id: recordId,
              message_direction: "inbound",
              external_participant_email: "customer@example.com",
            },
          ],
        };
      }
      if (method === "records.get") {
        return { record: source };
      }
      if (method === "jobs.runs.list") {
        return {
          runs: [
            {
              id: "jobrun-other",
              input_json: JSON.stringify({ customer_entity_id: "entity-x" }),
            },
            {
              id: "jobrun-previous",
              input_json: JSON.stringify({
                customer_entity_id: "entity-customer-1",
              }),
            },
          ],
        };
      }
      if (method === "entities.get") {
        return {
          entity: {
            id: "entity-customer-1",
            name: "Customer One",
            type: "person",
          },
        };
      }
      if (method === "moonsleep.customer_operations.inspect") {
        return {
          focus: "brief",
          status: "unavailable",
          reason: "none published",
          references: [],
        };
      }
      if (method === "jobs.invoke") {
        const key = typeof params?.idempotency_key === "string" ? params.idempotency_key : "";
        if (refuseAllAdmissions && !key.endsWith(":attempt-situation-2")) {
          throw new Error("jobs.invoke failed: Error: idempotency_key_payload_mismatch");
        }
        return { run: { id: "jobrun-investigation-1" }, replayed: false };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const ctx = {
      ...intakeContext(),
      job: {
        id: INTERNAL_MOONSLEEP_CUSTOMER_SITUATION_JOB_ID,
        name: "moonsleep.customer_operations.build_situation_v1",
        description: null,
        config: {},
      },
      input: {
        logical_message_id: logicalMessageId,
        communication_stream_id: communicationStreamId,
        customer_entity_id: "entity-customer-1",
      },
      execution: {
        authority: { attempt_id: "attempt-situation-2" },
      } as unknown as JobScriptContext["execution"],
      invoke,
    };

    await expect(execute(ctx)).resolves.toMatchObject({
      ok: true,
      admitted: true,
      customer_entity_id: "entity-customer-1",
      investigation_job_run_id: "jobrun-investigation-1",
    });
    const investigationCall = invoke.mock.calls.find(([method]) => method === "jobs.invoke");
    const params = investigationCall?.[1] as Record<string, unknown>;
    const input = params.input as Record<string, unknown>;
    expect(input).toMatchObject({
      no_effect: true,
      live: true,
      direction: "inbound",
      logical_message_id: logicalMessageId,
    });
    expect(input.situation_digest).toBe(canonicalJsonSha256(input.situation));
    const situation = input.situation as Record<string, unknown>;
    expect(situation).toMatchObject({
      communication_stream_id: communicationStreamId,
      thread_source_record_ids: [recordId],
      previous_agent_run_id: "jobrun-previous",
      operating_brief: { status: "unavailable" },
      channel: {
        platform: "gmail",
        connection_id: "gmail-connection-1",
        thread_id: "thread-1",
      },
    });
    expect(situation).not.toHaveProperty("source_records");
    expect(situation).not.toHaveProperty("communication_history");
    expect(JSON.stringify(input)).not.toContain("Where is my order?");
    expect(invoke.mock.calls.some(([method]) => method === "records.list")).toBe(false);
    expect(invoke).toHaveBeenCalledWith(
      "jobs.runs.list",
      expect.objectContaining({ status: "completed", limit: 50 }),
    );
    expect(JSON.stringify(input).length).toBeLessThan(4_000);
    expect(params.idempotency_key).toContain(logicalMessageId);

    // Investigations run side by side (each dispatches its own child): no serialization key on the
    // invoke, and the key names this Situation run so a re-run of the message admits its own.
    expect(params).not.toHaveProperty("serialization_key");
    const runKey = String(params.idempotency_key);
    expect(runKey).toContain(`:${ctx.run.id}`);

    // Refused (an earlier attempt of this run admitted the key with an older evidence cutoff): the
    // Situation admits this attempt's investigation under an attempt-scoped key instead of failing.
    refuseAllAdmissions = true;
    invoke.mockClear();
    await expect(execute(ctx)).resolves.toMatchObject({
      ok: true,
      investigation_job_run_id: "jobrun-investigation-1",
      investigation_job_replayed: false,
    });
    const attemptCalls = invoke.mock.calls
      .filter(([method]) => method === "jobs.invoke")
      .map(([, callParams]) => callParams as Record<string, unknown>);
    expect(attemptCalls).toHaveLength(2);
    expect(attemptCalls[1]?.idempotency_key).toBe(`${runKey}:attempt-situation-2`);
    expect(attemptCalls[1]).not.toHaveProperty("serialization_key");
  });
});

it("resumes only the cursor owner after a lost dispatch acknowledgement", async () => {
  const ctx = intakeContext();
  ctx.job.config.loop_actor_entity_id = "agent-a";
  ctx.job.config.skip_inactive_situation_dispatch = false;
  ctx.job.config.skip_situation_dispatch = true;
  const invoke = vi.mocked(ctx.invoke);
  const original = invoke.getMockImplementation()!;
  let accepted: unknown;
  invoke.mockImplementation(async (method, params) => {
    if (method === "jobs.invoke") {
      accepted = params.idempotency_key;
      throw new Error("lost response");
    }
    if (method === "jobs.runs.list" && accepted && params.idempotency_key === accepted) {
      return { runs: [{ id: "accepted" }] };
    }
    return original(method, params);
  });
  await expect(execute(ctx)).rejects.toThrow("lost response");
  await expect(execute(ctx)).resolves.toMatchObject({
    admitted: true,
    customer_entity_id: "entity-customer-1",
    situation_job_run_id: "accepted",
    situation_job_replayed: true,
  });
  ctx.run.id = "another-run";
  ctx.job.config = { loop_actor_entity_id: "agent-b", skip_inactive_situation_dispatch: true };
  await expect(execute(ctx)).resolves.toMatchObject({
    admitted: false,
    existing_situation_run_id: "accepted",
  });
  expect(invoke.mock.calls.filter(([method]) => method === "jobs.invoke")).toHaveLength(1);
});

it("refuses to skip dispatch without a durable actor", async () => {
  const ctx = intakeContext();
  ctx.job.config = { skip_inactive_situation_dispatch: true };
  await expect(execute(ctx)).rejects.toThrow("requires a loop actor");
  expect(ctx.invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
});

it("reads back a committed cursor after losing the create response", async () => {
  const ctx = intakeContext();
  ctx.job.config = { loop_actor_entity_id: "agent-a", skip_inactive_situation_dispatch: true };
  const invoke = vi.mocked(ctx.invoke);
  const original = invoke.getMockImplementation()!;
  let creates = 0;
  invoke.mockImplementation(async (method, params) => {
    const result = await original(method, params);
    if (method === "facets.attachments.create" && params.attachment_slot === "cursor") {
      creates++;
      throw new Error("lost create response");
    }
    return result;
  });
  await expect(execute(ctx)).resolves.toMatchObject({ admitted: true });
  ctx.run.id = "copy";
  ctx.job.config.loop_actor_entity_id = "agent-b";
  await expect(execute(ctx)).resolves.toMatchObject({
    admitted: false,
    skip_reason: "already_admitted",
  });
  expect(creates).toBe(1);
  expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
});
