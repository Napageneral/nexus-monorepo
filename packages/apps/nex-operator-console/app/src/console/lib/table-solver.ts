// Only schema-less Markdown needs width optimization. Known console columns use CSS.
const penalties = { Num: 16, Id: 14, Status: 12, NumList: 7, Label: 2.1, Code: 1.4, Prose: 0.06, Empty: 0 };
export type CellType = keyof typeof penalties;
type Value = string | number | null | undefined;
type Rows = readonly (readonly Value[])[];
export type TextMeasurer = (text: string, font: string) => number;
export interface TableSpec {
  headers: readonly string[];
  rows: Rows;
  colFonts?: readonly string[];
  headFont?: string;
  badgeExtras?: readonly number[];
  outlierRowFlags?: readonly boolean[];
}

const empty = new Set(["", "—", "–", "-", "--", "n/a", "none", "null"]);
const statuses = new Set([
  "healthy", "degraded", "warning", "error", "passed", "pending", "ok", "failed",
  "completed", "read", "write", "admin", "active", "low stock", "pilot", "ready to pack",
  "waiting for stock", "partially shipped", "in transit", "on hold", "needs review",
  "delivered", "no owed items", "consolidated", "retained", "shopify", "tiktok shop",
  "amazon", "clean", "running", "cancelled", "stale", "connected", "expired",
  "queued", "leased", "delayed", "dead lettered", "success", "allow", "deny",
]);
const units = new Set([
  "", "ms", "s", "sec", "secs", "m", "min", "mins", "h", "hr", "hrs", "d", "day", "days",
  "wk", "wks", "mo", "yr", "yrs", "hm", "hms", "dh", "dhm",
  "k", "b", "t", "pt", "px", "x", "tb", "gb", "mb", "kb", "kg", "lb", "lbs", "oz",
]);
const months = new Set("jan feb mar apr may jun jul aug sep oct nov dec".split(" "));
const separators = "/:._-";
export const isAtomic = (type: CellType) => type === "Num" || type === "Id" || type === "Status";
export const isMetric = (type: CellType) => type === "Num" || type === "NumList" || type === "Status";

// One character scan. Keep the precedence here in sync with column voting below.
export function classifyCellZeroRegex(value: Value): CellType {
  const text = String(value ?? "").trim();
  const s = text.toLowerCase();
  if (empty.has(s)) return "Empty";
  if (statuses.has(s)) return "Status";
  // Unwrap accounting parenthesized negatives like (1,234.56) or ($640)
  const core = s.length > 2 && s.startsWith("(") && s.endsWith(")") ? s.slice(1, -1).trim() : s;
  let digits = 0, runs = 0, words = 0, slashes = 0, dashes = 0;
  let letters = "", first = "", numeric = true, sentence = false;
  let inWord = false, inNumber = false;
  for (let i = 0; i < core.length; i++) {
    const ch = core[i];
    const digit = ch >= "0" && ch <= "9";
    const space = !ch.trim();
    if (digit) {
      digits++;
      if (!inNumber) runs++;
    } else if (ch >= "a" && ch <= "z") {
      if (letters.length < 10) letters += ch;
    } else if (!space && !"$£€%,.+−-/:".includes(ch)) numeric = false;
    if (!space && !inWord) words++;
    if (space && words === 1 && !first) first = core.slice(0, i);
    if (ch === "/") slashes++;
    if (ch === "-" && i > 0) dashes++;
    if (ch === ";" || (ch === "." && core[i + 1] === " ")) sentence = true;
    inWord = !space;
    inNumber = digit;
  }
  if (numeric && digits) {
    // US locale date + clock timestamp: "12/28/2026, 4:15:00 PM" or ISO/clock times
    if (core.includes(":") && digits >= 3 && ["", "am", "pm", "t", "tz"].includes(letters)) return "Num";
    if (slashes >= 2 && runs >= 3 && letters.length <= 4) {
      return slashes === 2 && words === 1 && !letters && core.length <= 10 ? "Num" : "NumList";
    }
    if (months.has(first) && words === 3 && digits >= 5) return "Num";
    if (dashes === 2 && digits === 8 && core[4] === "-" && core[7] === "-") return "Num";
    const opaque = digits >= 10 && !Array.from(",.$£€%/").some(c => core.includes(c));
    if (!opaque && dashes < 2 && units.has(letters) && !core.includes(":")) return "Num";
  }
  if (words === 1) {
    if (slashes || s.includes(":") || (s.includes(".") && !s.includes("@"))) return "Code";
    if (s.includes("#") || s.includes("_") || (dashes && digits) || digits >= 10 ||
        (!s.includes("@") && s.length <= 16 && dashes > 0)) return "Id";
  }
  if (words === 2 && s.includes("#") && digits && s.length <= 14) return "Id";
  return sentence || words > 5 || s.length > 42 ? "Prose" : "Label";
}

export function inferColumnTypes(rows: Rows, count = rows[0]?.length ?? 0): CellType[] {
  const order = Object.keys(penalties) as CellType[];
  return Array.from({ length: count }, (_, j) => {
    const votes = { Num: 0, Id: 0, Status: 0, NumList: 0, Label: 0, Code: 0, Prose: 0, Empty: 0 };
    for (const row of rows) votes[classifyCellZeroRegex(row[j])]++;
    const n = rows.length - votes.Empty;
    if (!n) return "Empty";
    votes.Empty = 0;
    return order.find(t => votes[t] >= n * 0.5) ??
      (votes.Prose >= n * 0.3 ? "Prose" : votes.NumList >= n * 0.4 ? "NumList" :
        votes.Code >= n * 0.4 ? "Code" : order.reduce((a, b) => votes[b] > votes[a] ? b : a));
  });
}

export function glueHeader(text: string) {
  return text.replaceAll(" / ", "\u00a0/ ").replaceAll(" & ", " &\u00a0").replaceAll(" + ", " +\u00a0");
}

// Interleave a renderer's <wbr> node with plain text. Never interpolate user data as HTML.
export function codeWithBreaks<T>(text: string, wbr: T, breakChars = separators): (string | T)[] {
  const safe = String(text ?? "");
  const parts: (string | T)[] = [];
  let start = 0;
  for (let i = 0; i < safe.length - 1; i++) {
    if (breakChars.includes(safe[i])) {
      parts.push(safe.slice(start, i + 1), wbr);
      start = i + 1;
    }
  }
  parts.push(safe.slice(start));
  return parts;
}

export const fallbackMeasure: TextMeasurer = (text, font) => {
  const size = parseFloat(font.split(" ").find(s => s.endsWith("px")) ?? "13");
  return Array.from(text).reduce((w, c) => w + (c.charCodeAt(0) > 255 ? 1 : font.includes("mono") ? 0.61 :
    " ilI.,".includes(c) ? 0.3 : "MW@".includes(c) ? 0.88 : 0.55), 0) * size;
};

export function createTextMeasurer(): TextMeasurer {
  const ctx = typeof document !== "undefined" && document.createElement("canvas").getContext("2d");
  if (!ctx) return fallbackMeasure;
  const cache = new Map<string, number>();
  return (text, font) => {
    const key = font + "\0" + text;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    ctx.font = font;
    const width = ctx.measureText(text).width;
    if (cache.size >= 15000) cache.clear();
    cache.set(key, width);
    return width;
  };
}

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const ascending = (a: number, b: number) => a - b;
const indices = (n: number) => Array.from({ length: n }, (_, i) => i);

function sample(rows: Rows, fonts: string[], measure: TextMeasurer) {
  const count = Math.min(rows.length, 32);
  const uniform = indices(count).map(i => Math.floor(i * (rows.length - 1) / Math.max(1, count - 1)));
  const selected = new Set(uniform);
  const columns = fonts.map((font, j) => {
    const longest: { width: number; index: number }[] = [];
    const widths: number[] = [];
    let atomicMin = 0;
    rows.forEach((row, index) => {
      const value = String(row[j] ?? "").trim();
      const width = measure(value, font);
      if (isAtomic(classifyCellZeroRegex(value))) atomicMin = Math.max(atomicMin, width);
      if (uniform[widths.length] === index) widths.push(width);
      if (longest.length < 8 || width > longest[7].width) {
        longest.push({ width, index });
        longest.sort((a, b) => b.width - a.width);
        if (longest.length > 8) longest.pop();
      }
    });
    widths.sort(ascending);
    const percentile = (p: number) => widths[Math.floor((widths.length - 1) * p)] ?? 0;
    return { p50: percentile(0.5), p85: percentile(0.85), longest, atomicMin };
  });
  // Give later columns a turn before filling the sample with one column's outliers.
  for (let k = 0; k < 8; k++) {
    for (const col of columns) if (selected.size < 64 && col.longest[k]) selected.add(col.longest[k].index);
  }
  return { columns, sampleIdx: [...selected].sort(ascending), uniform };
}

function measureCell(text: string, type: CellType | "Header", font: string, measure: TextMeasurer) {
  const full = measure(text, font);
  const atomic = type !== "Header" && isAtomic(type);
  const words = type === "Code" ? codeWithBreaks(text, null).filter((s): s is string => s !== null)
    : type === "NumList" ? text.split("/").map((item, i, list) => item.trim() + (i < list.length - 1 ? " /" : ""))
    : atomic ? [text] : text.split(/[ \t\n]+/);
  const widths = words.map(word => measure(word, font));
  const space = type === "Code" ? 0 : measure(" ", font);
  const min = widths.reduce((max, w) => Math.max(max, w), 0);
  function wrap(width: number) {
    let lines = 1, used = 0;
    if (full > width) {
      for (const w of widths) {
        if (used && used + space + w > width) {
          lines++;
          used = 0;
        }
        if (used) used += space;
        used += w;
        if (used > width) {
          const extra = Math.ceil(used / width) - 1;
          used -= extra * width;
          lines += extra;
        }
      }
    }
    return { lines, orphan: lines > 1 && used < Math.min(36, width * 0.28), atomic, type };
  }
  return { min, full, wrap };
}

function cliff(lo: number, hi: number, fits: (width: number) => boolean) {
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) hi = mid;
    else lo = mid;
  }
  return Math.ceil(hi);
}

function buildColumn(header: string, cells: string[], type: CellType, stats: ReturnType<typeof sample>["columns"][number],
                     font: string, headFont: string, extra: number, measure: TextMeasurer) {
  const head = measureCell(glueHeader(header), "Header", headFont, measure);
  const body = cells.map(text => measureCell(text, classifyCellZeroRegex(text), font, measure));
  const tokenMin = Math.max(0, ...body.map(c => c.min));
  const lo = Math.ceil(Math.max(32, head.min, extra + Math.max(1, stats.atomicMin, tokenMin)));
  const cap = type === "Prose" && stats.p85 ? Math.max(260, stats.p85 * 1.18) : Infinity;
  const hi = Math.ceil(Math.max(lo, head.full, Math.min(cap, stats.longest[0]?.width ?? 0) + extra));
  function layout(w: number) {
    const h = head.wrap(w);
    const headCost = (h.lines === 1 ? 0 : 0.15 + 2.2 * (h.lines - 2)) + (h.orphan ? 0.45 : 0);
    const deadCost = 0.015 * Math.max(0, w - stats.p85 - extra - 8);
    return { headCost, deadCost, lines: h.lines, body: body.map(c => c.wrap(w - extra)) };
  }
  const twoLines = head.wrap(lo).lines > 2 ? cliff(lo, hi, w => head.wrap(w).lines <= 2) : lo;
  const steps = new Set([lo, hi, twoLines]);
  const count = (w: number) => head.wrap(w).lines + body.reduce((n, c) => n + c.wrap(w - extra).lines, 0);
  // Walk down the staircase, retaining the two-line header boundary.
  for (let w = hi; w > lo && steps.size < 18;) {
    const lines = count(w);
    if (count(lo) === lines) break;
    const edge = cliff(lo, w, x => count(x) <= lines);
    steps.add(edge);
    w = edge - 1;
  }
  // Never trade a third header line for a smaller outer width.
  const cliffs = [...steps].filter(w => w >= twoLines).sort(ascending);
  const cache = new Map(cliffs.map(w => [w, layout(w)]));
  return { cliffs, at: (w: number) => cache.get(w) ?? layout(w) };
}

type Column = ReturnType<typeof buildColumn>;
export function rowHeightPenalty(m: number, second: number) {
  if (m <= 3) return m - 1;
  const voidCost = m < 5 ? 0 : 0.45 * Math.max(0, m - second - 1) + 0.22 * (m - 4);
  return 2 + 1.35 * (m - 3) + 0.35 * Math.max(0, m - 5) ** 1.55 + voidCost;
}

function cost(columns: Column[], widths: number[], weights: number[]) {
  const layouts = columns.map((col, j) => col.at(widths[j]));
  let height = 0, wrap = 0, head = 0, dead = 0, brokenAtomic = 0, maxHeadLines = 1;
  for (const layout of layouts) {
    head += layout.headCost;
    dead += layout.deadCost;
    maxHeadLines = Math.max(maxHeadLines, layout.lines);
  }
  weights.forEach((weight, i) => {
    let m = 1, second = 1;
    for (const col of layouts) {
      const n = col.body[i].lines;
      second = Math.max(second, Math.min(m, n));
      m = Math.max(m, n);
    }
    height += weight * rowHeightPenalty(m, second);
    for (const col of layouts) {
      const { lines, type, atomic, orphan } = col.body[i];
      if (type === "Header" || lines === 1) continue;
      if (atomic) brokenAtomic++;
      const discount = atomic || lines === m ? 0 : type === "NumList" ? 0.60 : m - lines >= 2 ? 0.80 : 0.65;
      wrap += (atomic ? 1 : weight) *
        (penalties[type] * (1 - discount) * (lines - 1 + (atomic ? 1.5 : 0)) + (orphan ? 0.25 : 0));
    }
  });
  return { height, wrap, head, dead, total: height + wrap + head + dead, brokenAtomic, maxHeadLines };
}

function equalize(widths: number[], types: CellType[], budget: number) {
  let missed = 0;
  const equalizedGroups: number[][] = [];
  for (let i = 0; i < widths.length; i++) {
    if (!isMetric(types[i])) continue;
    let min = widths[i], max = min, end = i;
    while (isMetric(types[end + 1])) {
      const low = Math.min(min, widths[end + 1]), high = Math.max(max, widths[end + 1]);
      if (high - low > 0.18 * high) break;
      min = low;
      max = high;
      end++;
    }
    const group = widths.slice(i, end + 1);
    if (end > i && sum(widths) + max * group.length - sum(group) <= budget) {
      equalizedGroups.push(group.map((_, j) => i + j));
      widths.fill(max, i, end + 1);
      i = end;
    } else if (end > i) missed += max * group.length - sum(group);
  }
  return { equalizedGroups, missed };
}

function optimize(columns: Column[], budget: number, types: CellType[], weights: number[]) {
  const widths = columns.map(c => c.cliffs[0]);
  const score = (candidate: number[]) => cost(columns, candidate, weights).total;
  let current = score(widths);
  let jumps = 0, swaps = 0;
  for (; jumps < 80; jumps++) {
    const remaining = budget - sum(widths);
    let best = 0, target = -1, next = 0;
    columns.forEach(({ cliffs }, j) => {
      const original = widths[j];
      for (const w of cliffs) {
        const delta = w - original;
        if (delta <= 0 || delta > remaining) continue;
        widths[j] = w;
        const gain = (current - score(widths)) / delta;
        if (gain > best) {
          best = gain;
          target = j;
          next = w;
        }
      }
      widths[j] = original;
    });
    if (target < 0) break;
    widths[target] = next;
    current = score(widths);
  }

  function exchange(donors: number[]) {
    const trial = widths.slice();
    for (const j of donors) {
      const steps = columns[j].cliffs;
      trial[j] = steps[steps.indexOf(widths[j]) - 1];
    }
    const remaining = budget - sum(trial);
    for (const [j, col] of columns.entries()) {
      if (donors.includes(j)) continue;
      for (const w of col.cliffs) {
        if (w <= widths[j] || w - widths[j] > remaining) continue;
        trial[j] = w;
        const next = score(trial);
        if (next < current - 0.001) {
          current = next;
          widths.splice(0, widths.length, ...trial);
          return true;
        }
      }
      trial[j] = widths[j];
    }
    return false;
  }
  for (; swaps < 4; swaps++) {
    const donors = indices(columns.length).filter(j => widths[j] > columns[j].cliffs[0]);
    if (!donors.some(j => exchange([j])) &&
        !donors.some((j, i) => donors.slice(i + 1).some(k => exchange([j, k])))) break;
  }

  const { equalizedGroups, missed } = equalize(widths, types, budget);
  const flex: number[] = types.map(t => t === "Prose" ? 4 : t === "Label" ? 2 : t === "Code" ? 1.5 : 0);
  if (!sum(flex)) flex.fill(1);
  const slack = (budget - sum(widths)) / sum(flex);
  widths.forEach((w, j) => { widths[j] = w + slack * flex[j]; });
  return { widths, jumps, swaps, equalizedGroups, missed, cost: cost(columns, widths, weights) };
}

function padding(types: CellType[], compact: boolean) {
  const side = compact ? 8 : 12, half = compact ? 3 : 4;
  const align = types.map(t => t === "Num" ? "right" : "left");
  const left: number[] = types.map(() => side), right = left.slice();
  for (let j = 1; j < types.length; j++) {
    if (align[j - 1] === "right" && align[j] === "left") {
      right[j - 1] += half;
      left[j] += half;
    }
  }
  return { compact, align, left, right, total: sum(left) + sum(right) };
}

function toll(width: number, n: number, rows: number) {
  if (width <= 696) return 0;
  const scale = n <= 3 ? 2.2 : n <= 6 ? 1.1 : 0.75;
  return (15.5 + 0.8 * (width - 696) / 100) * scale * Math.max(1, rows / 8);
}

const avoidDeadzone = (w: number) => w > 696 && w <= 736 ? 740 : w;

// Prepare once per data/font change. Only reveal additional fixed candidates on resize.
// A cached prefix winner cannot shrink when the next candidate becomes available.
export function prepareTable(spec: TableSpec, measure = createTextMeasurer()) {
  const { rows, headers } = spec;
  if (!headers.length) throw new RangeError("A table needs at least one column");
  const types = inferColumnTypes(rows, headers.length);
  const fonts = types.map((t, j) => spec.colFonts?.[j] ?? (t === "Code" || t === "Id" ? "12px monospace" : "13px sans-serif"));
  const stats = sample(rows, fonts, measure);
  const columns = headers.map((header, j) => buildColumn(header,
    stats.sampleIdx.map(i => String(rows[i][j] ?? "").trim()), types[j], stats.columns[j],
    fonts[j], spec.headFont ?? "600 11.5px sans-serif", spec.badgeExtras?.[j] ?? 0, measure));
  const weights = stats.sampleIdx.map(i => spec.outlierRowFlags?.[i] ? 0.22 : 1);
  const standard = padding(types, false), compact = padding(types, true);
  const minimum = sum(columns.map(c => c.cliffs[0]));
  const ideal = columns.map(c => c.cliffs.at(-1)!);
  equalize(ideal, types, Infinity);
  const natural = sum(ideal) + standard.total;
  const scrollWidth = avoidDeadzone(minimum + compact.total);
  const grid = new Set([scrollWidth, avoidDeadzone(minimum + standard.total), 632, 696, 1120, 1440]);
  if (natural < 632) grid.add(natural);
  for (let w = 432; w <= 1440; w += 44) grid.add(w);
  const candidates = [...grid].filter(w => w >= scrollWidth && w <= 1440 && avoidDeadzone(w) === w).sort(ascending);

  function evaluate(width: number, pad: ReturnType<typeof padding>) {
    const result = optimize(columns, width - pad.total, types, weights);
    const bleedToll = toll(width, types.length, rows.length);
    return { ...result, pad, outerWidth: width, bleedToll,
      objective: result.cost.total + bleedToll + result.missed * 0.03 + (pad.compact ? 1.5 : 0) };
  }
  const winners: ReturnType<typeof evaluate>[] = [];
  const solve = (paneWidth: number) => {
    const limit = Math.max(0, Math.min(1440, Math.floor(paneWidth)));
    let best: ReturnType<typeof evaluate> | undefined;
    for (const [i, w] of candidates.entries()) {
      if (w > limit) break;
      if (!winners[i]) {
        const regular = w >= minimum + standard.total ? evaluate(w, standard) : undefined;
        const dense = !regular || regular.cost.total > 18 ? evaluate(w, compact) : undefined;
        const candidate = dense && (!regular || dense.objective < regular.objective) ? dense : regular!;
        // Prefer standard density when the same layout becomes possible without compression.
        if (!best || candidate.objective < best.objective - 0.05 ||
            (best.pad.compact && !candidate.pad.compact && candidate.cost.total <= best.cost.total + 0.05)) best = candidate;
        winners[i] = best;
      }
      best = winners[i];
    }
    const needsScroll = !best;
    best ??= evaluate(scrollWidth, compact);
    if (!needsScroll && best.outerWidth >= 632 && best.outerWidth < 696) {
      best = evaluate(Math.min(696, limit), best.pad);
    }
    const w = best.outerWidth;
    const tier = needsScroll ? 6 : best.pad.compact ? 5 : w < 632 ? 1 : w <= 696 ? 2 : w <= 1120 ? 3 : 4;
    const bleed = Math.max(0, Math.min(w, limit) - 696) / 2;
    return { ...best, types, tier, viewportWidth: Math.min(w, limit), compact: best.pad.compact, needsScroll, stickyCol0: needsScroll,
      fadePx: needsScroll ? 24 : 0, leftBleed: bleed, rightBleed: bleed };
  };
  return { solve, stats, cliffs: columns.map(c => c.cliffs) };
}

export function solveTable(spec: TableSpec, paneWidth: number, measure?: TextMeasurer) {
  return prepareTable(spec, measure).solve(paneWidth);
}

export function dampStreamingWidth(previous: number, next: number, streaming = true) {
  return streaming && previous > 0 && next < previous + 4 ? previous : next;
}
