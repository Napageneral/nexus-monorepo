import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { MailWorker } from "./runtime.js";
import { MOONSLEEP_GMAIL_CLASSIFIER_MODEL } from "./moonsleep-gmail-classifier-contract.js";
import executeMoonSleepGmailClassifier from "./moonsleep-gmail-classifier.js";

function baseContext(overrides: Partial<MailWorker> = {}): MailWorker {
  return {
    job: { id: "job-1", name: "moonsleep.communications.gmail_classifier_v1", config: {} },
    input: {
      event: {
        id: "event-1",
        type: "record.ingested",
        properties: { platform: "gmail", record_id: "gmail:message:record-gmail-1" },
      },
    },
    invoke: vi.fn(),
    models: { generateStructured: vi.fn() },
    derivedRecords: { lookup: vi.fn(), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };
}

const supportTag = {
  tag: "relationship:customer_support",
  confidence: 0.99,
  rationale: "Customer request.",
};

function cachedContext(classification: Record<string, unknown>): MailWorker {
  const ctx = baseContext();
  ctx.job.config.projector_job_id = "job-projector";
  vi.mocked(ctx.invoke)
    .mockResolvedValueOnce({
      record: { id: "gmail:message:record-gmail-1", platform: "gmail" },
    })
    .mockResolvedValueOnce({ run: { id: "projection-run-existing" } });
  vi.mocked(ctx.derivedRecords.lookup).mockResolvedValue({
    record_id: "derived-existing",
    assertion: { classification },
  });
  return ctx;
}

describe("MoonSleep Gmail classifier job", () => {
  it("rejects array event properties before reading records or calling the model", async () => {
    const ctx = baseContext({ input: { event: { type: "record.ingested", properties: [] } } });
    await expect(executeMoonSleepGmailClassifier(ctx)).rejects.toMatchObject({
      message: "MoonSleep Gmail classifier only accepts Gmail records",
      retryable: false,
    });
    expect(ctx.invoke).not.toHaveBeenCalled();
    expect(ctx.models.generateStructured).not.toHaveBeenCalled();
  });

  it("reuses a committed assertion without another model call", async () => {
    const generateStructured = vi.fn();
    const commit = vi.fn();
    const lookup = vi.fn().mockResolvedValue({
      record_id: "derived-existing",
      provider_record_id: "provider-existing",
      source_record_id: "gmail:message:record-gmail-1",
      source_payload_sha256: "e".repeat(64),
      assertion: {
        classification: {
          helpdesk_relevance: "exclude",
          tags: [
            {
              tag: "relationship:vendor_factory",
              confidence: 0.97,
              rationale: "Vendor communication.",
            },
          ],
        },
      },
    });
    const context = baseContext({
      invoke: vi.fn().mockResolvedValue({
        record: {
          id: "gmail:message:record-gmail-1",
          platform: "gmail",
          metadata: { label_ids: ["INBOX"] },
        },
      }),
      models: { generateStructured },
      derivedRecords: { lookup, commit },
    });

    await expect(executeMoonSleepGmailClassifier(context)).resolves.toMatchObject({
      derived_record_id: "derived-existing",
      reused_existing: true,
      projection_run_id: null,
      helpdesk_relevance: "exclude",
      tags: ["relationship:vendor_factory"],
    });
    expect(generateStructured).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("idempotently enqueues projection after a new classification commit", async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === "records.get") {
        return {
          record: {
            id: "gmail:message:record-gmail-1",
            platform: "gmail",
            content: "Please help with my order.",
            metadata: {
              from: "customer@example.com",
              to: "casey@moonsleep.co",
              body_text: "Please help with my order.",
            },
          },
        };
      }
      if (method === "jobs.invoke") {
        return { run: { id: "projection-run-1" } };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const context = baseContext({
      job: {
        id: "job-1",
        name: "moonsleep.communications.gmail_classifier_v1",
        config: { projector_job_id: "job-projector" },
      },
      invoke,
      models: {
        generateStructured: vi.fn().mockResolvedValue({
          value: {
            tags: [
              { ...supportTag, confidence: 0.4 },
              supportTag,
              { ...supportTag, confidence: 0.6 },
            ],
            issue_summary: "Order help",
            customer_intent: "support_request",
            helpdesk_relevance: "include",
            review_required: false,
            review_reason: "none",
          },
          response_id: "resp-project",
          model: MOONSLEEP_GMAIL_CLASSIFIER_MODEL,
          status: "completed",
          request_sha256: "b".repeat(64),
          usage: {
            input_tokens: 10,
            output_tokens: 10,
            total_tokens: 20,
            reasoning_tokens: 0,
          },
        }),
      },
      derivedRecords: {
        lookup: vi.fn().mockResolvedValue(null),
        commit: vi.fn().mockResolvedValue({ record_id: "derived-new" }),
      },
    });

    await expect(executeMoonSleepGmailClassifier(context)).resolves.toMatchObject({
      derived_record_id: "derived-new",
      projection_run_id: "projection-run-1",
    });
    const [committed] = vi.mocked(context.derivedRecords.commit).mock.calls[0];
    expect(committed.assertion.classification).toMatchObject({ tags: [supportTag] });
    expect(invoke).toHaveBeenCalledWith(
      "jobs.invoke",
      expect.objectContaining({
        job_id: "job-projector",
        trigger_source: "moonsleep_communication_projection",
        input: {
          event: {
            id: expect.stringMatching(/^gmail-classification:[0-9a-f]{64}$/),
            type: "record.ingested",
            properties: { platform: "nex-derived", record_id: "derived-new" },
          },
        },
        idempotency_key:
          "moonsleep:communication-projector:2026-07-23.8:5b7664ec121914277417d1a37d95703a19ab99290129de86a7dab99b6f3ce707",
      }),
    );
  });

  const sentinel = "NM96_PRIVATE_PAYLOAD_67ca91";
  it.each([
    ["missing tags", {}],
    ["null tags", { tags: null }],
    ["non-array tags", { tags: supportTag }],
    ["empty tags", { tags: [] }],
    ["null entry", { tags: [null] }],
    ["mixed null entry", { tags: [supportTag, null] }],
    ["mixed string entry", { tags: [supportTag, "bad"] }],
    ["unknown tag", { tags: [supportTag, { ...supportTag, tag: sentinel }] }],
    ["non-numeric confidence", { tags: [{ ...supportTag, confidence: "0.9" }] }],
    ["negative confidence", { tags: [{ ...supportTag, confidence: -0.1 }] }],
    ["excess confidence", { tags: [{ ...supportTag, confidence: 1.1 }] }],
    ["non-finite confidence", { tags: [{ ...supportTag, confidence: NaN }] }],
    ["blank rationale", { tags: [{ ...supportTag, rationale: "  " }] }],
    ["non-string rationale", { tags: [{ ...supportTag, rationale: [sentinel] }] }],
  ] as const)("permanently rejects cached %s before projection", async (_, classification) => {
    const ctx = cachedContext({ ...classification, issue_summary: sentinel });

    const error = await executeMoonSleepGmailClassifier(ctx).catch((err: unknown) => err);
    expect(error).toMatchObject({
      retryable: false,
      message: expect.stringMatching(/^classifier returned /),
    });
    expect(inspect(error, { showHidden: true, depth: null })).not.toContain(sentinel);
    expect(ctx.invoke).toHaveBeenCalledExactlyOnceWith("records.get", {
      id: "gmail:message:record-gmail-1",
    });
    expect(ctx.models.generateStructured).not.toHaveBeenCalled();
    expect(ctx.derivedRecords.commit).not.toHaveBeenCalled();
  });

  it("deduplicates cached tags and enqueues projection with the existing key", async () => {
    const ctx = cachedContext({
      helpdesk_relevance: "include",
      tags: [
        { ...supportTag, tag: "issue:order_status" },
        { ...supportTag, confidence: 0.4 },
        supportTag,
      ],
    });

    await expect(executeMoonSleepGmailClassifier(ctx)).resolves.toMatchObject({
      reused_existing: true,
      projection_run_id: "projection-run-existing",
      tags: ["relationship:customer_support", "issue:order_status"],
    });
    expect(ctx.models.generateStructured).not.toHaveBeenCalled();
    expect(ctx.derivedRecords.commit).not.toHaveBeenCalled();
    expect(ctx.invoke).toHaveBeenCalledTimes(2);
    expect(ctx.invoke).toHaveBeenCalledWith(
      "jobs.invoke",
      expect.objectContaining({
        job_id: "job-projector",
        idempotency_key:
          "moonsleep:communication-projector:2026-07-23.8:0cc0b7bda4e0cd6ad17b4822c49710717713b59e5c7b8a7e3ae1b0792594cd7c",
        input: {
          event: {
            id: expect.any(String),
            type: "record.ingested",
            properties: { platform: "nex-derived", record_id: "derived-existing" },
          },
        },
      }),
    );
  });
});
