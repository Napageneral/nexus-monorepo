import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import registry from './canonical-vocabulary.json' with { type: 'json' };
import { review } from './lint-canonical-vocabulary.mjs';

function suggestions(text, path = 'design.md') {
  return review(path, 1, text).map(row => row.suggestion);
}

test('registry bytes match MoonSleep #8947 at bc010ddd26', () => {
  const bytes = readFileSync(new URL('./canonical-vocabulary.json', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '65e63f26048fcaaad28116fb74af98c55396fdefcb1fec2b4135cf9a32f23021');
});

for (const [term, use] of Object.entries({
  Channel: 'Conversation', Loop: 'Task', 'Facet definition': 'Property definition',
  'Facet attachment': 'Property value', Assignment: 'Allocation',
})) {
  test(`${term} suggests ${use} once`, () => {
    assert.deepEqual(suggestions(term + ' ' + use), [use]);
  });
}

for (const name of [
  'Entity', 'Contact', 'Place', 'Record', 'Observation', 'Commitment', 'Canonical Object',
  'Resource', 'Specification', 'Member', 'Terms', 'Activity', 'Event', 'Case', 'Grant', 'Task', 'Agreement',
]) {
  test(`${name} remains guidance only`, () => {
    assert.ok(registry.clarifications[name].length);
    assert.deepEqual(suggestions(name), []);
  });
}

test('Task advice carries state and closure constraints', () => {
  const [task] = review('new.ts', 5, 'pendingLoop');
  assert.match(task.warning, /only to MoonSleep native communication_state/);
  assert.match(task.warning, /withdrawn only in closure_basis\.resolution/);
  assert.match(task.scope, /Customer Service retains Loop/);
  assert.deepEqual(registry.renames.Loop.states, ['open', 'closed', 'superseded', 'withdrawn']);
});

for (const [path, line, expected = []] of [
  ['schema.sql', 'CREATE TABLE inbox_channels (pending_loop text)', ['Conversation', 'Task']],
  ['schema.sql', 'CREATE VIEW payment_assignments_v AS SELECT 1', ['Allocation']],
  ['schema.sql', 'SELECT * FROM public.channels JOIN communication_loops_v JOIN new_loops_v', ['Task']],
  ['schema.sql', 'SELECT communication_loop_id, supersedes_communication_loop_id FROM communication_loop_channels'],
  ['schema.sql', 'FOR i IN 1..10 LOOP -- begin'],
  ['schema.sql', 'END LOOP;'],
  ['schema.sql', 'LOOP'],
  ['schema.sql', 'inventory_channels, commerce_channel_orders, marketplace_channels, cross_channel_dispatch_routing'],
  ['schema.sql', 'channels_v_extra, facet_attachments_v2, assignments_v_next', ['Conversation', 'Property value', 'Allocation']],
  ['schema.sql', 'ops_portal_role_assignment, experiment_checkout_assignment, payment_assignment', ['Allocation']],
  ['code.py', 'class MessageChannel: pass', ['Conversation']],
  ['code.py', 'draft_facet_definition = FacetAttachment()', ['Property definition', 'Property value']],
  ['code.py', 'event_loop = asyncio.get_running_loop()'],
  ['code.go', 'type APIChannelResult struct { PendingLoops []Loop }', ['Conversation', 'Task', 'Task']],
  ['code.go', 'func fetchFacetAttachmentsByID() {}', ['Property value']],
  ['openapi.yaml', 'operationId: channels.participants.get'],
  ['openapi.yaml', 'operationId: channels.unapproved', ['Conversation']],
  ['openapi.yaml', 'description: Facet definitions and payment assignments', ['Property definition', 'Allocation']],
  ['code.ts', 'contactassignment, placeassignment, contactAssignment, place_assignment, staffAssignment'],
  ['code.ts', 'roleAssignment, permissionAssignments, rbac_assignment, experimentAssignment'],
  ['code.ts', 'type Result = Record<string, Event>'],
  ['code.ts', 'channels.list(), loops.fresh(), loops.transition()', ['Task']],
  ['code.ts', 'experiment_channel, experiment_a_assignment, permission_assignment', ['Conversation']],
  ['lib/experiments/assignment.ts', 'function getAssignment() {}'],
  ['group-membership-history.test.ts', 'assignment_id: "assignment-manager"'],
  ['permissions.ts', 'const active = hasMembershipAssignment(group)'],
  ['auth/rbac/access.ts', 'interface Assignment {}'],
  ['apps/CustomerServicePanel.tsx', '<span>Loops</span>'],
  ['packages/apps/moonsleep-customer-operations/app/jobs/watch.ts', 'loopsTouched'],
  ['src/api/internal-jobs/moonsleep-customer-loops-contract.ts', 'MOONSLEEP_LOOP_SUBJECT'],
  ['src/ops/customer_operations/jobs.py', 'open_loop()'],
  ['customer-ops-agent-feed.sql', 'customer_ops_agent_feed_loop_idx'],
  ['src/cli/update-cli.ts', 'channel: opts.channel'],
  ['scripts/operate-customer-intake.py', 'LOOP_EVENT_OBSERVATION'],
  ['scripts/test_customer_service_page.py', 'open_loops'],
  ['domains/marketplace_channels.py', 'source_channel, message_channel', ['Conversation']],
  ['creativeCalendar/monthGrid.ts', 'channel, sales_channel'],
  ['code.tsx', '<span>Sales channel</span><span>Channel</span><p>Open Loops</p>', ['Conversation', 'Task']],
  ['docs/language.md', 'A Loop tracks a customer matter'],
  ['docs/systems/customer-service/language.md', 'A new Loop. Facet attachment', ['Property value']],
  ['docs/customer-comms/work.md', 'A new Loop'],
  ['new.md', 'Customer Service calls this a Loop. A new Loop', ['Task']],
  ['new.md', "A customer’s open matter is a Loop"],
  ['new.md', 'file, email and photo attachments, search facet definitions, catalog facet definition'],
  ['new.md', 'Facet definitions, FACET-ATTACHMENT, facetDefinition, facetattachment',
    ['Property definition', 'Property value', 'Property definition', 'Property value']],
  ['new.md', 'Sales, Channel. "Role assignment". Reassignment. Channel orders.', ['Conversation']],
  ['new.md', 'sales channels, acquisition channel, marketing channel, provider channel ID, release channels'],
  ['new.md', 'staff assignment, legal assignment, experiment assignment, task assignment'],
  ['new.md', 'loopback, channeling, subchannel, reassignment, facet, attachment, facetAttachmentish'],
  ['new.md', 'SQL CASE, GRANT SELECT, referral Member, async Task, agents.conversations.list'],
]) {
  test(`${path} — ${line}`, () => assert.deepEqual(suggestions(line, path), expected));
}

test('every protected identifier, view, context and known method is silent', () => {
  for (const name of [...registry.protected_identifiers, ...registry.compatibility_views]) {
    assert.deepEqual(suggestions(`SELECT public."${name}"`, 'read.sql'), [], name);
  }
  for (const [name, methods] of Object.entries(registry.methods)) {
    for (const method of methods) assert.deepEqual(suggestions(name + '.' + method), []);
  }
  for (const [term, rule] of Object.entries(registry.renames)) {
    for (const word of rule.allow_before ?? []) assert.deepEqual(suggestions(word + ' ' + term), [], word);
    for (const word of rule.allow_after ?? []) assert.deepEqual(suggestions(term + ' ' + word), [], word);
  }
});

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'vocabulary-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = join(import.meta.dirname, 'lint-canonical-vocabulary.mjs');
  return {
    cwd,
    write: (path, data) => writeFileSync(join(cwd, path), data),
    git: (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', ...args], { cwd }),
    run(status, ...args) {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
      assert.equal(result.status, status, result.stderr);
      return result.stdout;
    },
  };
}

test('whole paths deduplicate, skip binary, symlinks and dependencies, and never emit source lines', t => {
  const { cwd, write, run } = fixture(t);
  mkdirSync(join(cwd, 'node_modules'));
  write('node_modules/x', 'Channel');
  write('b.md', 'Sales channels, role assignment');
  write('a.sql', "SELECT 'private fixture',\n  payment_assignment;");
  write('binary', '\0Channel');
  symlinkSync('a.sql', join(cwd, 'link'));
  const report = run(0, '--json', '.', 'a.sql');
  assert.equal(report, run(1, '--strict', '--json', 'b.md', 'a.sql'));
  assert.ok(!report.includes('private fixture'));
  const { findings, suppressed } = JSON.parse(report);
  assert.deepEqual(suppressed, { context: 2 });
  assert.deepEqual(findings.map(r => [r.path, r.line, r.column, r.match]), [['a.sql', 2, 11, 'assignment']]);
  assert.match(run(0, 'a.sql'), /a.sql:2:11: assignment → Allocation/);
  assert.equal(readFileSync(join(cwd, 'a.sql'), 'utf8'), "SELECT 'private fixture',\n  payment_assignment;");
  run(0, '--strict', 'b.md');
  run(2, 'missing');
  run(2, '--diff', 'HEAD', 'a.sql');
  run(2, '--diff=--output=unexpected');
});

test('diff counts added lines only and preserves index, quoted names and line numbers', t => {
  const { git, write, run } = fixture(t);
  git('init', '-q');
  const file = 'draft "notes".md';
  write(file, 'Loop\nAssignment\nsame\nsame\nsame\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  write(file, 'Loop\n++ Channel\nsame\nsame\nsame\nFacet definition');
  git('add', '.');
  write('untracked', 'Assignment');
  const index = git('diff', '--cached');
  const report = run(0, '--json');
  assert.deepEqual(JSON.parse(report).findings.map(r => [r.path, r.line, r.column, r.term]),
    [[file, 2, 4, 'Channel'], [file, 6, 1, 'Facet definition']]);
  assert.deepEqual(git('diff', '--cached'), index);
  git('commit', '-qm', 'proposal');
  for (const range of ['HEAD~1..HEAD', 'HEAD~1...HEAD']) {
    assert.equal(run(1, '--json', '--strict', '--diff', range), report);
  }
  assert.deepEqual(JSON.parse(run(0, '--json', '--strict')).findings, []);
  run(2, '--diff', 'missing-revision');
});
