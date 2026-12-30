import { readFileSync } from "node:fs";
import ts from "typescript";
import { mockInvoke, type Overrides } from "./context.test-fixture.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./context.js";
import { MOONSLEEP_CLAIMS_INVESTIGATOR_PROMPT_VERSION } from "./investigator-contract.js";
import executeMoonSleepClaimsInvestigator, { evidenceRecord } from "./investigator.js";
import { canonicalJson, sha256, truncateUtf8 } from "./mail-evidence.js";
import { classifierPrompt } from "./relevance-classifier.js";
import {
  MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID,
  MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION,
} from "./relevance-classifier-contract.js";

function context(overrides: Overrides = {}): JobScriptContext {
  return {
    job: {
      id: "jobdef_moonsleep_claims_investigator_v1",
      name: "moonsleep.claims.persistent_investigator_v1",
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

// A synthetic session boundary, scoped to this caller and these exact two message revisions.
// The job has no grant or revision lookup of its own. Never learn a pin from the first send.
const sourceId = "gmail:message:message-1";
const classifierId = "derived-classifier-1";
const sessionId = "session:claims-investigator";
const evidencePin = "0cad740e897e82d7680253729441bf49223119ed2cbc6ab2657e65f563ca3e8a";
const proposalKey = "moonsleep:claims-investigator:2026-08-11.1:" +
  "d3f776c60ecc78d19def208d23dc94a8dc7758c97a80bcd304d0cddb39be96b4";

type Scenario =
  | "normal" | "truncated" | "revoked" | "foreign source" | "old classifier"
  | "changed revision" | "duplicate sample" | "refused" | "lost acknowledgement";

function rehearsal(scenario: Scenario = "normal") {
  const classifier = classifierRecord("candidate");
  expect(classifier.payload.derivation).toStrictEqual({
    producer_id: "moonsleep.claims.gmail_relevance_classifier",
    producer_version: "2026-08-11.2.2026-08-11.2",
    source_record_id: sourceId,
  });
  if (scenario === "old classifier") classifier.payload.derivation.producer_version = "2026-08-11.1";
  if (scenario === "foreign source") classifier.payload.derivation.source_record_id = "gmail:message:other";

  const first = sourceRecord("gmail:message:message-0", 10, "First update");
  const second = sourceRecord(sourceId, 20, "Second update");
  const manifest = JSON.parse(readFileSync(new URL("../app.nexus.json", import.meta.url), "utf8"));
  const accepted = new Set<string>();
  const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (ctx.job.id !== "jobdef_moonsleep_claims_investigator_v1" ||
        ctx.job.name !== "moonsleep.claims.persistent_investigator_v1") {
      throw new Error("foreign caller");
    }
    expect(manifest["x-claims"].jobs[ctx.job.name].runtime_method_allowlist).toContain(method);
    if (method === "records.get") {
      if (params.id === classifierId) {
        expect(params).toStrictEqual({ id: classifierId });
        return { record: structuredClone(classifier) };
      }
      if (params.id !== sourceId) throw new Error("source outside grant");
      expect(params).toStrictEqual({ id: sourceId });
      return { record: scenario === "revoked" ? null : structuredClone(second) };
    }
    if (method === "records.list") {
      expect(params).toStrictEqual({
        platform: "gmail", thread_id: "gmail-thread-1", limit: 100, offset: 0,
      });
      if (scenario === "truncated") return { records: [first], has_more: true };
      if (scenario === "changed revision") {
        return { records: [sourceRecord(sourceId, 20, "Corrected update"), first] };
      }
      if (scenario === "duplicate sample") return { records: [second, first, first] };
      return { records: [second, first] };
    }
    if (method !== "agents.sessions.send") throw new Error(`unexpected method ${method}`);
    const evidence = String(params.message).split("Evidence records (chronological):\n")[1];
    const ids = JSON.parse(evidence).map((row: { source_record_id: string }) => row.source_record_id);
    if (new Set(ids).size !== ids.length) throw new Error("duplicate sample");
    expect(ids).toStrictEqual(["gmail:message:message-0", sourceId]);
    if (sha256(evidence) !== evidencePin) throw new Error("changed evidence revision");
    expect(params).toStrictEqual({
      sessionId, deliver: false, lane: "workflow", timeout_ms: 0,
      message: expect.stringContaining("Classifier record: derived-classifier-1\n" +
        "Candidate source: gmail:message:message-1\nFast-router decision: candidate"),
      runContext: {
        workflow: "moonsleep_claims_investigator_v1",
        prompt_version: "2026-08-11.1",
        source_record_id: sourceId,
        classifier_record_id: classifierId,
        gmail_thread_id: "gmail-thread-1",
        evidence_context_sha256: evidencePin,
      },
      idempotency_key: proposalKey,
    });
    if (scenario === "refused") throw new Error("session refused");
    if (accepted.has(proposalKey)) throw new Error("duplicate proposal");
    accepted.add(proposalKey);
    if (scenario === "lost acknowledgement") throw new Error("lost acknowledgement");
    return { status: "queued", session_id: sessionId };
  });
  const ctx = context({ invoke });
  return { ctx, invoke, accepted };
}

describe("Claims investigator evidence budget", () => {
  const limit = 262_144;
  type Message = ReturnType<typeof sourceRecord>;

  function sizedSource(bytes: number, field: "subject" | "filename") {
    const source = {
      ...sourceRecord(sourceId, 20, "private-body"),
      attachments: [{ filename: "private-file🌙.pdf" }],
    };
    source.metadata.subject = 'private-subject "é"\n\\';
    const size = () => Buffer.byteLength(JSON.stringify([evidenceRecord(source)]), "utf8");
    const padding = "x".repeat(bytes - size());
    if (field === "subject") source.metadata.subject += padding;
    else source.attachments[0].filename += padding;
    expect(size()).toBe(bytes);
    return source;
  }

  function investigation(source: Message, page: Message[] = [source]) {
    const sent: string[] = [];
    const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "records.get" && params.id === classifierId) {
        return { record: classifierRecord("candidate") };
      }
      if (method === "records.get" && params.id === sourceId) return { record: source };
      if (method === "records.list") return { records: [...page] };
      if (method === "agents.sessions.send") {
        sent.push(String(params.message).split("Evidence records (chronological):\n")[1]);
        return { status: "queued" };
      }
      throw new Error("unexpected method");
    });
    return { ctx: context({ invoke }), invoke, sent };
  }

  it("sends the complete source once at exactly 262,144 UTF-8 bytes", async () => {
    const source = sizedSource(limit, "subject");
    const { ctx, sent } = investigation(source);
    await executeMoonSleepClaimsInvestigator(ctx);
    expect(sent).toEqual([canonicalJson([evidenceRecord(source)])]);
  });

  it.each(["empty page", "no thread"])(
    "keeps the same source, digest and retry key at the byte limit with %s",
    async (scenario) => {
      const source = sizedSource(limit, "subject");
      if (scenario === "no thread") {
        source.thread_id = "";
        source.container_id = "";
      }
      const { ctx, invoke, sent } = investigation(source, []);
      await executeMoonSleepClaimsInvestigator(ctx);
      await executeMoonSleepClaimsInvestigator(ctx);
      const lists = invoke.mock.calls.filter(([method]) => method === "records.list");
      expect(lists).toHaveLength(scenario === "no thread" ? 0 : 2);
      const sends = invoke.mock.calls.filter(([method]) => method === "agents.sessions.send");
      expect(sends).toHaveLength(2);
      const evidence = canonicalJson([evidenceRecord(source)]);
      expect(Buffer.byteLength(evidence)).toBe(limit);
      expect(sent).toEqual([evidence, evidence]);
      expect(sends[0][1]).toMatchObject({
        runContext: { evidence_context_sha256: sha256(evidence) },
        idempotency_key: expect.stringMatching(/^moonsleep:claims-investigator:/),
      });
      expect(sends[1]).toStrictEqual(sends[0]);
    },
  );

  it.each(["subject", "filename"] as const)(
    "refuses a 262,145-byte source with a large %s without disclosing content or queuing",
    async (field) => {
      const { ctx, sent } = investigation(sizedSource(limit + 1, field));
      await expect(executeMoonSleepClaimsInvestigator(ctx)).rejects.toMatchObject({
        message: "Claims source evidence exceeds the context byte limit",
        retryable: false,
      });
      expect(sent).toHaveLength(0);
      expect(ctx.log.info).not.toHaveBeenCalled();
      expect(ctx.log.warn).not.toHaveBeenCalled();
    },
  );

  it("skips a neighbor one byte over budget and keeps a farther one that fits exactly", async () => {
    const near = sourceRecord("gmail:message:message-2", 21, "ab");
    const far = sourceRecord("gmail:message:message-0", 10, "a");
    // Appending a second record also costs the separating comma.
    const nearBytes = Buffer.byteLength(JSON.stringify(evidenceRecord(near)));
    const source = sizedSource(limit - nearBytes, "subject");
    const oversized = canonicalJson([evidenceRecord(source), evidenceRecord(near)]);
    const expected = canonicalJson([evidenceRecord(far), evidenceRecord(source)]);
    expect(Buffer.byteLength(oversized)).toBe(limit + 1);
    expect(Buffer.byteLength(expected)).toBe(limit);
    const { ctx, sent } = investigation(source, [source, near, far]);
    await executeMoonSleepClaimsInvestigator(ctx);
    expect(sent).toEqual([expected]);
  });
});

describe("MoonSleep persistent Claims investigator", () => {
  it.each(["derived-classifier-2", undefined])(
    "refuses classifier ID %s before looking up the source or queuing",
    async (id) => {
      const invoke = vi.fn().mockResolvedValue({ record: { ...classifierRecord("candidate"), id } });
      await expect(executeMoonSleepClaimsInvestigator(context({ invoke }))).rejects.toMatchObject({
        message: expect.stringContaining("classifier record is unavailable"),
        retryable: false,
      });
      expect(invoke.mock.calls).toEqual([["records.get", { id: classifierId }]]);
    },
  );

  it.each([null, "private source response", { record: { id: "private mismatch" } }])(
    "permanently refuses malformed source response %# before listing or queuing",
    async (response) => {
      const invoke = vi.fn()
        .mockResolvedValueOnce({ record: classifierRecord("candidate") })
        .mockResolvedValueOnce(response);
      await expect(executeMoonSleepClaimsInvestigator(context({ invoke }))).rejects.toMatchObject({
        message: "Claims source record is unavailable",
        retryable: false,
      });
      expect(invoke.mock.calls).toEqual([
        ["records.get", { id: classifierId }],
        ["records.get", { id: sourceId }],
      ]);
    },
  );

  const source = sourceRecord(sourceId, 20, "Second update");
  it.each([
    { issue: "null before source", records: [null, source] },
    { issue: "null after source", records: [source, null] },
    { issue: "primitive", records: [source, "private message"] },
    { issue: "array", records: [source, []] },
    { issue: "non-plain object", records: [source, Object.assign(new Date(0), { id: "other" })] },
    { issue: "missing ID", records: [source, { content: "private message" }] },
    { issue: "blank ID", records: [source, { id: "  \t" }] },
    { issue: "numeric ID", records: [source, { id: 42 }] },
  ])("permanently refuses a thread member with $issue before queuing", async ({ records }) => {
    const invoke = vi.fn()
      .mockResolvedValueOnce({ record: classifierRecord("candidate") })
      .mockResolvedValueOnce({ record: source })
      .mockResolvedValueOnce({ records });
    await expect(executeMoonSleepClaimsInvestigator(context({ invoke }))).rejects.toMatchObject({
      message: "Claims thread record requires a nonblank string ID",
      retryable: false,
    });
    expect(invoke.mock.calls).toEqual([
      ["records.get", { id: classifierId }],
      ["records.get", { id: sourceId }],
      ["records.list", expect.objectContaining({ thread_id: "gmail-thread-1" })],
    ]);
  });

  it.each([{}, { records: null }, { records: {} }])(
    "refuses a malformed thread page %j before queuing",
    async (page) => {
      const invoke = vi.fn()
        .mockResolvedValueOnce({ record: classifierRecord("candidate") })
        .mockResolvedValueOnce({ record: sourceRecord(sourceId, 20, "Second update") })
        .mockResolvedValueOnce(page);
      await expect(executeMoonSleepClaimsInvestigator(context({ invoke }))).rejects.toMatchObject({
        message: expect.stringContaining("records array"),
        retryable: false,
      });
      expect(invoke.mock.calls).toEqual([
        ["records.get", { id: classifierId }],
        ["records.get", { id: sourceId }],
        ["records.list", expect.objectContaining({ thread_id: "gmail-thread-1" })],
      ]);
    },
  );

  it("sends a proposal-only chronological thread review into one persistent session", async () => {
    const { ctx, invoke, accepted } = rehearsal();
    const result = await executeMoonSleepClaimsInvestigator(ctx);
    expect(invoke.mock.calls).toEqual([
      ["records.get", { id: classifierId }],
      ["records.get", { id: sourceId }],
      ["records.list", expect.any(Object)],
      ["agents.sessions.send", expect.any(Object)],
    ]);
    expect(accepted.size).toBe(1);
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

  it("denies a foreign caller before returning classifier evidence", async () => {
    const { ctx, invoke, accepted } = rehearsal();
    ctx.job.id = "jobdef_moonsleep_claims_workflow_health_v1";
    await expect(executeMoonSleepClaimsInvestigator(ctx)).rejects.toThrow("foreign caller");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(accepted.size).toBe(0);
  });

  it("restores the selected source omitted by a truncated thread page", async () => {
    const { ctx, accepted } = rehearsal("truncated");
    await expect(executeMoonSleepClaimsInvestigator(ctx)).resolves.toMatchObject({
      classifier_record_id: classifierId, source_record_id: sourceId,
      evidence_record_count: 2, evidence_context_sha256: evidencePin,
    });
    expect(accepted.size).toBe(1);
  });

  it.each([
    ["revoked", "source record is unavailable", 2],
    ["foreign source", "source outside grant", 2],
    ["old classifier", "incompatible classifier", 1],
    ["changed revision", "changed evidence revision", 4],
    ["duplicate sample", "duplicate sample", 4],
    ["refused", "session refused", 4],
  ] as const)("has no accepted proposal after %s", async (scenario, reason, calls) => {
    const { ctx, invoke, accepted } = rehearsal(scenario);
    await expect(executeMoonSleepClaimsInvestigator(ctx)).rejects.toThrow(reason);
    expect(invoke).toHaveBeenCalledTimes(calls);
    expect(accepted.size).toBe(0);
    expect(ctx.log.info).not.toHaveBeenCalled();
  });

  it("retries the same proposal after a lost acknowledgement without a second acceptance", async () => {
    const { ctx, invoke, accepted } = rehearsal("lost acknowledgement");
    await expect(executeMoonSleepClaimsInvestigator(ctx)).rejects.toThrow("lost acknowledgement");
    await expect(executeMoonSleepClaimsInvestigator(ctx)).rejects.toThrow("duplicate proposal");
    const sends = invoke.mock.calls.filter(([method]) => method === "agents.sessions.send");
    expect(sends).toHaveLength(2);
    expect(sends[1]).toStrictEqual(sends[0]);
    expect(accepted.size).toBe(1);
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
