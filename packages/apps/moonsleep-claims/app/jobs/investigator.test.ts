import { readFileSync } from "node:fs";
import ts from "typescript";
import { mockInvoke, type Overrides } from "./context.test-fixture.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./context.js";
import { MOONSLEEP_CLAIMS_INVESTIGATOR_PROMPT_VERSION } from "./investigator-contract.js";
import executeMoonSleepClaimsInvestigator, { evidenceRecord } from "./investigator.js";
import { canonicalJson, truncateUtf8 } from "./mail-evidence.js";
import { classifierPrompt } from "./relevance-classifier.js";
import {
  MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID,
  MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION,
} from "./relevance-classifier-contract.js";

function context(overrides: Overrides = {}): JobScriptContext {
  return {
    job: {
      id: "claims-investigator",
      name: "claims-investigator",
      description: null,
      config: { investigator_session_id: "session:claims-investigator" },
    },
    input: {
      event: {
        type: "record.ingested",
        properties: { platform: "nex-derived", record_id: "derived-classifier-1" },
      },
    },
    models: { generateStructured: vi.fn() },
    derivedRecords: { lookup: vi.fn(), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn() },
    now: new Date(0),
    ...overrides,
    invoke: mockInvoke(overrides.invoke ?? vi.fn()),
  };
}

function classifierRecord(relevance: "candidate" | "not_relevant" | "uncertain") {
  return {
    id: "derived-classifier-1",
    platform: "nex-derived",
    payload: {
      derivation: {
        producer_id: MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID,
        producer_version: MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION,
        source_record_id: "gmail:message:message-1",
      },
      assertion: {
        decision: { relevance, confidence: 0.92 },
        deep_review_eligible: relevance !== "not_relevant",
      },
    },
  };
}

function sourceRecord(id: string, timestamp: number, body: string) {
  return {
    id,
    platform: "gmail",
    thread_id: "gmail-thread-1",
    container_id: "gmail-thread-1",
    timestamp,
    received_at: timestamp + 1,
    content: body,
    metadata: {
      from: "provider@example.com",
      to: "tyler@moonsleep.co",
      subject: "Provider update",
      body_text: body,
    },
  };
}

describe("Claims mail evidence byte boundaries", () => {
  // Leave exactly this many bytes for the suffix at each original caller's limit.
  it.each([
    { bytes: 0, suffix: "x", expected: "" },
    { bytes: 2, suffix: "é", expected: "é" },
    { bytes: 1, suffix: "é", expected: "" },
    { bytes: 6, suffix: "é🌙", expected: "é🌙" },
    { bytes: 5, suffix: "é🌙", expected: "é" },
    { bytes: 4, suffix: "é🌙", expected: "é" },
    { bytes: 3, suffix: "é🌙", expected: "é" },
    { bytes: 3, suffix: "\uFFFD", expected: "\uFFFD" },
    { bytes: 3, suffix: "\uFFFDx", expected: "" },
    { bytes: 4, suffix: "\uFFFD🌙", expected: "\uFFFD" },
  ])("serializes $suffix with $bytes bytes left", ({ bytes, suffix, expected }) => {
    expect(truncateUtf8(suffix, bytes)).toBe(expected);

    const investigatorPrefix = "a".repeat(32 * 1024 - bytes);
    const record = evidenceRecord({ content: investigatorPrefix + suffix });
    const evidence =
      `[{"attachments":[],"cc":"","from":"","message_text":"${investigatorPrefix}${expected}",` +
      `"message_text_truncated":${expected !== suffix},"observed_at_ms":0,` +
      `"source_record_id":"","subject":"","to":""}]`;
    expect(Buffer.from(canonicalJson([record])).equals(Buffer.from(evidence))).toBe(true);

    const classifierPrefix = "a".repeat(48 * 1024 - bytes);
    const prompt = classifierPrompt({ content: classifierPrefix + suffix });
    const route =
      "Route this exact Gmail message:\n" +
      `{"attachments":[],"cc":"","from":"","labels":[],"message_text":"${classifierPrefix}${expected}",` +
      `"reply_to":"","subject":"","to":""}`;
    expect(Buffer.from(prompt).equals(Buffer.from(route))).toBe(true);
  });

  it("keeps mail-evidence free of local imports that could cycle back to either job", () => {
    const source = readFileSync(new URL("./mail-evidence.ts", import.meta.url), "utf8");
    const { importedFiles } = ts.preProcessFile(source, true, true);
    expect(importedFiles.filter(({ fileName }) => fileName.startsWith("."))).toEqual([]);
  });
});

describe("MoonSleep persistent Claims investigator", () => {
  it("sends a proposal-only chronological thread review into one persistent session", async () => {
    const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "records.get" && params.id === "derived-classifier-1") {
        return { record: classifierRecord("candidate") };
      }
      if (method === "records.get" && params.id === "gmail:message:message-1") {
        return { record: sourceRecord("gmail:message:message-1", 20, "Second update") };
      }
      if (method === "records.list") {
        return {
          records: [
            sourceRecord("gmail:message:message-1", 20, "Second update"),
            sourceRecord("gmail:message:message-0", 10, "First update"),
          ],
        };
      }
      if (method === "agents.sessions.send") {
        return { status: "queued", session_id: params.sessionId };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const result = await executeMoonSleepClaimsInvestigator(context({ invoke }));
    expect(result).toMatchObject({
      ok: true,
      investigator_session_id: "session:claims-investigator",
      evidence_record_count: 2,
      prompt_version: MOONSLEEP_CLAIMS_INVESTIGATOR_PROMPT_VERSION,
    });
    const send = invoke.mock.calls.find(([method]) => method === "agents.sessions.send");
    expect(send?.[1]).toMatchObject({
      sessionId: "session:claims-investigator",
      deliver: false,
      lane: "workflow",
      runContext: {
        workflow: "moonsleep_claims_investigator_v1",
        source_record_id: "gmail:message:message-1",
        classifier_record_id: "derived-classifier-1",
      },
      idempotency_key: expect.stringMatching(/^moonsleep:claims-investigator:/),
    });
    const message = String(send?.[1]?.message ?? "");
    expect(message).toContain("proposal-only review");
    expect(message).toContain("Do not send messages");
    expect(message.indexOf("First update")).toBeLessThan(message.indexOf("Second update"));
    expect(message).toContain("Reason from the evidence and adapt to unfamiliar providers");
  });

  it("does not enqueue a negative router decision", async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === "records.get") {
        return { record: classifierRecord("not_relevant") };
      }
      throw new Error(`unexpected method ${method}`);
    });
    await expect(executeMoonSleepClaimsInvestigator(context({ invoke }))).resolves.toMatchObject({
      skipped: true,
      skip_reason: "not_deep_review_eligible",
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

it("refuses a session supplied only in input before any runtime call", async () => {
  const ctx = context();
  ctx.job.config = {};
  ctx.input.investigator_session_id = "untrusted";
  const invoke = vi.fn();
  ctx.invoke = invoke;
  await expect(executeMoonSleepClaimsInvestigator(ctx)).rejects.toMatchObject({
    message: expect.stringContaining("investigator_session_id"), retryable: false,
  });
  expect(invoke).not.toHaveBeenCalled();
});

it("refuses a foreign producer before fetching source evidence", async () => {
  const record = classifierRecord("candidate");
  record.payload.derivation.producer_id = "foreign";
  const invoke = vi.fn().mockResolvedValue({ record });
  await expect(executeMoonSleepClaimsInvestigator(context({ invoke }))).rejects.toThrow("incompatible");
  expect(invoke).toHaveBeenCalledTimes(1);
});
