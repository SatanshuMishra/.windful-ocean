import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createManagementApi } from '../supabase-api.mjs';

async function answering(t, message) {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ message }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return createManagementApi({ token: 'sbp_errortesttoken000', baseUrl: `http://127.0.0.1:${server.address().port}` });
}

async function failureOf(api) {
  try {
    await api.writeQuery('abcdefghijklmnopqrst', 'create unique index users_email_key on public.users (email)');
  } catch (error) {
    return error.message;
  }
  return assert.fail('the failed write resolved');
}

test('a failed write names the error but withholds the row values postgres puts in it', async (t) => {
  const unique = await failureOf(await answering(
    t,
    'Failed to run sql query: ERROR:  23505: could not create unique index "users_email_key"\nDETAIL:  Key (email)=(alice@example.com) is duplicated.',
  ));
  assert.match(unique, /status 400/);
  assert.match(unique, /could not create unique index "users_email_key"/);
  assert.ok(!unique.includes('alice@example.com'), unique);

  const oneLine = await failureOf(await answering(
    t,
    'ERROR: 23502: null value in column "email" of relation "users" violates not-null constraint DETAIL: Failing row contains (7, bob@example.com).',
  ));
  assert.match(oneLine, /null value in column "email" of relation "users"/);
  assert.ok(!oneLine.includes('bob@example.com'), oneLine);

  const cast = await failureOf(await answering(t, 'ERROR:  22P02: invalid input syntax for type integer: "carol@example.com"'));
  assert.match(cast, /invalid input syntax for type integer/);
  assert.ok(!cast.includes('carol@example.com'), cast);
});
