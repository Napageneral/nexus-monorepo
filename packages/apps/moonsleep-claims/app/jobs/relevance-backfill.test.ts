import { setImmediate } from "node:timers/promises";
import { mockInvoke, type Overrides } from "./context.test-fixture.js";
import { describe, expect, it, vi } from "vitest";
import type { JobScriptContext } from "./context.js";
import {
  finalAdmissionRefusal,
  invokedEventRecordId,
} from "./job-admission-refusal.test-fixture.js";
import executeMoonSleepClaimsRelevanceBackfill from "./relevance-backfill.js";

function context(overrides: Overrides = {}): JobScriptContext {
  return {
    job: {
      id: "claims-backfill",
      name: "claims-backfill",
      description: null,
      config: { classifier_job_id: "claims-classifier" },
    },
    input: { run_token: "claims-full-history-v1" },
    models: { generateStructured: vi.fn() },
    derivedRecords: { lookup: vi.fn().mockResolvedValue(null), commit: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn() },
    now: new Date(0),
    ...overrides,
    invoke: mockInvoke(overrides.invoke ?? vi.fn()),
  };
}

function record(id: string, timestamp: number) {
  return {
    id,
    platform: "gmail",
    timestamp,
    received_at: timestamp + 5,
    metadata: { from: "Claims <updates@ups.com>", label_ids: ["INBOX"] },
  };
}

function invokeRouter(records: unknown[], active = 0) {
  const runs = Array.from({ length: active }, (_, index) => ({ id: `active-${index}` }));
  return vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "jobs.runs.list") {
      return params.status === "queued" ? { runs } : { runs: [] };
    }
    if (method === "records.list") {
      return { records };
    }
    if (method === "jobs.invoke") {
      return { run: { id: `invoked-${String(params.job_id)}` } };
    }
    throw new Error(`unexpected method ${method}`);
  });
}

function occurrence(id: string, timestamp: number, content: string) {
  return {
    ...record(id, timestamp),
    content,
    metadata: {
      from: "Claims <updates@ups.com>",
      label_ids: ["INBOX"],
      direction: "inbound",
      receiver_contact_id: "casey@moonsleep.co",
      message_id: "gmail-provider-id",
    },
  };
}

function invokedRecords(invoke: ReturnType<typeof invokeRouter>) {
  return invoke.mock.calls
    .filter(([method]) => method === "jobs.invoke")
    .map(([, params]) => invokedEventRecordId(params) ?? params.job_id);
}

describe("MoonSleep Claims relevance backfill", () => {
  it("validates rows beyond the first lookup window and cutoff before reading evidence", async () => {
    const records = Array.from({ length: 9 }, (_, i) => record(`gmail:message:${i}`, 100 - i));
    const invoke = invokeRouter([...records, { ...record("gmail:message:bad", 90), id: null }]);
    const ctx = context({ invoke, input: { run_token: "invalid-tail", minimum_timestamp_ms: 93 } });

    await expect(executeMoonSleepClaimsRelevanceBackfill(ctx)).rejects.toThrow(/records\.list/);
    expect(ctx.derivedRecords.lookup).not.toHaveBeenCalled();
    expect(invokedRecords(invoke)).toEqual([]);
  });

  it("reads a classified page in bounded windows and resumes after its last record", async () => {
    const records = Array.from({ length: 1_000 }, (_, i) => record(`gmail:message:${i}`, 1_000 - i));
    const invoke = invokeRouter(records);
    const pending: Array<() => void> = [];
    const lookup = vi.fn(async () => {
      await new Promise<void>((resolve) => pending.push(resolve));
      return { record_id: "classified", assertion: {} };
    });
    const run = executeMoonSleepClaimsRelevanceBackfill(
      context({ invoke, derivedRecords: { lookup, commit: vi.fn() } }),
    );

    for (let offset = 0; offset < records.length; offset += 8) {
      await setImmediate();
      expect(pending).toHaveLength(8);
      expect(lookup).toHaveBeenCalledTimes(offset + 8);
      for (const release of pending.splice(0).reverse()) {
        release();
      }
    }
    await expect(run).resolves.toMatchObject({
      records_examined: 1_000,
      partner_sender_domain_matched: 1_000,
      already_classified: 1_000,
      already_admitted: 0,
      logical_duplicates_skipped: 0,
      enqueued: 0,
      remaining_enqueue_budget: 100_000,
      next_scan_cursor: { timestamp: 1, receivedAt: 6, id: "gmail:message:999" },
      corpus_pass_complete: false,
      continuation_run_id: "invoked-claims-backfill",
    });
    expect(invokedRecords(invoke)).toEqual(["claims-backfill"]);
  });

  it.each([
    { maxOutstanding: 3, budget: 5, remaining: 3, continuation: true },
    { maxOutstanding: 8, budget: 2, remaining: 0, continuation: false },
  ])("stops reads and admissions at max $maxOutstanding and budget $budget", async ({
    maxOutstanding, budget, remaining, continuation,
  }) => {
    const records = ["first", "classified", "last", "next"].map((name, index) =>
      record(`gmail:message:${name}`, 4_000 - index),
    );
    const invoke = invokeRouter(records, 1);
    const lookup = vi.fn(async ({ source_record_id }: { source_record_id: string }) => {
      if (source_record_id === records[0].id) {
        await setImmediate();
      }
      return source_record_id === records[1].id ? { record_id: "classified", assertion: {} } : null;
    });
    const result = await executeMoonSleepClaimsRelevanceBackfill(
      context({
        invoke,
        input: {
          run_token: "limits",
          max_outstanding: maxOutstanding,
          remaining_enqueue_budget: budget,
        },
        derivedRecords: { lookup, commit: vi.fn() },
      }),
    );

    expect(lookup.mock.calls.map(([identity]) => identity.source_record_id)).toEqual(
      records.slice(0, 3).map(({ id }) => id),
    );
    expect(invokedRecords(invoke)).toEqual([
      records[0].id,
      records[2].id,
      ...(continuation ? ["claims-backfill"] : []),
    ]);
    expect(result).toMatchObject({
      records_examined: 3,
      active_before: 1,
      capacity_before: maxOutstanding - 1,
      partner_sender_domain_matched: 3,
      already_classified: 1,
      already_admitted: 0,
      logical_duplicates_skipped: 0,
      enqueued: 2,
      remaining_enqueue_budget: remaining,
      latest_admitted_source_record_id: records[0].id,
      next_scan_cursor: { timestamp: 3_998, receivedAt: 4_003, id: records[2].id },
      corpus_pass_complete: false,
      continuation_run_id: continuation ? "invoked-claims-backfill" : null,
    });
    if (continuation) {
      expect(invoke.mock.calls.at(-1)?.[1].input).toMatchObject({
        scan_before_timestamp: 3_998,
        scan_before_received_at: 4_003,
        scan_before_id: records[2].id,
        remaining_enqueue_budget: remaining,
      });
    }
  });

  it("admits only the ordered prefix before a same-window evidence conflict", async () => {
    const first = occurrence("gmail:message:raw", 3_000, "first bytes");
    const invoke = invokeRouter([
      first,
      occurrence("gmail:message-observation:raw:copy", 2_000, "changed bytes"),
      record("gmail:message:later", 1_000),
    ]);
    const ctx = context({ invoke });
    await expect(executeMoonSleepClaimsRelevanceBackfill(ctx)).rejects.toMatchObject({
      message: "one mailbox Gmail message has conflicting source evidence",
      retryable: false,
    });
    expect(ctx.derivedRecords.lookup).toHaveBeenCalledTimes(1);
    expect(invokedRecords(invoke)).toEqual([first.id]);
  });

  it("reports the first failure in scan order and never admits past it or schedules a resume", async () => {
    const records = Array.from({ length: 9 }, (_, i) => record(`gmail:message:${i}`, 100 - i));
    const invoke = invokeRouter(records);
    const failure = new Error("lookup failed");
    const lookup = vi.fn(async ({ source_record_id }: { source_record_id: string }) => {
      if (source_record_id === records[0].id) {
        await setImmediate();
      }
      if (source_record_id === records[2].id) {
        await setImmediate();
        throw failure;
      }
      if (source_record_id === records[4].id) {
        throw new Error("later failure finishes first");
      }
      return null;
    });
    const ctx = context({ invoke, derivedRecords: { lookup, commit: vi.fn() } });
    await expect(executeMoonSleepClaimsRelevanceBackfill(ctx)).rejects.toBe(failure);
    expect(lookup).toHaveBeenCalledTimes(8);
    expect(invokedRecords(invoke)).toEqual([records[0].id, records[1].id]);
  });

  it("covers classifier runs another run admitted and yields to an admitted next step", async () => {
    const classified = new Set<string>();
    const answer = invokeRouter([
      record("gmail:message:pending", 3_000),
      record("gmail:message:landed", 2_000),
      record("gmail:message:fresh", 1_000),
    ]);
    const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "jobs.invoke" && params.job_id === "claims-backfill") {
        // An earlier attempt of this step queued step 1 before it was interrupted.
        throw finalAdmissionRefusal();
      }
      if (method === "jobs.invoke" && invokedEventRecordId(params) === "gmail:message:landed") {
        // Another pass queued this logical email's classifier run; it committed after the lookup.
        classified.add("gmail:message:landed");
        throw finalAdmissionRefusal();
      }
      if (method === "jobs.invoke" && invokedEventRecordId(params) === "gmail:message:pending") {
        throw finalAdmissionRefusal();
      }
      return await answer(method, params);
    });
    const lookup = vi
      .fn()
      .mockImplementation(async (identity: { source_record_id: string }) =>
        classified.has(identity.source_record_id)
          ? { record_id: "relevance-landed", assertion: {} }
          : null,
      );
    const ctx = context({
      invoke,
      derivedRecords: { lookup, commit: vi.fn() },
      input: { run_token: "claims-refusals", page_size: 3 },
    });

    await expect(executeMoonSleepClaimsRelevanceBackfill(ctx)).resolves.toMatchObject({
      records_examined: 3,
      already_classified: 1,
      already_admitted: 1,
      enqueued: 1,
      corpus_pass_complete: false,
      continuation_run_id: null,
      continuation_scheduled_for: null,
      continuation_already_admitted: true,
    });
    expect(ctx.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("step 1 is already admitted"),
    );
  });

  it("collapses raw and observation copies into one logical classifier run", async () => {
    const invoke = invokeRouter([
      {
        ...record("gmail:message:message-1", 2_000),
        content: "one claim update",
        metadata: {
          from: "Claims <updates@ups.com>",
          label_ids: ["INBOX"],
          rfc_message_id: "<same@example.test>",
        },
      },
      {
        ...record("gmail:message-observation:message-1:observation-1", 1_900),
        content: "one claim update",
        metadata: {
          from: "Claims <updates@ups.com>",
          label_ids: ["INBOX"],
          rfc_message_id: "<same@example.test>",
        },
      },
    ]);
    const ctx = context({ invoke, input: { run_token: "all-source-evidence" } });
    const result = await executeMoonSleepClaimsRelevanceBackfill(ctx);
    expect(ctx.derivedRecords.lookup).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      records_examined: 2,
      enqueued: 1,
      logical_duplicates_skipped: 1,
      partner_sender_domain_matched: 1,
      already_classified: 0,
      already_admitted: 0,
      next_scan_cursor: {
        timestamp: 1_900,
        receivedAt: 1_905,
        id: "gmail:message-observation:message-1:observation-1",
      },
    });
    const classifierCalls = invoke.mock.calls.filter(
      ([method, params]) => method === "jobs.invoke" && params.job_id === "claims-classifier",
    );
    expect(classifierCalls).toHaveLength(1);
    expect(classifierCalls[0]?.[1]).toMatchObject({
      input: {
        logical_email: {
          identity_basis: "rfc_message_id_and_evidence",
          source_record_ids: ["gmail:message:message-1"],
        },
      },
    });
  });

  it("fails closed on conflicting evidence across pages, and covers an identical copy", async () => {
    const first = occurrence("gmail:message:raw", 2_000, "first bytes");
    // Two one-record pages over a store that keeps each classifier run with the key it was admitted
    // under: the second page's copy meets the first page's admission of the same logical email.
    // `unkeyed` also leaves a run with the second copy's own input and no key (a requeue, another
    // path), newest of all: it names the same email but does not hold the key.
    const secondPage = async (
      second: ReturnType<typeof occurrence>,
      options: { unkeyed?: boolean } = {},
    ) => {
      const runs: Array<{ idempotency_key: string | null; input_json: string }> = [];
      const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "records.list") {
          return { records: [params.before_id === first.id ? second : first] };
        }
        if (method === "jobs.runs.list") {
          if (params.status) {
            return { runs: [] };
          }
          return {
            runs: runs
              .filter(
                (run) =>
                  (params.idempotency_key === undefined ||
                    run.idempotency_key === params.idempotency_key) &&
                  (params.input === undefined || run.input_json === JSON.stringify(params.input)),
              )
              .toReversed(),
          };
        }
        if (method === "jobs.invoke" && params.job_id === "claims-classifier") {
          const key = String(params.idempotency_key);
          const inputJson = JSON.stringify(params.input);
          if (runs.some((run) => run.idempotency_key === key)) {
            if (options.unkeyed) {
              runs.push({ idempotency_key: null, input_json: inputJson });
            }
            throw finalAdmissionRefusal();
          }
          runs.push({ idempotency_key: key, input_json: inputJson });
          return { run: { id: `classifier-run-${runs.length}` } };
        }
        if (method === "jobs.invoke") {
          return { run: { id: "continuation-run" } };
        }
        throw new Error(`unexpected method ${method}`);
      });
      const input = { run_token: "cross-page", page_size: 1 };
      await executeMoonSleepClaimsRelevanceBackfill(context({ invoke, input }));
      return await executeMoonSleepClaimsRelevanceBackfill(
        context({
          invoke,
          input: {
            ...input,
            step: 1,
            scan_before_timestamp: first.timestamp,
            scan_before_received_at: first.received_at,
            scan_before_id: first.id,
          },
        }),
      );
    };
    const changed = occurrence("gmail:message-observation:raw:observation", 1_900, "changed bytes");
    const conflict = {
      message: "one mailbox Gmail message has conflicting source evidence",
      retryable: false,
    };

    await expect(secondPage(changed)).rejects.toMatchObject(conflict);
    await expect(secondPage(changed, { unkeyed: true })).rejects.toMatchObject(conflict);
    await expect(
      secondPage(occurrence("gmail:message-observation:raw:observation", 1_900, "first bytes")),
    ).resolves.toMatchObject({ records_examined: 1, already_admitted: 1, enqueued: 0 });
  });

  it("stops at an operator-selected historical cutoff", async () => {
    const invoke = invokeRouter([
      record("gmail:message:new", 2_000),
      record("gmail:message:old", 900),
      record("gmail:message:older", 800),
    ]);
    const ctx = context({ invoke, input: { run_token: "cutoff", minimum_timestamp_ms: 1_000 } });
    const result = await executeMoonSleepClaimsRelevanceBackfill(ctx);
    expect(ctx.derivedRecords.lookup).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      records_examined: 2,
      enqueued: 1,
      older_than_cutoff_skipped: 1,
      next_scan_cursor: { timestamp: 900, receivedAt: 905, id: "gmail:message:old" },
      corpus_pass_complete: true,
      continuation_run_id: null,
    });
  });

  it("uses a versioned per-record idempotency key and a stable keyset continuation", async () => {
    const invoke = invokeRouter([
      record("gmail:message:first", 3_000),
      record("gmail:message:second", 2_000),
    ]);
    await executeMoonSleepClaimsRelevanceBackfill(
      context({
        invoke,
        input: { run_token: "stable", max_outstanding: 1 },
      }),
    );
    const classifierCall = invoke.mock.calls.find(
      ([method, params]) => method === "jobs.invoke" && params.job_id === "claims-classifier",
    );
    expect(classifierCall?.[1]).toMatchObject({
      idempotency_key: expect.stringMatching(/^moonsleep:claims-relevance:/),
    });
    const continuationCall = invoke.mock.calls.find(
      ([method, params]) => method === "jobs.invoke" && params.job_id === "claims-backfill",
    );
    expect(continuationCall?.[1]).toMatchObject({
      input: {
        scan_before_timestamp: 3_000,
        scan_before_received_at: 3_005,
        scan_before_id: "gmail:message:first",
      },
    });
  });

  it("does not enqueue a versioned assertion that already exists", async () => {
    const invoke = invokeRouter([record("gmail:message:existing", 1_000)]);
    const result = await executeMoonSleepClaimsRelevanceBackfill(
      context({
        invoke,
        derivedRecords: {
          lookup: vi.fn().mockResolvedValue({ record_id: "derived-existing" }),
          commit: vi.fn(),
        },
      }),
    );
    expect(result).toMatchObject({ already_classified: 1, enqueued: 0 });
  });

  it("does not create model jobs for Gmail outside the selected Claims scope", async () => {
    const outside = {
      ...record("gmail:message:ordinary", 2_000),
      metadata: { from: "person@example.com", label_ids: ["INBOX"] },
    };
    const includedThread = {
      ...record("gmail:message:customer-evidence", 1_900),
      metadata: {
        from: "customer@example.com",
        thread_id: "thread-explicitly-enrolled",
        label_ids: ["INBOX"],
      },
    };
    const invoke = invokeRouter([outside, includedThread]);
    const result = await executeMoonSleepClaimsRelevanceBackfill(
      context({
        invoke,
        input: {
          run_token: "scoped",
          included_thread_ids: ["thread-explicitly-enrolled"],
        },
      }),
    );
    expect(result).toMatchObject({
      records_examined: 2,
      outside_claims_scope_skipped: 1,
      explicit_thread_matched: 1,
      partner_sender_domain_matched: 0,
      enqueued: 1,
      latest_admitted_source_record_id: "gmail:message:customer-evidence",
    });
    const classifierCall = invoke.mock.calls.find(
      ([method, params]) => method === "jobs.invoke" && params.job_id === "claims-classifier",
    );
    expect(classifierCall?.[1]).toMatchObject({
      input: {
        claims_admission: {
          admission_basis: "explicit_thread",
          admission_reference: "thread-explicitly-enrolled",
          source_record_id: "gmail:message:customer-evidence",
        },
      },
    });
  });
});

it("requires a stable operator token before listing or admitting any mail", async () => {
  const invoke = vi.fn();
  await expect(executeMoonSleepClaimsRelevanceBackfill(context({ invoke, input: {} })))
    .rejects.toMatchObject({ message: expect.stringContaining("run_token"), retryable: false });
  expect(invoke).not.toHaveBeenCalled();
});
