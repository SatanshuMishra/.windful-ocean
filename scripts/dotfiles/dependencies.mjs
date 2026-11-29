import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const NPM_ARGUMENTS = ['ci', '--ignore-scripts', '--omit=dev'];
const OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;

function lockfileDigest(clone) {
  const bytes = fs.readFileSync(path.join(clone, 'package-lock.json'));
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function stampPath(clone) {
  return path.join(clone, 'node_modules', '.deps-stamp');
}

function readStamp(clone) {
  try {
    return fs.readFileSync(stampPath(clone), 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function runNpm(clone) {
  return new Promise((resolve) => {
    const child = execFile(
      'npm',
      NPM_ARGUMENTS,
      { cwd: clone, env: { ...process.env, CI: 'true' }, maxBuffer: OUTPUT_LIMIT_BYTES },
      (error) => resolve(error),
    );
    child.stdin?.end();
  });
}

function npmFailure(error) {
  if (typeof error.code === 'number') return `deps: npm ci exited with code ${error.code}`;
  if (error.signal) return `deps: npm ci was stopped by signal ${error.signal}`;
  return `deps: npm could not run: ${error.code ?? 'unknown error'}`;
}

function failed(line) {
  return { status: 1, lines: [line] };
}

export async function run({ clone }) {
  let digest;
  let stamp;
  try {
    digest = lockfileDigest(clone);
    stamp = readStamp(clone);
  } catch (error) {
    return failed(`deps: cannot read the lockfile or install stamp: ${error.code ?? 'unknown error'}`);
  }
  if (stamp === digest) return { status: 0, lines: ['deps: the locked packages are current'] };
  const error = await runNpm(clone);
  if (error) return failed(npmFailure(error));
  try {
    fs.mkdirSync(path.dirname(stampPath(clone)), { recursive: true });
    fs.writeFileSync(stampPath(clone), digest);
  } catch (writeError) {
    return failed(`deps: installed the locked packages but cannot write the install stamp: ${writeError.code ?? 'unknown error'}`);
  }
  return { status: 0, lines: ['deps: installed the locked packages from package-lock.json'] };
}
