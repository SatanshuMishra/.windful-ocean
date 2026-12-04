import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyStatements } from '../sql-statements.mjs';

async function classes(sql) {
  const result = await classifyStatements(sql);
  assert.equal(result.error, undefined, JSON.stringify(result.error));
  return result.statements.map(({ class: statementClass, kind, objects, nonTransactional }) => ({
    class: statementClass,
    kind,
    objects,
    nonTransactional,
  }));
}

test('classifier refuses database, protected schema, owned, role and cascading drops', async () => {
  const statements = await classes(
    'DROP DATABASE app; DROP SCHEMA auth; DROP SCHEMA public; DROP SCHEMA storage; DROP OWNED BY app_user; DROP ROLE app_user; DROP TABLE public.t CASCADE; TRUNCATE public.t CASCADE',
  );
  assert.deepEqual(
    statements.map((statement) => [statement.class, statement.kind, statement.objects]),
    [
      ['refused', 'drop-database', ['app']],
      ['refused', 'drop-schema', ['auth']],
      ['refused', 'drop-schema', ['public']],
      ['refused', 'drop-schema', ['storage']],
      ['refused', 'drop-owned', ['app_user']],
      ['refused', 'drop-role', ['app_user']],
      ['refused', 'drop-table', ['public.t']],
      ['refused', 'truncate', ['public.t']],
    ],
  );
});

test('classifier marks object, column and constraint drops destructive', async () => {
  const statements = await classes(
    'DROP TABLE public.orders; DROP VIEW reports.v; DROP FUNCTION public.f(int); DROP POLICY p ON public.t; DROP SCHEMA reporting; ALTER TABLE t DROP COLUMN c; ALTER TABLE t ALTER COLUMN c TYPE int; ALTER TABLE t DROP CONSTRAINT t_k',
  );
  assert.deepEqual(
    statements.map((statement) => [statement.class, statement.kind, statement.objects]),
    [
      ['destructive', 'drop-table', ['public.orders']],
      ['destructive', 'drop-view', ['reports.v']],
      ['destructive', 'drop-function', ['public.f']],
      ['destructive', 'drop-policy', ['public.t.p']],
      ['destructive', 'drop-schema', ['reporting']],
      ['destructive', 'drop-column', ['public.t.c']],
      ['destructive', 'alter-column-type', ['public.t.c']],
      ['destructive', 'drop-constraint', ['public.t.t_k']],
    ],
  );
  assert.ok(statements.every((statement) => statement.nonTransactional === false));
});

test('classifier marks every row removal and rewrite destructive', async () => {
  const statements = await classes(
    [
      'TRUNCATE public.t',
      'DELETE FROM public.t WHERE id > 5',
      'DELETE FROM public.t',
      'UPDATE public.t SET a = 1',
      'UPDATE public.t SET a = 1 WHERE id = 2',
      'UPDATE public.t SET a = NULL WHERE true',
      'INSERT INTO public.t (id, a) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET a = 2',
      'MERGE INTO public.t USING s ON t.id = s.id WHEN MATCHED THEN DELETE',
      'WITH d AS (DELETE FROM public.t RETURNING id) SELECT count(*) FROM d',
    ].join('; '),
  );
  assert.equal(statements.length, 9);
  for (const statement of statements) {
    assert.equal(statement.class, 'destructive', statement.kind);
    assert.deepEqual(statement.objects, ['public.t'], statement.kind);
  }
  assert.deepEqual(
    statements.map((statement) => statement.kind),
    ['truncate', 'delete', 'delete', 'update', 'update', 'update', 'upsert', 'merge', 'select'],
  );
});

test('classifier marks statements it cannot see into as opaque', async () => {
  const statements = await classes(
    "DO $$ BEGIN EXECUTE 'drop table t'; END $$; CALL public.cleanup(); SELECT public.archive_rows()",
  );
  assert.deepEqual(
    statements.map((statement) => [statement.class, statement.kind]),
    [
      ['opaque', 'do'],
      ['opaque', 'call'],
      ['opaque', 'select'],
    ],
  );
});

test('classifier refuses transaction control and statements that cannot run in a transaction', async () => {
  const statements = await classes(
    'BEGIN; COMMIT; SAVEPOINT s; ROLLBACK; CREATE INDEX CONCURRENTLY i ON public.t (a); VACUUM public.t; DROP INDEX CONCURRENTLY public.i',
  );
  assert.deepEqual(
    statements.map((statement) => [statement.class, statement.kind, statement.nonTransactional]),
    [
      ['transaction-control', 'begin', false],
      ['transaction-control', 'commit', false],
      ['transaction-control', 'savepoint', false],
      ['transaction-control', 'rollback', false],
      ['non-transactional', 'create-index-concurrently', true],
      ['non-transactional', 'vacuum', true],
      ['destructive', 'drop-index', true],
    ],
  );
  assert.deepEqual(statements[6].objects, ['public.i']);
});

test('classifier reads drops the way Postgres does', async () => {
  const sql = [
    '-- DROP TABLE public.t',
    '/* drop table public.u */ CREATE TABLE public.notes (body text);',
    "INSERT INTO public.notes VALUES ('drop table public.t');",
    'CREATE FUNCTION public.f() RETURNS void LANGUAGE sql AS $f$ DROP TABLE public.t $f$;',
    'dRoP tAbLe "Weird Name";',
    'ALTER TABLE public.notes ADD COLUMN n int;',
    'DROP VIEW public.a; DROP VIEW public.b',
  ].join('\n');
  const result = await classifyStatements(sql);
  const statements = result.statements;
  assert.deepEqual(
    statements.map((statement) => [statement.class, statement.kind, statement.objects]),
    [
      ['plain', 'create-table', ['public.notes']],
      ['plain', 'insert', ['public.notes']],
      ['plain', 'create-function', ['public.f']],
      ['destructive', 'drop-table', ['public."Weird Name"']],
      ['plain', 'alter-table', ['public.notes']],
      ['destructive', 'drop-view', ['public.a']],
      ['destructive', 'drop-view', ['public.b']],
    ],
  );
  assert.equal(sql.slice(statements[3].start, statements[3].start + statements[3].length), 'dRoP tAbLe "Weird Name"');
  assert.equal(sql.slice(statements[6].start, statements[6].start + statements[6].length), 'DROP VIEW public.b');
});

test('classifier reports SQL Postgres cannot parse', async () => {
  const broken = await classifyStatements('DROP TABLE;');
  assert.equal(broken.statements, undefined);
  assert.match(broken.error.message, /syntax error/);
  assert.equal(broken.error.position, 'DROP TABLE'.length);

  assert.deepEqual(await classifyStatements(''), { statements: [] });
});
