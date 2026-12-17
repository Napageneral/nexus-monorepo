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
              {
                tag: "relationship:customer_support",
                confidence: 0.99,
                rationale: "Customer requests order help.",
              },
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

  it("reconciles a missing projection by enqueueing from a reused classification", async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === "records.get") {
        return {
          record: {
            id: "gmail:message:record-gmail-1",
            platform: "gmail",
            metadata: { label_ids: ["INBOX"] },
          },
        };
      }
      if (method === "jobs.invoke") {
        return { run: { id: "projection-run-existing" } };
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
      derivedRecords: {
        lookup: vi.fn().mockResolvedValue({
          record_id: "derived-existing",
          assertion: {
            classification: {
              helpdesk_relevance: "include",
              tags: [
                {
                  tag: "relationship:customer_support",
                  confidence: 0.99,
                  rationale: "Customer request.",
                },
              ],
            },
          },
        }),
        commit: vi.fn(),
      },
    });

    await expect(executeMoonSleepGmailClassifier(context)).resolves.toMatchObject({
      reused_existing: true,
      projection_run_id: "projection-run-existing",
    });
    expect(invoke).toHaveBeenCalledWith(
      "jobs.invoke",
      expect.objectContaining({
        job_id: "job-projector",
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
