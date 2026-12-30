import { describe, expect, it, vi } from "vitest";
import shopifySourceObservationJob from "./shopify-source-observation.js";

function record(id: string, containerId = "order", sourceRecordType = "shopify.order") {
  return {
    operation: "record.ingest",
    routing: {
      platform: "shopify",
      connection_id: "shopify-production",
      provider_account_ref: "moonsleepco.myshopify.com",
      sender_id: "store",
      receiver_id: "moonsleep",
      container_kind: "group",
      container_id: containerId,
    },
    payload: {
      external_record_id: id,
      timestamp: 1,
      content: id,
      content_type: "text",
      source_record_type: sourceRecordType,
      provider_version_ref: null,
    },
  };
}

function fixture(
  params: {
    failAt?: number;
    replayAt?: number;
    skippedAt?: number;
    invalidBatchCounts?: boolean;
    family?: "orders.delta" | "discounts.delta";
    recordCount?: number;
  } = {},
) {
  const family: string = params.family ?? "orders.delta";
  const capture = vi.fn(async (): Promise<{ payload: Record<string, unknown> }> => ({
    payload: {
      version: 1,
      family,
      capture_id: "0123456789abcdef0123456789abcdef",
      records: Array.from({ length: params.recordCount ?? 2 }, (_value, index) =>
        family === "discounts.delta"
          ? record(`discount:${index + 1}`, "discount", "shopify.discount")
          : record(`record-${index + 1}`),
      ),
      complete: true,
    },
  }));
  const ingestMany = vi.fn(async ({ records }: { records: unknown[] }) => {
    if (params.failAt) throw new Error("synthetic ingest failure");
    if (params.invalidBatchCounts) {
      return { payload: { records: records.length, inserted: 0, replayed: 0 } };
    }
    const replayed = params.replayAt || params.skippedAt ? 1 : 0;
    return {
      payload: {
        records: records.length,
        inserted: records.length - replayed,
        replayed,
        record_ids: records.map(
          (_record, index) => `record_${String(index + 1).padStart(64, "0")}`,
        ),
      },
    };
  });
  const ingest = vi.fn(async (): Promise<unknown> => ({
    payload: { status: "completed", inserted: true, replayed: false },
  }));
  type CommitPage = {
    version: number;
    family: string;
    capture_id: string;
    cursor_iso: string;
    page_cursor?: string;
    complete: boolean;
  };
  const commit = vi.fn(async (): Promise<{ payload: CommitPage }> => ({
    payload: {
      version: 1,
      family,
      capture_id: "0123456789abcdef0123456789abcdef",
      cursor_iso: "2026-07-22T12:00:00Z",
      complete: true,
    },
  }));
  const abort = vi.fn(async () => ({ payload: { aborted: true } }));
  const ctx = {
    job: { config: { family } },
    input: { connection_id: "shopify-production" } as Record<string, unknown>,
    nex: {
      shopify: { source: { capture, commit, abort } },
      record: { ingest, ingest_many: ingestMany },
    },
    log: { info: vi.fn(), warn: vi.fn() },
  };
  return { ctx, capture, ingest, ingestMany, commit, abort };
}

describe("Shopify source observation job", () => {
  it("ingests the full page before advancing the family cursor", async () => {
    const test = fixture({ skippedAt: 2 });
    await expect(shopifySourceObservationJob(test.ctx)).resolves.toMatchObject({
      ok: true,
      family: "orders.delta",
      records: 2,
      inserted: 1,
      replayed: 1,
      complete: true,
      provider_write_authority: false,
    });
    expect(test.capture).toHaveBeenCalledWith({
      connection_id: "shopify-production",
      family: "orders.delta",
    });
    expect(test.ingestMany).toHaveBeenCalledTimes(1);
    expect(test.ingestMany).toHaveBeenCalledWith({
      records: [
        {
          routing: {
            platform: "shopify",
            connection_id: "shopify-production",
            sender_id: "store",
            receiver_id: "moonsleep",
            container_kind: "group",
            container_id: "order",
            metadata: { provider_account_ref: "moonsleepco.myshopify.com" },
          },
          payload: {
            external_record_id: "record-1",
            timestamp: 1,
            content: "record-1",
            content_type: "text",
            metadata: {
              source_record_type: "shopify.order",
              provider_version_ref: null,
            },
          },
        },
        expect.any(Object),
      ],
    });
    expect(test.commit).toHaveBeenCalledTimes(1);
    expect(test.abort).not.toHaveBeenCalled();
    expect(test.ingestMany.mock.invocationCallOrder[0]).toBeLessThan(
      test.commit.mock.invocationCallOrder[0]!,
    );
  });

  it("drains continued order pages in the same scheduled run", async () => {
    const test = fixture({ recordCount: 0 });
    test.capture
      .mockResolvedValueOnce({
        payload: {
          version: 1,
          family: "orders.delta",
          capture_id: "11111111111111111111111111111111",
          records: [record("order:1")],
          complete: false,
        },
      })
      .mockResolvedValueOnce({
        payload: {
          version: 1,
          family: "orders.delta",
          capture_id: "22222222222222222222222222222222",
          records: [record("order:2")],
          complete: true,
        },
      });
    test.commit
      .mockResolvedValueOnce({
        payload: {
          version: 1,
          family: "orders.delta",
          capture_id: "11111111111111111111111111111111",
          cursor_iso: "2026-07-22T11:40:00Z",
          page_cursor: "next-page",
          complete: false,
        },
      })
      .mockResolvedValueOnce({
        payload: {
          version: 1,
          family: "orders.delta",
          capture_id: "22222222222222222222222222222222",
          cursor_iso: "2026-07-22T12:00:00Z",
          complete: true,
        },
      });

    await expect(shopifySourceObservationJob(test.ctx)).resolves.toMatchObject({
      ok: true,
      family: "orders.delta",
      pages: 2,
      records: 2,
      inserted: 2,
      replayed: 0,
      complete: true,
      cursor_iso: "2026-07-22T12:00:00Z",
      page_cursor_present: false,
    });
    expect(test.capture).toHaveBeenCalledTimes(2);
    expect(test.ingestMany).toHaveBeenCalledTimes(2);
    expect(test.commit).toHaveBeenCalledTimes(2);
    expect(test.abort).not.toHaveBeenCalled();
  });

  describe.each([1, 2])("damaged capture on page %i", (page) => {
    it.each([
      { damage: "missing records", fields: {} },
      { damage: "object records", fields: { records: {} } },
      { damage: "null records", fields: { records: null } },
      { damage: "primitive records", fields: { records: "invalid" } },
      { damage: "null entry", fields: { records: [record("order:2"), null] } },
      { damage: "array entry", fields: { records: [record("order:2"), []] } },
      {
        damage: "primitive entry after a single-ingest record",
        fields: { records: [record("discount:2", "discount", "shopify.discount"), false] },
      },
      {
        damage: "non-plain record",
        fields: { records: [Object.create(record("order:2"))] },
      },
    ])("aborts before ingest for $damage", async ({ fields }) => {
      const test = fixture();
      const receipt = { version: 1, family: "orders.delta" };
      const first = { ...receipt, capture_id: "1".repeat(32), complete: false };
      if (page === 2) {
        test.capture.mockResolvedValueOnce({
          payload: { ...first, records: [record("order:1")] },
        });
        test.commit.mockResolvedValueOnce({
          payload: { ...first, cursor_iso: "2026-07-22T11:40:00Z", page_cursor: "next-page" },
        });
      }
      const captureId = "2".repeat(32);
      test.capture.mockResolvedValueOnce({
        payload: { ...receipt, capture_id: captureId, complete: true, ...fields },
      });

      await expect(shopifySourceObservationJob(test.ctx)).rejects.toThrow("invalid record");
      expect(test.capture).toHaveBeenCalledTimes(page);
      expect(test.ingest).not.toHaveBeenCalled();
      expect(test.ingestMany).toHaveBeenCalledTimes(page - 1);
      expect(test.commit).toHaveBeenCalledTimes(page - 1);
      if (page === 2) {
        expect(test.commit).toHaveBeenCalledWith(
          expect.objectContaining({ capture_id: first.capture_id }),
        );
      }
      expect(test.abort).toHaveBeenCalledTimes(1);
      expect(test.abort).toHaveBeenCalledWith({
        connection_id: "shopify-production",
        family: "orders.delta",
        capture_id: captureId,
      });
    });
  });

  it.each([
    { receipt: { status: "completed" }, inserted: 1 },
    { receipt: { result: { status: "skipped" } }, inserted: 0 },
    { receipt: { payload: { result: { status: "completed" } } }, inserted: 1 },
    { receipt: { payload: { status: "skipped", result: { status: "skipped" } } }, inserted: 0 },
    { receipt: { inserted: true }, inserted: 1 },
    { receipt: { inserted: false }, inserted: 0 },
    { receipt: { payload: { replayed: true } }, inserted: 0 },
    { receipt: { inserted: 1, replayed: 0 }, inserted: 1 },
    { receipt: { inserted: 0, replayed: 1 }, inserted: 0 },
  ])("counts an acknowledged discount with receipt $receipt", async ({ receipt, inserted }) => {
    const test = fixture({ family: "discounts.delta", recordCount: 1 });
    test.ingest.mockResolvedValueOnce(receipt);

    await expect(shopifySourceObservationJob(test.ctx)).resolves.toMatchObject({
      status: inserted ? "completed" : "replay",
      records: 1,
      inserted,
      replayed: 1 - inserted,
    });
    expect(test.ingest).toHaveBeenCalledTimes(1);
    expect(test.ingestMany).not.toHaveBeenCalled();
    expect(test.commit).toHaveBeenCalledTimes(1);
    expect(test.abort).not.toHaveBeenCalled();
  });

  it.each([
    { receipt: undefined },
    { receipt: null },
    { receipt: {} },
    { receipt: { payload: {} } },
    { receipt: { ok: true } },
    { receipt: { ok: false, payload: { status: "completed" } } },
    { receipt: { status: "denied", inserted: true } },
    { receipt: { payload: { result: { status: "pending" } } } },
    { receipt: { status: "completed", result: { status: "skipped" } } },
    { receipt: { status: "skipped", inserted: true } },
    { receipt: { status: "completed", replayed: true } },
    { receipt: { status: "skipped", payload: { status: "completed" } } },
    { receipt: { inserted: true, replayed: true } },
    { receipt: { inserted: 0, replayed: 0 } },
    { receipt: { replayed: false } },
    { receipt: { inserted: "yes" } },
  ])("stops at the second discount on invalid receipt $receipt", async ({ receipt }) => {
    const test = fixture({ family: "discounts.delta", recordCount: 3 });
    test.ingest
      .mockResolvedValueOnce({ payload: { status: "completed", inserted: true, replayed: false } })
      .mockResolvedValueOnce(receipt);

    await expect(shopifySourceObservationJob(test.ctx)).rejects.toThrow(
      /^Shopify Record ingest returned an invalid receipt$/,
    );
    expect(test.ingest).toHaveBeenCalledTimes(2);
    expect(test.ingestMany).not.toHaveBeenCalled();
    expect(test.commit).not.toHaveBeenCalled();
    expect(test.abort).toHaveBeenCalledTimes(1);
    expect(test.abort).toHaveBeenCalledWith({
      connection_id: "shopify-production",
      family: "discounts.delta",
      capture_id: "0123456789abcdef0123456789abcdef",
    });
  });

  it("keeps the first page committed when a continued page lacks a single ingest receipt", async () => {
    const test = fixture();
    const first = { version: 1, family: "orders.delta", capture_id: "1".repeat(32), complete: false };
    const second = { ...first, capture_id: "2".repeat(32), complete: true };
    const records = [record("order:2"), record("order:3"), record("order:4")];
    records[1]!.routing.sender_id = "another-store"; // Different routes require individual ingests.
    test.capture
      .mockResolvedValueOnce({ payload: { ...first, records: [record("order:1")] } })
      .mockResolvedValueOnce({ payload: { ...second, records } });
    test.commit.mockResolvedValueOnce({
      payload: { ...first, cursor_iso: "2026-07-22T11:40:00Z", page_cursor: "next-page" },
    });
    test.ingest.mockResolvedValueOnce({ status: "skipped" }).mockResolvedValueOnce(null);

    await expect(shopifySourceObservationJob(test.ctx)).rejects.toThrow("invalid receipt");
    expect(test.ingestMany).toHaveBeenCalledTimes(1);
    expect(test.ingest).toHaveBeenCalledTimes(2);
    expect(test.commit).toHaveBeenCalledTimes(1);
    expect(test.commit).toHaveBeenCalledWith(
      expect.objectContaining({ capture_id: first.capture_id }),
    );
    expect(test.abort).toHaveBeenCalledTimes(1);
    expect(test.abort).toHaveBeenCalledWith(
      expect.objectContaining({ capture_id: second.capture_id }),
    );
  });

  it("commits an empty records array without ingesting anything", async () => {
    const test = fixture({ recordCount: 0 });
    await expect(shopifySourceObservationJob(test.ctx)).resolves.toMatchObject({
      pages: 1,
      records: 0,
      inserted: 0,
      replayed: 0,
      complete: true,
    });
    expect(test.ingest).not.toHaveBeenCalled();
    expect(test.ingestMany).not.toHaveBeenCalled();
    expect(test.commit).toHaveBeenCalledTimes(1);
    expect(test.abort).not.toHaveBeenCalled();
  });

  it("aborts only the current continued page after an ingest failure", async () => {
    const test = fixture({ recordCount: 0 });
    test.capture
      .mockResolvedValueOnce({
        payload: {
          version: 1,
          family: "orders.delta",
          capture_id: "11111111111111111111111111111111",
          records: [record("order:1")],
          complete: false,
        },
      })
      .mockResolvedValueOnce({
        payload: {
          version: 1,
          family: "orders.delta",
          capture_id: "22222222222222222222222222222222",
          records: [record("order:2")],
          complete: true,
        },
      });
    test.commit.mockResolvedValueOnce({
      payload: {
        version: 1,
        family: "orders.delta",
        capture_id: "11111111111111111111111111111111",
        cursor_iso: "2026-07-22T11:40:00Z",
        page_cursor: "next-page",
        complete: false,
      },
    });
    test.ingestMany
      .mockResolvedValueOnce({
        payload: {
          records: 1,
          inserted: 1,
          replayed: 0,
          record_ids: [`record_${"0".repeat(63)}1`],
        },
      })
      .mockRejectedValueOnce(new Error("synthetic second-page ingest failure"));

    await expect(shopifySourceObservationJob(test.ctx)).rejects.toThrow(
      "synthetic second-page ingest failure",
    );
    expect(test.commit).toHaveBeenCalledTimes(1);
    expect(test.abort).toHaveBeenCalledTimes(1);
    expect(test.abort).toHaveBeenCalledWith({
      connection_id: "shopify-production",
      family: "orders.delta",
      capture_id: "22222222222222222222222222222222",
    });
  });

  it("passes an immutable observation into capture and returns a terminal digest", async () => {
    const test = fixture({ recordCount: 2 });
    const observation = {
      projection_work_id: `channelprojection_${"1".repeat(32)}`,
      observation_receipt_id: `channelobs_${"2".repeat(32)}`,
      projection_target: "nex",
      source_system: "shopify",
      source_account_ref: "moonsleep",
      source_stream: "orders/updated",
      external_receipt_id: "receipt-1",
      semantic_revision_id: "orders/updated:1:revision-1",
      raw_body_sha256: "3".repeat(64),
      verification_issuer: "shopify-hmac-sha256",
      verification_receipt_sha256: "4".repeat(64),
      observation_sha256: "5".repeat(64),
      immutable_facts_sha256: "6".repeat(64),
      immutable_facts: { id: 1 },
    };
    test.ctx.input.observation = observation;
    test.capture.mockResolvedValueOnce({
      payload: {
        version: 1,
        family: "orders.delta",
        capture_id: "0123456789abcdef0123456789abcdef",
        records: [record("order:1", "order"), record("line_item:1:1", "line_item")],
        complete: true,
      },
    });

    const result = await shopifySourceObservationJob(test.ctx);

    expect(test.capture).toHaveBeenCalledWith({
      connection_id: "shopify-production",
      family: "orders.delta",
      observation,
    });
    expect(result).toMatchObject({
      ok: true,
      status: "completed",
      records: 2,
      record_ids: [`record_${"0".repeat(63)}1`, `record_${"0".repeat(63)}2`],
      inserted: 2,
      replayed: 0,
      family_counts: { line_item: 1, order: 1 },
      projection_work_id: observation.projection_work_id,
      observation_receipt_id: observation.observation_receipt_id,
    });
    expect(result.result_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reports an exact all-Record replay as replay with a stable terminal digest", async () => {
    const test = fixture({ recordCount: 2 });
    test.ingestMany.mockResolvedValue({
      payload: {
        records: 2,
        inserted: 0,
        replayed: 2,
        record_ids: [`record_${"0".repeat(63)}1`, `record_${"0".repeat(63)}2`],
      },
    });

    const first = await shopifySourceObservationJob(test.ctx);
    const second = await shopifySourceObservationJob(test.ctx);

    expect(first).toMatchObject({ status: "replay", inserted: 0, replayed: 2 });
    expect(second.result_sha256).toBe(first.result_sha256);
  });

  it("does not add fixed sleeps between captured records", async () => {
    const test = fixture({ recordCount: 324 });
    await expect(shopifySourceObservationJob(test.ctx)).resolves.toMatchObject({
      records: 324,
      inserted: 324,
      replayed: 0,
    });
    expect(test.ingestMany).toHaveBeenCalledTimes(1);
    expect(test.commit).toHaveBeenCalledTimes(1);
  });

  it("aborts without advancing the cursor for invalid batch counts", async () => {
    const test = fixture({ invalidBatchCounts: true });
    await expect(shopifySourceObservationJob(test.ctx)).rejects.toThrow(
      "Shopify Record batch ingest returned invalid counts",
    );
    expect(test.commit).not.toHaveBeenCalled();
    expect(test.abort).toHaveBeenCalledWith({
      connection_id: "shopify-production",
      family: "orders.delta",
      capture_id: "0123456789abcdef0123456789abcdef",
    });
  });

  it("releases the exact capture and leaves the cursor uncommitted after ingest failure", async () => {
    const test = fixture({ failAt: 2 });
    await expect(shopifySourceObservationJob(test.ctx)).rejects.toThrow("synthetic ingest failure");
    expect(test.commit).not.toHaveBeenCalled();
    expect(test.abort).toHaveBeenCalledWith({
      connection_id: "shopify-production",
      family: "orders.delta",
      capture_id: "0123456789abcdef0123456789abcdef",
    });
  });

  it("rejects a family not owned by the installed source catalog before any provider call", async () => {
    const test = fixture();
    test.ctx.input = { connection_id: "shopify-production", family: "themes.delta" };
    await expect(shopifySourceObservationJob(test.ctx)).rejects.toThrow("unsupported family");
    expect(test.capture).not.toHaveBeenCalled();
  });

  it("fails closed when canonical custody disagrees with compatibility metadata", async () => {
    const test = fixture({ recordCount: 1 });
    const captured = record("record-1");
    (captured.payload as Record<string, unknown>).metadata = {
      source_record_type: "shopify.customer",
    };
    test.capture.mockResolvedValueOnce({
      payload: {
        version: 1,
        family: "orders.delta",
        capture_id: "0123456789abcdef0123456789abcdef",
        records: [captured],
        complete: true,
      },
    });

    await expect(shopifySourceObservationJob(test.ctx)).rejects.toThrow(
      "source_record_type custody disagrees",
    );
    expect(test.ingest).not.toHaveBeenCalled();
    expect(test.ingestMany).not.toHaveBeenCalled();
    expect(test.commit).not.toHaveBeenCalled();
    expect(test.abort).toHaveBeenCalledTimes(1);
  });

  it("uses channel-neutral batch ingest for changing inventory records", async () => {
    const test = fixture({ recordCount: 0 });
    test.capture.mockResolvedValueOnce({
      payload: {
        version: 1,
        family: "inventory.reconcile",
        capture_id: "0123456789abcdef0123456789abcdef",
        records: [
          record("inventory-level:1", "inventory_level", "shopify.inventory"),
          record("inventory-level:2", "inventory_level", "shopify.inventory"),
        ],
        complete: true,
      },
    });
    test.ctx.job.config.family = "inventory.reconcile";

    await expect(shopifySourceObservationJob(test.ctx)).resolves.toMatchObject({
      ok: true,
      family: "inventory.reconcile",
      records: 2,
      inserted: 2,
      replayed: 0,
    });
    expect(test.ingest).not.toHaveBeenCalled();
    expect(test.ingestMany).toHaveBeenCalledTimes(1);
    expect(test.ingestMany).toHaveBeenCalledWith({
      records: expect.arrayContaining([
        expect.objectContaining({
          routing: expect.objectContaining({
            platform: "shopify",
            connection_id: "shopify-production",
            container_id: "inventory_level",
          }),
          payload: expect.objectContaining({
            metadata: expect.objectContaining({ source_record_type: "shopify.inventory" }),
          }),
        }),
      ]),
    });
    expect(test.commit).toHaveBeenCalledTimes(1);
  });
});
