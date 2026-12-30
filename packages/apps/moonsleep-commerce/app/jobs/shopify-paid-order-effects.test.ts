import { describe, expect, it, vi } from "vitest";
import { asRecord } from "./nex-runtime-lists.js";
import shopifyPaidOrderEffectsJob from "./shopify-paid-order-effects.js";

const INPUT = {
  contract_id: "moonsleep-commerce.shopify-paid-order-effects-input.v1",
  work_root_id: `shopify:accepted-order-receipt:acceptance_${"a".repeat(32)}`,
  shopify_order_id: "99001",
  accepted_order_receipt_id: `acceptance_${"a".repeat(32)}`,
  accepted_order_revision_id: "99001:2026-08-22T20:00:00Z",
  accepted_order_revision_sha256: "b".repeat(64),
  observation_receipt_id: `channelobs_${"1".repeat(32)}`,
  projection_work_id: `channelprojection_${"2".repeat(32)}`,
  source_run_id: "jobrun_source_1",
  projector_run_ids: ["jobrun_projector_1"],
  record_ids: [`record_${"3".repeat(64)}`],
} as const;

function requestOf(params: unknown) {
  return asRecord(asRecord(params).request);
}

function fixture(editPayload?: (payload: Record<string, unknown>) => void) {
  const callMethod = vi.fn(
    async (_method: string, params: unknown): Promise<unknown> => {
      const effect = asRecord(requestOf(params).effect);
      const payload = {
        receipt: {
          action: "reserve",
          effectId: effect.effectId,
          receiptId: `effectreceipt_${"4".repeat(32)}`,
          readbackSha256: "5".repeat(64),
          resultingEffect: {
            ...effect,
            revision: 1,
            status: "reserved",
          },
        },
        provider_write_authorized: false,
      };
      editPayload?.(payload);
      return { ok: true, payload };
    },
  );
  return {
    callMethod,
    context: {
      input: INPUT,
      run: {
        id: "jobrun_effects_1",
        trigger_source: "shopify.orders_paid",
        created_at: "2026-08-29T17:00:00.000Z",
      },
      runtime: { callMethod },
    },
  };
}

describe("Shopify paid-order Effects Job", () => {
  it("reserves one deterministic provider Effect per paid-order root without write authority", async () => {
    const test = fixture();

    await expect(shopifyPaidOrderEffectsJob(test.context)).resolves.toEqual({
      contract_id: "moonsleep-commerce.shopify-paid-order-effects-result.v1",
      work_root_id: INPUT.work_root_id,
      shopify_order_id: INPUT.shopify_order_id,
      accepted_order_receipt_id: INPUT.accepted_order_receipt_id,
      accepted_order_revision_id: INPUT.accepted_order_revision_id,
      accepted_order_revision_sha256: INPUT.accepted_order_revision_sha256,
      run_id: "jobrun_effects_1",
      source_run_id: INPUT.source_run_id,
      projector_run_ids: INPUT.projector_run_ids,
      record_ids: INPUT.record_ids,
      effects: expect.arrayContaining([
        expect.objectContaining({ provider: "google_ads", status: "reserved" }),
        expect.objectContaining({ provider: "meta", status: "reserved" }),
        expect.objectContaining({ provider: "pinterest", status: "reserved" }),
        expect.objectContaining({ provider: "tiktok", status: "reserved" }),
      ]),
      provider_write_authority: false,
      provider_write_count: 0,
    });

    expect(test.callMethod).toHaveBeenCalledTimes(4);
    expect(test.callMethod.mock.calls.map((call) => call[0])).toEqual([
      "jobs.effects.perform",
      "jobs.effects.perform",
      "jobs.effects.perform",
      "jobs.effects.perform",
    ]);
    expect(test.callMethod.mock.calls.map((call) => requestOf(call[1]).action)).toEqual([
      "reserve",
      "reserve",
      "reserve",
      "reserve",
    ]);
    for (const call of test.callMethod.mock.calls) {
      expect(requestOf(call[1])).toMatchObject({
        action: "reserve",
        requestedAt: "2026-08-29T17:00:00.000Z",
        maxDispatches: 1,
        effect: {
          runId: "jobrun_effects_1",
          providerIdempotencySupport: "required",
        },
      });
    }
  });

  it("emits byte-stable Effect reservation requests when the same Run is replayed", async () => {
    const first = fixture();
    const second = fixture();

    await shopifyPaidOrderEffectsJob(first.context);
    const replay = await shopifyPaidOrderEffectsJob(second.context);

    expect(replay).toMatchObject({ provider_write_authority: false, provider_write_count: 0 });
    expect(second.callMethod).toHaveBeenCalledTimes(4);
    for (const [method, params] of second.callMethod.mock.calls) {
      expect(method).toBe("jobs.effects.perform");
      expect(requestOf(params).action).toBe("reserve");
    }

    expect(second.callMethod.mock.calls).toEqual(first.callMethod.mock.calls);
  });

  it("revision-fences a later accepted Order amendment", async () => {
    const first = fixture();
    const later = fixture();

    await shopifyPaidOrderEffectsJob(first.context);
    await shopifyPaidOrderEffectsJob({
      ...later.context,
      input: {
        ...INPUT,
        accepted_order_receipt_id: `acceptance_${"c".repeat(32)}`,
        accepted_order_revision_id: "99001:2026-08-22T21:00:00Z",
        accepted_order_revision_sha256: "d".repeat(64),
        work_root_id: `shopify:accepted-order-receipt:acceptance_${"c".repeat(32)}`,
      },
    });

    const firstEffect = asRecord(requestOf(first.callMethod.mock.calls[0][1]).effect);
    const laterEffect = asRecord(requestOf(later.callMethod.mock.calls[0][1]).effect);
    expect(laterEffect.requestDigestSha256).not.toBe(firstEffect.requestDigestSha256);
  });

  it("fails closed before reserving Effects when the work-root contract is malformed", async () => {
    const test = fixture();

    await expect(
      shopifyPaidOrderEffectsJob({
        ...test.context,
        input: { ...INPUT, work_root_id: "order-99001" },
      }),
    ).rejects.toThrow("shopify_paid_order_effects_input_invalid");
    expect(test.callMethod).not.toHaveBeenCalled();
  });

  async function expectFirstReservationRejected(
    editPayload: (payload: Record<string, unknown>) => void,
  ) {
    const test = fixture(editPayload);
    await expect(shopifyPaidOrderEffectsJob(test.context)).rejects.toThrow(
      "shopify_paid_order_effect_reservation_invalid",
    );
    expect(test.callMethod).toHaveBeenCalledTimes(1);
    expect(requestOf(test.callMethod.mock.calls[0][1]).action).toBe("reserve");
  }

  describe.each([
    ["runId", "jobrun_other"],
    ["effectKey", `shopify-paid-order:${"f".repeat(32)}:google_ads`],
    ["providerId", "meta"],
    ["requestDigestSha256", "f".repeat(64)],
    ["providerIdempotencyKey", "shopify-paid-order:99002:google_ads"],
    ["providerIdempotencySupport", "unsupported"],
  ])("reserved Effect with the same ID but invalid %s", (field, mismatch) => {
    it.each([
      ["mismatched", mismatch],
      ["missing", undefined],
      ["blank", ""],
      ["wrong type", 42],
    ] as const)("stops at the first reservation when the field is %s", async (_, value) => {
      await expectFirstReservationRejected((payload) => {
        const effect = asRecord(asRecord(payload.receipt).resultingEffect);
        if (value === undefined) delete effect[field];
        else effect[field] = value;
      });
    });
  });

  it.each(["receiptId", "readbackSha256"])("rejects a receipt missing %s", async (field) => {
    await expectFirstReservationRejected((payload) => {
      delete asRecord(payload.receipt)[field];
    });
  });

  it.each([true, undefined])("rejects provider_write_authorized = %s", async (authorized) => {
    await expectFirstReservationRejected((payload) => {
      payload.provider_write_authorized = authorized;
    });
  });
});
