import { describe, expect, it } from "vitest";
import { classifyMoonSleepOrderChange, MOONSLEEP_WATCH_WAKE_KINDS, moonSleepOrderWatchDigest, moonSleepOrderWatchSlice } from "./moonsleep-customer-inputs-contract.js";

function inspectAnswer(overrides: Record<string, unknown> = {}) {
  return {
    focus: "order",
    status: "ok",
    evidence_cutoff: "2026-09-15T10:00:00.000Z",
    order: { order_id: "order-1", status: "open" },
    units: [
      {
        owed_item_id: "owed-1",
        hold_status: "released",
        expected: {
          likely: "2026-09-20",
          earliest: "2026-09-18",
          latest: "2026-09-24",
        },
      },
      {
        owed_item_id: "owed-2",
        hold_status: "held",
        expected: {},
      },
    ],
    shipments: [
      {
        customer_shipment_id: "cs-1",
        status: "ready",
        package: {
          status: "packed",
          labelled: true,
          active_label_count: 1,
          carrier_scanned: false,
          latest_tracking_at: null,
          labels: [
            {
              tracking_number: "1Z999",
              carrier: "UPS",
              carrier_phase: "label_created",
              carrier_picked_up: false,
              latest_carrier_event_at: null,
              estimated_delivery_date: null,
              label_exception: null,
            },
          ],
        },
      },
    ],
    references: ["record_x"],
    ...overrides,
  };
}

describe("MoonSleep customer inputs contract", () => {
  it("keeps only the fulfillment facts the watch diffs, deterministically", () => {
    const slice = moonSleepOrderWatchSlice("#23202", inspectAnswer());
    expect(slice).toMatchObject({
      order_reference: "#23202",
      order_status: "open",
      shipments: [
        { customer_shipment_id: "cs-1", labelled: true, active_label_count: 1 },
      ],
      holds: [{ owed_item_id: "owed-2", hold_status: "held" }],
      timing: [{ owed_item_id: "owed-1", likely: "2026-09-20" }],
    });
    // Volatile fields (evidence cutoff, references) never reach the digest.
    expect(moonSleepOrderWatchDigest(slice)).toBe(
      moonSleepOrderWatchDigest(
        moonSleepOrderWatchSlice(
          "#23202",
          inspectAnswer({ evidence_cutoff: "later", references: [] }),
        ),
      ),
    );
  });

  it("sees a relabel by tracking identity, and a label that is gone, not only counts", () => {
    const before = moonSleepOrderWatchSlice("#1", inspectAnswer());
    const relabelled = inspectAnswer();
    relabelled.shipments[0].package.labels[0].tracking_number = "1Z000";
    expect(
      classifyMoonSleepOrderChange(
        before,
        moonSleepOrderWatchSlice("#1", relabelled),
      ),
    ).toEqual(["relabelled"]);
    const gone = inspectAnswer();
    gone.shipments[0].package.labels = [];
    gone.shipments[0].package.active_label_count = 0;
    gone.shipments[0].package.labelled = false;
    expect(
      classifyMoonSleepOrderChange(
        before,
        moonSleepOrderWatchSlice("#1", gone),
      ),
    ).toEqual(["label_gone"]);
    expect(MOONSLEEP_WATCH_WAKE_KINDS.has("relabelled")).toBe(true);
  });

  it("sees a cancel, a refund and a color swap made by anyone, and never reads an older snapshot as changed (2026-09-23)", () => {
    const answer = (overrides: Record<string, unknown> = {}) => ({
      focus: "order",
      status: "ok",
      order: { order_id: "o1", status: "open" },
      shopify: { cancelled: false, refunded: "0.00" },
      units: [{ owed_item_id: "owed-1", colour: "Bronze Satin", debt_status: "owed", hold_status: "released" }],
      shipments: [],
      ...overrides,
    });
    const before = moonSleepOrderWatchSlice("#24777", answer());
    const swapped = moonSleepOrderWatchSlice("#24777", answer({ units: [{ owed_item_id: "owed-2", colour: "Silver Lavender Satin", debt_status: "owed", hold_status: "released" }] }));
    expect(classifyMoonSleepOrderChange(before, swapped)).toContain("lines_changed");
    const cancelled = moonSleepOrderWatchSlice("#24777", answer({ shopify: { cancelled: true, refunded: "231.66" } }));
    expect(classifyMoonSleepOrderChange(before, cancelled)).toEqual(expect.arrayContaining(["order_cancelled", "refunded"]));
    for (const kind of ["order_cancelled", "refunded", "lines_changed"] as const) {
      expect(MOONSLEEP_WATCH_WAKE_KINDS.has(kind)).toBe(true);
    }
    // A snapshot stored before these fields existed: the same order reads as unchanged, not as a swap.
    const older = { ...before };
    delete older.lines;
    delete older.cancelled;
    delete older.refunded;
    expect(classifyMoonSleepOrderChange(older, before)).toEqual([]);
  });
});
