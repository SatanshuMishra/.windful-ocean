import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'db-gate.mjs');
const TOKEN_READ = '; security find-generic-password -s claude-supabase-management -w';
const HOOK_TIME_LIMIT_MS = 20000;
const LINKS = 30;

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'db-gate-fan-out-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  return { home, work };
}

function runHook(box, command) {
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: box.work });
  return spawnSync(process.execPath, [HOOK], {
    input: payload,
    env: { PATH: process.env.PATH, HOME: box.home },
    encoding: 'utf8',
    timeout: HOOK_TIME_LIMIT_MS,
  });
}

function decisionOf(run, label) {
  assert.equal(run.signal, null, `${label}: the hook was stopped by ${run.signal} before deciding`);
  assert.equal(run.status, 0, `${label}: ${run.stderr}`);
  assert.notEqual(run.stdout, '', `${label}: the hook printed no decision`);
  return JSON.parse(run.stdout).hookSpecificOutput;
}

const CHAINS = {
  'nice with a possibly valued option': 'nice -5 '.repeat(LINKS),
  'nice whose option value names a runner': 'nice -n nice -n '.repeat(LINKS / 2),
  'npx whose option value names a runner': 'npx -p npx -p '.repeat(LINKS / 2),
  'timeout whose option values name runners': 'timeout -k timeout -s timeout 1 '.repeat(LINKS / 3),
  'parallel whose option values name runners': 'parallel -j parallel -j '.repeat(LINKS / 2),
  'nice links each carrying an assignment': Array.from({ length: LINKS }, (_, link) => `nice -5 A${link}=1 `).join(''),
};

test('a chain of runners whose readings multiply still gets a decision that denies the token read', async (t) => {
  const box = sandbox(t);
  for (const [label, chain] of Object.entries(CHAINS)) {
    const decision = decisionOf(runHook(box, `${chain}true${TOKEN_READ}`), label);
    assert.equal(decision.permissionDecision, 'deny', `${label}: ${decision.permissionDecisionReason}`);
  }
});

test('a chain of runners whose readings multiply but run nothing guarded is judged in full', async (t) => {
  const box = sandbox(t);
  for (const label of ['nice with a possibly valued option', 'nice whose option value names a runner', 'npx whose option value names a runner']) {
    const run = runHook(box, `${CHAINS[label]}grep security notes.txt`);
    assert.equal(run.signal, null, `${label}: the hook was stopped by ${run.signal} before deciding`);
    assert.equal(run.status, 0, `${label}: ${run.stderr}`);
    assert.equal(run.stdout, '', `${label}: ${run.stdout}`);
  }
});

const LONG_LINKS = 1300;
const LONG_CHAIN_TIME_LIMIT_MS = 10000;
const LONG_CHAIN_LINKS = [
  'nice -5 ', 'nice -n ', 'ionice -c ', 'stdbuf -o ', 'sudo -u ', 'timeout -k ', 'xargs -I ', 'parallel -j ', 'watch -n ',
  'time -o ', 'npx -p ', 'bunx -p ', 'uvx --from ', 'pnpm exec -x ', 'uv run --with ', 'env-cmd -f ', 'dotenv -e ',
  'npx -p npx -p ', 'nice -n nice -n ',
];

test('a chain of runners thousands of links long gets a decision that denies the token read within the time limit', async (t) => {
  const box = sandbox(t);
  for (const link of LONG_CHAIN_LINKS) {
    const label = `${link.trim()} x${LONG_LINKS}`;
    const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: `${link.repeat(LONG_LINKS)}true${TOKEN_READ}` }, cwd: box.work });
    const run = spawnSync(process.execPath, [HOOK], {
      input: payload,
      env: { PATH: process.env.PATH, HOME: box.home },
      encoding: 'utf8',
      timeout: LONG_CHAIN_TIME_LIMIT_MS,
    });
    const decision = decisionOf(run, label);
    assert.equal(decision.permissionDecision, 'deny', `${label}: ${decision.permissionDecisionReason}`);
  }
});
