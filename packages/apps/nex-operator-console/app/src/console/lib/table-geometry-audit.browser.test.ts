import { render } from "lit";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../styles.css";
import { renderJobsPage, type JobsPageProps } from "../pages/jobs.ts";
import { renderRecordsPage, type RecordsPageProps } from "../pages/records.ts";
import { renderIdentityPage, type IdentityPageProps } from "../pages/identity.ts";
import { auditTableGeometry } from "./table-geometry-audit.ts";

const timestamp = Date.UTC(2026, 11, 21, 16, 15);
const id = "run_81ca62ef00a5374c8d9ece0dfbd01";
const runs = [{ id, jobId: "records.ingest.batch", trigger: "manual", status: "success",
  startedAt: timestamp, durationMs: 218, output: "Imported 2415 records from the December archive." }];
const records = [{ id, platform: "slack", channel: "ops/dispatch", recordId: id, type: "message",
  preview: "Confirm shipping with the receiving team.", timestamp, payload: { details: "x".repeat(400) } }];

function mount(theme = "dark") {
  const shell = document.createElement("div");
  shell.className = "console-shell";
  shell.dataset.consoleTheme = theme;
  document.body.append(shell);
  return shell;
}

const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
afterEach(() => document.body.replaceChildren());

describe("console table geometry", () => {
  it.each([540, 760, 1280])("audits real Lit views at %ipx", async width => {
    await page.viewport(width, 720);
    const shell = mount();
    render(renderJobsPage({ subTab: "runs", runs } as JobsPageProps), shell);
    await settle();
    const jobs = shell.querySelector("table")!;
    expect(auditTableGeometry(jobs)).toEqual([]);
    expect(jobs.querySelector("wbr")).toBeTruthy();
    expect(jobs.querySelector("[title]")?.getAttribute("title")).toBe(id);
    const wrap = jobs.parentElement!;
    const card = wrap.parentElement!;
    const pinned = jobs.rows[1].cells[0];
    const start = pinned.getBoundingClientRect().left;
    if (width === 540) {
      expect(wrap.scrollWidth).toBeGreaterThan(wrap.clientWidth);
      expect(getComputedStyle(card, "::after").opacity).toBe("1");
      wrap.scrollLeft = wrap.scrollWidth;
      await settle();
      expect(pinned.getBoundingClientRect().left).toBeCloseTo(start);
      expect(getComputedStyle(card, "::after").opacity).toBe("0");
      expect(getComputedStyle(pinned).boxShadow).toContain("6px");
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

    shell.dataset.consoleTheme = "light";
    const onRecordExpand = vi.fn();
    const props = { subTab: "browse", records, recordsOffset: 0, recordsLimit: 20, onRecordExpand } as unknown as RecordsPageProps;
    render(renderRecordsPage(props), shell);
    shell.querySelector("tbody tr")!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    expect(onRecordExpand).toHaveBeenCalledWith(id);
    render(renderRecordsPage({ ...props, expandedRecordId: id }), shell);
    await settle();
    expect(shell.querySelector("td[colspan='6'] pre")?.textContent).toContain("details");
    expect(auditTableGeometry(shell.querySelector("table")!)).toEqual([]);

    const groups = [{ id, name: "Support", member_count: 7, parent_group_id: "group_workspace_admin",
      description: "Review incoming requests and account changes." }];
    render(renderIdentityPage({ subTab: "groups", groups, selectedGroupId: id } as IdentityPageProps), shell);
    await settle();
    expect(shell.querySelector(".console-table-row--selected")).toBeTruthy();
    expect(auditTableGeometry(shell.querySelector("table")!)).toEqual([]);
  });

  it("detects broken text, contrast, alignment, containment, seams and spine regressions", () => {
    const shell = mount();
    shell.innerHTML = `<div style="width:300px;overflow:hidden">
      <table style="width:720px;background:white">
        <thead><tr><th style="color:#aaa">Total<br>per<br>day</th><th>Label</th></tr></thead>
        <tbody><tr><td style="text-align:right">18.4<br> ms</td><td>A<br>B<br>C<br>D<br>E</td></tr></tbody>
      </table></div>`;
    const table = shell.querySelector("table")!;
    const rules = auditTableGeometry(table, { spine: true, previousWidth: 740 }).map(v => v.rule);
    expect(rules).toEqual(expect.arrayContaining(["atomic", "numeric", "header-lines", "contrast", "seam",
      "empty-void", "containment", "deadzone", "resize", "dead-air"]));
    table.parentElement!.style.overflow = "auto";
    expect(auditTableGeometry(table).map(v => v.rule)).toEqual(expect.arrayContaining(["sticky", "fade"]));
  });
});
