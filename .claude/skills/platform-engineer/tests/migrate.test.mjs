import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizePlan } from '../../../lib/database/migration-plan.mjs';
import { main } from '../scripts/migrate.mjs';

const TOKEN = `sbp_${'M4rT7qZ2wK9xL5nV'}`;
const NOW = '2026-11-29T12:00:00.000Z';
const DEV_REF = 'devprojectrefaaaaaaa';
const PROD_REF = 'prodprojectrefaaaaaa';
const DEV_READER = 'app-dev-reader';
const PROD_READER = 'app-prod-reader';
const V1 = '20261101000000';
const V2 = '20261102000000';
const V3 = '20261103000000';
const CREATE_U = 'create table public.u (id bigint primary key)';
const DROP_C = 'alter table public.t drop column c';
const CREATE_W = 'create table public.w (id int)';
const INDEX_T = 'create index concurrently i on public.t (a)';
const HISTORY_INSERT = 'insert into supabase_migrations.schema_migrations (version, name, statements) values';
const BACKUPS = Object.freeze({
  pitr_enabled: false,
  walg_enabled: true,
  backups: [
    { status: 'COMPLETED', inserted_at: '2026-11-28T06:00:00.000Z', is_physical_backup: true },
    { status: 'FAILED', inserted_at: '2026-11-29T09:00:00.000Z', is_physical_backup: true },
    { status: 'COMPLETED', inserted_at: '2026-11-29T06:00:00.000Z', is_physical_backup: true },
  ],
});
const BACKUP_STATE = Object.freeze({ pitrEnabled: false, latestCompletedAt: '2026-11-29T06:00:00.000Z' });
const COLUMN_DEPENDENTS = Object.freeze([
  { kind: 'function', name: 'public.report_codes()', possible: true },
  { kind: 'view', name: 'public.t_summary', possible: false },
]);
const DROP_C_REASON =
  'The column t.c held a legacy copy of the customer code that the application stopped reading in release forty two, and keeping it costs storage and confuses every reader of the schema.';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function writer() {
  const chunks = [];
  return { write: (chunk) => chunks.push(String(chunk)) > 0, text: () => chunks.join('') };
}

function psqlStubSource(rulesPath, logPath) {
  return [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "const sql = args[args.indexOf('-c') + 1];",
    "const service = (args.find((arg) => arg.startsWith('service=')) || '').slice('service='.length);",
    `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ service, sql, args }) + '\\n');`,
    `const rules = JSON.parse(fs.readFileSync(${JSON.stringify(rulesPath)}, 'utf8'));`,
    'const rule = rules.find((candidate) => (!candidate.service || candidate.service === service) && sql.includes(candidate.contains));',
    "if (!rule) { process.stderr.write('psql stub: no answer\\n'); process.exit(3); }",
    "if (rule.stdout !== undefined) process.stdout.write(rule.stdout + '\\n');",
    "if (rule.stderr !== undefined) process.stderr.write(rule.stderr + '\\n');",
    'process.exit(rule.status || 0);',
    '',
  ].join('\n');
}

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  const repo = join(dir, 'repo');
  const migrations = join(repo, 'supabase', 'migrations');
  for (const folder of [home, bin, migrations, join(repo, 'rollback')]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(home, '.pg_service.conf'), `[${DEV_READER}]\nhost=db.${DEV_REF}.supabase.co\n\n[${PROD_READER}]\nhost=db.${PROD_REF}.supabase.co\n`);
  const rulesPath = join(dir, 'psql-rules.json');
  const psqlLog = join(dir, 'psql.log');
  writeFileSync(join(bin, 'security'), `#!/bin/sh\nprintf '%s\\n' '${TOKEN}'\n`);
  writeFileSync(join(bin, 'psql'), psqlStubSource(rulesPath, psqlLog));
  chmodSync(join(bin, 'security'), 0o755);
  chmodSync(join(bin, 'psql'), 0o755);
  return {
    home,
    bin,
    repo,
    migrations,
    psqlLog,
    evidencePath: join(repo, 'evidence.json'),
    planPath: join(repo, 'plan.json'),
    rollbackPath: join(repo, 'rollback', `${V2}_drop_c.down.sql`),
    file: (version, name) => join(migrations, `${version}_${name}.sql`),
    setRules: (rules) => writeFileSync(rulesPath, JSON.stringify(rules)),
    psqlCalls: () => (existsSync(psqlLog) ? readFileSync(psqlLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []),
    clearPsqlLog: () => rmSync(psqlLog, { force: true }),
  };
}

function isVerification(call) {
  return call.sql.includes('row_to_json(verification)');
}

async function apiServer(t, box, projects) {
  const requests = [];
  const answer = (request, body) => {
    const match = /^\/v1\/projects\/([a-z]+)(\/.*)?$/.exec(request.url);
    const project = match ? projects[match[1]] : undefined;
    if (!project) return { status: 404, body: { message: 'not found' } };
    const rest = match[2] ?? '';
    if (request.method === 'GET' && rest === '') return { status: 200, body: { id: match[1], ref: match[1], name: project.name } };
    if (request.method === 'GET' && rest === '/database/backups') return { status: 200, body: project.backups ?? BACKUPS };
    if (request.method === 'POST' && rest === '/database/query/read-only') {
      const { query } = JSON.parse(body);
      if (query.includes("to_regclass('supabase_migrations.schema_migrations')")) return { status: 201, body: [{ present: project.history !== null }] };
      if (query.includes('from supabase_migrations.schema_migrations')) return { status: 201, body: project.history.map((version) => ({ version })) };
      return { status: 400, body: { message: 'unexpected read' } };
    }
    if (request.method === 'POST' && rest === '/database/query') {
      return { status: project.writeStatus ?? 201, body: project.writeStatus ? { message: 'Failed to run sql query: ERROR: boom' } : [] };
    }
    return { status: 404, body: { message: 'not found' } };
  };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: request.method,
        url: request.url,
        body,
        verificationsBefore: box.psqlCalls().filter(isVerification).length,
      });
      const { status, body: reply } = answer(request, body);
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(reply));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function defaultProjects() {
  return {
    [DEV_REF]: { name: 'app-dev', history: [] },
    [PROD_REF]: { name: 'app-prod', history: [] },
  };
}

function columnRules({ devCount = '42', prodCount = '1000' } = {}) {
  return [
    { contains: 'select exists (select 1 from pg_attribute', stdout: 't' },
    { service: DEV_READER, contains: 'where "c" is not null', stdout: devCount },
    { service: PROD_READER, contains: 'where "c" is not null', stdout: prodCount },
    { contains: 'pg_rewrite', stdout: JSON.stringify(COLUMN_DEPENDENTS) },
    { contains: 'row_to_json(verification)', stdout: '{"t_exists":true}' },
  ];
}

function writeMigrations(box, files) {
  for (const [version, name, sql] of files) writeFileSync(box.file(version, name), `${sql};\n`);
}

function destructiveEntry(box, { version = V2, name = 'drop_c', reason = DROP_C_REASON, acknowledged = COLUMN_DEPENDENTS.map((d) => d.name) } = {}) {
  return {
    file: `supabase/migrations/${version}_${name}.sql`,
    statement: 0,
    reason,
    rollback: `rollback/${V2}_drop_c.down.sql`,
    dependentsAcknowledged: acknowledged,
    review: { reviewer: 'independent-reviewer', verdict: 'approve' },
  };
}

function writeEvidence(box, { targets, destructive = [], runsAlone = [] } = {}) {
  writeFileSync(box.rollbackPath, 'alter table public.t add column c text;\n');
  writeFileSync(
    box.evidencePath,
    JSON.stringify({
      targets: targets ?? [
        { ref: DEV_REF, environment: 'development', readerService: DEV_READER },
        { ref: PROD_REF, environment: 'production', readerService: PROD_READER },
      ],
      destructive,
      opaque: [],
      runsAlone,
      verification: "select to_regclass('public.t') is not null as t_exists",
    }),
  );
}

function standardFixture(box) {
  writeMigrations(box, [
    [V1, 'create_u', CREATE_U],
    [V2, 'drop_c', DROP_C],
  ]);
  writeEvidence(box, { destructive: [destructiveEntry(box)] });
  box.setRules(columnRules());
}

async function runMigrate(box, api, argv) {
  const stdout = writer();
  const stderr = writer();
  const code = await main(argv, {
    env: { PATH: box.bin, HOME: box.home },
    cwd: box.repo,
    now: () => NOW,
    stdout,
    stderr,
    apiBaseUrl: api.baseUrl,
  });
  const result = { code, stdout: stdout.text(), stderr: stderr.text() };
  assert.ok(!`${result.stdout}${result.stderr}`.includes(TOKEN), 'the token reached the output');
  return result;
}

const PLAN_ARGS = ['plan', '--migrations', 'supabase/migrations', '--evidence', 'evidence.json', '--out', 'plan.json'];

async function runPlan(box, api) {
  return runMigrate(box, api, PLAN_ARGS);
}

function readPlan(box) {
  return JSON.parse(readFileSync(box.planPath, 'utf8'));
}

function writeRequests(requests) {
  return requests.filter((request) => request.method === 'POST' && request.url.endsWith('/database/query'));
}

function assertNothingWritten(requests) {
  assert.deepEqual(writeRequests(requests), []);
  assert.deepEqual(requests.filter((request) => request.url.includes('/migrations')), []);
}

async function plannedApply(t, { files, evidence, projects = defaultProjects(), rules = columnRules() } = {}) {
  const box = sandbox(t);
  writeMigrations(box, files ?? [
    [V1, 'create_u', CREATE_U],
    [V2, 'drop_c', DROP_C],
  ]);
  writeEvidence(box, evidence ?? { destructive: [destructiveEntry(box)] });
  box.setRules(rules);
  const api = await apiServer(t, box, projects);
  const planned = await runPlan(box, api);
  assert.equal(planned.code, 0, planned.stderr);
  const digest = sha256(readFileSync(box.planPath));
  box.clearPsqlLog();
  const applyFrom = api.requests.length;
  const apply = (sha = digest) => runMigrate(box, api, ['apply', '--plan', box.planPath, '--sha256', sha]);
  return { box, api, projects, digest, apply, applyRequests: () => api.requests.slice(applyFrom) };
}

function transaction(lines) {
  return ['BEGIN;', ...lines, 'COMMIT;'].join('\n');
}

function historyRow(version, name, statement) {
  return `${HISTORY_INSERT} ('${version}', '${name}', array['${statement}']::text[]);`;
}

function refOf(request) {
  return /^\/v1\/projects\/([a-z]+)/.exec(request.url)[1];
}

test('migrate plan measures and writes a plan without writing to any database', async (t) => {
  const box = sandbox(t);
  standardFixture(box);
  const api = await apiServer(t, box, defaultProjects());
  const result = await runPlan(box, api);

  assert.equal(result.code, 0, result.stderr);
  const bytes = readFileSync(box.planPath);
  const plan = JSON.parse(bytes.toString('utf8'));
  const first = box.file(V1, 'create_u');
  const second = box.file(V2, 'drop_c');
  assert.equal(plan.format, 'migration-plan/1');
  assert.equal(plan.createdAt, NOW);
  assert.deepEqual(plan.files, [
    {
      path: first,
      version: V1,
      name: 'create_u',
      sha256: sha256(readFileSync(first)),
      statements: [{ class: 'plain', kind: 'create-table', objects: ['public.u'], nonTransactional: false }],
    },
    {
      path: second,
      version: V2,
      name: 'drop_c',
      sha256: sha256(readFileSync(second)),
      statements: [{ class: 'destructive', kind: 'drop-column', objects: ['public.t.c'], nonTransactional: false }],
    },
  ]);
  const measured = (rowsLost) => [{ file: second, statement: 0, rowsLost, rowsLostExact: true, absent: false, dependents: COLUMN_DEPENDENTS }];
  assert.deepEqual(plan.targets, [
    { ref: DEV_REF, name: 'app-dev', environment: 'development', readerService: DEV_READER, baseline: null, pending: [first, second], backup: BACKUP_STATE, measured: measured(42) },
    { ref: PROD_REF, name: 'app-prod', environment: 'production', readerService: PROD_READER, baseline: null, pending: [first, second], backup: BACKUP_STATE, measured: measured(1000) },
  ]);
  assert.deepEqual(plan.evidence.destructive[0].rollback, { path: box.rollbackPath, sha256: sha256(readFileSync(box.rollbackPath)) });
  assert.equal(statSync(box.planPath).mode & 0o777, 0o600);

  assert.ok(result.stdout.includes(box.planPath));
  assert.ok(result.stdout.includes(`sha256 ${sha256(bytes)}`));
  assert.ok(result.stdout.includes(summarizePlan(plan)));

  assertNothingWritten(api.requests);
  assert.deepEqual(api.requests.filter((request) => request.body.includes('count(')), []);
  const counts = box.psqlCalls().filter((call) => call.sql.includes('count('));
  assert.deepEqual(counts.map((call) => call.service), [DEV_READER, PROD_READER]);
  for (const call of box.psqlCalls()) {
    assert.deepEqual(call.args.slice(0, 5), ['-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c']);
    assert.equal(call.args.at(-1), `service=${call.service}`);
  }
});

test('migrate plan refuses an incomplete plan and writes nothing', async (t) => {
  const box = sandbox(t);
  standardFixture(box);
  writeEvidence(box, { destructive: [] });
  const api = await apiServer(t, box, defaultProjects());
  const result = await runPlan(box, api);

  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes(`${box.file(V2, 'drop_c')} statement 0 (drop-column public.t.c) has no evidence entry`), result.stderr);
  assert.equal(existsSync(box.planPath), false);
  assertNothingWritten(api.requests);
});

test('migrate plan leaves out files a target already recorded', async (t) => {
  const box = sandbox(t);
  standardFixture(box);
  const projects = defaultProjects();
  projects[DEV_REF].history = [V1];
  const api = await apiServer(t, box, projects);
  const result = await runPlan(box, api);

  assert.equal(result.code, 0, result.stderr);
  const [dev, prod] = readPlan(box).targets;
  assert.deepEqual(dev.pending, [box.file(V2, 'drop_c')]);
  assert.deepEqual(prod.pending, [box.file(V1, 'create_u'), box.file(V2, 'drop_c')]);
});

test('migrate plan refuses a target with no migration history unless the evidence names a baseline', async (t) => {
  const box = sandbox(t);
  standardFixture(box);
  const projects = defaultProjects();
  projects[PROD_REF].history = null;
  const api = await apiServer(t, box, projects);

  const refused = await runPlan(box, api);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, new RegExp(`target ${PROD_REF} has no migration history .* names no baseline`));
  assert.equal(existsSync(box.planPath), false);

  writeEvidence(box, {
    targets: [
      { ref: DEV_REF, environment: 'development', readerService: DEV_READER },
      { ref: PROD_REF, environment: 'production', readerService: PROD_READER, baseline: V1 },
    ],
    destructive: [destructiveEntry(box)],
  });
  const accepted = await runPlan(box, api);
  assert.equal(accepted.code, 0, accepted.stderr);
  const [dev, prod] = readPlan(box).targets;
  assert.deepEqual(dev.pending, [box.file(V1, 'create_u'), box.file(V2, 'drop_c')]);
  assert.deepEqual(prod.pending, [box.file(V2, 'drop_c')]);
  assert.equal(prod.baseline, V1);
  assert.deepEqual(prod.baselineFiles, [{ version: V1, name: 'create_u' }]);
  assertNothingWritten(api.requests);
});

test('migrate plan refuses a target whose history disagrees with the local files', async (t) => {
  const box = sandbox(t);
  standardFixture(box);
  const projects = defaultProjects();
  const api = await apiServer(t, box, projects);

  projects[PROD_REF].history = ['20261031000000'];
  const unknown = await runPlan(box, api);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, new RegExp(`target ${PROD_REF} history holds version 20261031000000, which has no local migration file`));
  assert.equal(existsSync(box.planPath), false);

  projects[PROD_REF].history = [V2];
  const skipped = await runPlan(box, api);
  assert.equal(skipped.code, 1);
  assert.match(skipped.stderr, new RegExp(`target ${PROD_REF} history skips version ${V1}`));
  assert.equal(existsSync(box.planPath), false);
  assertNothingWritten(api.requests);
});

test('migrate plan keeps a where clause away from every route but the reader', async (t) => {
  const box = sandbox(t);
  writeMigrations(box, [
    [V1, 'create_u', CREATE_U],
    [V2, 'purge_a', "delete from public.t where email like 'a%'"],
  ]);
  const reason =
    'Rows in table t whose email starts with the letter a were imported from a broken test feed last spring and every one of them is a duplicate of a real customer row.';
  writeEvidence(box, { destructive: [destructiveEntry(box, { name: 'purge_a', reason, acknowledged: [] })] });
  box.setRules([
    { contains: `to_regclass('"public"."t"') is not null`, stdout: 't' },
    { contains: "email like 'a%'", status: 1, stderr: 'ERROR:  permission denied for column email' },
    { contains: 'select count(*) from "public"."t"', stdout: '500' },
    { contains: 'pg_rewrite', stdout: '[]' },
  ]);
  const api = await apiServer(t, box, defaultProjects());
  const result = await runPlan(box, api);

  assert.equal(result.code, 0, result.stderr);
  for (const target of readPlan(box).targets) {
    assert.deepEqual(target.measured, [
      { file: box.file(V2, 'purge_a'), statement: 0, rowsLost: 500, rowsLostExact: false, absent: false, dependents: [] },
    ]);
  }
  assert.ok(box.psqlCalls().some((call) => call.sql.includes("where (\nemail like 'a%'\n)")));
  assert.deepEqual(api.requests.filter((request) => request.body.includes('email') || request.body.includes("'a%'")), []);
  assertNothingWritten(api.requests);
});

test('migrate plan records a dropped object that is absent on a target', async (t) => {
  const box = sandbox(t);
  writeMigrations(box, [
    [V1, 'create_u', CREATE_U],
    [V2, 'drop_old', 'drop table if exists public.old'],
  ]);
  const reason =
    'The table old was replaced by public.u two releases ago, nothing reads or writes it any more, and its seven rows were copied into the replacement before the switch.';
  writeEvidence(box, { destructive: [destructiveEntry(box, { name: 'drop_old', reason, acknowledged: [] })] });
  box.setRules([
    { service: DEV_READER, contains: `to_regclass('"public"."old"') is not null`, stdout: 't' },
    { service: PROD_READER, contains: `to_regclass('"public"."old"') is not null`, stdout: 'f' },
    { service: DEV_READER, contains: 'select count(*) from "public"."old"', stdout: '7' },
    { service: DEV_READER, contains: 'pg_rewrite', stdout: '[]' },
  ]);
  const api = await apiServer(t, box, defaultProjects());
  const result = await runPlan(box, api);

  assert.equal(result.code, 0, result.stderr);
  const [dev, prod] = readPlan(box).targets;
  const file = box.file(V2, 'drop_old');
  assert.deepEqual(dev.measured, [{ file, statement: 0, rowsLost: 7, rowsLostExact: true, absent: false, dependents: [] }]);
  assert.deepEqual(prod.measured, [{ file, statement: 0, rowsLost: 0, rowsLostExact: true, absent: true, dependents: [] }]);
  assert.ok(result.stdout.includes(`on app-prod (ref ${PROD_REF}): object absent, no rows lost`), result.stdout);
  assert.deepEqual(box.psqlCalls().filter((call) => call.service === PROD_READER && call.sql.includes('count(')), []);
});

test('migrate apply changes each database in order in one transaction each', async (t) => {
  const run = await plannedApply(t);
  const result = await run.apply();

  assert.equal(result.code, 0, result.stderr);
  const expected = transaction([
    `${CREATE_U};`,
    historyRow(V1, 'create_u', CREATE_U),
    `${DROP_C};`,
    historyRow(V2, 'drop_c', DROP_C),
  ]);
  const writes = writeRequests(run.applyRequests());
  assert.deepEqual(writes.map(refOf), [DEV_REF, PROD_REF]);
  for (const write of writes) assert.deepEqual(JSON.parse(write.body), { query: expected, read_only: false });
  assert.deepEqual(writes.map((write) => write.verificationsBefore), [0, 1]);
  assert.deepEqual(run.box.psqlCalls().filter(isVerification).map((call) => call.service), [DEV_READER, PROD_READER]);
  assert.deepEqual(result.stdout.trim().split('\n').map((line) => line.split(' ')[0]), ['app-dev', 'app-prod']);
  assert.deepEqual(run.applyRequests().filter((request) => request.url.includes('/migrations')), []);
});

test('migrate apply stops at the first failing database', async (t) => {
  await t.test('a write that fails', async (st) => {
    const run = await plannedApply(st);
    run.projects[DEV_REF].writeStatus = 500;
    const result = await run.apply();

    assert.equal(result.code, 1);
    assert.match(result.stderr, new RegExp(`target app-dev \\(ref ${DEV_REF}\\) failed: the write query: .*status 500`));
    const requests = run.applyRequests();
    const failedWrite = requests.findIndex((request) => writeRequests([request]).length === 1);
    assert.equal(refOf(requests[failedWrite]), DEV_REF);
    assert.deepEqual(requests.slice(failedWrite + 1).filter((request) => refOf(request) === PROD_REF), []);
    assert.deepEqual(run.box.psqlCalls(), []);
  });

  await t.test('a verification that fails', async (st) => {
    const rules = [{ service: DEV_READER, contains: 'row_to_json(verification)', stdout: '{"t_exists":true,"c_gone":false}' }, ...columnRules()];
    const run = await plannedApply(st, { rules });
    const result = await run.apply();

    assert.equal(result.code, 1);
    assert.match(result.stderr, new RegExp(`target app-dev \\(ref ${DEV_REF}\\) failed: the verification failed: column c_gone is not true`));
    assert.ok(!result.stderr.includes('t_exists'));
    assert.ok(!result.stderr.includes('"c_gone":false'));
    const writes = writeRequests(run.applyRequests());
    assert.deepEqual(writes.map(refOf), [DEV_REF]);
    assert.deepEqual(run.box.psqlCalls().map((call) => call.service), [DEV_READER]);
    const afterVerification = run.applyRequests().filter((request) => request.verificationsBefore > 0);
    assert.deepEqual(afterVerification.filter((request) => refOf(request) === PROD_REF), []);
  });
});

test('migrate apply refuses a changed plan before any write', async (t) => {
  const cases = [
    { name: 'a different sha256', change: () => '0'.repeat(64), stderr: /not the approved 0{64}; it changed after approval/ },
    {
      name: 'a migration file edited after planning',
      change: (run) => appendFileSync(run.box.file(V1, 'create_u'), '-- edited\n'),
      stderr: new RegExp(`${V1}_create_u\\.sql changed since its sha256 was recorded`),
    },
    {
      name: 'a project name the API now reports differently',
      change: (run) => Object.assign(run.projects[PROD_REF], { name: 'app-prod-renamed' }),
      stderr: new RegExp(`target ${PROD_REF} is now named app-prod-renamed, not app-prod`),
    },
    {
      name: 'pending files that changed',
      change: (run) => Object.assign(run.projects[DEV_REF], { history: [V1] }),
      stderr: new RegExp(`target ${DEV_REF} now has pending files .*${V2}_drop_c\\.sql, not`),
    },
    {
      name: 'a destructive target whose backup is now missing',
      change: (run) => Object.assign(run.projects[PROD_REF], { backups: { pitr_enabled: false, backups: [] } }),
      stderr: new RegExp(`target ${PROD_REF} has a destructive statement but neither point-in-time recovery nor a completed backup`),
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (st) => {
      const run = await plannedApply(st);
      const sha = scenario.change(run);
      const result = await run.apply(typeof sha === 'string' ? sha : run.digest);

      assert.equal(result.code, 1);
      assert.match(result.stderr, scenario.stderr);
      assertNothingWritten(run.applyRequests());
      assert.deepEqual(run.box.psqlCalls(), []);
    });
  }
});

test('migrate apply runs a lone non-transactional file on its own', async (t) => {
  const run = await plannedApply(t, {
    files: [
      [V1, 'create_u', CREATE_U],
      [V2, 'index_t', INDEX_T],
      [V3, 'create_w', CREATE_W],
    ],
    evidence: { destructive: [] },
  });
  const result = await run.apply();

  assert.equal(result.code, 0, result.stderr);
  const expected = [
    transaction([`${CREATE_U};`, historyRow(V1, 'create_u', CREATE_U)]),
    `${INDEX_T};`,
    historyRow(V2, 'index_t', INDEX_T),
    transaction([`${CREATE_W};`, historyRow(V3, 'create_w', CREATE_W)]),
  ];
  const writes = writeRequests(run.applyRequests()).map((write) => ({ ref: refOf(write), query: JSON.parse(write.body).query }));
  assert.deepEqual(writes, [
    ...expected.map((query) => ({ ref: DEV_REF, query })),
    ...expected.map((query) => ({ ref: PROD_REF, query })),
  ]);
});

test('migrate apply records a baseline without running the files it covers', async (t) => {
  const projects = { [DEV_REF]: { name: 'app-dev', history: null } };
  const run = await plannedApply(t, {
    files: [
      [V1, 'create_u', CREATE_U],
      [V2, 'create_w', CREATE_W],
    ],
    evidence: {
      targets: [{ ref: DEV_REF, environment: 'development', readerService: DEV_READER, baseline: V1 }],
      destructive: [],
    },
    projects,
  });
  const result = await run.apply();

  assert.equal(result.code, 0, result.stderr);
  const writes = writeRequests(run.applyRequests());
  assert.equal(writes.length, 1);
  assert.equal(
    JSON.parse(writes[0].body).query,
    transaction([
      'create schema if not exists supabase_migrations;',
      'create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text);',
      `insert into supabase_migrations.schema_migrations (version, name) values ('${V1}', 'create_u');`,
      `${CREATE_W};`,
      historyRow(V2, 'create_w', CREATE_W),
    ]),
  );
});
