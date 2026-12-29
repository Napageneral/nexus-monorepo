---
name: table-layout
description: Design, build, audit, and fix data tables and Markdown tables across MoonSleep, Nex, and companion web apps using type-aware column priority, optical seams, balanced 2-line headers, sibling equalization, reading-spine commitment, and sticky Col 0 scroll fallbacks.
---

# Table Layout Craft (`table-layout`)

Complements `design-taste-frontend` (which covers marketing pages and cards, not operational/financial/Markdown tables). Every principle below is grounded in Luke Parker's OpenCode Desktop table-layout model, adapted to MoonSleep Ops UI (plain CSS / CSS Modules + React), MoonSleep Ops Notebook (CSP-safe HTML/CSS + Tiptap), Nex Operator Console (Lit + CSS tokens), and Dispatch/Next.js (Tailwind v4).

## 1. Choose the Right Container Archetype

Every table belongs to one of three archetypes. Never apply reading-spine breakout to an ops queue, and never trap a Markdown table inside a rigid equal-column box.

| Archetype | Where Used | Sizing Strategy | Overflow Strategy |
| :--- | :--- | :--- | :--- |
| **1. Reading-Spine Markdown** | Chat streams, Ops Notebook docs, SOPs, runbooks (`696–700px` prose spine) | Schema-less JS/CSS solver (`<632px` hug left spine; `632–696px` snap flush; **forbid `697–736px` overhang deadzone**; `>736px` symmetric `L=R` breakout up to `1120px`; dense rescue up to `1440px`; compact `8+8px` fallback) | Horizontal scroll + sticky Col 0 + `24px` right-edge fade when even compact padding would break atomic cells |
| **2. Compact Summary / Split-Pane** | Inspector sidebars, cards, detail tabs, modal summaries (`480–820px`) | Declarative CSS column roles (`auto` / `minmax` / semantic classes), outlier-resistant wrapping on prose, abbreviated monospace IDs with full value in `title`/inspector | Safe `.table-wrap { overflow-x: auto }` inside card (never `overflow: hidden` clipping!) + compact `8px` side padding |
| **3. Full-Bleed Operational / Financial Ledger** | Order Roster, Creator CAC, Payables, Books, Console Jobs/Identity/Records, Dispatch Runs/Queue | Declarative CSS column tracks (never jump widths on pagination/filter!), balanced 2-line headers, sibling equalization (`≤18%`), lane dividers, semantic `<tfoot>` | Dedicated scroll wrapper (`overflow-x: auto`) + sticky Col 0 (`position: sticky; left: 0`) with left-edge shadow on scroll + `24px` right-edge fade |

> **Critical rule:** Use the dynamic JS solver (`solveTable`) **only** for schema-less Markdown/chat/doc tables. Schema-known application tables MUST stay declarative CSS so columns never jitter during pagination, sorting, or filtering.

---

## 2. The 8-Kind Semantic Priority Hierarchy

Proportional squeezing (`W_i = W_min + alpha * (W_max - W_min)`) and blind `table-layout: fixed` treat `$140`, `#MS-48219`, and a 3-sentence note identically — snapping atomic metrics across lines while stretching short IDs into dead air. Protect atomic values by **200×–267×** over prose:

| Priority | Kind | Wrap Penalty | Alignment | Wrapping & Typography Rules |
| :---: | :--- | :---: | :---: | :--- |
| 1 | **`Num`** | `16.0` (267×) | **Right** (both `<th>` & `<td>`) | `white-space: nowrap; font-variant-numeric: tabular-nums;` Non-breaking units (`18.4&nbsp;ms`, `+1,152&nbsp;/&nbsp;-87`, `2&nbsp;/&nbsp;2`). Never inline badges next to numbers — stack sublines (`42% paid-assist`) underneath so digits stay vertically aligned. |
| 2 | **`Id`** | `14.0` | Left | `white-space: nowrap; font-variant-numeric: tabular-nums;` Monospace (`#MS-48219`, `MS-INS-01`, `114-3928471-8821045`). For 30+ char hashes in narrow panes, middle-truncate cleanly (`ep_1228…9f4c`) with full `title`. |
| 3 | **`Status`** | `12.0` | Left | `white-space: nowrap;` Pill/dot badge. Never let `Waiting for stock` or `Partially shipped` split mid-pill. |
| 4 | **`NumList`** | `7.0` | Right/Left | Wrap only between list items (`12 / 24 / 48 ms`), never inside a single number+unit pair. |
| 5 | **`Label`** | `1.4–2.8` | Left | Short names/titles (customer name, creator, variant). Wrap naturally on word boundaries (`overflow-wrap: break-word`, NEVER `anywhere`). Stack secondary metadata (email, handle, Shopify numeric ID) on a muted subline below. |
| 6 | **`Code`** | `1.4` | Left | Monospace paths, RPC methods, resource URIs. Insert `<wbr>` after `/`, `:`, `.`, `_`, `-` so long identifiers break cleanly at separators instead of mid-word. |
| 7 | **`Prose`** | `0.06` | Left | Absorbs width compression first. Wraps cleanly on word boundaries. Size columns to `p85`, never to a single freak outlier row. |
| 8 | **`Empty`** | `0.0` | — | Display `—` in muted ink; zero weight in column typing. |

**Column auto-typing rule (for Markdown solver & Playwright audit):** Majority `≥50%` of non-empty cells (checked in order `Num`, `Id`, `Status`, `NumList`, `Label`, `Code`, `Prose`); fallbacks: `Prose ≥30%`, `NumList ≥40%`, `Code ≥40%`, else mode.

---

## 3. Optical Seams (`+8px` Standard / `+6px` Compact)

Whenever a **right-aligned** column sits immediately left of a **left-aligned** column, their text collides visually across a normal `24px` (`12+12`) gutter. Add **`+8px` (`+4px` right on left col, `+4px` left on right col → `32px` total)** in standard density, or **`+6px` (`+3/+3` → `22px` total)** in compact density. Adjacent right-aligned columns do **not** need extra seam padding.

### Plain CSS / CSS Modules (Recommended — Zero JS)
```css
/* Standard density: 12px side padding (24px gutter); optical seam adds +4/+4 (+8px -> 32px) */
.tbl th,
.tbl td {
  padding: 9px 12px;
}

.tbl :is(th, td)[data-align="right"]:has(+ :is(th, td):not([data-align="right"])) {
  padding-right: 16px;
}
.tbl :is(th, td)[data-align="right"] + :is(th, td):not([data-align="right"]) {
  padding-left: 16px;
}

/* Compact density: 8px side padding (16px gutter); seam +3/+3 (+6px -> 22px) */
.tbl--compact th,
.tbl--compact td {
  padding: 6px 8px;
}
.tbl--compact :is(th, td)[data-align="right"]:has(+ :is(th, td):not([data-align="right"])) {
  padding-right: 11px;
}
.tbl--compact :is(th, td)[data-align="right"] + :is(th, td):not([data-align="right"]) {
  padding-left: 11px;
}
```

### Tailwind v4 Equivalent
Attach `data-align="right"` (or `.cell-num`) on numeric `<th>`/`<td>` and put the same two `:has(+)` rules in `globals.css` under `@layer components`.

---

## 4. Balanced 2-Line Headers, Sibling Equalization & Sticky Col 0

1. **Balanced 2-line headers (never 3+ lines, never `nowrap` bloat):**
   - Style `thead th` with `vertical-align: bottom; text-wrap: balance; line-height: 1.28; white-space: normal;`.
   - Glue `/` to the preceding word (`Open&nbsp;/ units`) and `&`/`+` to the following word (`Fees, Gift &amp;&nbsp;Ads`).
   - Replace verbose single-line `nowrap` labels (`PROFIT AFTER CREATOR COST`) with crisp 2-line labels (`Net Profit`, `Comm. & Disc.`, `Fees, Gift & Ads`).
   - **Minimum contrast & legibility:** Never render table headers below `11px` (prefer `11.5–12px`) or below WCAG AA `4.5:1` contrast (in dark mode `#161616`, use `≥ #9CA3AF`, never `#4A4A4A`).
2. **Sibling equalization (`≤18%` spread):**
   - Adjacent metric/status sibling columns whose natural widths lie within `18%` should share the same width (via `<col>` widths or CSS equal-track helpers) so multi-column financial ledgers scan cleanly.
   - Use subtle vertical lane dividers (`border-left: 1px solid var(--table-lane-border)`) and `<colgroup>` / grouped header bands to separate distinct economic lanes.
   - Totals and rollups ALWAYS live in semantic `<tfoot>` (never as a fake `<tbody>` row that breaks sorting/striping).
3. **Sticky Col 0 + `24px` right-edge fade (when horizontally scrollable):**
   - Wrap every table in a dedicated scroll container (`.table-wrap { overflow-x: auto; position: relative; }`) inside a card container that does NOT clip it silently.
   - Use `border-collapse: separate; border-spacing: 0;` on sticky tables (prevents border disappearance under `position: sticky`).
   - Pin Col 0 (`th:first-child, td:first-child { position: sticky; left: 0; z-index: 2; background: inherit; }`, `thead th:first-child { z-index: 4; }`) with a subtle right drop-shadow when scrolled (`scrollLeft > 0`), plus a `24px` right-edge gradient fade while more columns remain off-screen to the right.
4. **CSP safety (MoonSleep Ops Notebook & strict-CSP surfaces):**
   - Never inject inline `style="..."` attributes on `<table>`, `<col>`, `<th>`, or `<td>`. Map solver output to deterministic CSS classes (`data-col-kind`, `data-align`, `data-tier`, `data-seam`, width utility classes or nonced stylesheet rules).

---

## 5. Eight Forbidden Patterns (Checked by `check-table-hygiene.mjs`)

1. **Blind `table-layout: fixed`** without explicit `<colgroup>` / per-column width tracks (`equal 100%/N` crushing prose and stretching counts).
2. **Dead `min-width`** on `<td>`/`<th>` inside `table-layout: fixed` (CSS ignores cell `min-width` under fixed layout).
3. **Clipped / uncontained tables** (`overflow: hidden` on a card directly wrapping a `<table>`, or a ghost scroll wrapper class undefined in CSS).
4. **`overflow-wrap: anywhere` / `word-break: break-all`** on table cells (shreds IDs, numbers, emails, and badges into vertical letter stacks).
5. **Broken unbounded `position: sticky` on `<th>`** without a bounded `max-height` scroll container or opaque background (headers float over page chrome or bleed through rows).
6. **Sub-`11px` micro-type or undefined CSS color tokens** (`9px`/`10px` cells, `#4A4A4A` dark headers at `2.1:1`, undefined `--console-row-selected` falling back to light cream in dark mode).
7. **Broken interaction semantics**: `<th onClick>` without inner `<button>`, nested `<button>` inside clickable `<tr>`, global false `cursor: pointer` on non-interactive `tbody tr`, or rendering expanded row details inside a single narrow `<td>` instead of a full-width `colSpan` row.
8. **Blanket `td { white-space: nowrap }` or blanket `text-align: left`** stripping numeric alignment and blowing horizontal width.

---

## 6. Verification & Tooling

- **Static check (Layer 1, warn-only):** `node scripts/check-table-hygiene.mjs` (MoonSleep: `npm run table:hygiene`). Zero false positives on Tier 1 exemplars (`WorkspaceList`, `ShipmentRegister`, `FacilityLedger`, `ColorTable`, `NodeLabelWorkbench`).
- **Browser geometry audit (Layer 2):** Call `auditTableGeometry(page, selector)` in Playwright / Vitest Browser tests across desktop (`1280px`), split-pane (`760px`), and narrow (`540px`) viewports to verify: `0` broken atomic cells, `≤2` header lines, right-aligned `tabular-nums`, optical seam `≥+6px`, no empty-void towers, WCAG AA header contrast, and monotonic resize without overhang deadzones.
- **UI review evidence:** Every human-visible table change shows BEFORE (A) vs AFTER (B) rendered screenshots at matching data and viewport widths.
