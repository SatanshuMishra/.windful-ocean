#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLAN_FORMAT, planSha256, summarizePlan, validatePlan, verificationQuery } from '../../../lib/database/migration-plan.mjs';
import { classifyStatements } from '../../../lib/database/sql-statements.mjs';
import { createManagementApi, readManagementToken, withheldRowValues } from '../../../lib/database/supabase-api.mjs';
import { serviceNames } from './reader-setup.mjs';

const MIGRATION_FILE = /^(\d+)_(.+)\.sql$/;
const VERSION = /^\d+$/;
const DIGEST = /^[0-9a-f]{64}$/;
const READER_SERVICE = /^[A-Za-z0-9_.-]+-reader$/;
const REGEX_SPECIAL = /[\\^$.|?*+()[\]{}]/g;
const COMMENT_TOKENS = new Set(['SQL_COMMENT', 'C_COMMENT']);
const HISTORY_RELATION = 'supabase_migrations.schema_migrations';
const HISTORY_PRESENT_QUERY = `select to_regclass('${HISTORY_RELATION}') is not null as present`;
const HISTORY_VERSIONS_QUERY = `select version from ${HISTORY_RELATION} order by version`;
const HISTORY_SETUP = Object.freeze([
  'create schema if not exists supabase_migrations;',
  `create table if not exists ${HISTORY_RELATION} (version text primary key, statements text[], name text);`,
]);
const INSTALLED_COMMAND = 'node ~/.claude/skills/platform-engineer/scripts/migrate.mjs';
const SEAL_ALGORITHM = 'hmac-sha256';
const SEAL_DIGEST = /^[0-9a-f]{64}$/;
const PLAIN_SHELL_WORD = /^[A-Za-z0-9_./@%+=:,-]+$/;
const PLAN_FLAGS = Object.freeze({ allowed: new Set(['--migrations', '--evidence', '--out', '--profile']), required: ['--migrations', '--evidence', '--out'] });
const APPLY_FLAGS = Object.freeze({ allowed: new Set(['--plan', '--sha256', '--profile']), required: ['--plan', '--sha256'] });
const WHOLE_RELATION_DROPS = new Set(['drop-table', 'drop-materialized-view', 'drop-foreign-table', 'truncate']);
const ROWLESS_RELATION_DROPS = new Set(['drop-view', 'drop-sequence', 'drop-index']);
const FILTERED_KINDS = new Set(['delete', 'update']);
const UPPER_BOUND_KINDS = new Set(['merge', 'upsert']);
const COLUMN_KINDS = new Set(['drop-column', 'alter-column-type']);
const ROUTINE_DROPS = new Set(['drop-function', 'drop-procedure', 'drop-routine', 'drop-aggregate']);
const TYPE_DROPS = new Set(['drop-type', 'drop-domain']);
const USAGE = [
  'Usage:',
  '  migrate.mjs plan --migrations <dir> --evidence <file> --out <plan file> [--profile <name>]',
  '  migrate.mjs apply --plan <plan file> --sha256 <digest> [--profile <name>]',
].join('\n');

class UsageError extends Error {}

class Refusal extends Error {
  constructor(reasons) {
    super(reasons.join('\n'));
    this.reasons = reasons;
  }
}

function redactAll(text, secrets) {
  return secrets.reduce((current, secret) => current.split(secret).join('[redacted]'), text);
}

function reporter(io, secrets = []) {
  return Object.freeze({
    out: (line) => io.stdout.write(`${redactAll(line, secrets)}\n`),
    err: (line) => io.stderr.write(`${redactAll(line, secrets)}\n`),
    withSecret: (secret) => reporter(io, [...secrets, secret]),
  });
}

async function guarded(report, work) {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    for (const reason of error.reasons) report.err(reason);
    return 1;
  }
}

function parseFlags(args, { allowed, required }) {
  const pairs = [];
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (!allowed.has(flag)) throw new UsageError(`unknown argument ${flag}`);
    if (index + 1 >= args.length || args[index + 1] === '') throw new UsageError(`${flag} needs a value`);
    pairs.push([flag, args[index + 1]]);
  }
  const flags = new Map(pairs);
  if (flags.size !== pairs.length) throw new UsageError('a flag is given more than once');
  const missing = required.filter((flag) => !flags.has(flag));
  if (missing.length > 0) throw new UsageError(`missing ${missing.join(', ')}`);
  return flags;
}

function parseCommand(argv) {
  const [command, ...rest] = argv;
  if (command === 'plan') return { command, flags: parseFlags(rest, PLAN_FLAGS) };
  if (command === 'apply') {
    const flags = parseFlags(rest, APPLY_FLAGS);
    if (!DIGEST.test(flags.get('--sha256'))) throw new UsageError('--sha256 must be 64 lowercase hex digits');
    return { command, flags };
  }
  throw new UsageError(command === undefined ? 'no command given' : `unknown command ${command}`);
}

function compareVersions(left, right) {
  const a = BigInt(left);
  const b = BigInt(right);
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function firstLine(text, fallback) {
  const line = `${text ?? ''}`.split('\n').map((part) => part.trim()).find((part) => part !== '');
  return line ?? fallback;
}

function ident(part) {
  return `"${part.replaceAll('"', '""')}"`;
}

function literal(text) {
  return `'${text.replaceAll("'", "''")}'`;
}

function qualifiedSql(parts) {
  return parts.map(ident).join('.');
}

function regclassOf(parts) {
  return `to_regclass(${literal(qualifiedSql(parts))})`;
}

function identifierParts(objectName) {
  const parts = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < objectName.length; index += 1) {
    const character = objectName[index];
    if (quoted && character === '"' && objectName[index + 1] === '"') {
      current += '"';
      index += 1;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (character === '.' && !quoted) {
      parts.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  return [...parts, current];
}

function shellWord(text) {
  return PLAIN_SHELL_WORD.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

function fileIo(io) {
  return Object.freeze({ readFile: (file) => readFile(file), now: io.now });
}

async function apiCall(label, call) {
  try {
    return await call();
  } catch (error) {
    throw new Refusal([`${label}: ${error.message}`]);
  }
}

async function managementApi(io, profile) {
  const token = await (async () => {
    try {
      return await readManagementToken({ profile, env: io.env });
    } catch (error) {
      throw new Refusal([`The Management API token could not be read: ${error.message}`]);
    }
  })();
  const api = createManagementApi({ token, ...(io.apiBaseUrl === undefined ? {} : { baseUrl: io.apiBaseUrl }) });
  return { api, token };
}

function readerEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('PG')));
}

function runReader(service, sql, env) {
  return new Promise((resolve) => {
    const child = execFile(
      'psql',
      ['-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql, `service=${service}`],
      { env: readerEnv(env), encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ error, stdout: `${stdout ?? ''}`, stderr: `${stderr ?? ''}` }),
    );
    child.stdin.end();
  });
}

function readerFailure(result) {
  if (typeof result.error?.code === 'string') return `psql could not run (${result.error.code})`;
  return withheldRowValues(firstLine(result.stderr, `psql exited with code ${result.error?.code ?? 'unknown'}`));
}

async function readerValue(service, sql, env, label, purpose) {
  const result = await runReader(service, sql, env);
  if (result.error) throw new Refusal([`${label}: the reader ${service} could not ${purpose}: ${readerFailure(result)}`]);
  return result.stdout.replace(/\n+$/, '');
}

async function readerBoolean(service, sql, env, label) {
  const answer = await readerValue(service, sql, env, label, 'read the catalog');
  if (answer !== 't' && answer !== 'f') throw new Refusal([`${label}: the reader ${service} gave an unexpected catalog answer`]);
  return answer === 't';
}

function countFrom(answer) {
  return VERSION.test(answer) && Number.isSafeInteger(Number(answer)) ? Number(answer) : null;
}

async function wholeCount(service, relation, env, label) {
  const answer = await readerValue(service, `select count(*) from ${qualifiedSql(relation)}`, env, label, 'count the table');
  const count = countFrom(answer);
  if (count === null) throw new Refusal([`${label}: the reader ${service} gave an unexpected row count`]);
  return count;
}

async function exactCountOrNull(service, sql, env) {
  if (sql === null) return null;
  const result = await runReader(service, sql, env);
  if (result.error) return null;
  return countFrom(result.stdout.replace(/\n+$/, ''));
}

function relationProbe(parts, rows) {
  return {
    exists: `select ${regclassOf(parts)} is not null`,
    relation: parts,
    column: null,
    rows,
    patterns: parts.slice(-1),
  };
}

function columnProbe(parts) {
  const table = parts.slice(0, -1);
  const column = parts.at(-1);
  return {
    exists: `select exists (select 1 from pg_attribute where attrelid = ${regclassOf(table)} and attname = ${literal(column)} and attnum > 0 and not attisdropped)`,
    relation: table,
    column,
    rows: 'column',
    patterns: [table.at(-1), column],
  };
}

function scopedProbe(exists, name) {
  return { exists, relation: null, column: null, rows: 'none', patterns: [name] };
}

function constraintProbe(parts) {
  const owner = qualifiedSql(parts.slice(0, -1));
  const name = parts.at(-1);
  return scopedProbe(
    `select exists (select 1 from pg_constraint where conname = ${literal(name)} and (conrelid = to_regclass(${literal(owner)}) or contypid = to_regtype(${literal(owner)})))`,
    name,
  );
}

function tableScopedProbe(catalog, relationColumn, nameColumn, parts) {
  const name = parts.at(-1);
  return scopedProbe(
    `select exists (select 1 from ${catalog} where ${relationColumn} = ${regclassOf(parts.slice(0, -1))} and ${nameColumn} = ${literal(name)})`,
    name,
  );
}

function namespacedProbe(parts, exists) {
  return scopedProbe(exists, parts.at(-1));
}

async function probeFor(kind, objectName, askBoolean) {
  const parts = identifierParts(objectName);
  const tableScoped = parts.length === 3;
  if (WHOLE_RELATION_DROPS.has(kind)) return relationProbe(parts, 'whole');
  if (ROWLESS_RELATION_DROPS.has(kind)) return relationProbe(parts, 'none');
  if (FILTERED_KINDS.has(kind)) return relationProbe(parts, 'filtered');
  if (UPPER_BOUND_KINDS.has(kind)) return relationProbe(parts, 'upper');
  if (COLUMN_KINDS.has(kind) && tableScoped) return columnProbe(parts);
  if (kind === 'drop-constraint' && tableScoped) return constraintProbe(parts);
  if (kind === 'alter-table' && tableScoped) {
    const column = columnProbe(parts);
    return (await askBoolean(column.exists)) ? column : constraintProbe(parts);
  }
  if (kind === 'drop-trigger' && tableScoped) return tableScopedProbe('pg_trigger', 'tgrelid', 'tgname', parts);
  if (kind === 'drop-policy' && tableScoped) return tableScopedProbe('pg_policy', 'polrelid', 'polname', parts);
  if (kind === 'drop-rule' && tableScoped) return tableScopedProbe('pg_rewrite', 'ev_class', 'rulename', parts);
  if (ROUTINE_DROPS.has(kind) && parts.length === 2) {
    return namespacedProbe(
      parts,
      `select exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = ${literal(parts[0])} and p.proname = ${literal(parts[1])})`,
    );
  }
  if (TYPE_DROPS.has(kind)) return namespacedProbe(parts, `select to_regtype(${literal(qualifiedSql(parts))}) is not null`);
  if (kind === 'drop-schema' && parts.length === 1) {
    return namespacedProbe(parts, `select exists (select 1 from pg_namespace where nspname = ${literal(parts[0])})`);
  }
  if (kind === 'drop-extension' && parts.length === 1) {
    return namespacedProbe(parts, `select exists (select 1 from pg_extension where extname = ${literal(parts[0])})`);
  }
  if (kind.startsWith('drop-') || COLUMN_KINDS.has(kind) || kind === 'alter-table') return null;
  return relationProbe(parts, 'upper');
}

async function codeTokens(text) {
  const { scan } = await import('libpg-query');
  const { tokens } = await scan(text);
  return tokens.filter((token) => !COMMENT_TOKENS.has(token.tokenName));
}

function topLevelWhereClause(tokens, bytes) {
  const positions = tokens.reduce(
    (state, token) => {
      const word = token.text.toLowerCase();
      const depth = state.depth + (word === '(' || word === '[' ? 1 : 0) - (word === ')' || word === ']' ? 1 : 0);
      const atTop = state.depth === 0 && depth === 0;
      if (atTop && state.where === null && word === 'where' && token.keywordName === 'RESERVED_KEYWORD') {
        return { ...state, depth, where: token };
      }
      if (atTop && state.where !== null && state.end === null && word === 'returning') {
        return { ...state, depth, end: token };
      }
      if (state.where !== null && state.end === null && token !== state.where) {
        return { ...state, depth, last: token };
      }
      return { ...state, depth };
    },
    { depth: 0, where: null, end: null, last: null },
  );
  if (positions.where === null || positions.last === null) return null;
  const startIndex = tokens.indexOf(positions.where) + 1;
  return bytes.subarray(tokens[startIndex].start, positions.last.end).toString('utf8');
}

async function filteredCountSql(statementText, relation) {
  const { parse } = await import('libpg-query');
  const tree = await parse(statementText);
  const node = tree.stmts?.[0]?.stmt ?? {};
  const statement = node.DeleteStmt ?? node.UpdateStmt;
  if (!statement || statement.withClause || (statement.usingClause ?? []).length > 0 || (statement.fromClause ?? []).length > 0) {
    return null;
  }
  const only = statement.relation?.inh === true ? '' : 'only ';
  const alias = statement.relation?.alias?.aliasname;
  const from = `${only}${qualifiedSql(relation)}${alias ? ` as ${ident(alias)}` : ''}`;
  if (!statement.whereClause) return `select count(*) from ${from}`;
  if (statement.whereClause.CurrentOfExpr) return null;
  const clause = topLevelWhereClause(await codeTokens(statementText), Buffer.from(statementText, 'utf8'));
  return clause === null ? null : `select count(*) from ${from} where (\n${clause}\n)`;
}

function escapeRegex(text) {
  return text.replace(REGEX_SPECIAL, '\\$&');
}

function dependentsQuery(probe) {
  const relation = probe.relation ? regclassOf(probe.relation) : 'null::regclass';
  const attribute = probe.relation && probe.column
    ? `(select attnum from pg_attribute where attrelid = ${relation} and attname = ${literal(probe.column)} and not attisdropped)`
    : 'null::int2';
  const sourceMatch = probe.patterns.map((pattern) => `p.prosrc ~* ${literal(`\\m${escapeRegex(pattern)}\\M`)}`).join(' and ');
  return [
    `with target as (select ${relation}::oid as rel, ${attribute} as att)`,
    "select coalesce(json_agg(json_build_object('kind', kind, 'name', name, 'possible', possible) order by kind, name), '[]'::json) from (",
    "select case v.relkind when 'm' then 'materialized view' else 'view' end as kind, v.oid::regclass::text as name, false as possible from target join pg_depend d on d.refobjid = target.rel join pg_rewrite r on r.oid = d.objid join pg_class v on v.oid = r.ev_class where d.classid = 'pg_rewrite'::regclass and d.refclassid = 'pg_class'::regclass and v.oid <> target.rel and (target.att is null or d.refobjsubid = target.att)",
    'union',
    "select 'foreign key', c.conname || ' on ' || c.conrelid::regclass::text, false from target join pg_constraint c on c.confrelid = target.rel where c.contype = 'f' and (target.att is null or target.att = any(c.confkey))",
    'union',
    "select 'policy', p.polname || ' on ' || p.polrelid::regclass::text, false from target join pg_policy p on p.polrelid = target.rel where target.att is null or exists (select 1 from pg_depend pd where pd.classid = 'pg_policy'::regclass and pd.objid = p.oid and pd.refobjid = target.rel and pd.refobjsubid = target.att)",
    'union',
    "select 'trigger', t.tgname || ' on ' || t.tgrelid::regclass::text, false from target join pg_trigger t on t.tgrelid = target.rel where not t.tgisinternal and (target.att is null or target.att = any(t.tgattr::int2[]))",
    'union',
    "select 'index', i.indexrelid::regclass::text, false from target join pg_index i on i.indrelid = target.rel where target.att is null or target.att = any(i.indkey::int2[])",
    'union',
    `select 'function', p.oid::regprocedure::text, true from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname not in ('pg_catalog', 'information_schema') and ${sourceMatch}`,
    ') as dependents',
  ].join('\n');
}

function validDependent(entry) {
  return entry !== null && typeof entry === 'object' && typeof entry.kind === 'string' && typeof entry.name === 'string' && typeof entry.possible === 'boolean';
}

async function readDependents(service, probe, env, label) {
  const answer = await readerValue(service, dependentsQuery(probe), env, label, 'read the dependent objects');
  const parsed = (() => {
    try {
      return JSON.parse(answer);
    } catch {
      return null;
    }
  })();
  if (!Array.isArray(parsed) || !parsed.every(validDependent)) {
    throw new Refusal([`${label}: the reader ${service} gave an unexpected list of dependent objects`]);
  }
  return parsed.map(({ kind, name, possible }) => ({ kind, name, possible }));
}

async function countRows(probe, context) {
  const { service, env, label, statementText } = context;
  if (probe.rows === 'none') return { rows: 0, exact: true };
  if (probe.rows === 'whole') return { rows: await wholeCount(service, probe.relation, env, label), exact: true };
  if (probe.rows === 'upper') return { rows: await wholeCount(service, probe.relation, env, label), exact: false };
  const exactSql = probe.rows === 'column'
    ? `select count(*) from ${qualifiedSql(probe.relation)} where ${ident(probe.column)} is not null`
    : await filteredCountSql(statementText, probe.relation);
  const exact = await exactCountOrNull(service, exactSql, env);
  if (exact !== null) return { rows: exact, exact: true };
  return { rows: await wholeCount(service, probe.relation, env, label), exact: false };
}

async function measureObject(statement, objectName, context) {
  const { service, env, label } = context;
  const askBoolean = (sql) => readerBoolean(service, sql, env, label);
  const probe = await probeFor(statement.kind, objectName, askBoolean);
  if (probe === null) {
    throw new Refusal([`${label}: ${statement.kind} ${objectName} cannot be measured through the reader; it cannot go through a plan`]);
  }
  if (!(await askBoolean(probe.exists))) return { absent: true, rows: 0, exact: true, dependents: [] };
  const { rows, exact } = await countRows(probe, context);
  const dependents = await readDependents(service, probe, env, label);
  return { absent: false, rows, exact, dependents };
}

function uniqueDependents(dependents) {
  const byKey = new Map(dependents.map((dependent) => [`${dependent.kind}\u0000${dependent.name}`, dependent]));
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, dependent]) => dependent);
}

async function measureStatement(statement, context) {
  const results = [];
  for (const objectName of statement.objects) results.push(await measureObject(statement, objectName, context));
  const present = results.filter((result) => !result.absent);
  return {
    rowsLost: present.reduce((sum, result) => sum + result.rows, 0),
    rowsLostExact: results.length > 0 && present.every((result) => result.exact),
    absent: results.length > 0 && present.length === 0,
    dependents: uniqueDependents(present.flatMap((result) => result.dependents)),
  };
}

async function measureTarget(target, migrations, env) {
  const measured = [];
  for (const migration of migrations.filter((file) => target.pending.includes(file.record.path))) {
    for (const [index, statement] of migration.statements.entries()) {
      if (statement.class !== 'destructive') continue;
      const context = {
        service: target.readerService,
        env,
        label: `target ${target.ref} ${migration.record.path} statement ${index}`,
        statementText: migration.text.slice(statement.start, statement.start + statement.length),
      };
      measured.push({ file: migration.record.path, statement: index, ...(await measureStatement(statement, context)) });
    }
  }
  return measured;
}

async function describeMigration(file) {
  const bytes = await (async () => {
    try {
      return await readFile(file.path);
    } catch (error) {
      throw new Refusal([`migration file ${file.path} cannot be read (${error.code ?? 'unknown error'})`]);
    }
  })();
  const text = bytes.toString('utf8');
  const parsed = await classifyStatements(text);
  const statements = parsed.statements ?? [];
  return {
    record: {
      path: file.path,
      version: file.version,
      name: file.name,
      sha256: planSha256(bytes),
      statements: statements.map((statement) => ({
        class: statement.class,
        kind: statement.kind,
        objects: statement.objects,
        nonTransactional: statement.nonTransactional,
      })),
    },
    text,
    statements,
  };
}

async function readMigrations(directory) {
  const entries = await (async () => {
    try {
      return await readdir(directory, { withFileTypes: true });
    } catch (error) {
      throw new Refusal([`the migrations folder ${directory} cannot be read (${error.code ?? 'unknown error'})`]);
    }
  })();
  const names = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.sql')).map((entry) => entry.name).sort();
  const malformed = names.filter((name) => !MIGRATION_FILE.test(name));
  if (malformed.length > 0) throw new Refusal(malformed.map((name) => `migration file ${name} is not named <version>_<name>.sql`));
  if (names.length === 0) throw new Refusal([`the migrations folder ${directory} holds no <version>_<name>.sql file`]);
  const files = names
    .map((fileName) => {
      const [, version, name] = MIGRATION_FILE.exec(fileName);
      return { version, name, path: path.join(directory, fileName) };
    })
    .sort((a, b) => compareVersions(a.version, b.version));
  const repeated = files.filter((file, index) => index > 0 && files[index - 1].version === file.version);
  if (repeated.length > 0) throw new Refusal(repeated.map((file) => `migration version ${file.version} is used by more than one file`));
  const described = [];
  for (const file of files) described.push(await describeMigration(file));
  return described;
}

function listField(evidence, field) {
  const value = evidence[field];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Refusal([`the evidence field ${field} is not a list`]);
  return value;
}

function absoluteFile(value, label, cwd) {
  if (typeof value !== 'string' || value === '') throw new Refusal([`${label} has no file path`]);
  return path.resolve(cwd, value);
}

function evidenceEntry(entry, label) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Refusal([`${label} is not an object`]);
  if (!Number.isInteger(entry.statement) || entry.statement < 0) throw new Refusal([`${label} has no statement index`]);
  return entry;
}

function normalizedBaseline(baseline, ref) {
  if (baseline === undefined || baseline === null) return null;
  if (typeof baseline === 'string' && VERSION.test(baseline)) return baseline;
  if (Number.isSafeInteger(baseline) && baseline >= 0) return String(baseline);
  throw new Refusal([`target ${ref} has baseline ${JSON.stringify(baseline)}, not a migration version`]);
}

function declaredTarget(entry, index) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Refusal([`evidence target ${index} is not an object`]);
  if (typeof entry.ref !== 'string' || entry.ref === '') throw new Refusal([`evidence target ${index} has no project ref`]);
  if (typeof entry.readerService !== 'string' || !READER_SERVICE.test(entry.readerService)) {
    throw new Refusal([`target ${entry.ref} has no reader service ending in -reader and holding only letters, digits, dots, hyphens and underscores`]);
  }
  return {
    ref: entry.ref,
    environment: entry.environment,
    readerService: entry.readerService,
    baseline: normalizedBaseline(entry.baseline, entry.ref),
  };
}

async function rollbackRecord(rollbackPath) {
  try {
    return { path: rollbackPath, sha256: planSha256(await readFile(rollbackPath)) };
  } catch (error) {
    if (error.code === 'ENOENT') return { path: rollbackPath, sha256: null };
    throw new Refusal([`rollback file ${rollbackPath} cannot be read (${error.code ?? 'unknown error'})`]);
  }
}

async function readEvidence(evidencePath, cwd) {
  const text = await (async () => {
    try {
      return await readFile(evidencePath, 'utf8');
    } catch (error) {
      throw new Refusal([`the evidence file ${evidencePath} cannot be read (${error.code ?? 'unknown error'})`]);
    }
  })();
  const evidence = (() => {
    try {
      return JSON.parse(text);
    } catch {
      throw new Refusal([`the evidence file ${evidencePath} is not JSON`]);
    }
  })();
  if (evidence === null || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new Refusal([`the evidence file ${evidencePath} is not a JSON object`]);
  }
  const targets = listField(evidence, 'targets');
  if (targets.length === 0) throw new Refusal([`the evidence file ${evidencePath} names no targets`]);
  const destructive = [];
  for (const [index, raw] of listField(evidence, 'destructive').entries()) {
    const label = `evidence destructive entry ${index}`;
    const entry = evidenceEntry(raw, label);
    destructive.push({
      file: absoluteFile(entry.file, label, cwd),
      statement: entry.statement,
      reason: entry.reason,
      ...(typeof entry.rollback === 'string' && entry.rollback !== ''
        ? { rollback: await rollbackRecord(path.resolve(cwd, entry.rollback)) }
        : {}),
      dependentsAcknowledged: entry.dependentsAcknowledged,
      review: entry.review,
    });
  }
  const opaque = listField(evidence, 'opaque').map((raw, index) => {
    const label = `evidence opaque entry ${index}`;
    const entry = evidenceEntry(raw, label);
    return { file: absoluteFile(entry.file, label, cwd), statement: entry.statement, reason: entry.reason };
  });
  const runsAlone = listField(evidence, 'runsAlone').map((file, index) => absoluteFile(file, `evidence runsAlone entry ${index}`, cwd));
  return {
    targets: targets.map(declaredTarget),
    evidence: { destructive, opaque, runsAlone, verification: evidence.verification },
  };
}

async function knownReaderServices(env) {
  if (typeof env.HOME !== 'string' || env.HOME === '') throw new Refusal(['HOME is not set, so the reader services cannot be found']);
  try {
    return new Set(serviceNames(await readFile(path.join(env.HOME, '.pg_service.conf'), 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw new Refusal([`~/.pg_service.conf cannot be read (${error.code ?? 'unknown error'})`]);
  }
}

async function readHistory(api, ref) {
  const presence = await apiCall(`target ${ref}`, () => api.readOnlyQuery(ref, HISTORY_PRESENT_QUERY));
  if (!Array.isArray(presence) || presence.length !== 1 || typeof presence[0]?.present !== 'boolean') {
    throw new Refusal([`target ${ref}: the migration history check gave an unexpected answer`]);
  }
  if (!presence[0].present) return { present: false, versions: [] };
  const rows = await apiCall(`target ${ref}`, () => api.readOnlyQuery(ref, HISTORY_VERSIONS_QUERY));
  if (!Array.isArray(rows) || !rows.every((row) => typeof row?.version === 'string' && VERSION.test(row.version))) {
    throw new Refusal([`target ${ref}: ${HISTORY_RELATION} holds a version that is not a migration version`]);
  }
  return { present: true, versions: rows.map((row) => row.version) };
}

function pendingFiles(ref, history, baseline, migrations) {
  if (!history.present) {
    if (baseline === null) {
      throw new Refusal([`target ${ref} has no migration history (${HISTORY_RELATION} does not exist) and the evidence names no baseline for it`]);
    }
    const covered = migrations.filter((file) => compareVersions(file.version, baseline) <= 0);
    return {
      baseline,
      baselineFiles: covered.map(({ version, name }) => ({ version, name })),
      pending: migrations.filter((file) => compareVersions(file.version, baseline) > 0).map((file) => file.path),
    };
  }
  if (baseline !== null) {
    throw new Refusal([`target ${ref} names baseline ${baseline} but already has migration history in ${HISTORY_RELATION}`]);
  }
  const local = new Set(migrations.map((file) => file.version));
  const unknown = history.versions.filter((version) => !local.has(version));
  if (unknown.length > 0) {
    throw new Refusal(unknown.map((version) => `target ${ref} history holds version ${version}, which has no local migration file`));
  }
  const recorded = new Set(history.versions);
  const newest = [...recorded].sort(compareVersions).at(-1);
  const skipped = migrations.filter(
    (file) => !recorded.has(file.version) && newest !== undefined && compareVersions(file.version, newest) < 0,
  );
  if (skipped.length > 0) {
    throw new Refusal(
      skipped.map((file) => `target ${ref} history skips version ${file.version}, a local file older than its newest recorded version ${newest}`),
    );
  }
  return { baseline: null, pending: migrations.filter((file) => !recorded.has(file.version)).map((file) => file.path) };
}

async function readBackup(api, ref) {
  const answer = await apiCall(`target ${ref}`, () => api.listBackups(ref));
  if (answer === null || typeof answer !== 'object' || typeof answer.pitr_enabled !== 'boolean' || !Array.isArray(answer.backups)) {
    throw new Refusal([`target ${ref}: the backups endpoint gave an unexpected answer`]);
  }
  const completed = answer.backups
    .filter((backup) => backup?.status === 'COMPLETED' && Number.isFinite(Date.parse(backup.inserted_at)))
    .sort((a, b) => Date.parse(b.inserted_at) - Date.parse(a.inserted_at));
  return { pitrEnabled: answer.pitr_enabled, latestCompletedAt: completed[0]?.inserted_at ?? null };
}

async function readProjectName(api, ref) {
  const project = await apiCall(`target ${ref}`, () => api.getProject(ref));
  if (typeof project?.name !== 'string' || project.name === '') {
    throw new Refusal([`target ${ref}: the projects endpoint gave no project name`]);
  }
  return project.name;
}

async function planTarget(declared, context) {
  const { api, env, migrations, readers } = context;
  const { ref, readerService } = declared;
  if (!readers.has(readerService)) {
    throw new Refusal([
      `target ${ref} has no reader service ${readerService} in ~/.pg_service.conf; ask the owner to set it up with reader-setup.mjs --via-management-api --service ${readerService} --supabase-ref ${ref}, which the database gate asks them to approve`,
    ]);
  }
  const name = await readProjectName(api, ref);
  const history = await readHistory(api, ref);
  const files = migrations.map((migration) => migration.record);
  const { baseline, baselineFiles, pending } = pendingFiles(ref, history, declared.baseline, files);
  const backup = await readBackup(api, ref);
  const target = {
    ref,
    name,
    environment: declared.environment,
    readerService,
    baseline,
    ...(baseline === null ? {} : { baselineFiles }),
    pending,
    backup,
  };
  return { ...target, measured: await measureTarget(target, migrations, env) };
}

async function planTargets(declaredTargets, context) {
  const targets = [];
  const reasons = [];
  for (const declared of declaredTargets) {
    try {
      targets.push(await planTarget(declared, context));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      reasons.push(...error.reasons);
    }
  }
  if (reasons.length > 0) throw new Refusal([...reasons, 'No plan was written.']);
  return targets;
}

function sealOf(unsealed, token) {
  return createHmac('sha256', token).update(`${PLAN_FORMAT} seal\n${JSON.stringify(unsealed)}`).digest('hex');
}

function sealed(plan, token) {
  return { ...plan, seal: { algorithm: SEAL_ALGORITHM, value: sealOf(plan, token) } };
}

function checkSeal(plan, token, planPath) {
  const { seal, ...unsealed } = plan;
  const recorded = seal?.algorithm === SEAL_ALGORITHM && typeof seal.value === 'string' && SEAL_DIGEST.test(seal.value) ? seal.value : null;
  const expected = sealOf(unsealed, token);
  if (recorded === null || !timingSafeEqual(Buffer.from(recorded, 'hex'), Buffer.from(expected, 'hex'))) {
    throw new Refusal([
      `the plan file ${planPath} carries no seal migrate.mjs plan made with this token profile, so its measured rows lost and dependents cannot be trusted; run migrate.mjs plan again and apply the command it prints`,
      'Nothing was applied to any target.',
    ]);
  }
}

function profileWords(profile) {
  return profile === undefined ? '' : ` --profile ${shellWord(profile)}`;
}

async function writePlanFile(outPath, bytes) {
  try {
    await writeFile(outPath, bytes, { mode: 0o600 });
    await chmod(outPath, 0o600);
  } catch (error) {
    throw new Refusal([`the plan file ${outPath} cannot be written (${error.code ?? 'unknown error'})`]);
  }
}

async function runPlan(flags, io, report) {
  const migrationsDir = path.resolve(io.cwd, flags.get('--migrations'));
  const evidencePath = path.resolve(io.cwd, flags.get('--evidence'));
  const outPath = path.resolve(io.cwd, flags.get('--out'));
  const migrations = await readMigrations(migrationsDir);
  const declared = await readEvidence(evidencePath, io.cwd);
  const readers = await knownReaderServices(io.env);
  const { api, token } = await managementApi(io, flags.get('--profile'));
  const secretReport = report.withSecret(token);
  return guarded(secretReport, async () => {
    const targets = await planTargets(declared.targets, { api, env: io.env, migrations, readers });
    const pendingAnywhere = new Set(targets.flatMap((target) => target.pending));
    if (pendingAnywhere.size === 0) throw new Refusal(['No migration file is pending on any target, so there is nothing to plan.']);
    const plan = {
      format: PLAN_FORMAT,
      createdAt: new Date(io.now()).toISOString(),
      targets,
      files: migrations.map((migration) => migration.record).filter((file) => pendingAnywhere.has(file.path)),
      evidence: declared.evidence,
    };
    const errors = await validatePlan(plan, fileIo(io));
    if (errors.length > 0) throw new Refusal([...errors, 'The plan is not valid, so no plan was written.']);
    const bytes = `${JSON.stringify(sealed(plan, token), null, 2)}\n`;
    await writePlanFile(outPath, bytes);
    const digest = planSha256(bytes);
    secretReport.out(`Plan written to ${outPath}`);
    secretReport.out(`sha256 ${digest}`);
    secretReport.out(`Apply it with: ${INSTALLED_COMMAND} apply --plan ${shellWord(outPath)} --sha256 ${digest}${profileWords(flags.get('--profile'))}`);
    secretReport.out('');
    secretReport.out(summarizePlan(plan));
    return 0;
  });
}

async function statementTexts(text, file) {
  const parsed = await classifyStatements(text);
  if (parsed.error) throw new Refusal([`file ${file} cannot be parsed: ${parsed.error.message}`]);
  const tokens = await codeTokens(text);
  const bytes = Buffer.from(text, 'utf8');
  return parsed.statements.map((statement) => {
    const startByte = Buffer.byteLength(text.slice(0, statement.start));
    const endByte = Buffer.byteLength(text.slice(0, statement.start + statement.length));
    const inside = tokens.filter((token) => token.start >= startByte && token.end <= endByte && token.text !== ';');
    return { sql: bytes.subarray(inside[0].start, inside.at(-1).end).toString('utf8'), nonTransactional: statement.nonTransactional };
  });
}

async function loadSources(files) {
  const sources = new Map();
  for (const file of files) {
    const bytes = await readFile(file.path);
    if (planSha256(bytes) !== file.sha256) throw new Refusal([`file ${file.path} changed since the plan was validated`]);
    sources.set(file.path, { ...file, statements: await statementTexts(bytes.toString('utf8'), file.path) });
  }
  return sources;
}

function baselineFilesProblem(target) {
  if (target.baseline === null) return null;
  const files = target.baselineFiles;
  const valid = Array.isArray(files) && files.every((file) => typeof file?.version === 'string' && VERSION.test(file.version) && typeof file?.name === 'string');
  return valid ? null : `the plan records baseline ${target.baseline} for target ${target.ref} without its baseline files`;
}

function livePending(target, history, files) {
  if (target.baseline !== null) {
    return files.filter((file) => compareVersions(file.version, target.baseline) > 0).map((file) => file.path);
  }
  const recorded = new Set(history.versions);
  return files.filter((file) => !recorded.has(file.version)).map((file) => file.path);
}

async function recheckTarget(target, plan, api) {
  const reasons = [];
  const name = await readProjectName(api, target.ref);
  if (name !== target.name) reasons.push(`target ${target.ref} is now named ${name}, not ${target.name} as the plan records`);
  const history = await readHistory(api, target.ref);
  if (target.baseline !== null && history.present) {
    reasons.push(`target ${target.ref} now has migration history, but the plan records it with none and baseline ${target.baseline}`);
  } else if (target.baseline === null && !history.present) {
    reasons.push(`target ${target.ref} no longer has migration history, which the plan records`);
  } else {
    const pending = livePending(target, history, plan.files);
    if (JSON.stringify(pending) !== JSON.stringify(target.pending)) {
      reasons.push(
        `target ${target.ref} now has pending files ${pending.join(', ') || 'none'}, not ${target.pending.join(', ') || 'none'} as the plan records`,
      );
    }
  }
  return { reasons, backup: await readBackup(api, target.ref) };
}

async function recheckTargets(plan, api, io) {
  const reasons = [];
  const backups = [];
  for (const target of plan.targets) {
    try {
      const checked = await recheckTarget(target, plan, api);
      reasons.push(...checked.reasons);
      backups.push(checked.backup);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      reasons.push(...error.reasons);
      backups.push(target.backup);
    }
  }
  if (reasons.length > 0) throw new Refusal([...reasons, 'Nothing was applied to any target.']);
  const live = { ...plan, targets: plan.targets.map((target, index) => ({ ...target, backup: backups[index] })) };
  const errors = await validatePlan(live, fileIo(io));
  if (errors.length > 0) {
    throw new Refusal([...errors.map((error) => `since the plan was written: ${error}`), 'Nothing was applied to any target.']);
  }
}

function historyRow(file) {
  const statements = file.statements.map((statement) => literal(statement.sql)).join(', ');
  return `insert into ${HISTORY_RELATION} (version, name, statements) values (${literal(file.version)}, ${literal(file.name)}, array[${statements}]::text[]);`;
}

function baselineRow(file) {
  return `insert into ${HISTORY_RELATION} (version, name) values (${literal(file.version)}, ${literal(file.name)});`;
}

function fileStatements(file) {
  return file.statements.map((statement) => `${statement.sql};`);
}

function transactionQuery(files, setup) {
  return ['BEGIN;', ...setup, ...files.flatMap((file) => [...fileStatements(file), historyRow(file)]), 'COMMIT;'].join('\n');
}

function writeQueries(target, plan, sources) {
  const runsAlone = new Set(plan.evidence?.runsAlone ?? []);
  const files = target.pending.map((file) => sources.get(file));
  const isAlone = (file) => runsAlone.has(file.path) || file.statements.some((statement) => statement.nonTransactional);
  const grouped = files.reduce((groups, file) => {
    const last = groups.at(-1);
    if (!isAlone(file) && last && !last.alone) return [...groups.slice(0, -1), { alone: false, files: [...last.files, file] }];
    return [...groups, { alone: isAlone(file), files: [file] }];
  }, []);
  const setup = target.baseline === null ? [] : [...HISTORY_SETUP, ...target.baselineFiles.map(baselineRow)];
  const groups = setup.length > 0 && (grouped.length === 0 || grouped[0].alone) ? [{ alone: false, files: [] }, ...grouped] : grouped;
  return groups.flatMap((group, index) =>
    group.alone
      ? [fileStatements(group.files[0]).join('\n'), historyRow(group.files[0])]
      : [transactionQuery(group.files, index === 0 ? setup : [])],
  );
}

async function verifyTarget(target, verification, env) {
  const result = await runReader(target.readerService, verificationQuery(verification), env);
  if (result.error) {
    throw new Refusal([`the verification query failed through ${target.readerService}: ${readerFailure(result)}`]);
  }
  const rows = result.stdout.split('\n').filter((line) => line.trim() !== '');
  if (rows.length !== 1) throw new Refusal([`the verification query returned ${rows.length} rows, not one`]);
  const row = (() => {
    try {
      return JSON.parse(rows[0]);
    } catch {
      return null;
    }
  })();
  if (row === null || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length === 0) {
    throw new Refusal(['the verification query did not return a row of named columns']);
  }
  const notTrue = Object.keys(row).filter((column) => row[column] !== true);
  if (notTrue.length > 0) {
    throw new Refusal([`the verification failed: column ${notTrue.join(', ')} ${notTrue.length === 1 ? 'is' : 'are'} not true`]);
  }
}

async function applyTarget(target, plan, sources, api, env) {
  for (const query of writeQueries(target, plan, sources)) {
    await apiCall('the write query', () => api.writeQuery(target.ref, query));
  }
  await verifyTarget(target, plan.evidence.verification, env);
}

async function readPlan(planPath, approved) {
  const bytes = await (async () => {
    try {
      return await readFile(planPath);
    } catch (error) {
      throw new Refusal([`the plan file ${planPath} cannot be read (${error.code ?? 'unknown error'})`]);
    }
  })();
  const digest = planSha256(bytes);
  if (digest !== approved) {
    throw new Refusal([`the plan file ${planPath} has sha256 ${digest}, not the approved ${approved}; it changed after approval, so nothing was applied`]);
  }
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Refusal([`the plan file ${planPath} is not JSON`]);
  }
}

async function runApply(flags, io, report) {
  const planPath = path.resolve(io.cwd, flags.get('--plan'));
  const plan = await readPlan(planPath, flags.get('--sha256'));
  const errors = await validatePlan(plan, fileIo(io));
  if (errors.length > 0) throw new Refusal([...errors.map((error) => `the plan is not valid: ${error}`), 'Nothing was applied to any target.']);
  const baselineProblems = plan.targets.map(baselineFilesProblem).filter((problem) => problem !== null);
  if (baselineProblems.length > 0) throw new Refusal([...baselineProblems, 'Nothing was applied to any target.']);
  const sources = await loadSources(plan.files);
  const { api, token } = await managementApi(io, flags.get('--profile'));
  const secretReport = report.withSecret(token);
  return guarded(secretReport, async () => {
    checkSeal(plan, token, planPath);
    await recheckTargets(plan, api, io);
    for (const [index, target] of plan.targets.entries()) {
      try {
        await applyTarget(target, plan, sources, api, io.env);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        const later = plan.targets.slice(index + 1).map((other) => `${other.name} (ref ${other.ref})`);
        throw new Refusal([
          ...error.reasons.map((reason) => `target ${target.name} (ref ${target.ref}) failed: ${reason}`),
          later.length > 0 ? `Nothing was sent to the later targets: ${later.join(', ')}.` : 'No target came after it.',
        ]);
      }
      secretReport.out(`${target.name} (ref ${target.ref}, ${target.environment}): applied ${target.pending.length} file(s) and the verification passed`);
    }
    return 0;
  });
}

export async function main(argv, io) {
  const report = reporter(io);
  const parsed = (() => {
    try {
      return parseCommand(argv);
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      report.err(`${error.message}\n${USAGE}`);
      return null;
    }
  })();
  if (parsed === null) return 2;
  const run = parsed.command === 'plan' ? runPlan : runApply;
  return guarded(report, () => run(parsed.flags, io, report));
}

function runsAsScript() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (runsAsScript()) {
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env,
    cwd: process.cwd(),
    now: () => new Date(),
    stdout: process.stdout,
    stderr: process.stderr,
  });
}
