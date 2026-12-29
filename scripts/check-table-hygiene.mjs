#!/usr/bin/env node
// Static cues only. Runtime content, actual overflow and contrast belong in the DOM audit.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../packages/apps/nex-operator-console/app/src", import.meta.url));
const clipped = /overflow(?:-x)?\s*:\s*(?:hidden|clip)\b/i;
const scroll = /overflow(?:-x)?\s*:\s*(?:auto|scroll)\b/i;
const fixed = /table-layout\s*:\s*fixed\b/i;
const cell = /\bt[dh]\b|\.console-cell-/;
const table = /\btable\b|\bt[dh]\b|\.console-cell-/;
const click = /(?:@click|onclick)\s*=/i;
const rules = [
  ["word-break", /overflow-wrap\s*:\s*anywhere|word-break\s*:\s*break-all/i],
  ["micro-type", /font-size\s*:\s*(?:\d(?:\.\d+)?px|10(?:\.\d+)?px|var\(--console-text-2xs\b)/i],
];

export function checkTableHygiene(files) {
  const warnings = [];
  function report(file, at, rule, detail) {
    const line = files[file].slice(0, at).split("\n").length;
    warnings.push({ file, line, rule, detail });
  }
  const entries = Object.entries(files);
  const markup = entries.filter(([name]) => !name.endsWith(".css"));
  const css = entries.filter(([name]) => name.endsWith(".css")).flatMap(([file, text]) =>
    [...text.replace(/\/\*[\s\S]*?\*\//g, m => " ".repeat(m.length)).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map(m => ({ file, at: m.index + m[0].indexOf(m[1].trim()), selector: m[1].trim(), body: m[2] })));
  const definitions = new Map();
  for (const { body } of css) {
    for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)) definitions.set(m[1], m[2].trim());
  }
  const wrappers = css.filter(r => /\.console-table-wrap\b/.test(r.selector));
  const bounded = wrappers.some(r => /(?:max-)?height\s*:/.test(r.body) && /overflow(?:-y)?\s*:\s*(?:auto|scroll)/.test(r.body));
  const fixedTargets = css.filter(r => fixed.test(r.body)).map(r => r.selector);
  const tracked = markup.flatMap(([, text]) =>
    [...text.matchAll(/<table\b([^>]*)>\s*<colgroup\b/gi)].map(m => m[1]));
  const hasTable = markup.some(([, text]) => /<table\b/i.test(text));
  function declarations(file, at, selector, body) {
    const warn = (rule, detail = selector) => report(file, at, rule, detail);
    for (const [rule, pattern] of rules) if (pattern.test(body)) warn(rule);
    const className = selector.match(/\.([\w-]+)/)?.[1];
    if (fixed.test(body) && !tracked.some(attrs => className ? attrs.includes(className) : selector === "table") &&
        !css.some(r => r.selector.startsWith(selector + " ") && cell.test(r.selector) && /(?:^|[;\s])width\s*:/.test(r.body)))
      warn("blind-fixed");
    if (cell.test(selector) && /min-width\s*:/.test(body) &&
        fixedTargets.some(t => t === "table" || selector.includes(t) || /^t[dh]/.test(selector))) warn("dead-min-width");
    if (/\bth\b/.test(selector) && /position\s*:\s*sticky/.test(body)) {
      const horizontal = /(?:left|inset-inline-start)\s*:\s*0/.test(body) && !/\btop\s*:/.test(body);
      const opaque = /background(?:-color)?\s*:/.test(body) && !/background(?:-color)?\s*:\s*transparent/.test(body);
      if (!horizontal && (!bounded || !opaque)) warn("sticky-header");
    }
    if (/\bth\b|thead|header/.test(selector) &&
        /(?:^|[;\s])color\s*:\s*(?:#4a4a4a|#444\b|var\(--console-text-faint)/i.test(body)) warn("contrast");
    for (const m of body.matchAll(/var\((--console-[\w-]+)/g)) {
      if (!definitions.has(m[1]) && (m[1] === "--console-row-selected" || !body.includes(m[0] + ",")))
        warn("undefined-token", m[1]);
    }
    if (/(?:\btbody\s+)?\btr$/.test(selector) && /cursor\s*:\s*pointer/.test(body)) warn("interaction");
    if (selector.split(",").some(s => /(?:^|\s)t[dh]$/.test(s.trim())) &&
        /white-space\s*:\s*nowrap|text-align\s*:\s*left/.test(body)) warn("blanket-cell");
  }
  for (const { file, at, selector, body } of css) {
    if (table.test(selector) || /\btr$/.test(selector) || fixed.test(body) || body.includes("--console-row-selected")) declarations(file, at, selector, body);
    if (hasTable && /\.(?:console-)?(?:table-)?card(?![\w-])|\.console-table-wrap\b/.test(selector) && clipped.test(body))
      report(file, at, "containment", selector);
  }
  for (const [file, text] of markup) {
    const find = (re, fn) => { for (const m of text.matchAll(re)) fn(m); };
    find(/<[^>]*\bconsole-table-wrap\b[^>]*>/g, m => {
      if (!wrappers.some(r => scroll.test(r.body))) report(file, m.index, "containment", "missing scroll wrapper CSS");
    });
    find(/<div\b([^>]*)>\s*(?:<div[^>]*table-wrap[^>]*>\s*)?(?:<table\b|\$\{renderConsoleTable\()/gi, m => {
      if (clipped.test(m[1])) report(file, m.index, "containment", "clipped card");
    });
    find(/<table\b[^>]*>/gi, m => {
      const parent = text.slice(0, m.index).trimEnd().match(/<[^>]*>$/)?.[0] ?? "";
      if (!/table-wrap/.test(parent) && !scroll.test(parent)) report(file, m.index, "containment", "uncontained table");
    });
    find(/<(table|td|th)\b([^>]*)>/gi, m => {
      declarations(file, m.index, m[1], m[2]);
      if (/\btd\b/i.test(m[1]) && !/colspan/i.test(m[2]) && /\bexpanded-detail\b/.test(m[2]))
        report(file, m.index, "interaction", "detail needs a spanning row");
    });
    find(/<tr\b((?:=>|[^>])*)>([\s\S]*?)<\/tr>/gi, m => {
      if (click.test(m[1]) && /<button\b/i.test(m[2]))
        report(file, m.index, "interaction", "nested button on clickable row");
    });
    find(/<td\b([^>]*)>([\s\S]*?)<\/td>/gi, m => {
      if (!/colspan/i.test(m[1]) && /(?:isExpanded|expandedRow)\s*\??[?:&]|renderExpanded\w*\(/.test(m[2]))
        report(file, m.index, "interaction", "expanded content needs a spanning row");
    });
    find(/<th\b([^>]*)>([\s\S]*?)<\/th>/gi, m => {
      if (click.test(m[1]) && !/<button\b/i.test(m[2])) report(file, m.index, "interaction", "clickable header needs a button");
    });
    find(/var\(--console-row-selected\b/g, m => {
      if (!definitions.has("--console-row-selected")) report(file, m.index, "undefined-token", "--console-row-selected");
    });
  }
  return warnings;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const files = {};
  for (const name of readdirSync(root, { recursive: true })) {
    if (!/\.(?:css|html|[jt]sx?)$/.test(name) || /\.test\./.test(name)) continue;
    const path = join(root, name);
    files[relative(process.cwd(), path)] = readFileSync(path, "utf8");
  }
  const warnings = checkTableHygiene(files);
  for (const w of warnings) console.warn(`${w.file}:${w.line} [${w.rule}] ${w.detail}`);
  console.log(`Table hygiene: ${warnings.length} warnings in ${Object.keys(files).length} source files`);
  if (warnings.length && process.argv.includes("--strict")) process.exitCode = 1;
}
