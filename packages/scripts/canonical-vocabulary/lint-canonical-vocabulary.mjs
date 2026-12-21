import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import registry from './canonical-vocabulary.json' with { type: 'json' };

const protectedNames = new Set([...registry.protected_identifiers, ...registry.compatibility_views]);
const rules = Object.keys(registry.renames);
const key = name => name.toLowerCase().replace(/[ \t_-]/g, '').replace(/s$/, '');
const names = new Map(rules.map(name => [key(name), name]));
const forms = rules.map(name => name.replace(' ', '[ \\t_-]*')).join('|');
const camel = '(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])';
const boundary = new RegExp(camel, 'g');
// Case-fold only the terms. The surrounding camel and acronym boundaries need case.
const matches = new RegExp(
  `(?:(?<![A-Za-z0-9])|${camel})(?i:(?:${forms})s?)(?:(?![A-Za-z0-9])|${camel})`, 'g'
);

function words(text) {
  return text.replace(boundary, ' ').toLowerCase().replace(/[-_\s]+/g, ' ').trim();
}

// The registry uses * for arbitrary text, including nested path components.
function glob(pattern) {
  return new RegExp('^' + pattern.split('*').map(RegExp.escape).join('.*') + '$');
}

const guards = new Map(rules.map(term => {
  const rule = registry.renames[term];
  return [term, {
    identifiers: (rule.allow_identifiers ?? []).map(glob),
    paths: (rule.allow_paths ?? []).map(path => glob('*/' + path)),
    before: rule.allow_before && new RegExp('\\b(?:' + rule.allow_before.map(RegExp.escape).join('|') + ')$'),
    after: rule.allow_after && new RegExp('^(?:' + rule.allow_after.map(RegExp.escape).join('|') + ')\\b'),
  }];
}));

function suppression(path, line, match, term) {
  const guard = guards.get(term);
  const start = match.index;
  const end = start + match[0].length;
  const before = line.slice(Math.max(0, start - 128), start);
  const after = line.slice(end, end + 128);
  const identifier = (before.match(/\w*$/)[0] + match[0] + after.match(/^\w*/)[0]).toLowerCase();
  if (protectedNames.has(identifier) || guard.identifiers.some(re => re.test(identifier))) return 'identifier';
  if (guard.paths.some(re => re.test('/' + path))) return 'path';
  const prefix = words(before.slice(-64));
  if (guard.before?.test(prefix) || guard.after?.test(words(after.slice(0, 64)))) return 'context';

  if (term === 'Channel' && /(^|[/_.-])(?:update|release)[_-]cli[.]/i.test(path)) return 'path';
  if (term === 'Channel' && /(^|[/_.-])(?:marketplace[_-]channels|cross[_-]channel[_-]fulfillment|creative[_-]?calendar)(?:[/_.-]|$)/i.test(path)
      && /^(?:source_)?channels?$/.test(identifier))
    return 'path';
  if (term === 'Assignment' && (/\bmembership$/.test(prefix)
      || /(^|\/)group-membership[-.]/.test(path))) return 'context';

  if (term === 'Loop') {
    // The same Customer Service workflow lives under different names in Nex and the umbrella.
    if (/(^|\/)moonsleep-customer-/i.test(path)
        || /(^|[/_.-])customer[_-](?:service|intake|ops|operations)(?:[/_.-]|$)/i.test(path)
        || /\bcustomer operations$/.test(prefix)) return 'customer';
    if (registry.renames.Loop.policy.some(file => ('/' + path).endsWith('/' + file)) && /customer/i.test(line))
      return 'customer';
    if (/\bcustomer(?: service|['’]s)? (?:open )?matter (?:is|as) a$/.test(prefix)
        || /\bcustomer service\b[^,.;]*$/i.test(before.slice(-48))) return 'customer';
    if ((path.endsWith('.sql') || match[0] === 'LOOP') && /^loop$/i.test(match[0])
        && /^\s*(?:--.*)?$/.test(after) && (!before.trim() || /\b(for|while|in|select)\b/i.test(before)))
      return 'sql';
  }
  if (identifier === 'channels' && /\b(from|join)\s+(?:\w+\.)?$/i.test(before)) return 'sql';
  const method = after.match(/^\.(\w+(?:\.\w+)*)/)?.[1];
  if (registry.methods[match[0]]?.includes(method)) return 'method';
}

export function review(path, number, line, suppressed = {}) {
  if (!/channel|loop|facet|assignment/i.test(line)) return [];
  const findings = [];
  for (const match of line.matchAll(matches)) {
    const term = names.get(key(match[0]));
    const reason = suppression(path, line, match, term);
    if (reason) {
      suppressed[reason] = (suppressed[reason] ?? 0) + 1;
      continue;
    }
    const rule = registry.renames[term];
    findings.push({
      path, line: number, column: match.index + 1, match: match[0], term,
      suggestion: rule.use, scope: rule.scope, warning: rule.warning,
    });
  }
  return findings;
}

const self = 'packages/scripts/canonical-vocabulary/';
function excluded(path) {
  return ('/' + path).includes('/' + self) || /(^|\/)(\.git|node_modules)(\/|$)/.test(path);
}

function* files(paths) {
  const seen = new Set();
  function* visit(path) {
    if (seen.has(path) || excluded(path)) return;
    seen.add(path);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) yield* visit(join(path, name));
    } else if (stat.isFile()) {
      const bytes = readFileSync(path);
      if (bytes.subarray(0, 8000).includes(0)) return;
      const label = relative('.', path).split(sep).join('/');
      let number = 0;
      for (const line of bytes.toString().split('\n')) yield [label, ++number, line];
    }
  }
  for (const path of paths.map(p => resolve(p)).sort()) yield* visit(path);
}

function* additions(revision) {
  if (!revision || revision.startsWith('-')) throw new Error('Expected a Git revision or range');
  const patch = execFileSync('git', [
    '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color',
    '--no-relative', '--unified=0', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/',
    '--output-indicator-new=+', revision, '--',
  ], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  let path, number;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      path = number = undefined;
    } else if (!number && line.startsWith('+++ ')) {
      const name = line.slice(4).replace(/\t$/, '');
      path = (name.startsWith('"') ? JSON.parse(name) : name).slice(2);
    } else if (line.startsWith('@@ ')) {
      number = Number(line.match(/^@@ -[\d,]+ \+(\d+)/)[1]);
    } else if (number && line.startsWith('+')) {
      if (path && !excluded(path)) yield [path, number, line.slice(1)];
      number++;
    } else if (number && line.startsWith(' ')) {
      number++;
    }
  }
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    diff: { type: 'string' }, json: { type: 'boolean' }, strict: { type: 'boolean' },
  } });
  if (positionals.length && values.diff !== undefined) throw new Error('Choose paths or --diff');
  const rows = positionals.length ? files(positionals) : additions(values.diff ?? 'HEAD');
  const report = { findings: [], suppressed: {} };
  for (const [path, number, line] of rows) {
    for (const item of review(path, number, line, report.suppressed)) {
      report.findings.push(item);
      if (!values.json) {
        console.log(`${path}:${number}:${item.column}: ${item.match} → ${item.suggestion} — ${item.scope} ${item.warning ?? ''}`.trim());
      }
    }
  }
  if (values.json) console.log(JSON.stringify(report));
  else console.log(`${report.findings.length} vocabulary finding(s)`);
  if (values.strict && report.findings.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
