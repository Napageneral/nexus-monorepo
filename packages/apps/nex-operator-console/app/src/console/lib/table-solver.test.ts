import { describe, expect, it } from "vitest";
import {
  classifyCellZeroRegex, codeWithBreaks, dampStreamingWidth, fallbackMeasure, glueHeader,
  inferColumnTypes, prepareTable, rowHeightPenalty, solveTable, type TableSpec,
} from "./table-solver.ts";

const mono = (s: string) => s.length * 10;
const chat = {
  headers: ["Adapter", "Package Path", "Rows Synced", "P95 Latency", "Status", "Notes"],
  rows: [
    ["slack", "packages/adapters/slack/cmd/slack-adapter", "148,920", "142ms", "Healthy",
      "Live socket active. Backfill watermark aligned through the latest parity check."],
    ["google-ads", "packages/adapters/google-ads/internal/gaql", "0", "—", "Error",
      "OAuth refresh token revoked by workspace admin. Reconnect in Connectors."],
    ["meta-ads", "packages/adapters/meta-ads/internal/insights", "41,280", "1,840ms", "Warning",
      "Attribution window mismatch on 3 ad sets awaiting reconciliation."],
  ],
  badgeExtras: [12, 0, 0, 0, 26, 0],
};
const fixtures: TableSpec[] = [chat, {
  headers: ["Time", "Method", "Action", "Resource", "Caller", "Status", "Latency"],
  rows: [["07:49:18 AM", "memory.review.episode_outputs", "read", "episode:ep_20261229_slack_ops", "ent_operator_01", "completed", "38ms"],
    ["07:49:14 AM", "records.ingest.batch", "write", "adapter:slack/conn_ws_019/C08OPS92K", "svc_adapter_slack", "failed", "184ms"]],
}, {
  headers: ["Fact", "Status", "Conf.", "Episode", "Record", "As Of"],
  rows: [["Warehouse cutover moved from Jan 15 to Feb 1 due to printer calibration delay.",
    "consolidated", "96%", "ep_1228…9f4c", "rec_slk…4819", "12/28/2026"]],
}];

describe("semantic cells", () => {
  it.each([
    ["18.4 ms", "Num"], ["+1,152 / -87", "Num"], ["2 / 2", "Num"], ["Feb 2, 2026", "Num"],
    ["12/28/2026", "Num"], ["12/28/2026, 4:15:00 PM", "Num"], ["07:49:18 AM", "Num"],
    ["-$640", "Num"], ["($640)", "Num"], ["(1,234.56)", "Num"], ["$1.2B", "Num"],
    ["5 min", "Num"], ["3 days", "Num"], ["2h 15m", "Num"], ["1.5 TB", "Num"], ["96%", "Num"],
    ["#MS-48219", "Id"], ["MS-INS-01", "Id"], ["114-3928471-8821045", "Id"], ["PR #412", "Id"],
    ["Waiting for stock", "Status"], ["12 / 24 / 48 ms", "NumList"], ["Ada Li", "Label"],
    ["yes", "Label"], ["john", "Label"],
    ["rpc.jobs.queue", "Code"], ["adapter:slack/ops", "Code"], ["—", "Empty"],
    ["This is a full sentence in a note.", "Prose"],
  ])("%s → %s", (text, expected) => expect(classifyCellZeroRegex(text)).toBe(expected));

  it("ignores empty votes, resolves ties by priority, then uses thresholds before mode", () => {
    const vote = (...cells: string[]) => inferColumnTypes(cells.map(c => [c]))[0];
    expect(vote("—", "", "A", "5")).toBe("Num");
    expect(vote("1", "2", "A", "OK", "This row has a long descriptive note.", "Another row has a long descriptive note.")).toBe("Prose");
    expect(vote("1", "A", "OK", "a.b", "x.y")).toBe("Code");
    expect(vote("1", "A", "OK", "1 / 2 / 3", "4 / 5 / 6")).toBe("NumList");
    expect(inferColumnTypes([], 2)).toEqual(["Empty", "Empty"]);
  });

  it("keeps untrusted text separate from break elements and binds header punctuation", () => {
    expect(codeWithBreaks("a/b:c.d_e-<i>", null)).toEqual(["a/", null, "b:", null, "c.", null, "d_", null, "e-", null, "<i>"]);
    expect(glueHeader("Open / units & tax + fees")).toBe("Open\u00a0/ units &\u00a0tax +\u00a0fees");
  });
});

describe("bounded layout search", () => {
  it.each(fixtures)("preserves atomic widths across the full resize sweep for $headers", spec => {
    const prepared = prepareTable(spec, fallbackMeasure);
    expect(prepared.cliffs.every(c => c.length <= 18)).toBe(true);
    let prev = 0;
    for (let w = 320; w <= 1500; w += 7) {
      const result = prepared.solve(w);
      expect(result.outerWidth).toBeGreaterThanOrEqual(prev);
      expect(result.outerWidth > 696 && result.outerWidth <= 736).toBe(false);
      expect(result.cost.brokenAtomic).toBe(0);
      expect(result.cost.maxHeadLines).toBeLessThanOrEqual(2);
      expect(result.jumps).toBeLessThanOrEqual(80);
      expect(result.widths.reduce((n, x) => n + x, result.pad.total)).toBeCloseTo(result.outerWidth);
      expect(result.leftBleed).toBe(result.rightBleed);
      expect(result.needsScroll).toBe(result.outerWidth > w);
      prev = result.outerWidth;
    }
    expect(prepared.solve(540)).toEqual(prepareTable(spec, fallbackMeasure).solve(540));
  });

  it("uses all six tiers and never shrinks a scrolling atomic ID to fit a narrow pane", () => {
    const solve = (length: number, pane: number) => solveTable({ headers: ["ID"], rows: [["#" + "x".repeat(length - 1)]] }, pane, mono);
    expect(solve(60, 1440)).toMatchObject({ tier: 1, outerWidth: 624 });
    expect(solve(64, 1440)).toMatchObject({ tier: 2, outerWidth: 696 });
    expect(solve(75, 1440)).toMatchObject({ tier: 3, leftBleed: 39, rightBleed: 39 });
    expect(solve(113, 1440).tier).toBe(4);
    expect(solve(64, 660)).toMatchObject({ tier: 5, compact: true });
    expect(solve(64, 540)).toMatchObject({ tier: 6, stickyCol0: true, fadePx: 24, widths: [640] });
    expect(solve(70, 730)).toMatchObject({ tier: 6, outerWidth: 740 });
    expect(solve(150, 1600)).toMatchObject({ needsScroll: true, viewportWidth: 1440 });
  });

  it("keeps verbose headers at two lines even in the scroll fallback", () => {
    const result = solveTable({ headers: ["Total profit after creator costs"], rows: [["$100"]] }, 120, mono);
    expect(result.cost.maxHeadLines).toBe(2);
    expect(result.cost.head).toBeCloseTo(0.15);
  });

  it("equalizes only adjacent eligible tracks within the 18 percent spread", () => {
    const solve = (a: string) => solveTable({ headers: ["Fee", "Net", "Path"], rows: [[a, "123456", "foo/bar"]] }, 800, mono);
    expect(solve("12345").widths).toEqual([60, 60, 70]);
    expect(solve("1234").widths).toEqual([40, 60, 70]);
  });

  it("allocates extra padding only at opposing seams", () => {
    const spec = { headers: ["A", "B", "C"], rows: [["1", "2", "Ada"]] };
    expect(solveTable(spec, 800, mono).pad).toMatchObject({ left: [12, 12, 16], right: [12, 16, 12] });
    expect(solveTable(spec, 110, mono).pad).toMatchObject({ left: [8, 8, 11], right: [8, 11, 8] });
  });

  it("bounds the sample and resists a freak prose row without dropping off-sample atomic minima", () => {
    const rows = Array.from({ length: 250 }, () => ["Warehouse cutover moved to the next business day.", "1"]);
    const baseline = prepareTable({ headers: ["Note", "ID"], rows }, mono);
    rows[0][0] = rows[0][0].repeat(30);
    rows[111][1] = "#MS-48219";
    const prepared = prepareTable({ headers: ["Note", "ID"], rows }, mono);
    expect(prepared.stats.uniform).toHaveLength(32);
    expect(prepared.stats.sampleIdx.length).toBeLessThanOrEqual(64);
    expect(prepared.stats.sampleIdx).toContain(111);
    expect(prepared.stats.columns[0].p85).toBe(baseline.stats.columns[0].p85);
    expect(prepared.stats.columns[0].p50).toBe(baseline.stats.columns[0].p50);
    expect(prepared.cliffs[0].at(-1)!).toBeLessThanOrEqual(Math.ceil(prepared.stats.columns[0].p85 * 1.18));
    expect(prepared.solve(320).widths[1]).toBeGreaterThanOrEqual(90);
  });

  it("charges extra for towers and holds streaming growth until four pixels accumulate", () => {
    expect(rowHeightPenalty(3, 1)).toBe(2);
    expect(rowHeightPenalty(5, 1) - rowHeightPenalty(5, 4)).toBeCloseTo(1.35);
    expect([600, 599, 603, 604, 606].reduce((w, next) => dampStreamingWidth(w, next), 0)).toBe(604);
    expect(dampStreamingWidth(604, 590, false)).toBe(590);
  });
});
