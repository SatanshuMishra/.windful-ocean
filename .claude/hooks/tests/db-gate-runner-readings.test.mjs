import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { review } from '../db-gate.mjs';

const NOW = '2026-11-29T12:00:00.000Z';
const DESTRUCTIVE_SQL_REFUSED = /destructive SQL refused in psql/;
const HOSTED = 'postgresql://postgres@db.example.com:5432/postgres';
const PACKAGE_RUNNERS = [
  'npx', 'npx --yes', 'npx --foo', 'bunx', 'uvx', 'npm exec', 'bun x', 'pnpm dlx', 'yarn dlx', 'yarn exec', 'pnpm exec',
  'pnpm exec --silent', 'uv run', 'uv run --no-project', 'poetry run', 'bundle exec', 'pipenv run', 'pdm run', 'hatch run', 'rye run',
];

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'db-gate-runner-readings-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'drop.sql'), 'DROP TABLE users;\n');
  return { work, io: { readFile: (file) => fs.readFileSync(file, 'utf8'), home, env: {}, now: () => NOW } };
}

function bash(box, command) {
  return review({ tool_name: 'Bash', tool_input: { command }, cwd: box.work }, box.io);
}

async function assertRefused(box, command) {
  const result = await bash(box, command);
  assert.equal(result?.decision, 'deny', `${command}: ${JSON.stringify(result)}`);
  assert.match(result.reason, DESTRUCTIVE_SQL_REFUSED, command);
}

test('the -c of a command a package runner starts is the command\'s own option, never the runner\'s call', async (t) => {
  const box = sandbox(t);
  const ownOptions = [
    "-c 'DROP TABLE users'",
    "-v ON_ERROR_STOP=1 -c 'TRUNCATE users'",
    "--call 'DROP TABLE users' -c 'DROP TABLE users'",
    "-c 'DROP TABLE users' --call='DROP TABLE users'",
  ];
  for (const runner of PACKAGE_RUNNERS) {
    for (const own of ownOptions) {
      await assertRefused(box, `${runner} psql ${HOSTED} ${own}`);
      await assertRefused(box, `${runner} -- psql ${HOSTED} ${own}`);
    }
  }
});

test('a call option written before the started command is still read as the runner\'s shell text', async (t) => {
  const box = sandbox(t);
  const calls = [
    `npx -c 'psql ${HOSTED} -c "DROP TABLE users"'`,
    `npx --call 'psql ${HOSTED} -c "DROP TABLE users"'`,
    `npm exec --call='psql ${HOSTED} -c "DROP TABLE users"'`,
    `npm exec --yes -c 'psql ${HOSTED} -c "DROP TABLE users"'`,
    `npx --foo bar -c 'psql ${HOSTED} -c "DROP TABLE users"'`,
  ];
  for (const command of calls) await assertRefused(box, command);
});

test('a psql connection URI whose path ends in /psql is never mistaken for a repeat of the psql command', async (t) => {
  const box = sandbox(t);
  const urisEndingInPsql = [
    'postgresql://postgres@db.example.com/app?application_name=/psql',
    'postgresql://postgres@db.example.com/psql',
    'postgres://postgres@db.example.com/PSQL',
  ];
  const destructive = ["-c 'DROP TABLE users'", "-c 'UPDATE users SET admin = true'", '-f drop.sql'];
  const wrappers = [
    'nice -5', 'time --foo', 'sudo --foo', 'dotenv --foo', 'env-cmd --foo', 'timeout --foo 10',
    'npx --foo', 'uv run --no-project', 'pnpm exec --silent', 'npm exec --foo', 'bunx --foo',
  ];
  for (const wrapper of wrappers) {
    for (const uri of urisEndingInPsql) {
      for (const sql of destructive) await assertRefused(box, `${wrapper} psql '${uri}' -h localhost ${sql}`);
    }
  }
});

const READS = ['supabase status', 'supabase migration list', 'railway status', 'psql --version', 'pg_dump --version'];

test('a value a runner always reads as an option value is never judged as the command', async (t) => {
  const box = sandbox(t);
  const runners = [
    ['npx -p', '', true], ['npx --package', '', true], ['bunx -p', '', true], ['bunx --package', '', true],
    ['bun x -p', '', true], ['yarn dlx -p', '', true], ['yarn dlx --package', '', true], ['pnpm dlx --package', '', true],
    ['npm exec --package', '', true], ['uvx --from', '', true], ['uvx --with', '', true], ['uv run --with', '', true],
    ['time -o', '', false], ['env-cmd -f', '', false], ['dotenv -e', '', false], ['timeout -s', '5 ', false], ['sudo -u', '', false],
  ];
  for (const [runner, operand, takesCall] of runners) {
    const option = runner.split(' ').pop();
    for (const read of READS) {
      const cli = read.split(' ')[0];
      const shapes = ['', '-y ', '--yes ', `${option} other `].map((between) => `${runner} ${cli} ${between}${operand}${read}`);
      if (takesCall) shapes.push(`${runner} ${cli} -c '${read}'`, `${runner} ${cli} --call '${read}'`);
      for (const command of shapes) assert.equal(await bash(box, command), null, command);
    }
  }
  const leadingFlags = ['npx --yes', 'npx -y', 'npx --no', 'npm exec --yes', 'npm exec -y'];
  for (const flags of leadingFlags) {
    for (const read of READS) {
      const option = flags.startsWith('npx') ? '-p' : '--package';
      const command = `${flags} ${option} ${read.split(' ')[0]} -c '${read}'`;
      assert.equal(await bash(box, command), null, command);
    }
  }
});

test('a reading the gate cannot rule out is judged, so a runner spelling it cannot read with certainty asks', async (t) => {
  const box = sandbox(t);
  const unsure = [
    "npm exec -c 'ls ./node_modules/.bin/psql'", "npx -c 'cd apps/supabase'", "npx --yes -c 'ls supabase/functions/supabase'",
    "pnpm exec -c 'ls bin/pg_dump'", "npm exec --yes -c 'ls bin/pg_restore'", "pnpm dlx -c 'ls apps/railway'",
    "npx --call 'ls bin/psql'", "npx -y --call 'ls tools/railway'", "npm exec -c 'ls apps/supabase' -w web",
    'npm exec -p supabase supabase status',
  ];
  for (const command of unsure) assert.equal((await bash(box, command))?.decision, 'ask', command);
  for (const command of ["npx -c 'supabase status'", 'npx -p supabase supabase status', "npx -p supabase -c 'supabase status'"]) {
    assert.equal(await bash(box, command), null, command);
  }
});

test('a folder change that only a possible reading makes never hides the package scripts of the folder the shell is in', async (t) => {
  const box = sandbox(t);
  const dropScript = `psql '${HOSTED}' -c 'DROP TABLE users'`;
  fs.writeFileSync(path.join(box.work, 'package.json'), JSON.stringify({ scripts: { setup: dropScript } }));
  fs.mkdirSync(path.join(box.work, 'elsewhere'));
  fs.writeFileSync(path.join(box.work, 'elsewhere', 'package.json'), JSON.stringify({ scripts: { setup: 'echo ready' } }));
  const commands = [
    'npx -c cd; npm run setup', 'npx -c cd && npm run setup', 'npm exec -c cd; npm run setup', 'pnpm exec -c pushd; npm run setup',
    'npx --call cd; npm run setup', 'npx -c cd elsewhere; npm run setup', 'time --foo cd cd; npm run setup',
    'npx -c cd; npx -c "npm run setup"', 'yarn exec -c cd; npm run setup', 'uv run -c cd; npm run setup',
  ];
  for (const command of commands) await assertRefused(box, command);
});

test('a folder change a possible reading makes still judges the scripts of the folder it moves to', async (t) => {
  const box = sandbox(t);
  fs.writeFileSync(path.join(box.work, 'package.json'), JSON.stringify({ scripts: { setup: 'echo ready' } }));
  fs.mkdirSync(path.join(box.work, 'elsewhere'));
  const dropScript = `psql '${HOSTED}' -c 'DROP TABLE users'`;
  fs.writeFileSync(path.join(box.work, 'elsewhere', 'package.json'), JSON.stringify({ scripts: { setup: dropScript } }));
  await assertRefused(box, 'time cd elsewhere; npm run setup');
  await assertRefused(box, 'cd elsewhere && npm run setup');
  assert.equal(await bash(box, 'npm run setup'), null);
});

test('a boolean runner flag still lets its true or false value pass to the started command', async (t) => {
  const box = sandbox(t);
  for (const flags of ['npx --yes true', 'npx -y false', 'npm exec --yes true']) {
    await assertRefused(box, `${flags} psql ${HOSTED} -c 'DROP TABLE users'`);
  }
  await assertRefused(box, `npx --yes psql ${HOSTED} -c 'DROP TABLE users'`);
  await assertRefused(box, `npx -p psql psql ${HOSTED} -c 'DROP TABLE users'`);
  await assertRefused(box, `npx -p supabase -y psql ${HOSTED} -c 'DROP TABLE users'`);
});
