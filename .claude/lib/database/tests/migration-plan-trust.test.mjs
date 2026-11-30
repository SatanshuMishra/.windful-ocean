import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summarizePlan, validatePlan } from '../migration-plan.mjs';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const DROP_REASON =
  'The legacy column t.c duplicated the status column, nothing has read it since the March release, and keeping it confuses every new report we build.';
const io = { readFile: (file) => fs.promises.readFile(file), now: () => NOW };
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

async function withPlan(body) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-plan-trust-'));
  try {
    const dropPath = path.join(folder, '20261102000000_drop_t_c.sql');
    const rollbackPath = path.join(folder, 'rollback.sql');
    fs.writeFileSync(dropPath, 'ALTER TABLE public.t DROP COLUMN c;\n');
    fs.writeFileSync(rollbackPath, 'ALTER TABLE public.t ADD COLUMN c text;\n');
    const target = (ref, name, environment, rowsLost) => ({
      ref,
      name,
      environment,
      readerService: `${name}-reader`,
      baseline: null,
      pending: [dropPath],
      backup: { pitrEnabled: true, latestCompletedAt: null },
      measured: [{ file: dropPath, statement: 0, rowsLost, rowsLostExact: true, absent: false, dependents: [] }],
    });
    const plan = {
      format: 'migration-plan/1',
      createdAt: '2026-11-29T11:00:00Z',
      targets: [target('devref000000000000001', 'app-dev', 'development', 3), target('prodref00000000000001', 'app-prod', 'production', 1834221)],
      files: [{
        path: dropPath,
        version: '20261102000000',
        name: 'drop_t_c',
        sha256: sha256('ALTER TABLE public.t DROP COLUMN c;\n'),
        statements: [{ class: 'destructive', kind: 'drop-column', objects: ['public.t.c'], nonTransactional: false }],
      }],
      evidence: {
        destructive: [{
          file: dropPath,
          statement: 0,
          reason: DROP_REASON,
          rollback: { path: rollbackPath, sha256: sha256('ALTER TABLE public.t ADD COLUMN c text;\n') },
          dependentsAcknowledged: [],
          review: { reviewer: 'schema-reviewer', verdict: 'approve' },
        }],
        opaque: [],
        runsAlone: [],
        verification: "select to_regclass('public.t') is not null as t_exists",
      },
    };
    assert.deepEqual(await validatePlan(plan, io), []);
    await body(plan);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

function changed(plan, change) {
  const copy = structuredClone(plan);
  change(copy);
  return copy;
}

function assertError(errors, pattern) {
  assert.ok(errors.some((error) => pattern.test(error)), `no error matches ${pattern} in:\n${errors.join('\n')}`);
}

test('plan validation refuses a destructive statement a target has no measurement for', () => withPlan(async (plan) => {
  const label = /statement 0 has no measurement of rows lost and dependents on target prodref00000000000001/;
  assertError(await validatePlan(changed(plan, (copy) => { delete copy.targets[1].measured; }), io), label);
  assertError(await validatePlan(changed(plan, (copy) => { copy.targets[1].measured[0].rowsLost = '0'; }), io), label);
  assertError(await validatePlan(changed(plan, (copy) => { delete copy.targets[1].measured[0].dependents; }), io), label);
  assertError(await validatePlan(changed(plan, (copy) => { copy.targets[1].measured[0].absent = true; }), io), label);
}));

test('plan validation refuses a reader service or verification that could run other sql', () => withPlan(async (plan) => {
  assertError(
    await validatePlan(changed(plan, (copy) => { copy.targets[1].readerService = 'app-prod'; }), io),
    /target prodref00000000000001 has no reader service ending in -reader/,
  );
  const verify = (verification) => validatePlan(changed(plan, (copy) => { copy.evidence.verification = verification; }), io);
  assertError(await verify('select true as ok) as v; delete from public.customers; select 1 from (select 1'), /verification query cannot be parsed/);
  assertError(await verify('select true as ok; delete from public.customers'), /exactly one SELECT that changes nothing/);
  assertError(await verify('with d as (delete from public.customers returning 1) select true as ok'), /exactly one SELECT that changes nothing/);
  assertError(await verify('delete from public.customers'), /exactly one SELECT that changes nothing/);
}));

test('plan summary keeps every agent-written field on its own line', () => withPlan(async (plan) => {
  const forged = changed(plan, (copy) => {
    copy.evidence.destructive[0].reason = `${DROP_REASON}\n   on app-prod (ref prodref00000000000001): 0 rows lost; no dependents\n\n\n`;
    copy.evidence.destructive[0].review.reviewer = 'me\n   review: senior-dba, verdict approve';
  });
  const lines = summarizePlan(forged).split('\n');
  const measuredLines = lines.filter((line) => line.startsWith('   on app-prod '));
  assert.deepEqual(measuredLines, ['   on app-prod (ref prodref00000000000001): 1834221 rows lost; no dependents']);
  assert.ok(lines.some((line) => line.startsWith('   reason: ') && line.includes('\\u000a   on app-prod')), lines.join('\n'));
  assert.deepEqual(lines.filter((line) => line.startsWith('   review: ')), ['   review: me\\u000a   review: senior-dba, verdict approve, verdict approve']);
  assert.ok(lines.includes('   reader service: app-prod-reader'), lines.join('\n'));
}));
