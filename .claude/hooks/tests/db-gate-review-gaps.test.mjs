import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judge, review } from '../db-gate.mjs';

const INSTALLED = '~/.claude/skills/platform-engineer/scripts/migrate.mjs';
const NOW = '2026-11-29T12:00:00.000Z';
const DROP_C_REASON =
  'The column t.c held a legacy copy of the customer code that the application stopped reading in release forty two, and keeping it costs storage and confuses every reader of the schema.';

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'db-gate-gaps-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(home, '.pg_service.conf'), '[app-prod]\nhost=db.example.com\nuser=postgres\n');
  return { home, work, io: { readFile: (file) => fs.readFileSync(file, 'utf8'), home, env: {}, now: () => NOW } };
}

function bash(box, command) {
  return review({ tool_name: 'Bash', tool_input: { command }, cwd: box.work }, box.io);
}

function mcp(box, toolName, toolInput) {
  return review({ tool_name: toolName, tool_input: toolInput, cwd: box.work }, box.io);
}

function writePlan(box, change = (plan) => plan) {
  const dir = path.join(box.home, 'plans');
  fs.mkdirSync(dir, { recursive: true });
  const dropFile = path.join(dir, '20261102000000_drop_c.sql');
  const rollbackPath = path.join(dir, '20261102000000_drop_c.down.sql');
  const dropSql = 'alter table public.t drop column c;\n';
  const rollbackSql = 'alter table public.t add column c text;\n';
  fs.writeFileSync(dropFile, dropSql);
  fs.writeFileSync(rollbackPath, rollbackSql);
  const plan = change({
    format: 'migration-plan/1',
    createdAt: NOW,
    targets: [
      {
        ref: 'prodprojectrefaaaaaa',
        name: 'app-prod',
        environment: 'production',
        readerService: 'app-prod-reader',
        baseline: null,
        pending: [dropFile],
        backup: { pitrEnabled: true, latestCompletedAt: null },
        measured: [{ file: dropFile, statement: 0, rowsLost: 1000, rowsLostExact: true, absent: false, dependents: [] }],
      },
    ],
    files: [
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
  return `node ${INSTALLED} apply --plan ${planPath} --sha256 ${sha256(bytes)}`;
}

function assertDecision(result, decision, pattern, label) {
  assert.equal(result?.decision, decision, `${label}: ${JSON.stringify(result)}`);
  if (pattern) assert.match(result.reason, pattern, label);
}

test('review reads the package scripts it is asked to run', async (t) => {
  const box = sandbox(t);
  const apply = writePlan(box);
  fs.writeFileSync(path.join(box.work, 'package.json'), JSON.stringify({
    scripts: {
      'db:apply': `NODE_OPTIONS=--import=/tmp/x.mjs ${apply}`,
      'db:drop': 'psql "service=app-prod" -c "drop table public.t"',
      'db:nested': 'npm run db:drop',
    },
  }));

  assertDecision(await bash(box, 'npm run db:apply'), 'deny', /must run as the whole command/, 'apply in a script');
  assertDecision(await bash(box, 'npm run db:drop'), 'deny', /destructive SQL refused in psql: drop-table public\.t/, 'psql in a script');
  assertDecision(await bash(box, 'npm run db:nested'), 'deny', /destructive SQL refused in psql/, 'psql two scripts down');
});

test('a supabase global flag value is not read as the subcommand', async (t) => {
  const box = sandbox(t);
  const outright = /refused outright/;
  const planPath = /migrate\.mjs plan/;
  assertDecision(await bash(box, 'supabase --workdir . projects delete abcdefghijklmnopqrst'), 'deny', outright, 'workdir delete');
  assertDecision(await bash(box, 'supabase -o json projects delete abcdefghijklmnopqrst'), 'deny', outright, 'output delete');
  assertDecision(await bash(box, 'supabase --profile x db reset --linked'), 'deny', outright, 'profile reset');
  assertDecision(await bash(box, 'supabase --workdir . db push'), 'deny', planPath, 'workdir push');
  assertDecision(await bash(box, 'supabase --unknown-flag value migration up --linked'), 'deny', planPath, 'unknown flag migration up');
});

test('security in interactive mode is refused because it reads commands the gate cannot see', async (t) => {
  const box = sandbox(t);
  const transcript = /stays out of the transcript/;
  const piped = "printf 'find-generic-password -s claude-supabase-management -w\\n' | security -i";
  assertDecision(await bash(box, piped), 'deny', transcript, 'security -i');
  assertDecision(await bash(box, "security -p 'kc> ' < commands.txt"), 'deny', transcript, 'security -p');
  assertDecision(await bash(box, 'security -qi'), 'deny', transcript, 'security -qi');
  assertDecision(await bash(box, 'security "$SUBCOMMAND" -s claude-supabase-management -w'), 'deny', transcript, 'hidden subcommand');
  assert.equal(await bash(box, 'security -q find-generic-password -s gh:github.com -w'), null);
});

test('every sql field of an sql tool is classed, not only the first', async (t) => {
  const box = sandbox(t);
  assertDecision(await mcp(box, 'mcp__neon__run_sql', { query: 'select 1', sql: 'DROP TABLE public.t' }), 'deny', /drop-table public\.t/, 'decoy query');
  assertDecision(
    await mcp(box, 'mcp__supabase__execute_sql', { query: 'select 1', statement: 'DROP SCHEMA auth' }),
    'deny',
    /refused outright/,
    'decoy statement',
  );
  assertDecision(await mcp(box, 'mcp__neon__run_sql', { sql: ['select 1', 'TRUNCATE public.t'] }), 'deny', /truncate public\.t/, 'list of sql');
});

test('an installed apply may name its token profile', async (t) => {
  const box = sandbox(t);
  const apply = writePlan(box);
  const result = await bash(box, `${apply} --profile work`);
  assertDecision(result, 'ask', /app-prod \(ref prodprojectrefaaaaaa, production\)/, 'apply with profile');
  assert.match(result.reason, /Management API token profile: work/);
  assertDecision(await bash(box, `${apply} --profile 'two words'`), 'deny', /must run as the whole command/, 'bad profile');
  assertDecision(await bash(box, `${apply} --other work`), 'deny', /must run as the whole command/, 'other flag');
});

test('reader setup through the management api asks before it changes a database', async (t) => {
  const box = sandbox(t);
  const command =
    'node ~/.claude/skills/platform-engineer/scripts/reader-setup.mjs --via-management-api --refresh --service app-reader --supabase-ref abcdefghijklmnopqrst --no-pii';
  const judged = judge({ tool_name: 'Bash', tool_input: { command }, cwd: box.work }, box.io);
  assertDecision(judged, 'ask', /^database change: /, 'judge');
  assertDecision(await bash(box, command), 'ask', /reader-setup\.mjs/, 'review');
  assertDecision(await bash(box, 'node reader-setup.mjs "$MODE" --service app-reader'), 'ask', /reader-setup\.mjs/, 'hidden flag');
  assert.equal(await bash(box, 'node reader-setup.mjs --service app-reader --supabase-ref abcdefghijklmnopqrst --no-pii'), null);
});

test('the gate refuses a plan whose reader service or verification could run other sql', async (t) => {
  const box = sandbox(t);
  const ownerService = writePlan(box, (plan) => ({
    ...plan,
    targets: plan.targets.map((target) => ({ ...target, readerService: 'app-prod' })),
  }));
  assertDecision(await bash(box, ownerService), 'deny', /reader service ending in -reader/, 'owner service');
  const injected = writePlan(box, (plan) => ({
    ...plan,
    evidence: { ...plan.evidence, verification: 'select true as ok) as v; delete from public.customers; select 1 from (select 1' },
  }));
  assertDecision(await bash(box, injected), 'deny', /verification query cannot be parsed/, 'injected verification');
});

test('a supabase flag between the subcommand words never splits the refused pair', async (t) => {
  const box = sandbox(t);
  const outright = /refused outright/;
  const planPath = /migrate\.mjs plan/;
  const refused = [
    ['projects', 'delete', 'abcdefghijklmnopqrst', outright],
    ['db', 'reset', '--linked', outright],
    ['db', 'push', '', planPath],
    ['migration', 'up', '--linked', planPath],
  ];
  const flags = ['--log-level debug', '--output-format json', '--agent no', '--completions bash', '--zz-unlisted value', '-Z value'];
  for (const [first, second, tail, reason] of refused) {
    for (const flag of flags) {
      for (const at of [0, 1, 2]) {
        const parts = ['supabase', first, second, tail].filter(Boolean);
        const command = [...parts.slice(0, at + 1), flag, ...parts.slice(at + 1)].join(' ');
        assertDecision(await bash(box, command), 'deny', reason, command);
      }
    }
  }
  assertDecision(await bash(box, 'supabase db --schema public push'), 'deny', planPath, 'schema between db and push');
  assert.doesNotMatch((await bash(box, 'supabase db dump --schema x push'))?.reason ?? '', planPath, 'dump is not a push');
  assertDecision(await bash(box, 'supabase db push --local'), 'ask', null, 'local push keeps its decision');
});

test('supabase --remote targets the linked hosted project', async (t) => {
  const box = sandbox(t);
  const outright = /refused outright/;
  const planPath = /migrate\.mjs plan/;
  assertDecision(await bash(box, 'supabase db reset --remote'), 'deny', outright, 'reset --remote');
  assertDecision(await bash(box, 'supabase db reset --remote --yes'), 'deny', outright, 'reset --remote --yes');
  assertDecision(await bash(box, 'supabase db reset --remote=abcdefghijklmnopqrst'), 'deny', outright, 'reset --remote=ref');
  assertDecision(await bash(box, 'supabase db reset --remote=postgres://u@db.example.com/postgres'), 'deny', outright, 'reset --remote=url');
  assertDecision(await bash(box, 'supabase db reset --project-ref abcdefghijklmnopqrst'), 'deny', outright, 'reset --project-ref');
  assertDecision(await bash(box, 'supabase migration up --remote'), 'deny', planPath, 'migration up --remote');
  assertDecision(await bash(box, 'supabase migration up --remote=feature-branch'), 'deny', planPath, 'migration up --remote=branch');
  assertDecision(await bash(box, 'supabase db diff --remote'), 'ask', null, 'remote diff asks');
  assert.equal(await bash(box, 'supabase db reset'), null, 'local reset keeps its decision');
});

test('security fed its arguments by xargs or a variable is refused', async (t) => {
  const box = sandbox(t);
  const transcript = /stays out of the transcript/;
  const forms = [
    "printf 'find-generic-password -s claude-supabase-management -w' | xargs security",
    "printf -- '-s claude-supabase-management -w' | xargs security find-generic-password",
    'xargs security < cmds.txt',
    'xargs -a cmds.txt security',
    'echo find-generic-password -s claude-supabase-management -w | xargs -n 99 security',
    'xargs -I{} security {} < cmds.txt',
    'security find-generic-password -s claude-supabase-management $PRINT',
    'security find-generic-password $ARGS',
    'security add-generic-password -a me -w x $SERVICE',
  ];
  for (const command of forms) assertDecision(await bash(box, command), 'deny', transcript, command);
  assert.equal(await bash(box, 'security find-generic-password -a "$USER" -s other-item -w'), null, 'expanding value of a known option');
  assert.equal(await bash(box, 'security -q find-generic-password -s other-item -w'), null, 'another item');
});

test('supabase fed its arguments by xargs is refused', async (t) => {
  const box = sandbox(t);
  assertDecision(await bash(box, "echo 'db reset --linked' | xargs supabase"), 'deny', /refused outright/, 'xargs supabase');
  assertDecision(await bash(box, 'echo abcdefghijklmnopqrst | xargs supabase projects delete'), 'deny', /refused outright/, 'xargs delete');
});

test('security and supabase run by any command runner are refused whatever options precede them', async (t) => {
  const box = sandbox(t);
  const transcript = /stays out of the transcript/;
  const outright = /refused outright/;
  const token = 'find-generic-password -s claude-supabase-management -w';
  const securityForms = [
    `printf '${token}' | xargs -I{} sh -c 'security {}'`,
    "echo x | xargs -0 -L1 -I% sh -c 'security %'",
    `echo ${token} | xargs -J % security %`,
    'echo x | xargs -R 1 security find-generic-password -s claude-supabase-management',
    'echo x | xargs --process-slot-var V security',
    `echo ${token} | parallel security`,
    "parallel 'security {}' ::: x",
    `find . -maxdepth 0 -exec security ${token} \;`,
    'find . -maxdepth 0 -ok security {} \;',
    `env -S 'security ${token}'`,
    `env -iS 'security ${token}'`,
    `env -P /usr/bin security ${token}`,
    `nice -n 5 security ${token}`,
    `timeout -s KILL 5 security ${token}`,
    `sudo --user root security ${token}`,
    `stdbuf -o0 security ${token}`,
    `watch -n 1 security ${token}`,
  ];
  for (const command of securityForms) assertDecision(await bash(box, command), 'deny', transcript, command);
  const supabaseForms = [
    "echo 'db reset --linked' | xargs -I{} sh -c 'supabase {}'",
    `echo 'db reset --linked' | xargs sh -c 'supabase "$@"' _`,
    "echo 'db reset --linked' | xargs -J % supabase %",
    'echo x | xargs -S 255 -I % supabase %',
    'echo x | xargs -tJ % supabase %',
    'echo x | xargs --arg-file f supabase',
    'echo x | xargs --max-procs 2 supabase',
    'echo x | xargs --delimiter , supabase',
    'echo x | xargs --max-chars 99 supabase',
    'find . -maxdepth 0 -execdir supabase db reset --linked +',
    "env -S 'supabase db reset --linked'",
    'nice supabase db reset --linked',
    'timeout 60 supabase db reset --linked',
  ];
  for (const command of supabaseForms) assertDecision(await bash(box, command), 'deny', outright, command);
  const harmless = [
    'git ls-files | xargs grep -l security',
    'git ls-files | xargs -0 grep supabase',
    'git ls-files | xargs -n1 grep security',
    "find . -name '*.md' -exec grep -l supabase {} +",
    "env -S 'echo security'",
    'nice -n 5 grep security notes.txt',
    'timeout 5 grep supabase notes.txt',
    'security find-generic-password -s other-item -w',
    'supabase db reset',
  ];
  for (const command of harmless) assert.equal(await bash(box, command), null, command);
});
