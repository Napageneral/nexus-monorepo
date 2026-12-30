import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { moonSleepCommunicationProjectionIds } from "./communication-identity.js";
import {
  MOONSLEEP_SUPPLY_OPERATIONS_INSPECT_OPERATION_ID as inspect,
  type JobScriptContext,
} from "./runtime.js";
import { finalAdmissionRefusal } from "./job-admission-refusal.test-fixture.js";
import {
  INTERNAL_MOONSLEEP_SUPPLY_INTAKE_JOB_NAME,
  INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_ID,
  INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_NAME,
} from "./moonsleep-supply-inputs-contract.js";
import {
  executeMoonSleepSupplyIntake,
  executeMoonSleepSupplySituation,
  type MoonSleepSupplySituation,
} from "./moonsleep-supply-intake.js";
import { MOONSLEEP_SUPPLY_LOOP_PROFILE } from "./moonsleep-supply-loops-contract.js";

import { recordId, intakeContext, gmailRecord, alibabaRecord } from "./intake.test-fixture.js";

describe("MoonSleep supply intake", () => {
  it("rejects an empty supply intake batch before invoking the runtime", async () => {
    const { ctx, invoke } = intakeContext({ id: recordId }, "gmail");
    ctx.input = { events: [] };

    await expect(executeMoonSleepSupplyIntake(ctx)).rejects.toMatchObject({
      message: "supply intake requires event or events",
      retryable: false,
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps relay message keys stable but rejects a non-string Reply-To as an anchor", async () => {
    const record = gmailRecord({
      from: "contact@mail.moonsleep.co",
      to: "tyler@moonsleep.co",
      subject: "Delivery",
      content: "",
      headers: {
        body_text: "  Name: Jim\nEmail: JJP@bordentextile.com\nTopic: Delivery\n\nCount",
        "Reply-To": " Jim <jjp@bordentextile.com> ",
        message_id: "  <relay@example.com>  ",
      },
    });
    const ids = moonSleepCommunicationProjectionIds(record, record.id);
    expect(ids).toMatchObject({
      rfc_message_id: "<relay@example.com>",
      external_participant_email: "jjp@bordentextile.com",
      stream_basis: "exact_email_transport_anchor",
    });
    const unresolved = { ...record, payload: { headers: { reply_to: ["jjp@bordentextile.com"] } } };
    expect(moonSleepCommunicationProjectionIds(unresolved, record.id)).toMatchObject({
      logical_message_id: ids.logical_message_id,
      conversation_id: ids.conversation_id,
      external_participant_email: null,
      stream_basis: "unresolved_message",
    });
    const { ctx, invoke } = intakeContext(record, "gmail");
    await expect(executeMoonSleepSupplyIntake(ctx)).resolves.toMatchObject({
      counterparty_contact: "jjp@bordentextile.com",
      admitted: false,
      skip_reason: "internal_mail",
    });
    expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it("preserves job names and rejects missing input as a permanent error", async () => {
    expect(INTERNAL_MOONSLEEP_SUPPLY_INTAKE_JOB_NAME).toBe("moonsleep.supply_operations.intake_v1");
    expect(INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_NAME).toBe("moonsleep.supply_operations.build_situation_v1");
    const { ctx } = intakeContext(alibabaRecord("rebecca", "Test"), "alibaba");
    ctx.input = {};
    const result = executeMoonSleepSupplyIntake(ctx);
    await expect(result).rejects.toMatchObject({
      message: "supply intake requires event or events",
      retryable: false,
    });
    await expect(result).rejects.toSatisfy((error) => Object.getPrototypeOf(error) === Error.prototype);
    expect(ctx.invoke).not.toHaveBeenCalled();
  });

  it("never admits a Place's out-of-office reply, and resolves our send to two of a Place's people", async () => {
    const auto = intakeContext(
      gmailRecord({
        from: "jjp@bordentextile.com",
        to: "tyler@moonsleep.co",
        subject: "Re: PO6 count",
        content: "I am out of the office until Thursday.",
        headers: { "Auto-Submitted": "auto-replied" },
      }),
      "gmail",
    );
    expect(await executeMoonSleepSupplyIntake(auto.ctx)).toMatchObject({
      admitted: false,
      skip_reason: "automatic_reply",
    });
    const both = intakeContext(
      gmailRecord({
        from: "tyler@moonsleep.co",
        to: "tyler@moonsleep.co",
        subject: "PO6 delivery: three late cartons and count check",
        content: "FedEx shows 114 of 117 cartons delivered.",
        direction: "outbound",
        recipients: [
          { id: "jjp@bordentextile.com", name: "Jim" },
          { id: "gtp@bordentextile.com", name: "Guy" },
          { id: "casey@moonsleep.co", name: null },
        ] as unknown as string[],
      }),
      "gmail",
    );
    expect(await executeMoonSleepSupplyIntake(both.ctx)).toMatchObject({
      skip_reason: "outbound_history_only",
      supplier: "borden",
      counterparty_class: "place",
      counterparty_contact: "jjp@bordentextile.com",
    });
  });

  it("trips on a stranger from a supplier domain: admitted, class by domain, new_sender_seen recorded", async () => {
    const { ctx } = intakeContext(
      gmailRecord({
        from: "newperson@surewal.com",
        to: "tyler@moonsleep.co",
        subject: "Shipping schedule update",
        content: "The vessel ETD moved to Sep 30.",
      }),
      "gmail",
    );
    const output = await executeMoonSleepSupplyIntake(ctx);
    expect(output).toMatchObject({
      admitted: true,
      registered_sender: false,
      supplier: "surewal",
      counterparty_class: "supplier",
      topic: "shipping",
    });
    expect(String(output.canonical_subject_id)).toMatch(/^thread:email_conversation_[0-9a-f]+$/u);
    expect(output.subject_inherited).toBe(false);
    const events = output.input_events as Array<Record<string, unknown>>;
    expect(events.map((e) => e.change)).toEqual(["new_sender_seen", "message_admitted"]);
    expect(events[0]).toMatchObject({ wake: false, supplier: "surewal" });
  });

  it("keeps Alibaba record keys, loops and input events when dispatch is disabled", async () => {
    const record = alibabaRecord("rebecca", "SWRC26013 deposit is due this week.");
    const normal = intakeContext(record, "alibaba", { skip_inactive_situation_dispatch: false });
    const baseline = await executeMoonSleepSupplyIntake(normal.ctx);
    const { ctx, invoke } = intakeContext(record, "alibaba", {
      skip_inactive_situation_dispatch: true,
    });
    delete ctx.job.config.situation_job_id;
    const key = `moonsleep:supply-situation:2026-09-17.1:${record.id}`;
    expect(normal.invoke).toHaveBeenCalledWith(
      "jobs.invoke",
      expect.objectContaining({ idempotency_key: key }),
    );
    expect(await executeMoonSleepSupplyIntake(ctx)).toEqual({
      ...baseline,
      situation_job_run_id: null,
    });
    expect(invoke).toHaveBeenCalledWith(
      "facets.attachments.create",
      expect.objectContaining({ id: key, idempotency_key: key }),
    );
    ctx.run.id = "copy";
    await expect(executeMoonSleepSupplyIntake(ctx)).resolves.toMatchObject({
      admitted: false,
      skip_reason: "already_admitted",
      input_events: baseline.input_events,
      loop: { replayed: true },
    });
    expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it("deduplicates Place mail without opening a loop", async () => {
    const { ctx, invoke } = intakeContext(
      gmailRecord({
        from: "jjp@bordentextile.com",
        to: "tyler@moonsleep.co",
        subject: "Re: PO6 count",
        content: "114 of 117 cartons delivered.",
      }),
      "gmail",
      { skip_inactive_situation_dispatch: true },
    );
    delete ctx.job.config.situation_job_id;
    await expect(executeMoonSleepSupplyIntake(ctx)).resolves.toMatchObject({
      admitted: true,
      loop: { loop_id: null, skipped: "place_mail_opens_no_supply_loop" },
      input_events: [{ change: "message_admitted", wake: true }],
    });
    ctx.run.id = "other-mailbox";
    await expect(executeMoonSleepSupplyIntake(ctx)).resolves.toMatchObject({
      admitted: false,
      skip_reason: "already_admitted",
    });
    expect(invoke).not.toHaveBeenCalledWith("loops.create", expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it.each([undefined, false, "true"])("still requires a builder when skip is %s", async (flag) => {
    const { ctx } = intakeContext(
      alibabaRecord("rebecca", "SWRC26013 deposit is due."),
      "alibaba",
      {
        skip_inactive_situation_dispatch: flag,
      },
    );
    delete ctx.job.config.situation_job_id;
    await expect(executeMoonSleepSupplyIntake(ctx)).rejects.toThrow(
      "supply intake requires situation_job_id",
    );
  });

  it("queues one Situation and one loop for one email captured in two mailboxes", async () => {
    const make = (id: string, to: string) =>
      gmailRecord({
        id,
        from: "ernestoc@greatampack.com",
        to,
        subject: "Polybag quote",
        content: "Quote attached for the 43x67 printed bags.",
      });
    const first = intakeContext(make(recordId, "tyler@moonsleep.co"), "gmail");
    const second = intakeContext(make(`record_${"b".repeat(64)}`, "casey@moonsleep.co"), "gmail");
    second.loopState.attachments = first.loopState.attachments;
    second.loopState.loops = first.loopState.loops;
    second.ctx.run.id = "other-mailbox";
    const a = await executeMoonSleepSupplyIntake(first.ctx);
    const b = await executeMoonSleepSupplyIntake(second.ctx);
    expect(a.admitted).toBe(true);
    expect(b).toMatchObject({ admitted: false, skip_reason: "already_admitted" });
    const key = first.invoke.mock.calls.find(([m]) => m === "jobs.invoke")?.[1].idempotency_key;
    expect(key).toMatch(/:logical_email_[0-9a-f]+$/u);
    expect(second.invoke).toHaveBeenCalledWith("jobs.runs.list", { idempotency_key: key, limit: 1 });
    expect(second.invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
    expect((a.loop as Record<string, unknown>).loop_id).toBe(
      (b.loop as Record<string, unknown>).loop_id,
    );
    expect(a.canonical_subject_id).toBe(b.canonical_subject_id);
  });

  it("treats our send cc'd into another mailbox as internal mail, not supplier inbound", async () => {
    const { ctx, invoke } = intakeContext(
      gmailRecord({
        from: "tyler@moonsleep.co",
        to: "casey@moonsleep.co",
        recipients: ["s2@surewal.com", "casey@moonsleep.co"],
        subject: "Re: SWRC26013 deposit",
        content: "Rebecca, the wire went out today.",
      }),
      "gmail",
    );
    const output = await executeMoonSleepSupplyIntake(ctx);
    expect(output).toMatchObject({ admitted: false, skip_reason: "internal_mail" });
    expect(invoke).not.toHaveBeenCalledWith("loops.create", expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  it("never lets a draft to a supplier move the ball", async () => {
    const { ctx, invoke } = intakeContext(
      gmailRecord({
        from: "tyler@moonsleep.co",
        to: "ernestoc@greatampack.com",
        subject: "Re: PO 9",
        content: "Draft: approved?",
        direction: "outbound",
        labelIds: ["DRAFT"],
      }),
      "gmail",
    );
    const output = await executeMoonSleepSupplyIntake(ctx);
    expect(output).toMatchObject({ admitted: false, skip_reason: "gmail_draft" });
    expect(invoke).not.toHaveBeenCalledWith("loops.create", expect.anything());
  });

  it("admits a registered supplier's auto-generated document (an invoice is evidence, not an auto-reply)", async () => {
    const { ctx } = intakeContext(
      gmailRecord({
        from: "ar@greatampack.com",
        to: "tyler@moonsleep.co",
        subject: "Invoice INV-20500 for PO 9",
        content: "Your invoice is attached.",
        headers: { "auto-submitted": "auto-generated", precedence: "bulk" },
      }),
      "gmail",
    );
    const output = await executeMoonSleepSupplyIntake(ctx);
    expect(output).toMatchObject({
      admitted: true,
      topic: "payment",
      canonical_subject_id: "po:9",
    });
  });

  describe("supplier reference inheritance", () => {
    const trigger = alibabaRecord("rebecca", "Any update on the wire?");
    const earlier = {
      ...alibabaRecord("rebecca", "SWRC26013 deposit is due this week, please arrange the wire."),
      id: `record_${"e".repeat(64)}`,
      received_at: trigger.received_at - 1,
    };
    const older = {
      ...earlier,
      id: `record_${"f".repeat(64)}`,
      received_at: trigger.received_at - 2,
      content: "SWRC26012",
    };
    const later = {
      ...earlier,
      id: `record_${"0".repeat(64)}`,
      received_at: trigger.received_at + 1,
      content: "SWRC26014",
    };

    it.each([
      ["earlier timestamp", [{ ...earlier, timestamp: trigger.timestamp - 1 }]],
      ["same millisecond, newest first", [later, earlier, older]],
      ["same millisecond, oldest first", [older, earlier, later]],
    ] as const)("uses the newest strictly earlier reference for the loop (%s)", async (_, rows) => {
      const { ctx, invoke } = intakeContext(trigger, "alibaba", {}, { threadRecords: [...rows] });
      const output = await executeMoonSleepSupplyIntake(ctx);
      expect(output).toMatchObject({
        admitted: true,
        canonical_subject_id: "pi:swrc26013",
        subject_inherited: true,
        subject_inherited_from: earlier.id,
        refs: [],
      });
      expect((output.loop as Record<string, unknown>).loop_id).toBe(
        MOONSLEEP_SUPPLY_LOOP_PROFILE.loopId({
          participantEmail: `alibaba:${trigger.thread_id}`,
          subject: "x",
          identity: { supplier: "surewal", canonical_subject_id: "pi:swrc26013", topic: "payment" },
        }),
      );
      expect(invoke.mock.calls.filter(([method]) => method.startsWith("records."))).toEqual([
        ["records.get", { id: trigger.id }],
        ["records.list", { platform: "alibaba", thread_id: trigger.thread_id, limit: 20 }],
      ]);
    });

    it("breaks equal receipt times by ID for both eligibility and newest-first selection", async () => {
      const tied = { ...trigger, id: `record_${"d".repeat(64)}` };
      const priorId = `record_${"c".repeat(64)}`;
      const { ctx } = intakeContext(tied, "alibaba", {}, {
        threadRecords: [
          { ...tied, id: earlier.id, content: later.content },
          { ...tied, id: trigger.id, content: older.content },
          { ...tied, id: priorId, content: earlier.content },
        ],
      });
      expect(await executeMoonSleepSupplyIntake(ctx)).toMatchObject({
        canonical_subject_id: "pi:swrc26013",
        subject_inherited_from: priorId,
      });
    });

    it.each([
      ["later timestamp", trigger, { ...earlier, timestamp: trigger.timestamp + 1 }],
      ["later receipt", trigger, later],
      ["same record", trigger, { ...earlier, id: trigger.id }],
      ["missing ID", trigger, { ...earlier, id: undefined }],
      ["missing receipt", trigger, { ...earlier, received_at: undefined }],
      ["missing trigger receipt", { ...trigger, received_at: undefined }, earlier],
      ["invalid receipt", trigger, { ...earlier, received_at: -1 }],
      ["fractional receipt", trigger, { ...earlier, received_at: 1.5 }],
      ["malformed time", trigger, { ...earlier, timestamp: "bad" }],
      ["numeric string", trigger, { ...earlier, timestamp: "123" }],
      ["zero time", trigger, { ...earlier, timestamp: 0 }],
      ["missing trigger time", { ...trigger, timestamp: undefined }, earlier],
      ["malformed trigger time", { ...trigger, timestamp: "bad" }, earlier],
    ] as const)("keeps the thread reference for %s", async (_, record, candidate) => {
      const { ctx } = intakeContext(record, "alibaba", {}, { threadRecords: [candidate] });
      expect(await executeMoonSleepSupplyIntake(ctx)).toMatchObject({
        canonical_subject_id: `thread:${trigger.thread_id}`,
        subject_inherited: false,
        subject_inherited_from: null,
      });
    });

    it("uses a direct reference without reading the thread", async () => {
      const record = { ...trigger, content: "SWRC26014 wire sent." };
      const { ctx, invoke } = intakeContext(record, "alibaba", {}, { threadRecords: [earlier] });
      expect(await executeMoonSleepSupplyIntake(ctx)).toMatchObject({
        canonical_subject_id: "pi:swrc26014",
        subject_inherited: false,
        subject_inherited_from: null,
      });
      expect(invoke).not.toHaveBeenCalledWith("records.list", expect.anything());
    });
  });

  it("carries no loop into the Situation when bookkeeping failed", async () => {
    const { ctx, invoke } = intakeContext(
      gmailRecord({
        from: "ar@greatampack.com",
        to: "tyler@moonsleep.co",
        subject: "Invoice INV-20501 for PO 9",
        content: "Attached.",
      }),
      "gmail",
      {},
      { loopFailure: true },
    );
    const output = await executeMoonSleepSupplyIntake(ctx);
    expect(output).toMatchObject({ admitted: true });
    expect((output.loop as Record<string, unknown>).error).toBeDefined();
    const situationCall = invoke.mock.calls.find(([m]) => m === "jobs.invoke")?.[1] as Record<
      string,
      unknown
    >;
    expect((situationCall.input as Record<string, unknown>).loop_id).toBeNull();
  });

  it("drops our send to a non-supplier without a loop or a tripwire", async () => {
    const { ctx, invoke } = intakeContext(
      gmailRecord({
        from: "tyler@moonsleep.co",
        to: "friend@example.com",
        subject: "Dinner",
        content: "Friday?",
        direction: "outbound",
      }),
      "gmail",
    );
    const output = await executeMoonSleepSupplyIntake(ctx);
    expect(output).toMatchObject({ admitted: false, skip_reason: "not_supply_counterparty" });
    expect(output.input_events).toEqual([]);
    expect(invoke).not.toHaveBeenCalledWith("loops.create", expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("contacts.observe", expect.anything());
  });

  it("skips an automatic reply from a registered sender without opening a loop", async () => {
    const { ctx } = intakeContext(
      gmailRecord({
        from: "ernestoc@greatampack.com",
        to: "tyler@moonsleep.co",
        subject: "Automatic reply: PO 9",
        content: "I am out of the office.",
      }),
      "gmail",
    );
    const output = await executeMoonSleepSupplyIntake(ctx);
    expect(output).toMatchObject({ admitted: false, skip_reason: "automatic_reply" });
    expect((output.input_events as Array<Record<string, unknown>>)[0]).toMatchObject({
      change: "automatic_reply_skipped",
    });
  });

  it("skips an Alibaba post with no text body (attachment-only) without a loop or a Situation", async () => {
    for (const content of [
      "[Alibaba message without a text body]",
      "[Alibaba attachment: 7245fc8437ac1e17-redirectFileUrl.htm]",
      "[Alibaba attachment: a.htm] [Alibaba message without a text body]",
      "   ",
    ]) {
      const { ctx, invoke } = intakeContext(alibabaRecord("rebecca", content), "alibaba");
      const output = await executeMoonSleepSupplyIntake(ctx);
      expect(output).toMatchObject({ admitted: false, skip_reason: "alibaba_no_text_body" });
      expect(invoke.mock.calls.some(([method]) => method === "jobs.invoke")).toBe(false);
    }
    // a caption beside an attachment is text
    const { ctx } = intakeContext(
      alibabaRecord("rebecca", "[Alibaba attachment: packing.pdf] packing list for SWRC26013"),
      "alibaba",
    );
    expect((await executeMoonSleepSupplyIntake(ctx)).admitted).toBe(true);
  });

  it("records Tyler's group message (flagged incoming by the capture) as our send", async () => {
    const { ctx, invoke } = intakeContext(
      alibabaRecord("tyler", "Wire sent today, screenshot attached."),
      "alibaba",
    );
    const output = await executeMoonSleepSupplyIntake(ctx);
    expect(output).toMatchObject({
      admitted: false,
      skip_reason: "outbound_history_only",
      supplier: "surewal",
    });
    expect((output.input_events as Array<Record<string, unknown>>)[0]).toMatchObject({
      change: "alibaba_our_send",
    });
    expect(invoke).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
  });

  describe("Situation evidence", () => {
    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }

    async function situationFixture() {
      const record = alibabaRecord("rebecca", "SWRC26013 deposit is due.");
      const { ctx, invoke } = intakeContext(
        record,
        "alibaba",
        {},
        { inputsAnswer: { status: "ok", inputs_stalled: ["gmail"], note: "Gmail down" } },
      );
      await executeMoonSleepSupplyIntake(ctx);
      const admission = invoke.mock.calls.find(([method]) => method === "jobs.invoke")![1];
      ctx.input = admission.input as JobScriptContext["input"];
      ctx.job.config = { turn_job_id: "jobdef-supply-turn" };
      invoke.mockClear();
      return { ctx, invoke, record };
    }

    it("rejects invalid input before reading and a mismatched trigger before gathering evidence", async () => {
      const { ctx, invoke } = await situationFixture();
      await expect(executeMoonSleepSupplySituation({ ...ctx, input: {} })).rejects.toMatchObject({
        retryable: false,
      });
      ctx.input.reread = "invalid token";
      await expect(executeMoonSleepSupplySituation(ctx)).rejects.toThrow("supply Situation reread");
      expect(invoke).not.toHaveBeenCalled();

      delete ctx.input.reread;
      invoke.mockResolvedValueOnce({ record: { id: "other" } });
      await expect(executeMoonSleepSupplySituation(ctx)).rejects.toThrow("record is unavailable");
      expect(invoke.mock.calls).toEqual([["records.get", { id: recordId }]]);
    });

    it("starts all reads together after validation and admits one turn only after the last read", async () => {
      const { ctx, invoke, record } = await situationFixture();
      const trigger = deferred();
      const thread = deferred();
      const loop = deferred();
      const health = deferred();
      const dispatch = vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "records.get") await trigger.promise;
        if (method === "records.list") await thread.promise;
        if (method === "facets.attachments.get") await loop.promise;
        if (method === inspect) await health.promise;
        return invoke(method, params);
      });
      const result = executeMoonSleepSupplySituation({
        ...ctx,
        invoke: dispatch as JobScriptContext["invoke"],
      });
      await nextTurn();
      expect(dispatch.mock.calls).toEqual([["records.get", { id: recordId }]]);
      trigger.resolve();
      await nextTurn();
      expect(dispatch.mock.calls.slice(1).map(([method]) => method).sort()).toEqual(
        ["records.list", "facets.attachments.get", inspect].sort(),
      );
      health.resolve();
      loop.resolve();
      await nextTurn();
      expect(dispatch).not.toHaveBeenCalledWith("jobs.invoke", expect.anything());
      thread.resolve();

      // Pinned from the sequential builder, including the stalled input and excluding the clock.
      const digest = "580a0527f4145af5a1bd1983d123f1f9a2b03afdc8a6d0a9e7ed5ea9c7cac28c";
      await expect(result).resolves.toMatchObject({ queued: true, situation_digest: digest });
      const turns = dispatch.mock.calls.filter(([method]) => method === "jobs.invoke");
      expect(turns).toHaveLength(1);
      expect(turns[0][1]).toMatchObject({
        serialization_key: `moonsleep:supply-turn:loop:${ctx.input.loop_id}`,
        idempotency_key: `moonsleep:supply-turn:2026-09-17.1:${recordId}:${digest.slice(0, 16)}`,
        input: {
          situation_digest: digest,
          situation: {
            thread_records: [{ record_id: recordId, excerpt: record.content, speaker: "Rebecca Liu" }],
            affected_loops: [{ loop_id: ctx.input.loop_id, state: "open", inbound_count: 1 }],
            loop_evidence: ctx.input.loop_evidence,
            inputs: { read: "ok", stalled: ["gmail"], note: "Gmail down" },
            evidence_cutoff: null,
          },
        },
      });
    });

    it("skips the loop read when admission recorded no loop", async () => {
      const { ctx, invoke } = await situationFixture();
      ctx.input.loop_id = null;
      ctx.job.config = {};
      const { situation } = await executeMoonSleepSupplySituation(ctx);
      expect(invoke).not.toHaveBeenCalledWith("facets.attachments.get", expect.anything());
      expect(situation).toMatchObject({
        affected_loops: [{ status: "unavailable", reason: "No loop was recorded for this admission." }],
        thread_records: [{ record_id: recordId }],
        inputs: { read: "ok" },
      });
    });

    it.each(["records.list", "facets.attachments.get", inspect, "all"])(
      "degrades only the failed evidence when %s rejects",
      async (failure) => {
        const { ctx, invoke, record } = await situationFixture();
        const fails = (method: string) => failure === "all" || method === failure;
        const dispatch = vi.fn(async (method: string, params: Record<string, unknown>) => {
          if (method !== "records.get" && fails(method)) throw new Error(`${method} failed`);
          return invoke(method, params);
        });
        ctx.job.config = {};
        ctx.invoke = dispatch as JobScriptContext["invoke"];
        const { situation } = await executeMoonSleepSupplySituation(ctx);
        expect(situation).toMatchObject({
          thread_records: fails("records.list")
            ? [{ record_id: recordId, timestamp: null, excerpt: "", attachments: [] }]
            : [{ record_id: recordId, timestamp: record.timestamp, excerpt: record.content }],
          affected_loops: fails("facets.attachments.get")
            ? [{ status: "unavailable", reason: "loop state failed: facets.attachments.get failed" }]
            : [{ loop_id: ctx.input.loop_id, state: "open" }],
          inputs: fails(inspect)
            ? { read: "unavailable", stalled: [], note: "" }
            : { read: "ok", stalled: ["gmail"], note: "Gmail down" },
          evidence_cutoff: ctx.now.toISOString(),
        });
      },
    );
  });

  describe("Alibaba thread boundary", () => {
    const trigger = alibabaRecord("rebecca", "shipping update");
    const cut = trigger.timestamp - 1;
    const message = { ...trigger, id: "post", timestamp: cut, metadata: { message_id: "post" } };
    // Rows 60 and 61 tie on receipt time. One re-extraction shares the first file's hash.
    function file(index: number) {
      return {
        id: `row-${10_000 - index}`,
        timestamp: cut,
        received_at: trigger.received_at - Math.ceil(index / 2),
        platform: "alibaba",
        source_record_type: "alibaba.attachment",
        metadata: { source_message_id: "post" },
        payload: {
          attachments: [{ id: `file-${index}`, content_sha256: `hash-${index === 2 ? 1 : index}` }],
        },
      };
    }
    const instant = [message, ...Array.from({ length: 60 }, (_, i) => file(i + 1))];
    // The newer post and its re-extractions leave two rows of the cut post in the window.
    const window = [
      { ...trigger, metadata: { message_id: "update" } },
      ...Array.from({ length: 117 }, (_, i) => ({
        ...file(i + 1),
        id: `update-${i}`,
        timestamp: trigger.timestamp,
        metadata: { source_message_id: "update" },
      })),
      ...instant.slice(0, 2),
    ];
    const latest = { ...trigger, id: "latest", timestamp: trigger.timestamp + 1 };

    async function seal(
      list: (params: Record<string, unknown>) => unknown,
      record: typeof trigger | ReturnType<typeof gmailRecord> = trigger,
    ) {
      const platform = record.platform === "gmail" ? "gmail" : "alibaba";
      const { ctx, invoke } = intakeContext(record, platform);
      ctx.input = {
        source_record_id: record.id,
        supplier: "surewal",
        counterparty_entity_id: "supplier",
        thread: { platform, thread_id: record.thread_id },
      };
      const reads: Record<string, unknown>[] = [];
      ctx.invoke = (async (method: string, params: Record<string, unknown>) => {
        if (method !== "records.list") return invoke(method, params);
        reads.push(params);
        return list(params);
      }) as JobScriptContext["invoke"];
      const { situation } = await executeMoonSleepSupplySituation(ctx);
      return {
        reads,
        rows: (situation as MoonSleepSupplySituation).thread_records,
        warn: ctx.log.warn,
      };
    }

    it.each([59, 60, 61])("counts distinct files across %i rows at the cut", async (size) => {
      const { rows, reads, warn } = await seal((params) => {
        if (params.after_timestamp === undefined) return { records: window };
        const start = params.before_id === "~" ? 0 : 60;
        return { records: instant.slice(start, Math.min(size, start + 60)) };
      });
      const first = {
        platform: "alibaba",
        thread_id: trigger.thread_id,
        after_timestamp: cut,
        before_timestamp: cut,
        before_received_at: Number.MAX_SAFE_INTEGER,
        before_id: "~",
        limit: 60,
      };
      const next = { ...first, before_received_at: file(59).received_at, before_id: file(59).id };
      expect(reads.slice(1)).toEqual(size === 59 ? [first] : [first, next]);
      expect(warn).not.toHaveBeenCalled();
      expect(rows.map((row) => row.record_id)).toEqual([recordId, message.id]);
      expect(rows[1].attachment_count).toBe(size - 2); // one message, one duplicate hash
      expect(rows[1].attachments.map((a) => a.record_id)).toEqual(
        [1, 3, 4, 5, 6, 7, 8, 9].map((index) => file(index).id),
      );
    });

    const last = file(59);
    it.each([
      ["missing records", {}],
      ["non-array records", { records: {} }],
      ["oversized page", { records: instant }],
      ["missing id", { records: [{ ...file(60), id: undefined }] }],
      ["blank id", { records: [{ ...file(60), id: " " }] }],
      ["missing receipt time", { records: [{ ...file(60), received_at: undefined }] }],
      ["fractional receipt time", { records: [{ ...file(60), received_at: 1.5 }] }],
      ["wrong instant", { records: [{ ...file(60), timestamp: cut - 1 }] }],
      ["stuck cursor", { records: [last] }],
      ["repeated id at an older time", { records: [{ ...file(61), id: message.id }] }],
      ["increasing receipt time", { records: [{ ...file(60), received_at: last.received_at + 1 }] }],
      ["increasing tied id", { records: [{ ...file(60), id: "z" }] }],
      ["out of order within page", { records: [file(61), file(60)] }],
    ])("keeps only safe context after a full page followed by %s", async (_, badPage) => {
      const { rows, warn, reads } = await seal((params) => {
        if (params.before_timestamp === undefined) return { records: [latest] };
        if (params.after_timestamp === undefined) return { records: window };
        return params.before_id === "~" ? { records: instant.slice(0, 60) } : badPage;
      });
      expect(reads).toHaveLength(4);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("context read failed"));
      expect(rows).toMatchObject([
        { record_id: latest.id, timestamp: latest.timestamp },
        { record_id: recordId, timestamp: null, attachments: [] },
      ]);
    });

    it("warns instead of folding a still-full instant at the page budget", async () => {
      let pages = 0;
      const { rows, warn } = await seal((params) => {
        if (params.before_timestamp === undefined) return { records: [latest] };
        if (params.after_timestamp === undefined) return { records: window };
        const start = pages++ * 60;
        if (pages > 10) throw new Error("unexpected extra read");
        const records = start
          ? Array.from({ length: 60 }, (_, i) => file(start + i))
          : instant.slice(0, 60);
        return { records };
      });
      expect(pages).toBe(10);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("page budget"));
      expect(rows.map((row) => row.record_id)).toEqual([latest.id, recordId]);
      expect(rows[1].timestamp).toBeNull();
    });

    it("rejects an incomplete reread of the latest window's known boundary rows", async () => {
      const { rows, warn } = await seal((params) => ({
        records: params.after_timestamp === undefined ? window : [message],
      }));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("thread read failed"));
      expect(rows).toMatchObject([{ record_id: recordId, timestamp: null, attachments: [] }]);
    });

    it("makes no instant reads for 119 Alibaba rows or a full Gmail window", async () => {
      const mail = gmailRecord({
        from: "a@example.com",
        to: "b@example.com",
        subject: "PO",
        content: "",
      });
      const gmail = Array.from({ length: 40 }, (_, i) => (i ? { ...mail, id: `mail-${i}` } : mail));
      for (const result of [
        await seal(() => ({ records: window.slice(0, 119) })),
        await seal(() => ({ records: gmail }), mail),
      ]) {
        expect(result.warn).not.toHaveBeenCalled();
        expect(result.reads).toHaveLength(1);
        expect(result.rows[0].record_id).toBe(recordId);
      }
    });
  });

  it("seals an older message in its own context: the window ending at it, with its files, beside the latest", async () => {
    // 2026-09-23: re-reading Surewal's 9/18 schedule, the Situation held the group thread's newest
    // rows and the message itself as a blank placeholder; its PDF never reached the agent.
    const conversation = "$2$41442601924$PNM@icbu";
    // The capture links the file rows to the post by message id (live: 4313751854174 on 9/18).
    const record = {
      ...alibabaRecord("rebecca", "0918 shipping schedule.pdf 70.29 K"),
      metadata: { ...alibabaRecord("rebecca", "").metadata, message_id: "4313751854174" },
    };
    const holder = `record_${"e".repeat(64)}`;
    const attachmentRow = {
      id: holder,
      platform: "alibaba",
      source_record_type: "alibaba.attachment",
      content:
        "[Alibaba attachment: 13ed-0918-shipping-schedule.pdf]\n\n0918 shipping schedule.pdf 70.29 K",
      container_id: conversation,
      thread_id: conversation,
      sender_contact_id: conversation,
      timestamp: record.timestamp,
      metadata: { family: "attachment" },
      payload: {
        source_metadata: { provider_payload: { source_message_id: "4313751854174" } },
        attachments: [
          {
            id: "alibaba:attachment:5592",
            filename: "0918 shipping schedule.pdf",
            content_type: "application/pdf",
            byte_count: 71_972,
          },
        ],
      },
    };
    const asked = {
      ...alibabaRecord("tyler", "can you send the updated batch schedule?"),
      id: `record_${"f".repeat(64)}`,
      timestamp: record.timestamp - 3_600_000,
    };
    // Five days of newer posts fill the latest window; the message is not among them.
    const newer = Array.from({ length: 3 }, (_, index) => ({
      ...alibabaRecord("rebecca", `later post ${index}`),
      id: `record_${String(index + 1).repeat(64)}`,
      timestamp: record.timestamp + 5 * 86_400_000 + index,
    }));
    const { ctx } = intakeContext(record, "alibaba");
    await executeMoonSleepSupplyIntake(ctx);
    const situationCall = (ctx.invoke as ReturnType<typeof vi.fn>).mock.calls.find(
      ([method]) => method === "jobs.invoke",
    );
    const lists: Record<string, unknown>[] = [];
    const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "records.list") {
        lists.push(params);
        if (params.after_timestamp !== undefined) {
          return { records: [] };
        }
        if (params.before_timestamp !== undefined) {
          return { records: [attachmentRow, record, asked] };
        }
        return { records: newer };
      }
      return (ctx.invoke as (m: string, p: Record<string, unknown>) => Promise<unknown>)(
        method,
        params,
      );
    });
    const output = await executeMoonSleepSupplySituation({
      ...ctx,
      invoke: invoke as JobScriptContext["invoke"],
      job: {
        id: INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_ID,
        name: "supply-situation",
        description: null,
        config: {},
      },
      input: (situationCall![1] as Record<string, unknown>).input as Record<string, unknown>,
    });
    // The anchored read ends at the message's instant, every row of that instant included.
    expect(lists).toContainEqual(
      expect.objectContaining({
        before_timestamp: record.timestamp,
        before_received_at: Number.MAX_SAFE_INTEGER,
        before_id: "~",
      }),
    );
    const threadRecords = (output.situation as Record<string, unknown>).thread_records as Array<
      Record<string, unknown>
    >;
    expect(threadRecords.map((row) => row.record_id)).toEqual([
      ...newer.map((row) => row.id).toReversed(),
      recordId,
      asked.id,
    ]);
    const message = threadRecords.find((row) => row.record_id === recordId)!;
    expect(message.excerpt).toBe("0918 shipping schedule.pdf 70.29 K");
    expect(message.attachments).toEqual([
      {
        id: "alibaba:attachment:5592",
        record_id: holder,
        filename: "0918 shipping schedule.pdf",
        content_type: "application/pdf",
        byte_count: 71_972,
      },
    ]);
  });

  it("keeps an older message the 40-entry cut would drop, and keeps the latest window when its context read fails", async () => {
    // Codex on #917: a trigger at entry 46 of the raw read was cut to a placeholder; and a failed
    // context read threw the whole thread away.
    const record = alibabaRecord("rebecca", "0918 shipping schedule.pdf 70.29 K");
    const newer = Array.from({ length: 45 }, (_, index) => ({
      ...alibabaRecord("rebecca", `post ${index}`),
      id: `record_${String(index).padStart(2, "0")}${"b".repeat(62)}`,
      timestamp: record.timestamp + 1_000 * (index + 1),
    }));
    const { ctx } = intakeContext(record, "alibaba");
    await executeMoonSleepSupplyIntake(ctx);
    const situationCall = (ctx.invoke as ReturnType<typeof vi.fn>).mock.calls.find(
      ([method]) => method === "jobs.invoke",
    );
    const situationInput = (situationCall![1] as Record<string, unknown>).input as Record<
      string,
      unknown
    >;
    const seal = async (listRecords: (params: Record<string, unknown>) => unknown) =>
      executeMoonSleepSupplySituation({
        ...ctx,
        invoke: vi.fn(async (method: string, params: Record<string, unknown>) =>
          method === "records.list"
            ? listRecords(params)
            : (ctx.invoke as (m: string, p: Record<string, unknown>) => Promise<unknown>)(
                method,
                params,
              ),
        ) as JobScriptContext["invoke"],
        job: {
          id: INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_ID,
          name: "supply-situation",
          description: null,
          config: {},
        },
        input: situationInput,
      });
    const idsOf = (output: Record<string, unknown>) =>
      (
        (output.situation as Record<string, unknown>).thread_records as Array<
          Record<string, unknown>
        >
      ).map((row) => row.record_id);
    // In the raw read (46th newest) but past the 40 kept: its context is read and it stays whole.
    const cut = await seal((params) =>
      params.after_timestamp !== undefined
        ? { records: [] }
        : params.before_timestamp !== undefined
          ? { records: [record] }
          : { records: [...newer].toReversed().concat(record) },
    );
    const kept = (cut.situation as Record<string, unknown>).thread_records as Array<
      Record<string, unknown>
    >;
    expect(kept.find((row) => row.record_id === recordId)).toMatchObject({
      excerpt: "0918 shipping schedule.pdf 70.29 K",
      timestamp: record.timestamp,
    });
    expect(kept).toHaveLength(40);
    // Not in the raw read and the context read fails: the latest entries stay, the message is named.
    const failed = await seal((params) => {
      if (params.before_timestamp !== undefined) {
        throw new Error("records.list timed out");
      }
      return params.after_timestamp !== undefined ? { records: [] } : { records: newer.slice(5) };
    });
    expect(idsOf(failed)).toContain(recordId);
    expect(idsOf(failed).length).toBeGreaterThan(30);
  });

  it("keeps the older message itself when twenty other posts share its millisecond", async () => {
    // Codex on #917 (round 2): the trigger, last of 21 posts of one instant, fell out of the context.
    const record = alibabaRecord("rebecca", "0918 shipping schedule.pdf 70.29 K");
    const peers = Array.from({ length: 20 }, (_, index) => ({
      ...alibabaRecord("rebecca", `peer ${index}`),
      id: `record_${String(index).padStart(2, "0")}${"c".repeat(62)}`,
      timestamp: record.timestamp,
    }));
    const newer = Array.from({ length: 45 }, (_, index) => ({
      ...alibabaRecord("rebecca", `post ${index}`),
      id: `record_${String(index).padStart(2, "0")}${"b".repeat(62)}`,
      timestamp: record.timestamp + 1_000 * (index + 1),
    }));
    const { ctx } = intakeContext(record, "alibaba");
    await executeMoonSleepSupplyIntake(ctx);
    const situationCall = (ctx.invoke as ReturnType<typeof vi.fn>).mock.calls.find(
      ([method]) => method === "jobs.invoke",
    );
    const output = await executeMoonSleepSupplySituation({
      ...ctx,
      invoke: vi.fn(async (method: string, params: Record<string, unknown>) =>
        method === "records.list"
          ? params.after_timestamp !== undefined
            ? { records: [] }
            : params.before_timestamp !== undefined
              ? { records: [...peers, record] }
              : { records: [...newer].toReversed() }
          : (ctx.invoke as (m: string, p: Record<string, unknown>) => Promise<unknown>)(
              method,
              params,
            ),
      ) as JobScriptContext["invoke"],
      job: {
        id: INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_ID,
        name: "supply-situation",
        description: null,
        config: {},
      },
      input: (situationCall![1] as Record<string, unknown>).input as Record<string, unknown>,
    });
    const kept = (output.situation as Record<string, unknown>).thread_records as Array<
      Record<string, unknown>
    >;
    expect(kept.find((row) => row.record_id === recordId)).toMatchObject({
      excerpt: "0918 shipping schedule.pdf 70.29 K",
    });
    expect(kept).toHaveLength(40);
  });

  it("queues the turn under the supply session's serialization key, and replays a turn queued before keys existed", async () => {
    const record = gmailRecord({
      from: "ar@greatampack.com",
      to: "casey@moonsleep.co",
      subject: "Invoice INV-20419 for PO 6 polybags",
      content: "Please find attached invoice INV-20419.",
    });
    const { ctx } = intakeContext(record, "gmail");
    await executeMoonSleepSupplyIntake(ctx);
    const situationInput = (
      (ctx.invoke as ReturnType<typeof vi.fn>).mock.calls.find(
        ([method]) => method === "jobs.invoke",
      )![1] as Record<string, unknown>
    ).input as Record<string, unknown>;
    const situationCtx = (invoke: JobScriptContext["invoke"]): JobScriptContext => ({
      ...ctx,
      invoke: invoke as JobScriptContext["invoke"],
      job: {
        id: INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_ID,
        name: "supply-situation",
        description: null,
        config: { turn_job_id: "jobdef-supply-turn" },
      },
      input: situationInput,
    });
    const base = ctx.invoke as ReturnType<typeof vi.fn>;

    const keyed = vi.fn(async (method: string, params: Record<string, unknown>) =>
      method === "jobs.invoke"
        ? { run: { id: "jobrun-turn-1" }, replayed: false }
        : base(method, params),
    );
    const queued = await executeMoonSleepSupplySituation(
      situationCtx(keyed as unknown as JobScriptContext["invoke"]),
    );
    expect(queued).toMatchObject({ queued: true, turn_job_run_id: "jobrun-turn-1" });
    const turnCalls = keyed.mock.calls.filter(([method]) => method === "jobs.invoke");
    expect(turnCalls).toHaveLength(1);
    expect(turnCalls[0][1]).toMatchObject({
      job_id: "jobdef-supply-turn",
      serialization_key: expect.stringMatching(/^moonsleep:supply-turn:loop:loop_[0-9a-f]+$/u),
      max_attempts: 1,
    });

    // A turn queued before turns carried a key: the keyed request no longer matches its admission.
    const legacy = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method !== "jobs.invoke") {
        return base(method, params);
      }
      if (params.serialization_key !== undefined) {
        throw new Error("jobs.invoke failed: idempotency_key_payload_mismatch");
      }
      return { run: { id: "jobrun-turn-legacy" }, replayed: true };
    });
    const replayed = await executeMoonSleepSupplySituation(
      situationCtx(legacy as unknown as JobScriptContext["invoke"]),
    );
    expect(replayed).toMatchObject({
      queued: true,
      turn_job_run_id: "jobrun-turn-legacy",
      turn_job_replayed: true,
    });
    const legacyCalls = legacy.mock.calls.filter(([method]) => method === "jobs.invoke");
    // Per-loop key, then the earlier single key, then no key: each the identical admission.
    expect(legacyCalls).toHaveLength(3);
    expect(legacyCalls[1][1]).toMatchObject({
      serialization_key: "moonsleep:supply-turn:main-session",
    });
    expect(legacyCalls[2][1]).not.toHaveProperty("serialization_key");
    // The two requests are the same admission but for the key.
    const { serialization_key: _key, ...keyedParams } = legacyCalls[0][1];
    expect(legacyCalls[2][1]).toEqual(keyedParams);
  });

  it("stands on the turn another Situation run queued when every form of the key is refused", async () => {
    const record = gmailRecord({
      from: "ar@greatampack.com",
      to: "casey@moonsleep.co",
      subject: "Invoice INV-20419 for PO 6 polybags",
      content: "Please find attached invoice INV-20419.",
    });
    const { ctx } = intakeContext(record, "gmail");
    await executeMoonSleepSupplyIntake(ctx);
    const base = ctx.invoke as ReturnType<typeof vi.fn>;
    const situationInput = (
      base.mock.calls.find(([method]) => method === "jobs.invoke")![1] as Record<string, unknown>
    ).input as Record<string, unknown>;
    // An earlier run of this Situation (unchanged digest) holds the key with its own request.
    const refused = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method !== "jobs.invoke") {
        return base(method, params);
      }
      throw finalAdmissionRefusal();
    });
    const situationCtx: JobScriptContext = {
      ...ctx,
      invoke: refused as unknown as JobScriptContext["invoke"],
      job: {
        id: INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_ID,
        name: "supply-situation",
        description: null,
        config: { turn_job_id: "jobdef-supply-turn" },
      },
      input: situationInput,
    };

    await expect(executeMoonSleepSupplySituation(situationCtx)).resolves.toMatchObject({
      admitted: true,
      queued: true,
      turn_job_run_id: null,
      turn_job_replayed: true,
    });
    expect(refused.mock.calls.filter(([method]) => method === "jobs.invoke")).toHaveLength(3);
    expect(situationCtx.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("is already admitted"),
    );
  });

  it("replays history into a loop without a Situation, a turn or a card", async () => {
    const record = gmailRecord({
      from: "ar@greatampack.com",
      to: "casey@moonsleep.co",
      subject: "Invoice INV-20419 for PO 6 polybags",
      content: "Please find attached invoice INV-20419.",
    });
    const { ctx, loopState } = intakeContext(record, "gmail");
    ctx.input.event = {
      id: "event-backfill-1",
      type: "record.ingested",
      properties: { platform: "gmail", record_id: String(record.id), history_only: true },
    };
    const output = await executeMoonSleepSupplyIntake(ctx);
    expect(output).toMatchObject({
      ok: true,
      admitted: false,
      skip_reason: "history_only",
      history_only: true,
      direction: "inbound",
      supplier: "gap",
      canonical_subject_id: "po:6",
    });
    // The loop exists on the graph, dated by the message; nothing was queued.
    expect((output.loop as Record<string, unknown>).loop_id).toBeTruthy();
    expect(loopState.loopCreates.length).toBeGreaterThan(0);
    expect(
      (ctx.invoke as ReturnType<typeof vi.fn>).mock.calls.some(([m]) => m === "jobs.invoke"),
    ).toBe(false);
    expect((output.input_events as Array<Record<string, unknown>>)[0]).toMatchObject({
      change: "message_admitted",
    });
    // Our own send in history: the same, and never the our-send card's reason.
    const ours = gmailRecord({
      from: "tyler@moonsleep.co",
      to: "ar@greatampack.com",
      subject: "Re: PO 6",
      content: "Confirmed, ship Monday.",
      direction: "outbound",
    });
    const sent = intakeContext(ours, "gmail");
    sent.ctx.input.event = {
      id: "event-backfill-2",
      type: "record.ingested",
      properties: { platform: "gmail", record_id: String(ours.id), history_only: true },
    };
    const sentOut = await executeMoonSleepSupplyIntake(sent.ctx);
    expect(sentOut).toMatchObject({ skip_reason: "history_only", direction: "outbound" });
    expect((sentOut.input_events as Array<Record<string, unknown>>)[0]).toMatchObject({
      change: "our_send",
    });
  });
});

it("passes a disabled Situation refusal through unchanged, without enabling or bypassing it", async () => {
  const { default: intake } = await import("./intake.js");
  const { ctx, invoke } = intakeContext(alibabaRecord("rebecca", "SWRC26012 is ready"), "alibaba");
  const refusal = finalAdmissionRefusal("job definition inactive");
  const dispatch = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "jobs.invoke") throw refusal;
    return invoke(method, params);
  });
  ctx.job.name = "moonsleep.supply_operations.intake_v1";
  ctx.invoke = dispatch as JobScriptContext["invoke"];
  await expect(intake(ctx)).rejects.toBe(refusal);
  const key = `moonsleep:supply-situation:2026-09-17.1:${recordId}`;
  expect(dispatch.mock.calls.filter(([method]) => method.startsWith("jobs."))).toEqual([
    ["jobs.runs.list", { idempotency_key: key, limit: 1 }],
    [
      "jobs.invoke",
      expect.objectContaining({
        job_id: INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_ID,
        idempotency_key: key,
        max_attempts: 4,
      }),
    ],
  ]);
});
