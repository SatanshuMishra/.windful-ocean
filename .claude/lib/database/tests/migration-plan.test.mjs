import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planSha256, summarizePlan, validatePlan } from '../migration-plan.mjs';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const FRESH_BACKUP = '2026-11-29T03:00:00Z';
const STALE_BACKUP = '2026-11-27T03:00:00Z';

const DROP_REASON =
  'The legacy column t.c duplicated the status column, nothing has read it since the March release, and keeping it confuses every new report we build.';
const VERIFICATION = "SELECT NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 't' AND column_name = 'c') AS c_dropped";

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

const io = { readFile: (file) => fs.promises.readFile(file), now: () => NOW };

async function withFolder(body) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-plan-'));
  try {
    await body(folder);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

function writeSql(folder, name, text) {
  const file = path.join(folder, name);
  fs.writeFileSync(file, text);
  return { path: file, sha256: sha256(text) };
}

function migration(folder, version, name, text, statements) {
  const written = writeSql(folder, `${version}_${name}.sql`, text);
  return { path: written.path, version, name, sha256: written.sha256, statements };
}

function completePlan(folder) {
  const notes = migration(folder, '20261101000000', 'create_notes', 'CREATE TABLE public.notes (body text);\n', [
    { class: 'plain', kind: 'create-table', objects: ['public.notes'], nonTransactional: false },
  ]);
  const drop = migration(folder, '20261102000000', 'drop_t_c', 'ALTER TABLE public.t DROP COLUMN c;\n', [
    { class: 'destructive', kind: 'drop-column', objects: ['public.t.c'], nonTransactional: false },
  ]);
  const index = migration(
    folder,
    '20261103000000',
    'index_notes',
    'CREATE INDEX CONCURRENTLY notes_body ON public.notes (body);\n',
    [{ class: 'non-transactional', kind: 'create-index-concurrently', objects: ['public.notes'], nonTransactional: true }],
  );
  const rollback = writeSql(folder, 'rollback_drop_t_c.sql', 'ALTER TABLE public.t ADD COLUMN c text;\n');
  const all = [notes.path, drop.path, index.path];
  const target = (ref, name, environment, rowsLost, rowsLostExact, dependents) => ({
    ref,
    name,
    environment,
    readerService: `${name}-reader`,
    baseline: null,
    pending: all,
    backup: { pitrEnabled: false, latestCompletedAt: FRESH_BACKUP },
    measured: [{ file: drop.path, statement: 0, rowsLost, rowsLostExact, absent: false, dependents }],
  });
  return {
    format: 'migration-plan/1',
    createdAt: '2026-11-29T11:00:00Z',
    targets: [
      target('devref000000000000001', 'app-dev', 'development', 3, true, []),
      target('prodref00000000000001', 'app-prod', 'production', 1200, false, [
        { kind: 'view', name: 'public.t_summary', possible: false },
      ]),
      {
        ...target('prodref00000000000002', 'app-prod-eu', 'production', 40, true, [
          { kind: 'function', name: 'public.report_t', possible: true },
        ]),
        baseline: '20261101000000',
        pending: [drop.path, index.path],
      },
    ],
    files: [notes, drop, index],
    evidence: {
      destructive: [
        {
          file: drop.path,
          statement: 0,
          reason: DROP_REASON,
          rollback,
          dependentsAcknowledged: ['public.t_summary', 'public.report_t'],
          review: { reviewer: 'schema-reviewer', verdict: 'approve' },
        },
      ],
      opaque: [],
      runsAlone: [],
      verification: VERIFICATION,
    },
  };
}

function changed(plan, change) {
  const copy = structuredClone(plan);
  change(copy);
  return copy;
}

function addFile(folder, plan, version, name, text, statements) {
  const file = migration(folder, version, name, text, statements);
  return changed(plan, (copy) => {
    copy.files.push(file);
    copy.targets[0].pending.push(file.path);
  });
}

function assertOneErrorMatches(errors, patterns) {
  assert.ok(
    errors.some((error) => patterns.every((pattern) => pattern.test(error))),
    `no error matches ${patterns.join(' and ')} in:\n${errors.join('\n')}`,
  );
}

const escaped = (text) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

test('plan validation accepts a complete plan', () => withFolder(async (folder) => {
  assert.deepEqual(await validatePlan(completePlan(folder), io), []);
}));

test('plan validation refuses a refused statement whatever its evidence', () => withFolder(async (folder) => {
  const plan = completePlan(folder);
  const fullEvidence = (file) => (copy) => {
    copy.evidence.destructive.push({ ...copy.evidence.destructive[0], file, statement: 0, reason: `${DROP_REASON} auth` });
  };

  const refusedPlan = addFile(folder, plan, '20261104000000', 'drop_auth', 'DROP SCHEMA auth;\n', [
    { class: 'refused', kind: 'drop-schema', objects: ['auth'], nonTransactional: false },
  ]);
  const refusedFile = refusedPlan.files.at(-1).path;
  const refused = await validatePlan(changed(refusedPlan, fullEvidence(refusedFile)), io);
  assertOneErrorMatches(refused, [escaped(`${refusedFile} statement 0`), /cannot go through a plan/]);

  const beginPlan = addFile(folder, plan, '20261105000000', 'begin', 'BEGIN;\n', [
    { class: 'transaction-control', kind: 'begin', objects: [], nonTransactional: false },
  ]);
  const begin = await validatePlan(beginPlan, io);
  assertOneErrorMatches(begin, [escaped(`${beginPlan.files.at(-1).path} statement 0`), /cannot go through a plan/]);

  const crowdedPlan = addFile(
    folder,
    plan,
    '20261106000000',
    'crowded_index',
    'CREATE TABLE public.tags (name text);\nCREATE INDEX CONCURRENTLY tags_name ON public.tags (name);\n',
    [
      { class: 'plain', kind: 'create-table', objects: ['public.tags'], nonTransactional: false },
      { class: 'non-transactional', kind: 'create-index-concurrently', objects: ['public.tags'], nonTransactional: true },
    ],
  );
  const crowded = await validatePlan(crowdedPlan, io);
  assertOneErrorMatches(crowded, [escaped(`${crowdedPlan.files.at(-1).path} statement 1`), /cannot go through a plan/]);

  const brokenPlan = addFile(folder, plan, '20261107000000', 'broken', 'DROP TABLE;\n', []);
  const broken = await validatePlan(brokenPlan, io);
  assertOneErrorMatches(broken, [escaped(brokenPlan.files.at(-1).path), /cannot be parsed/, /cannot go through a plan/]);
}));

test('plan validation refuses a destructive statement without full evidence', () => withFolder(async (folder) => {
  const plan = completePlan(folder);
  const dropFile = plan.files[1].path;
  const label = escaped(`${dropFile} statement 0`);
  const withEvidence = (change) => changed(plan, (copy) => change(copy.evidence.destructive[0], copy));

  const noEntry = await validatePlan(changed(plan, (copy) => { copy.evidence.destructive = []; }), io);
  assertOneErrorMatches(noEntry, [label, /no evidence entry/]);

  const short = await validatePlan(withEvidence((entry) => { entry.reason = 'Column t.c is unused now.'; }), io);
  assertOneErrorMatches(short, [label, /reason has 5 words/]);

  const unnamed = await validatePlan(withEvidence((entry) => {
    entry.reason =
      'This legacy column duplicated the status column and nothing has read it since the March release so it can go now.';
  }), io);
  assertOneErrorMatches(unnamed, [label, /reason does not name t\.c/]);

  const missingRollback = await validatePlan(withEvidence((entry) => {
    entry.rollback = { path: path.join(folder, 'absent_rollback.sql'), sha256: entry.rollback.sha256 };
  }), io);
  assertOneErrorMatches(missingRollback, [label, /rollback file .* is missing/]);

  fs.writeFileSync(plan.evidence.destructive[0].rollback.path, 'ALTER TABLE public.t ADD COLUMN c int;\n');
  const changedRollback = await validatePlan(plan, io);
  assertOneErrorMatches(changedRollback, [label, /rollback file .* changed/]);
  fs.writeFileSync(plan.evidence.destructive[0].rollback.path, 'ALTER TABLE public.t ADD COLUMN c text;\n');

  const unacknowledged = await validatePlan(withEvidence((entry) => {
    entry.dependentsAcknowledged = ['public.t_summary'];
  }), io);
  assertOneErrorMatches(unacknowledged, [label, /dependent public\.report_t is not acknowledged/]);

  const noReview = await validatePlan(withEvidence((entry) => { delete entry.review; }), io);
  assertOneErrorMatches(noReview, [label, /no review/]);

  const rejected = await validatePlan(withEvidence((entry) => {
    entry.review = { reviewer: 'schema-reviewer', verdict: 'reject' };
  }), io);
  assertOneErrorMatches(rejected, [label, /verdict "reject", not approve/]);

  const opaquePlan = addFile(folder, plan, '20261108000000', 'archive', 'SELECT public.f();\n', [
    { class: 'opaque', kind: 'select', objects: ['public.f'], nonTransactional: false },
  ]);
  const opaque = await validatePlan(opaquePlan, io);
  assertOneErrorMatches(opaque, [escaped(`${opaquePlan.files.at(-1).path} statement 0`), /opaque and has no reason/]);
}));

test('plan validation refuses changed files, bad order, missing backup and missing verification', () => withFolder(async (folder) => {
  const plan = completePlan(folder);
  const notesFile = plan.files[0].path;

  fs.writeFileSync(notesFile, 'CREATE TABLE public.notes (body text, extra int);\n');
  assertOneErrorMatches(await validatePlan(plan, io), [escaped(notesFile), /changed since its sha256 was recorded/]);
  fs.rmSync(notesFile);
  assertOneErrorMatches(await validatePlan(plan, io), [escaped(notesFile), /is missing/]);
  fs.writeFileSync(notesFile, 'CREATE TABLE public.notes (body text);\n');

  const reordered = changed(plan, (copy) => { copy.targets = [copy.targets[1], copy.targets[0], copy.targets[2]]; });
  assertOneErrorMatches(await validatePlan(reordered, io), [/development target devref000000000000001 comes after production target/]);

  const noBackup = changed(plan, (copy) => {
    copy.targets[2].backup = { pitrEnabled: false, latestCompletedAt: STALE_BACKUP };
  });
  assertOneErrorMatches(await validatePlan(noBackup, io), [/target prodref00000000000002 .*neither point-in-time recovery nor a completed backup/]);

  const noVerification = changed(plan, (copy) => { delete copy.evidence.verification; });
  assert.deepEqual(await validatePlan(noVerification, io), ['the plan has no verification query']);

  const noTargets = changed(plan, (copy) => { copy.targets = []; });
  assertOneErrorMatches(await validatePlan(noTargets, io), [/the plan has no targets/]);

  const twice = changed(plan, (copy) => { copy.targets.push(structuredClone(copy.targets[1])); });
  assertOneErrorMatches(await validatePlan(twice, io), [/target prodref00000000000001 is listed twice/]);

  const unknownFormat = changed(plan, (copy) => { copy.format = 'migration-plan/2'; });
  assertOneErrorMatches(await validatePlan(unknownFormat, io), [/format is "migration-plan\/2", not migration-plan\/1/]);
}));

test('plan summary names every database, file and destructive statement', () => withFolder(async (folder) => {
  const plan = completePlan(folder);
  const [notes, drop, index] = plan.files.map((file) => file.path);
  const lines = summarizePlan(plan).split('\n');
  const position = (text) => {
    const found = lines.findIndex((line) => line.includes(text));
    assert.notEqual(found, -1, `summary is missing: ${text}\n${lines.join('\n')}`);
    return found;
  };

  const dev = position('app-dev (ref devref000000000000001, development)');
  const prod = position('app-prod (ref prodref00000000000001, production)');
  const prodEu = position('app-prod-eu (ref prodref00000000000002, production)');
  assert.ok(dev < prod && prod < prodEu);
  assert.equal(lines[dev + 1], `   pending: ${notes}, ${drop}, ${index}`);
  assert.equal(lines[dev + 2], '   baseline: none');
  assert.equal(lines[prod + 1], `   pending: ${notes}, ${drop}, ${index}`);
  assert.equal(lines[prod + 2], '   baseline: none');
  assert.equal(lines[prodEu + 1], `   pending: ${drop}, ${index}`);
  assert.equal(lines[prodEu + 2], '   baseline: 20261101000000');

  const destructive = position(`${drop} statement 0: drop-column public.t.c`);
  assert.ok(destructive > prodEu);
  position(`reason: ${DROP_REASON}`);
  position(`rollback: ${plan.evidence.destructive[0].rollback.path}`);
  position('on app-dev (ref devref000000000000001): 3 rows lost; no dependents');
  position('on app-prod (ref prodref00000000000001): at most 1200 rows lost (upper bound); dependents: view public.t_summary');
  position('on app-prod-eu (ref prodref00000000000002): 40 rows lost; dependents: function public.report_t (possible)');
  position('review: schema-reviewer, verdict approve');

  const firstFile = position(`1. ${notes} (version 20261101000000, create_notes, sha256 ${plan.files[0].sha256})`);
  const secondFile = position(`2. ${drop}`);
  const thirdFile = position(`3. ${index}`);
  assert.ok(destructive < firstFile && firstFile < secondFile && secondFile < thirdFile);
  assert.ok(position(VERIFICATION) > thirdFile);
  const backups = position('Backups:');
  assert.ok(position(`- app-dev (ref devref000000000000001): point-in-time recovery off, latest completed backup ${FRESH_BACKUP}`) > backups);
  assert.ok(position(`- app-prod (ref prodref00000000000001): point-in-time recovery off, latest completed backup ${FRESH_BACKUP}`) > backups);
  assert.ok(position(`- app-prod-eu (ref prodref00000000000002): point-in-time recovery off, latest completed backup ${FRESH_BACKUP}`) > backups);
}));

test('plan digest is the sha256 of the plan file bytes', () => withFolder(async (folder) => {
  const planFile = path.join(folder, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(completePlan(folder), null, 2));
  const bytes = fs.readFileSync(planFile);

  const digest = planSha256(bytes);

  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, crypto.createHash('sha256').update(bytes).digest('hex'));
  const edited = Buffer.from(bytes);
  edited[edited.length - 1] = edited[edited.length - 1] ^ 1;
  assert.notEqual(planSha256(edited), digest);
}));
