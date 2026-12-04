import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../dependencies.mjs';

const repo = path.resolve(import.meta.dirname, '..', '..', '..');

const LOCKFILE = JSON.stringify({
  name: 'app-fixture',
  version: '0.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: { '': { name: 'app-fixture', version: '0.0.0' } },
});

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

async function withClone(exitCode, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dotfiles-deps-'));
  const clone = path.join(root, 'clone');
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'npm.log');
  fs.mkdirSync(clone);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(clone, 'package.json'), JSON.stringify({ name: 'app-fixture', version: '0.0.0' }));
  fs.writeFileSync(path.join(clone, 'package-lock.json'), LOCKFILE);
  fs.writeFileSync(
    path.join(bin, 'npm'),
    `#!/bin/sh\nprintf '%s|%s\\n' "$(pwd -P)" "$*" >> '${log}'\nexit ${exitCode}\n`,
    { mode: 0o755 },
  );
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  const npmCalls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  try {
    await body({ clone, npmCalls, stamp: path.join(clone, 'node_modules', '.deps-stamp') });
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('deps installs the locked packages when they are missing or stale', () => withClone(0, async ({ clone, npmCalls, stamp }) => {
  const expectedCall = `${fs.realpathSync(clone)}|ci --ignore-scripts --omit=dev`;

  const missing = await run({ clone, home: clone });
  assert.equal(missing.status, 0, missing.lines.join('\n'));
  assert.deepEqual(npmCalls(), [expectedCall]);
  assert.equal(fs.readFileSync(stamp, 'utf8'), sha256(LOCKFILE));

  fs.writeFileSync(stamp, sha256('another lockfile'));
  const stale = await run({ clone, home: clone });
  assert.equal(stale.status, 0, stale.lines.join('\n'));
  assert.deepEqual(npmCalls(), [expectedCall, expectedCall]);
  assert.equal(fs.readFileSync(stamp, 'utf8'), sha256(LOCKFILE));
  assert.ok(stale.lines.every((line) => line.startsWith('deps: ')));
}));

test('deps skips when the installed packages match the lockfile', () => withClone(0, async ({ clone, npmCalls, stamp }) => {
  fs.mkdirSync(path.dirname(stamp));
  fs.writeFileSync(stamp, sha256(LOCKFILE));

  const result = await run({ clone, home: clone });

  assert.equal(result.status, 0);
  assert.deepEqual(result.lines, ['deps: the locked packages are current']);
  assert.deepEqual(npmCalls(), []);
}));

test('deps reports a failed npm install', () => withClone(1, async ({ clone, npmCalls, stamp }) => {
  const result = await run({ clone, home: clone });

  assert.equal(result.status, 1);
  assert.equal(npmCalls().length, 1);
  assert.ok(
    result.lines.some((line) => line.startsWith('deps: ') && line.includes('npm') && /\bcode 1\b/.test(line)),
    result.lines.join('\n'),
  );
  assert.equal(fs.existsSync(stamp), false);
}));

test('the sql parser is pinned to one exact version', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  assert.match(manifest.dependencies['libpg-query'], /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.scripts.pretest, 'node scripts/dotfiles/cli.mjs deps');

  const ignored = fs.readFileSync(path.join(repo, '.gitignore'), 'utf8').split('\n').map((line) => line.trim());
  assert.ok(ignored.includes('node_modules/'));
});
