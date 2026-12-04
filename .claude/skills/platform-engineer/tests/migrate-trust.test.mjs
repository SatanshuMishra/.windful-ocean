import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../scripts/migrate.mjs';

const DEV_REF = 'devprojectrefaaaaaaa';
const PROD_REF = 'prodprojectrefaaaaaa';
const NOW = '2026-11-29T12:00:00.000Z';
const TOKEN_PREFIX = `sbp_${'Tr7stQ2wK9xL5nV'}`;
const DROP_REASON =
  'The column t.c held a legacy copy of the customer code that the application stopped reading in release forty two, and keeping it costs storage and confuses every reader of the schema.';
const BACKUPS = { pitr_enabled: true, backups: [] };

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function writer() {
  const chunks = [];
  return { write: (chunk) => chunks.push(String(chunk)) > 0, text: () => chunks.join('') };
}

function psqlStub(logPath) {
  return [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "const sql = process.argv[process.argv.indexOf('-c') + 1];",
    `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(sql) + '\\n');`,
    "const answers = [['row_to_json(verification)', '{\"t_exists\":true}'], ['select exists (select 1 from pg_attribute', 't'], ['is not null', '1000'], ['pg_rewrite', '[]']];",
    'const answer = answers.find(([text]) => sql.includes(text));',
    "if (!answer) { process.stderr.write('psql stub: no answer\\n'); process.exit(3); }",
    "process.stdout.write(answer[1] + '\\n');",
    '',
  ].join('\n');
}

async function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'migrate-trust-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  const repo = join(dir, 'repo');
  const migrations = join(repo, 'supabase', 'migrations');
  for (const folder of [home, bin, migrations]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(home, '.pg_service.conf'), '[app-dev-reader]\nhost=a\n\n[app-prod-reader]\nhost=b\n');
  const psqlLog = join(dir, 'psql.log');
  writeFileSync(join(bin, 'psql'), psqlStub(psqlLog));
  writeFileSync(
    join(bin, 'security'),
    `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "-a" ]; then account="$2"; fi; shift; done\nprintf '%s\\n' "${TOKEN_PREFIX}$account"\n`,
  );
  chmodSync(join(bin, 'psql'), 0o755);
  chmodSync(join(bin, 'security'), 0o755);
  writeFileSync(join(migrations, '20261102000000_drop_c.sql'), 'alter table public.t drop column c;\n');
  writeFileSync(join(repo, 'drop_c.down.sql'), 'alter table public.t add column c text;\n');
  writeFileSync(join(repo, 'evidence.json'), JSON.stringify({
    targets: [
      { ref: DEV_REF, environment: 'development', readerService: 'app-dev-reader' },
      { ref: PROD_REF, environment: 'production', readerService: 'app-prod-reader' },
    ],
    destructive: [{
      file: 'supabase/migrations/20261102000000_drop_c.sql',
      statement: 0,
      reason: DROP_REASON,
      rollback: 'drop_c.down.sql',
      dependentsAcknowledged: [],
      review: { reviewer: 'independent-reviewer', verdict: 'approve' },
    }],
    verification: "select to_regclass('public.t') is not null as t_exists",
  }));

  const requests = [];
  const write = { status: 201, message: '' };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url });
      const match = /^\/v1\/projects\/([a-z]+)(\/.*)?$/.exec(request.url);
      const rest = match?.[2] ?? '';
      const query = rest.startsWith('/database/query') ? JSON.parse(Buffer.concat(chunks).toString('utf8')).query : '';
      const [status, body] = (() => {
        if (rest === '') return [200, { name: match[1] === DEV_REF ? 'app-dev' : 'app-prod' }];
        if (rest === '/database/backups') return [200, BACKUPS];
        if (rest === '/database/query/read-only' && query.includes('to_regclass')) return [201, [{ present: true }]];
        if (rest === '/database/query/read-only') return [201, []];
        if (rest === '/database/query') return write.status === 201 ? [201, []] : [write.status, { message: write.message }];
        return [404, { message: 'not found' }];
      })();
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const run = async (argv) => {
    const stdout = writer();
    const stderr = writer();
    const code = await main(argv, {
      env: { PATH: bin, HOME: home },
      cwd: repo,
      now: () => NOW,
      stdout,
      stderr,
      apiBaseUrl: `http://127.0.0.1:${server.address().port}`,
    });
    const result = { code, stdout: stdout.text(), stderr: stderr.text() };
    assert.ok(!`${result.stdout}${result.stderr}`.includes(TOKEN_PREFIX), 'a token reached the output');
    return result;
  };
  const planPath = join(repo, 'plan.json');
  const plan = (profile) => run(['plan', '--migrations', 'supabase/migrations', '--evidence', 'evidence.json', '--out', 'plan.json', ...(profile ? ['--profile', profile] : [])]);
  const apply = (digest, profile) => run(['apply', '--plan', planPath, '--sha256', digest, ...(profile ? ['--profile', profile] : [])]);
  const writesSince = (from) => requests.slice(from).filter((request) => request.method === 'POST' && request.url.endsWith('/database/query'));
  const psqlCalls = () => (existsSync(psqlLog) ? readFileSync(psqlLog, 'utf8').trim().split('\n').filter(Boolean) : []);
  return { planPath, plan, apply, requests, write, writesSince, psqlCalls, clearPsql: () => rmSync(psqlLog, { force: true }) };
}

function rewritePlan(box, change) {
  const edited = change(JSON.parse(readFileSync(box.planPath, 'utf8')));
  const bytes = `${JSON.stringify(edited, null, 2)}\n`;
  writeFileSync(box.planPath, bytes);
  return sha256(bytes);
}

test('apply refuses a plan whose measurements the plan command did not seal', async (t) => {
  const box = await sandbox(t);
  assert.equal((await box.plan()).code, 0);
  const cases = [
    ['rows lost edited and the digest recomputed', (plan) => ({
      ...plan,
      targets: plan.targets.map((target) => ({ ...target, measured: target.measured.map((entry) => ({ ...entry, rowsLost: 0 })) })),
    })],
    ['a plan written by hand with no seal', ({ seal, ...unsealed }) => unsealed],
  ];
  const original = readFileSync(box.planPath, 'utf8');
  for (const [name, change] of cases) {
    writeFileSync(box.planPath, original);
    box.clearPsql();
    const from = box.requests.length;
    const result = await box.apply(rewritePlan(box, change));
    assert.equal(result.code, 1, name);
    assert.match(result.stderr, /carries no seal migrate\.mjs plan made with this token profile/, name);
    assert.deepEqual(box.writesSince(from), [], name);
    assert.deepEqual(box.psqlCalls(), [], name);
  }
});

test('a plan made under a profile prints and applies with that profile only', async (t) => {
  const box = await sandbox(t);
  const planned = await box.plan('work');
  assert.equal(planned.code, 0, planned.stderr);
  const digest = sha256(readFileSync(box.planPath));
  assert.match(planned.stdout, new RegExp(`apply --plan \\S+ --sha256 ${digest} --profile work\\n`));

  const fromDefault = box.requests.length;
  const underDefault = await box.apply(digest);
  assert.equal(underDefault.code, 1);
  assert.match(underDefault.stderr, /carries no seal/);
  assert.deepEqual(box.writesSince(fromDefault), []);

  const fromWork = box.requests.length;
  const underWork = await box.apply(digest, 'work');
  assert.equal(underWork.code, 0, underWork.stderr);
  assert.equal(box.writesSince(fromWork).length, 2);
});

test('a failed apply prints no row value from the database error', async (t) => {
  const box = await sandbox(t);
  assert.equal((await box.plan()).code, 0);
  Object.assign(box.write, {
    status: 400,
    message: 'Failed to run sql query: ERROR:  23505: could not create unique index "t_k"\nDETAIL:  Key (email)=(alice@example.com) is duplicated.',
  });
  const result = await box.apply(sha256(readFileSync(box.planPath)));
  assert.equal(result.code, 1);
  assert.match(result.stderr, /could not create unique index "t_k"/);
  assert.ok(!result.stderr.includes('alice@example.com'), result.stderr);
});
