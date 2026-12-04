import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createManagementApi, readManagementToken } from '../supabase-api.mjs';

const TOKEN = `sbp_${'0123456789abcdef'.repeat(3).slice(0, 40)}`;
const PROJECT_REF = 'abcdefghijklmnopqrst';

function assertHoldsNoTokenPart(text) {
  assert.ok(!text.includes(TOKEN), 'output holds the token');
  assert.ok(!text.includes(TOKEN.slice(4, 16)), 'output holds part of the token');
  assert.ok(!text.includes(TOKEN.slice(-12)), 'output holds the end of the token');
}

function errorText(error) {
  return `${error.message}\n${String(error)}\n${error.stack ?? ''}`;
}

async function withServer(answers, run) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
      res.writeHead(answer.status, { 'Content-Type': 'application/json', ...(answer.headers ?? {}) });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run({ baseUrl, requests });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function closedPortBaseUrl() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

function recordingDelay() {
  const pauses = [];
  return { pauses, delay: async (ms) => { pauses.push(ms); } };
}

test('management api sends the token as a bearer header and never prints it', async () => {
  await withServer(
    [
      { status: 200, body: [{ id: PROJECT_REF, name: 'app-prod' }] },
      { status: 500, body: { message: 'database is unavailable' } },
    ],
    async ({ baseUrl, requests }) => {
      const api = createManagementApi({ token: TOKEN, baseUrl });

      const projects = await api.listProjects();
      assert.deepEqual(projects, [{ id: PROJECT_REF, name: 'app-prod' }]);
      assert.equal(requests[0].method, 'GET');
      assert.equal(requests[0].url, '/v1/projects');
      assert.equal(requests[0].headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(requests[0].headers['content-type'], 'application/json');

      const error = await api.getProject(PROJECT_REF).then(
        () => assert.fail('a 500 answer resolved'),
        (thrown) => thrown,
      );
      assert.equal(requests[1].url, `/v1/projects/${PROJECT_REF}`);
      assert.match(error.message, /GET \/v1\/projects\/abcdefghijklmnopqrst/);
      assert.match(error.message, /500/);
      assert.match(error.message, /database is unavailable/);
      assertHoldsNoTokenPart(errorText(error));
    },
  );
});

test('management api routes reads to the read-only endpoint and writes to the query endpoint', async () => {
  await withServer(
    [
      { status: 200, body: [{ count: 3 }] },
      { status: 201, body: [] },
    ],
    async ({ baseUrl, requests }) => {
      const api = createManagementApi({ token: TOKEN, baseUrl });

      assert.deepEqual(await api.readOnlyQuery(PROJECT_REF, 'select count(*) from public.orders'), [{ count: 3 }]);
      assert.deepEqual(await api.writeQuery(PROJECT_REF, 'create table public.audit (id bigint)'), []);

      assert.equal(requests[0].method, 'POST');
      assert.equal(requests[0].url, `/v1/projects/${PROJECT_REF}/database/query/read-only`);
      assert.deepEqual(JSON.parse(requests[0].body), { query: 'select count(*) from public.orders' });
      assert.equal(requests[0].headers.authorization, `Bearer ${TOKEN}`);

      assert.equal(requests[1].method, 'POST');
      assert.equal(requests[1].url, `/v1/projects/${PROJECT_REF}/database/query`);
      assert.deepEqual(JSON.parse(requests[1].body), {
        query: 'create table public.audit (id bigint)',
        read_only: false,
      });
      assert.equal(requests[1].headers.authorization, `Bearer ${TOKEN}`);
    },
  );
});

test('management api waits out one rate limit and then gives up', async () => {
  const onceLimited = recordingDelay();
  await withServer(
    [
      { status: 429, headers: { 'X-RateLimit-Reset': '1' }, body: { message: 'too many requests' } },
      { status: 200, body: [{ id: PROJECT_REF }] },
    ],
    async ({ baseUrl, requests }) => {
      const api = createManagementApi({ token: TOKEN, baseUrl, delay: onceLimited.delay });
      assert.deepEqual(await api.listProjects(), [{ id: PROJECT_REF }]);
      assert.equal(requests.length, 2);
    },
  );
  assert.deepEqual(onceLimited.pauses, [1000]);

  const twiceLimited = recordingDelay();
  await withServer(
    [{ status: 429, headers: { 'X-RateLimit-Reset': '1' }, body: { message: 'too many requests' } }],
    async ({ baseUrl, requests }) => {
      const api = createManagementApi({ token: TOKEN, baseUrl, delay: twiceLimited.delay });
      const error = await api.listProjects().then(
        () => assert.fail('a second 429 resolved'),
        (thrown) => thrown,
      );
      assert.match(error.message, /GET \/v1\/projects/);
      assert.match(error.message, /rate limited/);
      assert.match(error.message, /429/);
      assert.match(error.message, /too many requests/);
      assertHoldsNoTokenPart(errorText(error));
      assert.equal(requests.length, 2);
    },
  );
  assert.deepEqual(twiceLimited.pauses, [1000]);

  const unreachable = recordingDelay();
  const api = createManagementApi({ token: TOKEN, baseUrl: await closedPortBaseUrl(), delay: unreachable.delay });
  const networkError = await api.listProjects().then(
    () => assert.fail('a closed port resolved'),
    (thrown) => thrown,
  );
  assert.match(networkError.message, /GET \/v1\/projects could not be reached: ECONNREFUSED/);
  assertHoldsNoTokenPart(errorText(networkError));
  assert.deepEqual(unreachable.pauses, []);

  for (const pause of [...onceLimited.pauses, ...twiceLimited.pauses]) {
    assert.ok(pause <= 60_000, `waited ${pause} ms`);
  }
});

test('management api gives up at once when a rate limit resets more than a minute away', async () => {
  const farReset = String(Math.floor(Date.now() / 1000) + 3600);
  const limited = recordingDelay();
  await withServer(
    [{ status: 429, headers: { 'X-RateLimit-Reset': farReset }, body: { message: 'too many requests' } }],
    async ({ baseUrl, requests }) => {
      const api = createManagementApi({ token: TOKEN, baseUrl, delay: limited.delay });
      const error = await api.listBackups(PROJECT_REF).then(
        () => assert.fail('a far rate limit resolved'),
        (thrown) => thrown,
      );
      assert.match(error.message, /GET \/v1\/projects\/abcdefghijklmnopqrst\/database\/backups/);
      assert.match(error.message, /rate limited/);
      assert.equal(requests.length, 1);
    },
  );
  assert.deepEqual(limited.pauses, []);
});

function securityStub(script) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'supabase-api-security-')));
  const path = join(dir, 'security');
  writeFileSync(path, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done > '${dir}/args'\n${script}\n`);
  chmodSync(path, 0o755);
  return {
    dir,
    env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir },
    recordedArgs: () => readFileSync(join(dir, 'args'), 'utf8').split('\n').filter((line) => line !== ''),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('management token is read from the keychain under its fixed service name', async () => {
  const present = securityStub(`printf '%s\\n' '${TOKEN}'`);
  const missing = securityStub('exit 44');
  const failing = securityStub('exit 1');
  try {
    assert.equal(await readManagementToken({ profile: 'app-prod', env: present.env }), TOKEN);
    assert.deepEqual(present.recordedArgs(), [
      'find-generic-password',
      '-s',
      'claude-supabase-management',
      '-a',
      'app-prod',
      '-w',
    ]);

    assert.equal(await readManagementToken({ env: present.env }), TOKEN);
    assert.deepEqual(present.recordedArgs().slice(3, 5), ['-a', 'default']);

    const missingError = await readManagementToken({ profile: 'app-prod', env: missing.env }).then(
      () => assert.fail('a missing item resolved'),
      (thrown) => thrown,
    );
    assert.match(
      missingError.message,
      /security add-generic-password -s claude-supabase-management -a app-prod -w$/,
    );
    assertHoldsNoTokenPart(errorText(missingError));

    const failingError = await readManagementToken({ profile: 'app-prod', env: failing.env }).then(
      () => assert.fail('a failing security resolved'),
      (thrown) => thrown,
    );
    assert.match(failingError.message, /security find-generic-password failed with exit code 1/);
    assertHoldsNoTokenPart(errorText(failingError));
  } finally {
    present.remove();
    missing.remove();
    failing.remove();
  }
});

test('management api ignores a base url set in the environment', async () => {
  const previous = process.env.SUPABASE_API_URL;
  process.env.SUPABASE_API_URL = 'http://127.0.0.1:9';
  try {
    const seenUrls = [];
    const api = createManagementApi({
      token: TOKEN,
      fetch: async (url) => {
        seenUrls.push(String(url));
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });
    assert.deepEqual(await api.listProjects(), []);
    assert.deepEqual(seenUrls, ['https://api.supabase.com/v1/projects']);
    assert.ok(seenUrls.every((url) => !url.includes('127.0.0.1')));
  } finally {
    if (previous === undefined) delete process.env.SUPABASE_API_URL;
    else process.env.SUPABASE_API_URL = previous;
  }
});
