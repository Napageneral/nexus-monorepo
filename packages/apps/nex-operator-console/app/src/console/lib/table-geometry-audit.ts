import { classifyCellZeroRegex, inferColumnTypes, isAtomic, isMetric } from "./table-solver.ts";

// This function is also serialized by Playwright. Keep all DOM reads and helpers
// inside it, and run the shared semantic classifier on the caller's side.
function readGeometry(element: Element) {
  const table = element as HTMLTableElement;
  const style = (el: Element) => getComputedStyle(el);
  const px = parseFloat;
  function color(css: string) {
    return (css.match(/[\d.]+/g) ?? []).map(Number);
  }
  function composite(fg: number[], bg: number[]) {
    const alpha = fg[3] ?? 1;
    return bg.map((v, i) => fg[i] * alpha + v * (1 - alpha));
  }
  function luminance(rgb: number[]) {
    const linear = rgb.map(v => v <= 10.31475 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  }
  function contrast(el: Element) {
    const layers = [];
    for (let node: Element | null = el; node; node = node.parentElement) {
      const rgba = color(style(node).backgroundColor);
      layers.push(rgba);
      if ((rgba[3] ?? 1) === 1) break;
    }
    const bg = layers.reverse().reduce((base, layer) => composite(layer, base), [255, 255, 255]);
    const a = luminance(composite(color(style(el).color), bg)), b = luminance(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }
  function cell(el: HTMLTableCellElement) {
    const css = style(el);
    // Cell boxes share row height. Count distinct text baselines instead.
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const baselines: number[] = [];
    let ink = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (!rect.width) continue;
        const y = rect.top + rect.height / 2;
        if (!baselines.some(line => Math.abs(y - line) < rect.height / 2)) baselines.push(y);
        ink += rect.width;
      }
    }
    const left = px(css.paddingLeft), right = px(css.paddingRight);
    const header = el.tagName === "TH";
    return {
      text: el.textContent?.trim() ?? "", header, lines: baselines.length,
      numeric: el.matches('[data-align="right"], .console-cell-num'),
      atomic: el.matches(".console-cell-id, .console-cell-status, .console-cell-num"),
      semantic: el.matches(".console-cell-code, .console-cell-prose, .console-cell-id, .console-cell-status"),
      rightAligned: ["right", "end"].includes(css.textAlign),
      tabular: css.fontVariantNumeric.includes("tabular-nums"),
      sticky: css.position === "sticky" && px(css.left) === 0,
      ratio: header ? contrast(el) : 0, left, right, ink,
      width: el.getBoundingClientRect().width, clipped: el.scrollWidth > el.clientWidth + 1,
    };
  }
  const rows = Array.from(table.rows)
    .filter(row => row.getClientRects().length && Array.from(row.cells).every(c => c.colSpan === 1))
    .map(row => Array.from(row.cells, cell));
  const width = table.getBoundingClientRect().width;
  let scroll = false, clipped = false, fade = false;
  for (let parent = table.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollWidth <= parent.clientWidth + 1) continue;
    const overflow = style(parent).overflowX;
    if (/hidden|clip/.test(overflow)) clipped = true;
    if (/auto|scroll/.test(overflow) && parent !== document.body && parent !== document.documentElement) {
      scroll = true;
      const atEnd = parent.scrollLeft + parent.clientWidth >= parent.scrollWidth - 1;
      fade = atEnd || [parent, parent.parentElement].some(node => {
        if (!node) return false;
        const after = getComputedStyle(node, "::after");
        return after.content !== "none" && px(after.width) >= 24 && px(after.opacity) > 0 &&
          after.backgroundImage.includes("gradient");
      });
      break;
    }
  }
  if (!scroll && table.getBoundingClientRect().right > document.documentElement.clientWidth + 1) clipped = true;
  return { rows, width, clipped, scroll, fade };
}

type Geometry = ReturnType<typeof readGeometry>;
type Options = { spine?: boolean; previousWidth?: number; compact?: boolean };
type PageLike = { locator(selector: string): { evaluate(fn: (el: Element) => Geometry): Promise<Geometry> } };
export type TableViolation = { rule: string; row?: number; column?: number; detail: string };

function inspect({ rows, width, clipped, scroll, fade }: Geometry, options: Options) {
  const violations: TableViolation[] = [];
  const report = (rule: string, detail: string, row?: number, column?: number) =>
    violations.push({ rule, detail, row, column });
  const body = rows.filter(row => row.some(cell => !cell.header));
  const types = inferColumnTypes(body.map(row => row.map(c => c.text)), rows[0]?.length);
  const compact = options.compact ?? rows[0]?.some(c => Math.min(c.left, c.right) <= 8);
  const minGap = compact ? 22 : 32;
  const numeric = types.map((t, j) => t === "Num" && !body.some(r => r[j]?.semantic));
  rows.forEach((row, i) => {
    const [tallest, second = 1] = row.map(c => c.lines).sort((a, b) => b - a);
    if (tallest >= 5 && tallest - second > 1) report("empty-void", tallest + " lines above short neighbors", i);
    row.forEach((c, j) => {
      const fail = (rule: string, detail: string) => report(rule, detail, i, j);
      const type = classifyCellZeroRegex(c.text);
      if (!c.header && (c.atomic || (!c.semantic && isAtomic(type))) && (c.lines > 1 || c.clipped))
        fail("atomic", "Wrapped or overflowed atomic value");
      if (c.header && c.lines > 2) fail("header-lines", c.lines + " lines");
      if (c.header && !(c.ratio >= 4.5)) fail("contrast", c.ratio.toFixed(2) + " to 1");
      if ((c.numeric || numeric[j]) && (!c.rightAligned || !c.tabular))
        fail("numeric", "Expected right-aligned tabular digits");
      const next = row[j + 1];
      if (next && c.rightAligned && !next.rightAligned && c.right + next.left < minGap)
        fail("seam", "Expected a gutter of at least " + minGap + "px");
      if (scroll && !j && !c.sticky) fail("sticky", "First column does not stay at left edge");
    });
  });
  if (clipped) report("containment", "Overflow escapes the scroll wrapper or is clipped");
  if (scroll && !fade) report("fade", "Missing 24px cue for remaining columns");
  if (options.spine && width > 696 && width <= 736) report("deadzone", width + "px overhang");
  if (options.previousWidth !== undefined && width + 0.5 < options.previousWidth)
    report("resize", "Width shrank as the pane grew");
  // Compare inferred natural content widths, excluding padding and optical seams.
  const metrics = types.map((type, j) => {
    const cells = rows.map(r => r[j]).filter(Boolean);
    if (!isMetric(type) || !cells.length) return null;
    const ink = Math.max(...cells.map(c => c.ink));
    const track = cells[0].width - cells[0].left - cells[0].right;
    if (ink && track > Math.max(160, ink * 3)) report("dead-air", "Excess metric width", undefined, j);
    return { ink, track };
  });
  metrics.forEach((m, j) => {
    const n = metrics[j + 1];
    if (m && n && Math.abs(m.ink - n.ink) <= 0.18 * Math.max(m.ink, n.ink) &&
        Math.abs(m.track - n.track) > 1) report("siblings", "Similar metrics have unequal tracks", undefined, j);
  });
  return violations;
}

export function auditTableGeometry(table: HTMLTableElement, options?: Options): TableViolation[];
export function auditTableGeometry(page: PageLike, selector: string, options?: Options): Promise<TableViolation[]>;
export function auditTableGeometry(target: HTMLTableElement | PageLike, selector: string | Options = {}, options: Options = {}) {
  if ("locator" in target && typeof selector === "string") {
    return target.locator(selector).evaluate(readGeometry).then(data => inspect(data, options));
  }
  if (typeof selector === "string" || !("rows" in target)) throw new TypeError("Expected a table or page and selector");
  return inspect(readGeometry(target), selector);
}
