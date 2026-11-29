import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judge, review } from '../db-gate.mjs';

const RULE = '~/.claude/rules/common/database-access.md';
const INSTALLED = '~/.claude/skills/platform-engineer/scripts/migrate.mjs';
const DEPS_COMMAND = 'node scripts/dotfiles/cli.mjs deps';
const NOW = '2026-11-29T12:00:00.000Z';
const DEV_REF = 'devprojectrefaaaaaaa';
const PROD_REF = 'prodprojectrefaaaaaa';
const DROP_C_REASON =
  'The column t.c held a legacy copy of the customer code that the application stopped reading in release forty two, and keeping it costs storage and confuses every reader of the schema.';
const ALONE = 'must run as the whole command with nothing before it';

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'db-gate-plan-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(home, '.pg_service.conf'), [
    '[app-reader]',
    'host=db.example.com',
    'user=claude_reader',
    '',
    '[app-prod]',
    'host=db.example.com',
    'user=postgres',
    '',
  ].join('\n'));
  return {
    home,
    work,
    installedFull: path.join(home, '.claude', 'skills', 'platform-engineer', 'scripts', 'migrate.mjs'),
    io: { readFile: (file) => fs.readFileSync(file, 'utf8'), home, env: {}, now: () => NOW },
  };
}

function bashPayload(box, command) {
  return { tool_name: 'Bash', tool_input: { command }, cwd: box.work, permission_mode: 'bypassPermissions' };
}

function mcpPayload(box, toolName, toolInput) {
  return { tool_name: toolName, tool_input: toolInput, cwd: box.work, permission_mode: 'bypassPermissions' };
}

function bash(box, command, io = box.io) {
  return review(bashPayload(box, command), io);
}

function mcp(box, toolName, toolInput, io = box.io) {
  return review(mcpPayload(box, toolName, toolInput), io);
}

function target(ref, name, environment, pending, dropFile, rowsLost) {
  return {
    ref,
    name,
    environment,
    readerService: `${name}-reader`,
    baseline: null,
    pending,
    backup: { pitrEnabled: true, latestCompletedAt: null },
    measured: [{ file: dropFile, statement: 0, rowsLost, rowsLostExact: true, absent: false, dependents: [] }],
  };
}

function writePlan(box, { folder = 'plans', change = (plan) => plan } = {}) {
  const dir = path.join(box.home, folder);
  fs.mkdirSync(dir, { recursive: true });
  const createFile = path.join(dir, '20261101000000_create_u.sql');
  const dropFile = path.join(dir, '20261102000000_drop_c.sql');
  const rollbackPath = path.join(dir, '20261102000000_drop_c.down.sql');
  const createSql = 'create table public.u (id bigint primary key);\n';
  const dropSql = 'alter table public.t drop column c;\n';
  const rollbackSql = 'alter table public.t add column c text;\n';
  fs.writeFileSync(createFile, createSql);
  fs.writeFileSync(dropFile, dropSql);
  fs.writeFileSync(rollbackPath, rollbackSql);
  const pending = [createFile, dropFile];
  const plan = change({
    format: 'migration-plan/1',
    createdAt: NOW,
    targets: [
      target(DEV_REF, 'app-dev', 'development', pending, dropFile, 42),
      target(PROD_REF, 'app-prod', 'production', pending, dropFile, 1000),
    ],
    files: [
      {
        path: createFile,
        version: '20261101000000',
        name: 'create_u',
        sha256: sha256(createSql),
        statements: [{ class: 'plain', kind: 'create-table', objects: ['public.u'], nonTransactional: false }],
      },
      {
        path: dropFile,
        version: '20261102000000',
        name: 'drop_c',
        sha256: sha256(dropSql),
        statements: [{ class: 'destructive', kind: 'drop-column', objects: ['public.t.c'], nonTransactional: false }],
      },
    ],
    evidence: {
      destructive: [
        {
          file: dropFile,
          statement: 0,
          reason: DROP_C_REASON,
          rollback: { path: rollbackPath, sha256: sha256(rollbackSql) },
          dependentsAcknowledged: [],
          review: { reviewer: 'independent-reviewer', verdict: 'approve' },
        },
      ],
      opaque: [],
      runsAlone: [],
      verification: "select to_regclass('public.t') is not null as t_exists",
    },
  });
  const planPath = path.join(dir, 'plan.json');
  const bytes = `${JSON.stringify(plan, null, 2)}\n`;
  fs.writeFileSync(planPath, bytes);
  return { planPath, digest: sha256(bytes), files: pending, rollbackPath };
}

function applyCommand(script, planned) {
  return `node ${script} apply --plan ${planned.planPath} --sha256 ${planned.digest}`;
}

function applyArgs(planned) {
  return `apply --plan ${planned.planPath} --sha256 ${planned.digest}`;
}

function assertDenied(result, expected, label) {
  assert.equal(result?.decision, 'deny', `${label}: ${JSON.stringify(result)}`);
  for (const text of expected) assert.ok(result.reason.includes(text), `${label}: the reason does not name ${text}: ${result.reason}`);
}

test('gate asks once for an installed apply with the plan summary', async (t) => {
  const box = sandbox(t);
  const planned = writePlan(box);
  for (const script of [INSTALLED, box.installedFull]) {
    const result = await bash(box, applyCommand(script, planned));
    assert.equal(result?.decision, 'ask', `${script}: ${JSON.stringify(result)}`);
    const expected = [
      'app-dev', DEV_REF, 'app-prod', PROD_REF,
      ...planned.files,
      'drop-column public.t.c', DROP_C_REASON, planned.rollbackPath,
      RULE,
    ];
    for (const text of expected) assert.ok(result.reason.includes(text), `${script}: the reason does not name ${text}`);
  }
});

test('gate refuses an apply whose plan is invalid, changed or missing', async (t) => {
  const box = sandbox(t);
  const unreasoned = writePlan(box, {
    folder: 'unreasoned',
    change: (plan) => ({
      ...plan,
      evidence: { ...plan.evidence, destructive: plan.evidence.destructive.map(({ reason, ...entry }) => entry) },
    }),
  });
  assertDenied(await bash(box, applyCommand(INSTALLED, unreasoned)), ['reason has 0 words'], 'missing reason');

  const planned = writePlan(box);
  const otherDigest = sha256('another plan');
  assertDenied(
    await bash(box, applyCommand(INSTALLED, { ...planned, digest: otherDigest })),
    [planned.planPath, otherDigest, 'sha256'],
    'digest differs',
  );

  const absent = path.join(box.home, 'plans', 'absent.json');
  assertDenied(await bash(box, applyCommand(INSTALLED, { ...planned, planPath: absent })), [absent, 'missing'], 'missing plan');
});

test('gate passes the installed plan command and holds back every other copy', async (t) => {
  const box = sandbox(t);
  const planned = writePlan(box);
  const planArgs = `plan --migrations ${box.work}/supabase/migrations --evidence ${box.work}/evidence.json --out ${box.work}/plan.json`;
  assert.equal(await bash(box, `node ${INSTALLED} ${planArgs}`), null);

  const copy = path.join(box.work, 'clone', '.claude', 'skills', 'platform-engineer', 'scripts', 'migrate.mjs');
  const applies = [
    `node ${copy} ${applyArgs(planned)}`,
    `${INSTALLED} ${applyArgs(planned)}`,
    `bun ${INSTALLED} ${applyArgs(planned)}`,
    `env node ${INSTALLED} ${applyArgs(planned)}`,
  ];
  for (const command of applies) assertDenied(await bash(box, command), ['by node, on the installed path'], command);

  const copiedPlan = await bash(box, `node ${copy} ${planArgs}`);
  assert.equal(copiedPlan?.decision, 'ask', JSON.stringify(copiedPlan));
  assert.match(copiedPlan.reason, /migrate\.mjs plan from a copy other than the installed one/);
});

test('gate refuses an apply that does not run alone', async (t) => {
  const box = sandbox(t);
  const planned = writePlan(box);
  const apply = applyCommand(INSTALLED, planned);
  const commands = [
    `export NODE_OPTIONS=--import=/tmp/x.mjs; ${apply}`,
    `NODE_OPTIONS=--require=x.js ${apply}`,
    `node --import x.mjs ${INSTALLED} ${applyArgs(planned)}`,
    `cd /tmp && ${apply}`,
  ];
  for (const command of commands) assertDenied(await bash(box, command), [ALONE], command);

  const injected = { ...box.io, env: { NODE_OPTIONS: '--import=/tmp/x.mjs' } };
  assertDenied(await bash(box, apply, injected), [ALONE, 'NODE_OPTIONS'], 'NODE_OPTIONS in the gate environment');
});

test('gate refuses an apply whose installed path is quoted, which the shell reads as a relative folder', async (t) => {
  const box = sandbox(t);
  const planned = writePlan(box);
  assertDenied(await bash(box, `node "${INSTALLED}" ${applyArgs(planned)}`), [ALONE], 'quoted tilde path');
});

test('judge asks for a migrate apply so an unattended run gets the database refusal', (t) => {
  const box = sandbox(t);
  const planned = writePlan(box);
  const result = judge(bashPayload(box, applyCommand(INSTALLED, planned)), box.io);
  assert.equal(result?.decision, 'ask', JSON.stringify(result));
  assert.match(result.reason, /^database change: /);
});

test('gate refuses destructive SQL in an SQL tool and points at the plan path', async (t) => {
  const box = sandbox(t);
  const cases = [
    ['mcp__supabase__execute_sql', 'DROP TABLE public.t', 'drop-table public.t'],
    ['mcp__0a1b2c3d-1111-4222-8333-444455556666__apply_migration', 'DELETE FROM public.t', 'delete public.t'],
    ['mcp__supabase__execute_sql', 'DROP SCHEMA auth', 'drop-schema auth'],
  ];
  for (const [toolName, query, named] of cases) {
    assertDenied(await mcp(box, toolName, { query }), [named, 'migrate.mjs plan', 'hand-over procedure'], `${toolName} ${query}`);
  }
});

test('gate still asks for SQL tool calls with no destructive statement', async (t) => {
  const box = sandbox(t);
  const cases = [
    ['mcp__supabase__execute_sql', 'SELECT count(*) FROM public.t'],
    ['mcp__supabase__apply_migration', 'CREATE TABLE public.n (a int)'],
    ['mcp__supabase__execute_sql', 'SELEC wat FROM WHERE ((('],
  ];
  for (const [toolName, query] of cases) {
    const payload = mcpPayload(box, toolName, { query });
    const result = await review(payload, box.io);
    assert.equal(result?.decision, 'ask', `${query}: ${JSON.stringify(result)}`);
    assert.deepEqual(result, judge(payload, box.io), query);
  }
});

test('gate refuses destructive SQL a psql command shows', async (t) => {
  const box = sandbox(t);
  const sqlFile = path.join(box.work, 'truncate.sql');
  fs.writeFileSync(sqlFile, 'TRUNCATE public.t;\n');
  const cases = [
    ['psql "service=app-prod" -c "drop table public.t"', 'drop-table public.t'],
    [`psql "service=app-prod" -f ${sqlFile}`, 'truncate public.t'],
    ['psql "service=app-reader" -X -c "drop table public.t"', 'drop-table public.t'],
  ];
  for (const [command, named] of cases) {
    assertDenied(await bash(box, command), [named, 'migrate.mjs plan'], command);
  }
});

test('gate leaves SQL sent to a local database alone', async (t) => {
  const box = sandbox(t);
  for (const command of [
    'psql -h localhost -U postgres -c "drop table t"',
    'docker exec pg psql -U postgres -c "drop table t"',
  ]) {
    assert.equal(await bash(box, command), null, command);
  }
});

test('gate denies SQL it must class when the parser cannot load', async (t) => {
  const box = sandbox(t);
  const missing = {
    ...box.io,
    loadDatabaseModule: async () => {
      const error = new Error("Cannot find package 'libpg-query'");
      error.code = 'ERR_MODULE_NOT_FOUND';
      throw error;
    },
  };
  const result = await mcp(box, 'mcp__supabase__execute_sql', { query: 'DROP TABLE public.t' }, missing);
  assert.equal(result?.decision, 'deny', JSON.stringify(result));
  assert.match(result.reason, /^database gate fault/);
  assert.ok(result.reason.includes(DEPS_COMMAND), result.reason);
});

test('gate classes the sql field of any sql tool and keeps asking when there is none', async (t) => {
  const box = sandbox(t);
  assertDenied(await mcp(box, 'mcp__neon__run_sql', { sql: 'DROP TABLE public.t' }), ['drop-table public.t'], 'sql field');

  const payload = mcpPayload(box, 'mcp__neon__run_sql', { project: 'app-prod' });
  const result = await review(payload, box.io);
  assert.equal(result?.decision, 'ask', JSON.stringify(result));
  assert.deepEqual(result, judge(payload, box.io));
});

test('gate refuses resetting a branch and pausing a project on any server', async (t) => {
  const box = sandbox(t);
  for (const toolName of [
    'mcp__supabase__reset_branch',
    'mcp__claude_ai_Supabase__pause_project',
    'mcp__0a1b2c3d-1111-4222-8333-444455556666__reset_branch',
  ]) {
    assertDenied(await mcp(box, toolName, {}), ['refused outright'], toolName);
  }
});

test('gate refuses deleting a project and resetting a remote database', async (t) => {
  const box = sandbox(t);
  for (const command of [
    'supabase projects delete abcdefghijklmnopqrst',
    'supabase db reset --linked',
    'supabase db reset --db-url postgres://u@db.example.com/postgres',
  ]) {
    assertDenied(await bash(box, command), ['refused outright'], command);
  }
});

test('gate refuses a remote supabase migration push and points at the plan path', async (t) => {
  const box = sandbox(t);
  for (const command of ['supabase db push', 'supabase db push --linked', 'supabase migration up --linked']) {
    assertDenied(await bash(box, command), ['migrate.mjs plan'], command);
  }
  assert.equal(await bash(box, 'supabase db reset'), null);
});

test('gate refuses printing or storing the management token', async (t) => {
  const box = sandbox(t);
  for (const command of [
    'security find-generic-password -s claude-supabase-management -w',
    'security find-generic-password -s claude-supabase-management -g',
    'security find-generic-password -a default -w',
    'security dump-keychain',
    'security add-generic-password -s claude-supabase-management -a default -w abc',
  ]) {
    assertDenied(await bash(box, command), ['stays out of the transcript'], command);
  }
});

test('gate leaves other keychain reads alone', async (t) => {
  const box = sandbox(t);
  for (const command of [
    'security find-generic-password -s gh:github.com -w',
    'security find-generic-password -s claude-supabase-management',
  ]) {
    assert.equal(await bash(box, command), null, command);
  }
});
