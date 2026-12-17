import { describe, expect, it, vi } from "vitest";
import { moonSleepClaimsLogicalEmail } from "./logical-email.js";
import type { JobScriptContext } from "./context.js";
import {
  MOONSLEEP_CLAIMS_RELEVANCE_MODEL,
  MOONSLEEP_CLAIMS_RELEVANCE_PROMPT_VERSION,
} from "./relevance-classifier-contract.js";
import executeMoonSleepClaimsRelevanceClassifier from "./relevance-classifier.js";

function context(overrides: Partial<JobScriptContext> = {}): JobScriptContext {
  return {
    job: { id: "claims-classifier", name: "claims", description: null, config: {} },
    input: {
      event: {
        id: "event-1",
        type: "record.ingested",
        properties: { platform: "gmail", record_id: "gmail:message:message-1" },
      },
      claims_admission: {
        admission_basis: "partner_sender_domain",
        admission_reference: "ups.com",
        source_record_id: "gmail:message:message-1",
        gmail_thread_id: null,
      },
    },
    invoke: vi.fn(),
    models: { generateStructured: vi.fn() },
    derivedRecords: { lookup: vi.fn(), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn() },
    now: new Date(0),
    ...overrides,
  };
}

function gmailRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "gmail:message:message-1",
    platform: "gmail",
    content: "A provider is investigating a lost outbound parcel.",
    attachments: [
      {
        id: "attachment-1",
        filename: "carrier-review.pdf",
        mime_type: "application/pdf",
        size: 1200,
      },
    ],
    metadata: {
      from: "Provider <provider@ups.com>",
      to: "tyler@moonsleep.co",
      subject: "Parcel investigation update",
      body_text: "A provider is investigating a lost outbound parcel.",
      label_ids: ["INBOX"],
    },
    ...overrides,
  };
}

function modelResult(relevance: "candidate" | "not_relevant" | "uncertain") {
  return {
    value: {
      relevance,
      confidence: relevance === "uncertain" ? 0.54 : 0.98,
      reason: "This message may contain carrier-claim evidence.",
    },
    response_id: "response-1",
    model: MOONSLEEP_CLAIMS_RELEVANCE_MODEL,
    status: "completed",
    request_sha256: "a".repeat(64),
    usage: {
      input_tokens: 40,
      output_tokens: 20,
      total_tokens: 60,
      reasoning_tokens: 5,
    },
  };
}

describe("MoonSleep Claims relevance classifier", () => {
  it("uses the model for the only semantic decision and commits a zero-authority candidate", async () => {
    const generateStructured = vi.fn().mockResolvedValue(modelResult("candidate"));
    const commit = vi.fn().mockResolvedValue({ record_id: "derived-claims-1" });
    const result = await executeMoonSleepClaimsRelevanceClassifier(
      context({
        invoke: vi.fn().mockResolvedValue({ record: gmailRecord() }),
        models: { generateStructured },
        derivedRecords: { lookup: vi.fn().mockResolvedValue(null), commit },
      }),
    );

    expect(result).toEqual({
      ok: true,
      source_record_id: "gmail:message:message-1",
      logical_email_id: expect.stringMatching(/^logical_email_[0-9a-f]{64}$/),
      derived_record_id: "derived-claims-1",
      reused_existing: false,
      relevance: "candidate",
      deep_review_eligible: true,
      investigator_run_id: null,
    });
    expect(generateStructured).toHaveBeenCalledWith(
      expect.objectContaining({
        model: MOONSLEEP_CLAIMS_RELEVANCE_MODEL,
        reasoning_effort: "low",
        max_output_tokens: 320,
        schema_name: "moonsleep_claims_relevance_v1",
        system: expect.stringContaining("Decide only whether this exact Gmail message"),
        prompt: expect.stringContaining("A provider is investigating a lost outbound parcel."),
      }),
    );
    expect(generateStructured.mock.calls[0]?.[0]?.prompt).toContain("carrier-review.pdf");
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({
        source_record_id: "gmail:message:message-1",
        assertion: expect.objectContaining({
          decision: expect.objectContaining({ relevance: "candidate" }),
          deep_review_eligible: true,
          provenance: expect.objectContaining({
            admission: expect.objectContaining({
              admission_basis: "partner_sender_domain",
              admission_reference: "ups.com",
            }),
            prompt_version: MOONSLEEP_CLAIMS_RELEVANCE_PROMPT_VERSION,
            logical_email: expect.objectContaining({
              logical_email_id: expect.stringMatching(/^logical_email_[0-9a-f]{64}$/),
              source_record_ids: ["gmail:message:message-1"],
            }),
          }),
        }),
      }),
    );
  });

  it("routes uncertainty to deep review instead of forcing a negative", async () => {
    await expect(
      executeMoonSleepClaimsRelevanceClassifier(
        context({
          invoke: vi.fn().mockResolvedValue({ record: gmailRecord() }),
          models: { generateStructured: vi.fn().mockResolvedValue(modelResult("uncertain")) },
          derivedRecords: {
            lookup: vi.fn().mockResolvedValue(null),
            commit: vi.fn().mockResolvedValue({ record_id: "derived-uncertain" }),
          },
        }),
      ),
    ).resolves.toMatchObject({ relevance: "uncertain", deep_review_eligible: true });
  });

  it("reuses the exact versioned assertion without another model call", async () => {
    const generateStructured = vi.fn();
    await expect(
      executeMoonSleepClaimsRelevanceClassifier(
        context({
          invoke: vi.fn().mockResolvedValue({ record: gmailRecord() }),
          models: { generateStructured },
          derivedRecords: {
            lookup: vi.fn().mockResolvedValue({
              record_id: "derived-existing",
              assertion: { decision: { relevance: "not_relevant" } },
            }),
            commit: vi.fn(),
          },
        }),
      ),
    ).resolves.toMatchObject({
      reused_existing: true,
      relevance: "not_relevant",
      deep_review_eligible: false,
    });
    expect(generateStructured).not.toHaveBeenCalled();
  });

  it("does not bypass the model for familiar-looking automated or provider messages", async () => {
    const generateStructured = vi.fn().mockResolvedValue(modelResult("not_relevant"));
    await executeMoonSleepClaimsRelevanceClassifier(
      context({
        invoke: vi.fn().mockResolvedValue({
          record: gmailRecord({
            metadata: {
              from: "noreply@ups.com",
              to: "tyler@moonsleep.co",
              subject: "Your claim has been received",
              body_text: "Automated provider update.",
              label_ids: ["INBOX"],
            },
          }),
        }),
        models: { generateStructured },
        derivedRecords: {
          lookup: vi.fn().mockResolvedValue(null),
          commit: vi.fn().mockResolvedValue({ record_id: "derived-auto" }),
        },
      }),
    );
    expect(generateStructured).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      field: "claims_admission",
      value: [],
      message: "Claims relevance classifier requires an exact source admission",
    },
    {
      field: "claims_admission",
      value: {
        admission_basis: "partner_sender_domain",
        admission_reference: "fedex.com",
        source_record_id: "gmail:message:message-1",
      },
      message: "Claims source admission does not match the Gmail record",
    },
    {
      field: "logical_email",
      value: { ...moonSleepClaimsLogicalEmail(gmailRecord()), evidence_sha256: "0".repeat(64) },
      message: "Claims logical email identity does not match the Gmail source record",
    },
  ])("refuses $field before lookup or dispatch: $message", async ({ field, value, message }) => {
    const ctx = context({ invoke: vi.fn().mockResolvedValue({ record: gmailRecord() }) });
    ctx.input[field] = value;
    await expect(executeMoonSleepClaimsRelevanceClassifier(ctx)).rejects.toMatchObject({
      message, retryable: false,
    });
    expect(ctx.invoke).toHaveBeenCalledTimes(1);
    expect(ctx.derivedRecords.lookup).not.toHaveBeenCalled();
    expect(ctx.models.generateStructured).not.toHaveBeenCalled();
    expect(ctx.derivedRecords.commit).not.toHaveBeenCalled();
  });
});

it("never opts in to investigation through classifier input, including reused candidates", async () => {
  const invoke = vi.fn().mockResolvedValue({ record: gmailRecord() });
  const ctx = context({ invoke });
  ctx.input.investigator_job_id = "untrusted";
  ctx.derivedRecords.lookup = vi.fn().mockResolvedValue({
    record_id: "existing", assertion: { decision: { relevance: "candidate" } },
  });
  await expect(executeMoonSleepClaimsRelevanceClassifier(ctx)).resolves.toMatchObject({
    reused_existing: true, investigator_run_id: null,
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(ctx.models.generateStructured).not.toHaveBeenCalled();
  expect(ctx.derivedRecords.commit).not.toHaveBeenCalled();
});

it.each([
  ["gmail:thread:1", "message", "only accepts Gmail message records"],
  ["record_" + "a".repeat(64), "thread", "not a Gmail message"],
  ["gmail:message:message-1", "message", "requires an exact source admission"],
])("rejects non-message or mismatched admission for %s", async (id, type, reason) => {
  const ctx = context({ invoke: vi.fn().mockResolvedValue({
    record: gmailRecord({ id, source_record_type: type }),
  }) });
  ctx.input = { event: { type: "record.ingested", properties: { platform: "gmail", record_id: id } } };
  await expect(executeMoonSleepClaimsRelevanceClassifier(ctx)).rejects.toMatchObject({
    retryable: false, message: expect.stringContaining(reason),
  });
  expect(ctx.derivedRecords.lookup).not.toHaveBeenCalled();
  expect(ctx.models.generateStructured).not.toHaveBeenCalled();
});

it.each([{ gmail_draft_label: true }, { direction: " draft " }, { label_ids: ["Draft"] }])(
  "skips drafts before classification or dispatch", async (metadata) => {
    const ctx = context({ invoke: vi.fn().mockResolvedValue({ record: gmailRecord({ metadata }) }) });
    await expect(executeMoonSleepClaimsRelevanceClassifier(ctx)).resolves.toMatchObject({
      skipped: true, skip_reason: "gmail_draft", investigator_run_id: null,
    });
    expect(ctx.invoke).toHaveBeenCalledTimes(1);
    expect(ctx.models.generateStructured).not.toHaveBeenCalled();
    expect(ctx.derivedRecords.commit).not.toHaveBeenCalled();
  },
);
