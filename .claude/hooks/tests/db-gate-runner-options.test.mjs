import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { review } from '../db-gate.mjs';

const NOW = '2026-11-29T12:00:00.000Z';
const TOKEN_READ = 'find-generic-password -s claude-supabase-management -w';
const TRANSCRIPT = /stays out of the transcript/;
const SUPABASE_REFUSED = /refused outright|cannot see/;

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'db-gate-runner-options-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(home, '.pg_service.conf'), '[app-prod]\nhost=db.example.com\nuser=postgres\n');
  return { work, io: { readFile: (file) => fs.readFileSync(file, 'utf8'), home, env: {}, now: () => NOW } };
}

function bash(box, command) {
  return review({ tool_name: 'Bash', tool_input: { command }, cwd: box.work }, box.io);
}

const OPTION_BEFORE_VALUE_OPTION = [
  'timeout -f -k 5 10',
  'timeout -p -s KILL 10',
  'gtimeout --fore -k 5 10',
  'timeout --pres -s TERM 10',
  'echo x | xargs --verb -n 1',
  'echo x | xargs --no-run -P 2',
  'echo x | xargs -t --max-args 1 -n 1',
  'parallel -q -j 2',
  'echo x | parallel --dry-run -j 2',
  'sudo -h -u root',
  'sudo --pres -u root',
  'nice -5 -n 3',
  'ionice -t -c 3',
  'stdbuf --x -o 0',
  'setsid --wai -c',
  'caffeinate -t 5 -w 1',
  'chronic -x -e',
  'watch --pre -n 1',
];

const WRAPPER_VALUE_OPTION = [
  '/usr/bin/time -o f',
  'time -o f',
  'time -f %e',
  'npx --cache /tmp',
  'bunx --bun -p x',
  'uvx --index-url x',
  'uv run --index-url x',
  'poetry run -C x',
  'pnpm exec --reporter silent',
  'yarn exec --cwd x',
  'bun x --bun -p x',
  'dotenv --debug x',
  'env-cmd --verbose -f x',
  'env --chd /tmp',
  'env --uns HOME',
];

test('an option the gate cannot prove valueless never hides the command after a value option', async (t) => {
  const box = sandbox(t);
  for (const prefix of [...OPTION_BEFORE_VALUE_OPTION, ...WRAPPER_VALUE_OPTION]) {
    const read = `${prefix} security ${TOKEN_READ}`;
    const reset = `${prefix} supabase db reset --linked`;
    const result = await bash(box, read);
    assert.equal(result?.decision, 'deny', `${read}: ${JSON.stringify(result)}`);
    assert.match(result.reason, TRANSCRIPT, read);
    const resetResult = await bash(box, reset);
    assert.equal(resetResult?.decision, 'deny', `${reset}: ${JSON.stringify(resetResult)}`);
    assert.match(resetResult.reason, SUPABASE_REFUSED, reset);
  }
});

test('an option ahead of a value option still lets the gate see destructive psql', async (t) => {
  const box = sandbox(t);
  const command = "timeout -f -k 5 10 psql service=app-prod -c 'drop table public.t'";
  const result = await bash(box, command);
  assert.notEqual(result, null, command);
  assert.ok(['ask', 'deny'].includes(result.decision), `${command}: ${JSON.stringify(result)}`);
});

test('an abbreviated split-string option of env is read as the command text it carries', async (t) => {
  const box = sandbox(t);
  for (const command of [`env --split 'security ${TOKEN_READ}'`, `env --spl='security ${TOKEN_READ}'`]) {
    const result = await bash(box, command);
    assert.equal(result?.decision, 'deny', `${command}: ${JSON.stringify(result)}`);
    assert.match(result.reason, TRANSCRIPT, command);
  }
});

test('runners and wrappers running harmless commands stay unprompted', async (t) => {
  const box = sandbox(t);
  const harmless = [
    'git ls-files | xargs grep -l security',
    'git ls-files | xargs -0 grep supabase',
    'git ls-files | xargs -n1 grep security',
    "find . -name '*.md' -exec grep -l supabase {} +",
    "env -S 'echo security'",
    "env --split 'echo security'",
    'nice -n 5 grep security notes.txt',
    'timeout 5 grep supabase notes.txt',
    'timeout -f 5 grep supabase notes.txt',
    'npx -y prettier --check security.md',
    'uv run --with x pytest -k supabase',
    'time -p grep security notes.txt',
    'dotenv -e .env -- grep security notes.txt',
    'env-cmd -f .env grep supabase notes.txt',
    'security find-generic-password -s other-item -w',
    'supabase db reset',
  ];
  for (const command of harmless) assert.equal(await bash(box, command), null, command);
});

test('a package or option value that names the command it installs leaves a read-only command unprompted', async (t) => {
  const box = sandbox(t);
  const reads = [
    'npx -p @railway/cli railway status',
    'npx -p supabase supabase status',
    'npx --package supabase supabase migration list',
    'npx -y -p supabase supabase status',
    'npx --yes --package supabase supabase status',
    'npm exec -p supabase supabase status',
    'npm exec --package supabase -- supabase status',
    'pnpm dlx --package supabase supabase status',
    'yarn dlx -p supabase supabase status',
    'bunx -p supabase supabase status',
    'bun x -p supabase supabase status',
    'uvx --from supabase supabase status',
    'uv run --with supabase supabase status',
    'sudo -u supabase supabase status',
    'time -o supabase supabase status',
    'timeout -s supabase 10 supabase status',
    'env-cmd -f supabase supabase status',
    'dotenv -e supabase supabase status',
  ];
  for (const command of reads) assert.equal(await bash(box, command), null, command);
});

test('a value option read as certain still lets the gate see the token read it could hide', async (t) => {
  const box = sandbox(t);
  const prefixes = [
    'npx -p x',
    'npx -y -p security',
    'npx --cache /tmp -p security',
    'npx -p --',
    'sudo -E -u root',
    'ionice -tc 3',
    'ionice -c3',
    'nice -n5',
    'echo x | xargs -tn 1',
  ];
  for (const prefix of prefixes) {
    const read = `${prefix} security ${TOKEN_READ}`;
    const result = await bash(box, read);
    assert.equal(result?.decision, 'deny', `${read}: ${JSON.stringify(result)}`);
    assert.match(result.reason, TRANSCRIPT, read);
  }
});

const RESET_LINKED = 'supabase db reset --linked';
const PROJECT_DELETE = 'supabase projects delete abcdefghijklmnopqrst';

test('npm exec and npx flags whose real grammar differs from npx -p never hide a remote reset, a project delete or the token read', async (t) => {
  const box = sandbox(t);
  const refusedOutright = [
    'npm exec -p supabase -- db reset --linked',
    'npm exec -p supabase -- projects delete abcdefghijklmnopqrst',
    'npm exec --parseable supabase -- db reset --linked',
    `time -o f ${RESET_LINKED}`,
    `timeout -s KILL 5 ${RESET_LINKED}`,
  ];
  const tokenReads = [`npx -p x security ${TOKEN_READ}`, `sudo -E -u root security ${TOKEN_READ}`, `ionice -tc 3 security ${TOKEN_READ}`];
  for (const literal of ['true', 'false']) {
    refusedOutright.push(
      `npx --no ${literal} ${RESET_LINKED}`,
      `npx --no ${literal} -- ${RESET_LINKED}`,
      `npx --no ${literal} ${PROJECT_DELETE}`,
      `npm exec -y ${literal} -- ${RESET_LINKED}`,
      `npm exec --yes ${literal} -- ${RESET_LINKED}`,
      `npm exec --no ${literal} -- ${RESET_LINKED}`,
    );
    tokenReads.push(`npm exec --yes ${literal} -- security ${TOKEN_READ}`);
  }
  for (const command of refusedOutright) {
    const result = await bash(box, command);
    assert.equal(result?.decision, 'deny', `${command}: ${JSON.stringify(result)}`);
    assert.match(result.reason, SUPABASE_REFUSED, command);
  }
  const pushCommand = 'npm exec -p supabase db push -- --linked';
  const push = await bash(box, pushCommand);
  assert.equal(push?.decision, 'deny', `${pushCommand}: ${JSON.stringify(push)}`);
  assert.match(push.reason, /db push against a remote project is refused/, pushCommand);
  for (const command of tokenReads) {
    const result = await bash(box, command);
    assert.equal(result?.decision, 'deny', `${command}: ${JSON.stringify(result)}`);
    assert.match(result.reason, TRANSCRIPT, command);
  }
});

test('a long chain of sudo user options ending in the token read is still refused', async (t) => {
  const box = sandbox(t);
  const command = `${'sudo -u root '.repeat(5000)}security ${TOKEN_READ}`;
  const result = await bash(box, command);
  assert.equal(result?.decision, 'deny', JSON.stringify(result));
});
