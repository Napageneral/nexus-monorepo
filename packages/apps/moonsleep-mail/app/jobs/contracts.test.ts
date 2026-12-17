import { describe, expect, it, vi } from "vitest";
import manifest from "../app.nexus.json" with { type: "json" };
import { canonicalJson, sha256 } from "./mail-evidence.js";
import { mailboxRegistries } from "./mailbox-registry.js";
import { mailJobs } from "../hooks/runtime-work.js";
import { mailHandler, type MailWorker } from "./runtime.js";
import classify from "./moonsleep-gmail-classifier.js";
import classifyPage from "./moonsleep-gmail-classification-backfill.js";
import projectPage from "./moonsleep-communication-projection-backfill.js";

const classifier = "moonsleep.communications.gmail_classifier_v1";
const projector = "moonsleep.communications.message_projector_v1";
const classification = "moonsleep.communications.gmail_classification_backfill_v1";
const projection = "moonsleep.communications.message_projection_backfill_v1";

function worker(name: string, input: Record<string, unknown>): MailWorker {
  return {
    job: {
      name,
      id: "controller",
      config: { classifier_job_id: "classify", projector_job_id: "project" },
    },
    input,
    invoke: vi.fn(),
    derivedRecords: { lookup: vi.fn().mockResolvedValue(null), commit: vi.fn() },
    models: { generateStructured: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn() },
  };
}

describe("packaged mail contracts", () => {
  it("limits each definition to its own operations and services", () => {
    expect(Object.keys(mailJobs).sort()).toEqual(
      [projector, projection, classifier, classification].sort(),
    );
    expect(manifest.definitions.mailHooks.runtime_method_allowlist).toEqual([
      "jobs.list",
      "schedules.list",
      "events.subscriptions.list",
    ]);
    const lookup = "derivedRecords.lookup";
    const commit = "derivedRecords.commit";
    const scan = ["jobs.runs.list", "records.list"];
    for (const [name, methods, services] of [
      [projector, ["records.get", "communications.messages.observe"], [lookup, commit]],
      [projection, [...scan, "jobs.invoke"], [lookup]],
      [classifier, ["records.get", "jobs.invoke"], [lookup, commit, "models.generateStructured"]],
      [classification, [...scan, "records.get", "jobs.invoke"], [lookup]],
    ] as const) {
      expect(mailJobs[name]).toMatchObject({
        status: "inactive",
        schedules: [],
        subscriptions: [],
        runtime_method_allowlist: methods,
        services,
      });
    }
  });

  it("denies wrong job identity, unlisted methods and service escalation before dispatch", async () => {
    const ctx = worker(projection, {});
    await expect(classify(ctx)).rejects.toThrow("Expected mail job");
    await expect(
      mailHandler(projection, (job) => job.invoke("records.get", {}))(ctx),
    ).rejects.toThrow("cannot call");
    await expect(
      mailHandler(projection, (job) =>
        job.derivedRecords.commit({
          source_record_id: "source",
          producer_id: "other",
          producer_version: "1",
          assertion_id: "id",
          assertion: {},
        }),
      )(ctx),
    ).rejects.toThrow("cannot call");
    expect(ctx.invoke).not.toHaveBeenCalled();
    expect(ctx.derivedRecords.commit).not.toHaveBeenCalled();
  });

  it("preserves the two communication-truth scopes and their ordered checksums", () => {
    for (const [i, { members, registry_version, registry_sha256 }] of mailboxRegistries.entries()) {
      expect(registry_version).toBe("communications_truth_internal_mailbox_registry_v" + (i + 1));
      expect(
        members.filter((m) => m.mailbox_role === "context").map((m) => m.mailbox_address),
      ).toEqual(
        i
          ? ["casey@moonsleep.co", "hello@moonsleep.co", "support@moonsleep.co"]
          : ["casey@moonsleep.co"],
      );
      expect(
        members.filter((m) => m.mailbox_role === "actionable").map((m) => m.mailbox_address),
      ).toEqual(["tyler@intent-systems.com", "tyler@moonsleep.co"]);
      expect(sha256(JSON.stringify({ members, registry_version }))).toBe(registry_sha256);
    }
    expect(mailboxRegistries).toHaveLength(2);
  });

  it("uses recursive mail ordering, retaining the order of array items", () => {
    const value = { Z: 1, a: [{ B: 2, a: 3 }, "first"] };
    const expected = '{"a":[{"a":3,"B":2},"first"],"Z":1}';
    expect(canonicalJson(value)).toBe(expected);
    expect(sha256(canonicalJson(value))).toBe(sha256(expected));
  });

  it("skips drafts and records automatic reply exclusions without a model call", async () => {
    const id = "gmail:message:automatic";
    const ctx = worker(classifier, {
      event: { type: "record.ingested", properties: { platform: "gmail", record_id: id } },
    });
    ctx.job.config = {};
    const record = { id, platform: "gmail", sender_contact_id: "hello@moonsleep.co" };
    vi.mocked(ctx.invoke)
      .mockResolvedValueOnce({ record: { ...record, metadata: { label_ids: ["draft"] } } })
      .mockResolvedValueOnce({
        record: { ...record, metadata: { subject: "MoonSleep- I’ve got your message!" } },
      });
    await expect(classify(ctx)).resolves.toMatchObject({ skip_reason: "gmail_draft" });
    expect(ctx.derivedRecords.lookup).not.toHaveBeenCalled();
    vi.mocked(ctx.derivedRecords.commit).mockResolvedValue({ record_id: "derived" });
    await expect(classify(ctx)).resolves.toMatchObject({ helpdesk_relevance: "exclude" });
    expect(ctx.derivedRecords.commit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        assertion: expect.objectContaining({
          provenance: expect.objectContaining({
            source_gate: "moonsleep_automatic_reply",
            source_gate_version: "2026-07-23.2",
          }),
        }),
      }),
    );
    expect(ctx.models.generateStructured).not.toHaveBeenCalled();
  });
});

describe.each([
  { name: projection, run: projectPage },
  { name: classification, run: classifyPage },
])("$name cursor recovery", ({ name, run }) => {
  it("fails before a read on a partial keyset", async () => {
    const ctx = worker(name, { run_token: "recover", scan_before_id: "only" });
    await expect(run(ctx)).rejects.toMatchObject({ retryable: false });
    expect(ctx.invoke).not.toHaveBeenCalled();
  });

  it("resumes the same keyset after an already admitted continuation", async () => {
    const ctx = worker(name, {
      run_token: "recover",
      scan_offset: 88,
      step: 5,
      max_outstanding: 1,
      scan_before_timestamp: 101,
      scan_before_received_at: 102,
      scan_before_id: "anchor",
      continue_automatically: true,
    });
    let busy = true;
    let continuation: Record<string, unknown> | undefined;
    ctx.invoke = vi.fn(async (method, params) => {
      if (method === "jobs.runs.list") return { runs: busy ? [{}] : [] };
      if (method === "jobs.invoke") {
        continuation = params.input;
        throw new Error("jobs.invoke failed: idempotency_key_payload_mismatch");
      }
      if (method === "records.list") return { records: [] };
      throw new Error(method);
    });
    await expect(run(ctx)).resolves.toMatchObject({
      continuation_already_admitted: true,
      records_examined: 0,
    });
    expect(continuation).toMatchObject({ scan_offset: 88, step: 6, scan_before_id: "anchor" });
    busy = false;
    ctx.input = continuation!;
    await expect(run(ctx)).resolves.toMatchObject({ corpus_pass_complete: true });
    expect(ctx.invoke).toHaveBeenCalledWith(
      "records.list",
      expect.objectContaining({
        offset: 0,
        before_timestamp: 101,
        before_received_at: 102,
        before_id: "anchor",
      }),
    );
  });
});

it("skips a duplicate observation only when its canonical Gmail record exists", async () => {
  const ctx = worker(classification, { run_token: "dedupe" });
  ctx.invoke = vi.fn(async (method, params) => {
    if (method === "jobs.runs.list") return { runs: [] };
    if (method === "records.list")
      return {
        records: [
          {
            id: "gmail:message-observation:abc:1",
            platform: "gmail",
            timestamp: 100,
            received_at: 110,
            metadata: { message_id: "abc" },
          },
        ],
      };
    if (method === "records.get") {
      expect(params).toEqual({ id: "gmail:message:abc" });
      return { record: { id: params.id, platform: "gmail" } };
    }
    throw new Error(method);
  });
  await expect(classifyPage(ctx)).resolves.toMatchObject({
    canonical_duplicates_skipped: 1,
    enqueued: 0,
  });
  expect(ctx.derivedRecords.lookup).not.toHaveBeenCalled();
});

it("rejects an opaque record id without a Gmail message family", async () => {
  const id = "record_" + "a".repeat(64);
  const ctx = worker(classifier, {
    event: { type: "record.ingested", properties: { record_id: id, platform: "gmail" } },
  });
  vi.mocked(ctx.invoke).mockResolvedValue({
    record: { id, platform: "gmail", source_record_type: "attachment" },
  });
  await expect(classify(ctx)).rejects.toMatchObject({ retryable: false });
  expect(ctx.derivedRecords.lookup).not.toHaveBeenCalled();
  expect(ctx.models.generateStructured).not.toHaveBeenCalled();
});
