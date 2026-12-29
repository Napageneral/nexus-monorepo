import { deepStrictEqual, ok } from "node:assert/strict";
import { test } from "node:test";
import { checkTableHygiene } from "./check-table-hygiene.mjs";

test("reports all eight groups, including ghost wrappers and unsafe row interactions", () => {
  const findings = checkTableHygiene({
    "fixture.css": `
      .console-table { table-layout: fixed }
      .console-table td { min-width: 8px; overflow-wrap: anywhere; white-space: nowrap }
      .console-table th { font-size: 10px; color: #4A4A4A; position: sticky; top: 0 }
      .selected { background: var(--console-row-selected, #f8f3e6) }
      tbody tr { cursor: pointer }
    `,
    "fixture.ts": `
      <div class="console-card" style="overflow: hidden">
        <div class="console-table-wrap"><table>
          <tr><th @click=\${sort}>Price</th></tr>
          <tr @click=\${select}><td><button>Action</button></td></tr>
          <tr><td>\${isExpanded ? renderExpandedDetails() : value}</td></tr>
        </table></div>
      </div>`,
  });
  for (const rule of ["blind-fixed", "dead-min-width", "word-break", "blanket-cell", "micro-type",
    "contrast", "undefined-token", "sticky-header"]) ok(findings.some(f => f.rule === rule), rule);
  deepStrictEqual(findings.filter(f => f.rule === "containment").length, 2);
  deepStrictEqual(findings.filter(f => f.rule === "interaction").length, 4);
});

test("accepts explicit tracks, bounded sticky headers, interactive controls and semantic cells", () => {
  deepStrictEqual(checkTableHygiene({
    "ok.css": `
      .console-table-wrap { overflow: auto; max-height: 400px }
      .ledger { table-layout: fixed }
      .ledger th { position: sticky; top: 0; background: white; font-size: 11.5px }
      .ledger td.id { white-space: nowrap }
      .card-image { overflow: hidden }
      .editor { overflow-wrap: anywhere }
    `,
    "ok.html": `<div class="console-table-wrap"><table class="ledger"><colgroup><col></colgroup>
      <tr><th><button>Sort</button></th></tr><tr><td colspan="2">Details</td></tr>
    </table></div>`,
  }), []);
});
