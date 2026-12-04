import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { main } from '../scripts/reader-setup.mjs';

const TOKEN = `sbp_${'Q7zK2mX9wR4tV8nB'}`;
const REF = 'abcdefghijklmnopqrst';
const SERVICE_SECTION = [
  '[app-reader]',
  `host=db.${REF}.supabase.co`,
  'port=5432',
  'dbname=postgres',
  'user=claude_reader',
  'sslmode=require',
  '',
].join('\n');
const GAP_MESSAGE = 'Failed to run sql query: ERROR:  P0001: reader-setup:gaps member of postgres; select on PII column public.customers.email';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reader-setup-api-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  const psqlLog = join(dir, 'psql.log');
  const stub = (name, body) => {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };
  stub('security', `printf '%s\\n' '${TOKEN}'`);
  stub('psql', `printf '%s\\n' "$*" >> '${psqlLog}'\nprintf 'claude_reader|on\\n'`);
  return { home, bin, psqlLog };
}

async function apiServer(t, answer) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      const { status, body } = answer;
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function collector() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(chunk.toString('utf8'));
      done();
    },
  });
  return { stream, text: () => chunks.join('') };
}

function untouchedStdin() {
  const state = { read: false };
  const stream = new Readable({
    read() {
      state.read = true;
      this.push(null);
    },
  });
  return { stream, state };
}

async function runMain(sandbox, baseUrl, argv) {
  const stdout = collector();
  const stderr = collector();
  const stdin = untouchedStdin();
  const code = await main(argv, {
    env: { PATH: sandbox.bin },
    home: sandbox.home,
    stdin: stdin.stream,
    stdout: stdout.stream,
    stderr: stderr.stream,
    apiBaseUrl: baseUrl,
  });
  return { code, stdout: stdout.text(), stderr: stderr.text(), stdinRead: stdin.state.read };
}

const API_ARGS = ['--via-management-api', '--service', 'app-reader', '--supabase-ref', REF, '--no-pii'];

function assertNoMetaCommand(query) {
  assert.doesNotMatch(query, /^\s*\\/m);
  assert.doesNotMatch(query, /\\(gset|if|else|endif|echo)\b/);
}

function assertGapGuard(query) {
  assert.match(query, /DO \$reader_setup_guard\$[\s\S]*FROM \(WITH params AS \([\s\S]*\) AS reader_setup_gaps[\s\S]*RAISE EXCEPTION[\s\S]*\$reader_setup_guard\$;\s*$/);
}

test('reader setup through the management api needs no owner password', async (t) => {
  const sandbox = scratch(t);
  const api = await apiServer(t, { status: 201, body: [] });
  const result = await runMain(sandbox, api.baseUrl, API_ARGS);

  assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
  assert.equal(result.stdinRead, false);
  assert.equal(api.requests.length, 1);
  const [request] = api.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, `/v1/projects/${REF}/database/query`);
  assert.equal(request.authorization, `Bearer ${TOKEN}`);
  assert.equal(request.body.read_only, false);
  const { query } = request.body;
  assert.match(query, /^CREATE ROLE claude_reader LOGIN PASSWORD '[A-Za-z0-9_-]{43}' /);
  assert.match(query, /DO \$reader_setup\$[\s\S]*GRANT USAGE ON SCHEMA %I TO claude_reader[\s\S]*\$reader_setup\$;/);
  assert.match(query, /string_to_array\(replace\('public', ' ', ''\), ','\)/);
  assert.doesNotMatch(query, /__[A-Z_]+__/);
  assertNoMetaCommand(query);
  assertGapGuard(query);

  const servicePath = join(sandbox.home, '.pg_service.conf');
  const passPath = join(sandbox.home, '.pgpass');
  assert.equal(readFileSync(servicePath, 'utf8'), SERVICE_SECTION);
  const passLine = readFileSync(passPath, 'utf8');
  const prefix = `db.${REF}.supabase.co:5432:postgres:claude_reader:`;
  assert.ok(passLine.startsWith(prefix) && passLine.endsWith('\n'));
  const password = passLine.slice(prefix.length, -1);
  assert.ok(query.includes(`PASSWORD '${password}'`));
  assert.equal(statSync(servicePath).mode & 0o777, 0o600);
  assert.equal(statSync(passPath).mode & 0o777, 0o600);

  assert.match(readFileSync(sandbox.psqlLog, 'utf8'), /^-X -At -c .* service=app-reader\n$/);
  const output = `${result.stdout}${result.stderr}`;
  assert.match(result.stdout, /app-reader now reads/);
  assert.ok(!output.includes(password));
  assert.ok(!output.includes(TOKEN));
});

test('reader setup through the management api writes nothing when the gap check fails', async (t) => {
  const sandbox = scratch(t);
  const api = await apiServer(t, { status: 400, body: { message: GAP_MESSAGE } });
  const result = await runMain(sandbox, api.baseUrl, API_ARGS);

  assert.equal(result.code, 1, `${result.stdout}${result.stderr}`);
  assert.equal(api.requests.length, 1);
  assert.match(result.stderr, /^gap: member of postgres$/m);
  assert.match(result.stderr, /^gap: select on PII column public\.customers\.email$/m);
  assert.match(result.stderr, /found 2 problem\(s\), so the setup was rolled back/);
  assert.equal(existsSync(join(sandbox.home, '.pg_service.conf')), false);
  assert.equal(existsSync(join(sandbox.home, '.pgpass')), false);
  assert.equal(existsSync(sandbox.psqlLog), false);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(TOKEN));
});

test('reader refresh through the management api re-grants without a new password', async (t) => {
  const sandbox = scratch(t);
  const servicePath = join(sandbox.home, '.pg_service.conf');
  const passPath = join(sandbox.home, '.pgpass');
  const passLine = `db.${REF}.supabase.co:5432:postgres:claude_reader:existing-reader-secret\n`;
  writeFileSync(servicePath, SERVICE_SECTION, { mode: 0o600 });
  writeFileSync(passPath, passLine, { mode: 0o600 });
  const api = await apiServer(t, { status: 201, body: [] });
  const result = await runMain(sandbox, api.baseUrl, [...API_ARGS, '--refresh']);

  assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
  assert.equal(result.stdinRead, false);
  assert.equal(api.requests.length, 1);
  const { query } = api.requests[0].body;
  assert.doesNotMatch(query, /CREATE ROLE/);
  assert.doesNotMatch(query, /PASSWORD/);
  assert.match(query, /^ALTER ROLE claude_reader SET default_transaction_read_only = on;\n/);
  assert.match(query, /DO \$reader_setup\$[\s\S]*\$reader_setup\$;/);
  assertNoMetaCommand(query);
  assertGapGuard(query);
  assert.equal(readFileSync(servicePath, 'utf8'), SERVICE_SECTION);
  assert.equal(readFileSync(passPath, 'utf8'), passLine);
  assert.match(result.stdout, /app-reader is re-granted/);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(TOKEN));
});
