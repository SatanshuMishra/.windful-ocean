import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { review } from '../../../hooks/db-gate.mjs';
import { main } from '../scripts/migrate.mjs';

const TOKEN = `sbp_${'Q8wE3rT6yU1iO4pA'}`;
const NOW = '2026-11-29T12:00:00.000Z';
const DEV_REF = 'devprojectrefaaaaaaa';
const PROD_REF = 'prodprojectrefaaaaaa';
const DEV_READER = 'app-dev-reader';
const PROD_READER = 'app-prod-reader';
const MIGRATE_SOURCE = fileURLToPath(new URL('../scripts/migrate.mjs', import.meta.url));
const DROP_C_REASON =
  'The column t.c held a legacy copy of the customer code that the application stopped reading in release forty two, and keeping it costs storage and confuses every reader of the schema.';
const BACKUPS = Object.freeze({
  pitr_enabled: false,
  walg_enabled: true,
  backups: [{ status: 'COMPLETED', inserted_at: '2026-11-29T06:00:00.000Z', is_physical_backup: true }],
});
const PROJECTS = Object.freeze({
  [DEV_REF]: { name: 'app-dev' },
  [PROD_REF]: { name: 'app-prod' },
});
const PSQL_RULES = Object.freeze([
  { contains: 'select exists (select 1 from pg_attribute', stdout: 't' },
  { service: DEV_READER, contains: 'where "c" is not null', stdout: '42' },
  { service: PROD_READER, contains: 'where "c" is not null', stdout: '1000' },
  { contains: 'pg_rewrite', stdout: '[]' },
]);

function psqlStubSource(rulesPath) {
  return [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "const sql = args[args.indexOf('-c') + 1];",
    "const service = (args.find((arg) => arg.startsWith('service=')) || '').slice('service='.length);",
    `const rules = JSON.parse(fs.readFileSync(${JSON.stringify(rulesPath)}, 'utf8'));`,
    'const rule = rules.find((candidate) => (!candidate.service || candidate.service === service) && sql.includes(candidate.contains));',
    "if (!rule) { process.stderr.write('psql stub: no answer\\n'); process.exit(3); }",
    "process.stdout.write(rule.stdout + '\\n');",
    '',
  ].join('\n');
}

function sandbox(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'migrate-gate-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  const repo = join(dir, 'repo');
  const migrations = join(repo, 'supabase', 'migrations');
  const installedDir = join(home, '.claude', 'skills', 'platform-engineer', 'scripts');
  for (const folder of [bin, migrations, installedDir, join(repo, 'rollback')]) mkdirSync(folder, { recursive: true });
  symlinkSync(MIGRATE_SOURCE, join(installedDir, 'migrate.mjs'));
  writeFileSync(join(home, '.pg_service.conf'), `[${DEV_READER}]\nhost=db.${DEV_REF}.supabase.co\n\n[${PROD_READER}]\nhost=db.${PROD_REF}.supabase.co\n`);
  const rulesPath = join(dir, 'psql-rules.json');
  writeFileSync(rulesPath, JSON.stringify(PSQL_RULES));
  writeFileSync(join(bin, 'security'), `#!/bin/sh\nprintf '%s\\n' '${TOKEN}'\n`);
  writeFileSync(join(bin, 'psql'), psqlStubSource(rulesPath));
  chmodSync(join(bin, 'security'), 0o755);
  chmodSync(join(bin, 'psql'), 0o755);
  const createFile = join(migrations, '20261101000000_create_u.sql');
  const dropFile = join(migrations, '20261102000000_drop_c.sql');
  writeFileSync(createFile, 'create table public.u (id bigint primary key);\n');
  writeFileSync(dropFile, 'alter table public.t drop column c;\n');
  writeFileSync(join(repo, 'rollback', 'drop_c.down.sql'), 'alter table public.t add column c text;\n');
  writeFileSync(join(repo, 'evidence.json'), JSON.stringify({
    targets: [
      { ref: DEV_REF, environment: 'development', readerService: DEV_READER },
      { ref: PROD_REF, environment: 'production', readerService: PROD_READER },
    ],
    destructive: [{
      file: 'supabase/migrations/20261102000000_drop_c.sql',
      statement: 0,
      reason: DROP_C_REASON,
      rollback: 'rollback/drop_c.down.sql',
      dependentsAcknowledged: [],
      review: { reviewer: 'independent-reviewer', verdict: 'approve' },
    }],
    opaque: [],
    runsAlone: [],
    verification: "select to_regclass('public.t') is not null as t_exists",
  }));
  return { home, bin, repo, dropFile };
}

async function apiServer(t) {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const match = /^\/v1\/projects\/([a-z]+)(\/.*)?$/.exec(request.url);
      const project = match ? PROJECTS[match[1]] : undefined;
      const rest = match?.[2] ?? '';
      const [status, body] = (() => {
        if (!project) return [404, { message: 'not found' }];
        if (request.method === 'GET' && rest === '') return [200, { id: match[1], ref: match[1], name: project.name }];
        if (request.method === 'GET' && rest === '/database/backups') return [200, BACKUPS];
        if (request.method === 'POST' && rest === '/database/query/read-only') {
          const { query } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (query.includes('to_regclass(')) return [201, [{ present: true }]];
          if (query.includes('from supabase_migrations.schema_migrations')) return [201, []];
          return [400, { message: 'unexpected read' }];
        }
        return [404, { message: 'not found' }];
      })();
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

function writer() {
  const chunks = [];
  return { write: (chunk) => chunks.push(String(chunk)) > 0, text: () => chunks.join('') };
}

async function plannedApplyCommand(t) {
  const box = sandbox(t);
  const stdout = writer();
  const stderr = writer();
  const code = await main(
    ['plan', '--migrations', 'supabase/migrations', '--evidence', 'evidence.json', '--out', 'plan.json'],
    { env: { PATH: box.bin, HOME: box.home }, cwd: box.repo, now: () => NOW, stdout, stderr, apiBaseUrl: await apiServer(t) },
  );
  assert.equal(code, 0, stderr.text());
  const line = stdout.text().split('\n').find((text) => text.startsWith('Apply it with: '));
  assert.ok(line, stdout.text());
  return { box, command: line.slice('Apply it with: '.length) };
}

function reviewApply(box, command) {
  return review(
    { tool_name: 'Bash', tool_input: { command }, cwd: box.repo, permission_mode: 'bypassPermissions' },
    { readFile: (file) => readFileSync(file, 'utf8'), home: box.home, env: {}, now: () => NOW },
  );
}

test('a plan the migrate command writes is the plan the gate asks about', async (t) => {
  const { box, command } = await plannedApplyCommand(t);
  const result = await reviewApply(box, command);
  assert.equal(result?.decision, 'ask', JSON.stringify(result));
  for (const text of ['app-dev', DEV_REF, 'app-prod', PROD_REF, 'drop-column public.t.c', '42 rows lost', '1000 rows lost']) {
    assert.ok(result.reason.includes(text), `the reason does not name ${text}: ${result.reason}`);
  }
});

test('the gate refuses an apply after a planned file changes', async (t) => {
  const { box, command } = await plannedApplyCommand(t);
  appendFileSync(box.dropFile, 'alter table public.t drop column d;\n');
  const result = await reviewApply(box, command);
  assert.equal(result?.decision, 'deny', JSON.stringify(result));
  assert.ok(result.reason.includes(box.dropFile), result.reason);
  assert.match(result.reason, /changed since its sha256 was recorded/);
});
