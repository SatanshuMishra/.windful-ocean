#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path, { basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RULE = '~/.claude/rules/common/database-access.md';
const MAX_SCRIPT_DEPTH = 3;
const MAX_READINGS = 10000;
const MAX_EXAMINED_WORDS = 1000000;
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;
const PG_VARIABLE = /^PG[A-Z_]+=/;
const CREDENTIAL_VARIABLE = /^(PGPASSFILE|PGSERVICEFILE|PGSYSCONFDIR)=/;
const CREDENTIAL_FILES = new Set(['.pgpass', '.pg_service.conf']);
const READER_SERVICE = /^service=([A-Za-z0-9_.-]+-reader)$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const LOCAL_SCHEMES = new Set(['postgres', 'postgresql', 'mysql', 'mongodb', 'redis']);
const URI_PATTERN = /(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|sqlserver|clickhouse|cockroachdb):\/\/[^\s'"]*/gi;
const MAKE_TARGET = /migrat|db[:_-]?(push|reset|seed|deploy|drop|migrate)/i;
const SQL_TOOL = /^(execute|run|apply)[_-]?(sql|query|migration)s?$/i;
const MIGRATE_SCRIPT = 'migrate.mjs';
const READER_SETUP_SCRIPT = 'reader-setup.mjs';
const READER_SETUP_API_FLAG = '--via-management-api';
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const TOKEN_PROFILE = /^[A-Za-z0-9._-]{1,64}$/;
const SUPABASE_VALUE_OPTIONS = new Set([
  '--db-url', '--workdir', '--profile', '-o', '--output', '--dns-resolver', '--network-id', '--project-ref', '-p', '--password',
]);
const INSTALLED_MIGRATE = '.claude/skills/platform-engineer/scripts/migrate.mjs';
const INSTALLED_MIGRATE_SPELLED = `~/${INSTALLED_MIGRATE}`;
const PLAN_DIGEST = /^[0-9a-f]{64}$/;
const SQL_FIELDS = ['query', 'sql', 'statement'];
const DATABASE_MODULES = new Set(['sql-statements.mjs', 'migration-plan.mjs']);
const DEPS_COMMAND = 'node scripts/dotfiles/cli.mjs deps';
const REFUSED_MCP_TOOLS = new Set(['reset_branch', 'pause_project']);
const MANAGEMENT_TOKEN_SERVICE = 'claude-supabase-management';
const KEYCHAIN_FIND = new Set(['find-generic-password', 'find-internet-password']);
const KEYCHAIN_GLOBAL_VALUE_OPTIONS = new Set(['-p']);
const KEYCHAIN_FIND_VALUE_OPTIONS = new Set(['a', 'c', 'C', 'd', 'D', 'G', 'j', 'l', 'p', 'P', 'r', 's', 't']);
const KEYCHAIN_ADD_VALUE_OPTIONS = new Set(['a', 'c', 'C', 'D', 'G', 'j', 'l', 's', 'w', 'T']);

const READ_ONLY_OVERRIDES = [
  'default_transaction_read_only',
  'transaction_read_only',
  'read write',
  'set_config',
  'session characteristics',
  'set role',
  'set session authorization',
  'reset all',
  'reset role',
];

const META_ALLOWED = new Set([
  'l', 'sf', 'sv', 'conninfo', 'echo', 'qecho', 'warn', 'set', 'unset', 'pset',
  'a', 't', 'x', 'f', 'H', 'C', 'timing', 'q', 'crosstabview',
]);
const LEXER_SETTINGS = ['standard_conforming_strings', 'client_encoding'];
const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/;
const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-￿]/;
const SQL_NOT_CLEAN = [
  /\bu&\s*['"]/i,
  /(^|[^:A-Za-z0-9_]):['"]?[A-Za-z_]/,
  /\bdo\s*(\$|'|language\b)/i,
  /\bexecute\b/i,
];

const OTHER_CLIENTS = new Set([
  'pg_restore', 'pg_dumpall', 'pgcli', 'mysql', 'mariadb', 'mysqldump', 'mariadb-dump',
  'mysqladmin', 'mongosh', 'mongo', 'redis-cli', 'sqlcmd', 'cqlsh', 'clickhouse-client',
]);

const PSQL_VALUE_OPTIONS = new Set(['c', 'd', 'f', 'v', 'F', 'h', 'L', 'o', 'p', 'P', 'R', 'T', 'U']);
const PSQL_LONG_VALUE_OPTIONS = new Set([
  'command', 'dbname', 'file', 'set', 'variable', 'field-separator', 'host', 'log-file',
  'output', 'port', 'pset', 'record-separator', 'table-attr', 'username',
]);
const PSQL_LONG_OPTIONS = [
  'command', 'dbname', 'file', 'list', 'set', 'variable', 'version', 'no-readline', 'single-transaction',
  'help', 'echo-all', 'echo-errors', 'echo-queries', 'echo-hidden', 'log-file', 'output', 'quiet',
  'single-step', 'single-line', 'no-align', 'csv', 'field-separator', 'html', 'pset', 'record-separator',
  'tuples-only', 'table-attr', 'expanded', 'field-separator-zero', 'record-separator-zero', 'host', 'port',
  'username', 'no-password', 'password', 'no-psqlrc',
];
const PG_DUMP_LONG_OPTIONS = [
  'data-only', 'blobs', 'large-objects', 'no-blobs', 'no-large-objects', 'clean', 'create', 'extension',
  'encoding', 'file', 'format', 'jobs', 'schema', 'exclude-schema', 'no-owner', 'schema-only', 'superuser',
  'table', 'exclude-table', 'verbose', 'version', 'no-privileges', 'no-acl', 'compress', 'binary-upgrade',
  'column-inserts', 'attribute-inserts', 'disable-dollar-quoting', 'disable-triggers', 'enable-row-security',
  'exclude-table-data', 'extra-float-digits', 'if-exists', 'include-foreign-data', 'inserts',
  'load-via-partition-root', 'lock-wait-timeout', 'no-comments', 'no-publications', 'no-security-labels',
  'no-subscriptions', 'no-table-access-method', 'no-tablespaces', 'no-toast-compression',
  'no-unlogged-table-data', 'on-conflict-do-nothing', 'quote-all-identifiers', 'rows-per-insert', 'section',
  'serializable-deferrable', 'snapshot', 'strict-names', 'use-set-session-authorization', 'help', 'dbname',
  'host', 'port', 'username', 'no-password', 'password', 'role', 'filter', 'exclude-extension',
  'table-and-children', 'exclude-table-and-children', 'exclude-table-data-and-children', 'no-sync',
  'sync-method', 'statistics-only', 'no-statistics', 'no-data', 'no-schema',
];
const READER_BLOCKED_OPTIONS = new Set(['h', 'host', 'U', 'username', 'p', 'port', 'v', 'set', 'variable', 'role']);
const PG_DUMP_VALUE_OPTIONS = new Set(['d', 'f', 'F', 'h', 'j', 'n', 'N', 'p', 't', 'T', 'U', 'Z', 'e', 'E', 'S']);
const PG_DUMP_LONG_VALUE_OPTIONS = new Set([
  'dbname', 'file', 'format', 'host', 'jobs', 'schema', 'exclude-schema', 'port', 'table',
  'exclude-table', 'username', 'compress', 'extension', 'encoding', 'role', 'superuser',
  'lock-wait-timeout', 'section', 'exclude-table-data', 'exclude-extension', 'filter',
  'snapshot', 'rows-per-insert', 'extra-float-digits', 'table-and-children',
  'exclude-table-and-children', 'exclude-table-data-and-children',
]);

const SUPABASE_GUARDED_FLAGS = ['--linked', '--db-url', '--project-ref', '--remote'];
const SUPABASE_LOCAL_SINGLE = new Set(['start', 'stop', 'status', 'init', 'help', 'completion']);
const SUPABASE_LOCAL_PAIRS = new Set([
  'test db', 'migration new', 'functions new', 'functions serve', 'db reset', 'db diff',
  'db lint', 'gen types', 'gen keys',
]);
const SUPABASE_LIST_PAIRS = new Set([
  'projects list', 'functions list', 'secrets list', 'migration list', 'orgs list', 'branches list',
]);
const SUPABASE_INFO_FLAGS = new Set(['--help', '-h', '--version', '-v']);

const RAILWAY_READ = new Set([
  'status', 'whoami', 'list', 'logs', 'help', 'docs', 'open', 'completion',
]);
const RAILWAY_INFO_FLAGS = new Set(['--help', '-h', '--version', '-V']);
const POSTGRES_CLIENT_INFO_FLAGS = new Set(['--help', '-?', '--version', '-V']);
const RAILWAY_VARIABLE_COMMANDS = new Set(['variables', 'variable', 'vars', 'var']);

const RAILWAY_MCP_CREDENTIAL = new Set(['list-variables', 'get-bucket-credentials', 'reset-bucket-credentials']);
const RAILWAY_MCP_READ = new Set([
  'whoami', 'list-workspaces', 'list-projects', 'list-services', 'list-deployments', 'list-domains',
  'list-tcp-proxies', 'list-webhooks', 'list-feature-flags', 'list-traces', 'describe-environment',
  'describe-service', 'describe-template', 'get-staged-changes', 'get-service-config',
  'get-service-metrics', 'get-status', 'get-logs', 'get-trace', 'get-tracing', 'get-tracing-coverage',
  'get-feature-flag', 'get-function-source-code', 'get-deployment-diagnosis', 'environment-status',
  'domain-status', 'http-requests', 'http-error-rate', 'http-response-time', 'search-docs',
  'fetch-docs', 'search-templates',
]);

const SUPABASE_MCP_READ = new Set([
  'list_organizations', 'get_organization', 'list_projects', 'get_project', 'get_cost', 'confirm_cost',
  'list_tables', 'list_extensions', 'list_migrations', 'get_logs', 'get_advisors', 'get_project_url',
  'get_publishable_keys', 'get_anon_key', 'generate_typescript_types', 'list_edge_functions',
  'get_edge_function', 'list_branches', 'list_storage_buckets', 'get_storage_config', 'search_docs',
]);
const SUPABASE_MCP_CHANGE = new Set([
  'pause_project', 'restore_project', 'deploy_edge_function', 'update_storage_config',
  'delete_branch', 'merge_branch', 'reset_branch', 'rebase_branch',
]);
const SUPABASE_MCP_CREATE = new Set(['create_project', 'create_branch']);
const SUPABASE_PROJECT_REF = /^[a-z]{20}$/;

const PACKAGE_BUILTINS = new Set([
  'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'test', 't', 'build',
  'dlx', 'exec', 'x', 'create', 'init', 'link', 'unlink', 'list', 'ls', 'outdated', 'publish', 'pack',
  'why', 'audit', 'config', 'info', 'view', 'store', 'import', 'rebuild', 'prune', 'setup', 'env',
  'patch', 'licenses', 'workspace', 'workspaces', 'cache', 'bin', 'root', 'help', 'version', 'run',
  'run-script', 'node', 'npm', 'set', 'get', 'login', 'logout', 'whoami', 'plugin', 'constraints',
  'dedupe', 'explain', 'fetch', 'install-test', 'start', 'restart', 'stop',
]);

const TWO_WORD_WRAPPERS = new Map([
  ['bun', new Set(['x'])],
  ['pnpm', new Set(['dlx', 'exec'])],
  ['yarn', new Set(['dlx', 'exec'])],
  ['npm', new Set(['exec'])],
  ['poetry', new Set(['run'])],
  ['uv', new Set(['run'])],
  ['bundle', new Set(['exec'])],
  ['pipenv', new Set(['run'])],
  ['pdm', new Set(['run'])],
  ['hatch', new Set(['run'])],
  ['rye', new Set(['run'])],
]);
const SCOPED_COMMANDS = new Map([
  ['@railway/cli', 'railway'],
  ['@prisma/cli', 'prisma'],
  ['@supabase/cli', 'supabase'],
]);
const NPM_RUN = new Set(['run', 'run-script', 'rum', 'urn']);
const LIFECYCLE_SCRIPTS = new Map([
  ['test', 'test'], ['t', 'test'], ['tst', 'test'], ['start', 'start'], ['stop', 'stop'], ['restart', 'restart'],
]);
const PACKAGE_DIR_OPTIONS = new Set(['--prefix', '-C', '--dir', '--cwd']);
const WORKSPACE_OPTIONS = new Set(['--filter', '-F', '--workspace', '-w']);
const RECURSIVE_OPTIONS = new Set(['-r', '--recursive', '-ws', '--workspaces']);
const RUN_VALUE_OPTIONS = new Set(['--script-shell', '--resume-from', '--shell', '--elide-lines', '--reporter']);
const CD_OPTION = /^(-[LPe@]+|--)$/;
const DB_SCRIPT_NAME = /migrat|db|prisma|drizzle|knex|sequelize|typeorm|alembic|supabase|seed|schema|sql/i;
const RUNNER_VALUE_OPTIONS = new Set([
  '-p', '--package', '--with', '--with-requirements', '--python', '--from', '--env-file', '--project',
  '--directory', '--group', '--extra', '--index', '--cwd', '--prefix', '-C', '-w', '--workspace',
  '--filter', '-F',
]);
const ENV_VALUE_LETTERS = new Set(['u', 'C', 'S', 'P', 'L', 'U']);
const ENV_VALUE_LONG = new Set(['--unset', '--chdir', '--split-string']);
const BOOLEAN_VALUE = /^(true|false)$/;
function optionGrammar({ valuelessLetters = [], valuelessLong = [], values = [], booleans = [] } = {}) {
  return Object.freeze({
    letters: new Set(valuelessLetters),
    long: new Set(valuelessLong),
    values: new Set(values),
    booleans: new Set(booleans),
  });
}
const NO_OPTION_GRAMMAR = optionGrammar();
const TIME_OPTIONS = optionGrammar({
  valuelessLetters: ['a', 'h', 'l', 'p', 'q', 'v'],
  valuelessLong: ['--portability', '--verbose', '--quiet', '--append', '--help', '--version'],
  values: ['-o', '-f', '--output', '--format'],
});
const NPM_BOOLEAN_FLAGS = ['-y', '--yes', '--no'];
const NPX_OPTIONS = optionGrammar({ values: ['-p', '--package'], booleans: NPM_BOOLEAN_FLAGS });
const NPM_EXEC_OPTIONS = optionGrammar({ values: ['--package'], booleans: NPM_BOOLEAN_FLAGS });
const BUN_X_OPTIONS = optionGrammar({ values: ['-p', '--package'] });
const UV_WITH_VALUES = ['--from', '--with', '--with-editable', '--with-requirements', '-p', '--python'];
const PACKAGE_RUNNER_OPTIONS = new Map([
  ['npx', NPX_OPTIONS],
  ['bunx', BUN_X_OPTIONS],
  ['uvx', optionGrammar({ values: UV_WITH_VALUES })],
]);
const TWO_WORD_WRAPPER_OPTIONS = new Map([
  ['npm exec', NPM_EXEC_OPTIONS],
  ['bun x', BUN_X_OPTIONS],
  ['pnpm dlx', optionGrammar({ values: ['--package'] })],
  ['yarn dlx', optionGrammar({ values: ['-p', '--package'] })],
  ['uv run', optionGrammar({ values: [...UV_WITH_VALUES, '--package'] })],
]);
const DOTENV_OPTIONS = optionGrammar({ values: ['-e', '-v', '-p'] });
const ENV_CMD_OPTIONS = optionGrammar({ values: ['-f', '--file', '-e', '--environments', '-r', '--rc-file'] });
const TIMEOUT_RUNNER = Object.freeze({
  suppliesArguments: false,
  runsShellText: false,
  leadingOperands: 1,
  options: optionGrammar({
    valuelessLetters: ['f', 'p', 'v'],
    valuelessLong: ['--foreground', '--preserve-status', '--verbose', '--help', '--version'],
    values: ['-k', '-s', '--kill-after', '--signal'],
  }),
});
const COMMAND_RUNNERS = new Map([
  ['xargs', {
    suppliesArguments: true,
    runsShellText: false,
    leadingOperands: 0,
    options: optionGrammar({
      valuelessLetters: ['0', 'o', 'p', 'r', 't', 'x', 'i', 'e', 'l'],
      valuelessLong: ['--null', '--interactive', '--no-run-if-empty', '--verbose', '--exit', '--open-tty', '--show-limits', '--version', '--help'],
      values: [
        '-I', '-n', '-L', '-s', '-P', '-E', '-d', '-a', '-J', '-R', '-S',
        '--max-args', '--max-procs', '--delimiter', '--arg-file', '--max-chars', '--process-slot-var',
      ],
    }),
  }],
  ['parallel', { suppliesArguments: true, runsShellText: true, leadingOperands: 0, options: NO_OPTION_GRAMMAR }],
  ['watch', {
    suppliesArguments: false,
    runsShellText: true,
    leadingOperands: 0,
    options: optionGrammar({ valuelessLetters: ['b', 'c', 'd', 'e', 'f', 'g', 'p', 'r', 't', 'w', 'x'], values: ['-n', '--interval'] }),
  }],
  ['sudo', {
    suppliesArguments: false,
    runsShellText: false,
    leadingOperands: 0,
    options: optionGrammar({
      valuelessLetters: ['A', 'B', 'b', 'E', 'e', 'H', 'i', 'K', 'k', 'l', 'n', 'P', 'S', 's', 'V', 'v'],
      valuelessLong: [
        '--askpass', '--bell', '--background', '--preserve-env', '--edit', '--set-home', '--login', '--remove-timestamp',
        '--reset-timestamp', '--list', '--non-interactive', '--preserve-groups', '--stdin', '--shell', '--version',
        '--validate', '--help',
      ],
      values: [
        '-u', '-g', '-U', '-C', '-D', '-p', '-R', '-T', '-r', '-t', '--user', '--group', '--other-user', '--close-from',
        '--chdir', '--chroot', '--prompt', '--command-timeout', '--role', '--type',
      ],
    }),
  }],
  ['nice', { suppliesArguments: false, runsShellText: false, leadingOperands: 0, options: optionGrammar({ values: ['-n', '--adjustment'] }) }],
  ['ionice', {
    suppliesArguments: false,
    runsShellText: false,
    leadingOperands: 0,
    options: optionGrammar({
      valuelessLetters: ['t'],
      valuelessLong: ['--ignore'],
      values: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid'],
    }),
  }],
  ['stdbuf', {
    suppliesArguments: false,
    runsShellText: false,
    leadingOperands: 0,
    options: optionGrammar({ values: ['-i', '-o', '-e', '--input', '--output', '--error'] }),
  }],
  ['timeout', TIMEOUT_RUNNER],
  ['gtimeout', TIMEOUT_RUNNER],
  ['setsid', {
    suppliesArguments: false,
    runsShellText: false,
    leadingOperands: 0,
    options: optionGrammar({ valuelessLetters: ['c', 'f', 'w'], valuelessLong: ['--ctty', '--fork', '--wait'] }),
  }],
  ['caffeinate', {
    suppliesArguments: false,
    runsShellText: false,
    leadingOperands: 0,
    options: optionGrammar({ valuelessLetters: ['d', 'i', 'm', 's', 'u'], values: ['-t', '-w'] }),
  }],
  ['chronic', {
    suppliesArguments: false,
    runsShellText: false,
    leadingOperands: 0,
    options: optionGrammar({ valuelessLetters: ['e', 'v'] }),
  }],
]);
const FIND_EXEC_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const FIND_EXEC_ENDS = new Set([';', '+']);
const EXEC_VALUE_OPTIONS = new Set(['-a']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'ksh', 'dash']);
const SHELL_KEYWORDS = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'do', 'while', 'until']);
const PYTHON = /^python(\d+(\.\d+)?)?$/;

const MIGRATION_TOOLS = new Map([
  ['prisma', (words) => pairIn(words, 'migrate', ['dev', 'deploy', 'reset', 'resolve'])
    ?? pairIn(words, 'db', ['push', 'execute', 'seed'])
    ?? anyIn(words, ['studio'])],
  ['drizzle-kit', (words) => anyIn(words, ['push', 'migrate', 'drop', 'up'])],
  ['knex', (words) => words.find((word) => word.startsWith('migrate:') || word === 'seed:run') ?? null],
  ['sequelize', sequelizeVerb],
  ['sequelize-cli', sequelizeVerb],
  ['typeorm', (words) => anyIn(words, ['migration:run', 'migration:revert', 'schema:sync', 'schema:drop', 'query'])],
  ['alembic', (words) => anyIn(words, ['upgrade', 'downgrade', 'stamp'])],
  ['manage.py', (words) => anyIn(words, ['migrate', 'flush', 'loaddata', 'dbshell'])],
  ['django-admin', (words) => anyIn(words, ['migrate', 'flush', 'loaddata', 'dbshell'])],
  ['rails', (words) => words.find((word) => word.startsWith('db:')) ?? null],
  ['rake', (words) => words.find((word) => word.startsWith('db:')) ?? null],
  ['flyway', (words) => anyIn(words, ['migrate', 'clean', 'repair', 'undo', 'baseline'])],
  ['liquibase', (words) => words.find((word) => /^(update|rollback)/i.test(word) || word.toLowerCase() === 'drop-all') ?? null],
  ['atlas', (words) => pairIn(words, 'migrate', ['apply']) ?? pairIn(words, 'schema', ['apply', 'clean'])],
  ['dbmate', (words) => anyIn(words, ['up', 'down', 'rollback', 'drop', 'create', 'migrate'])],
  ['goose', (words) => words.find((word) => /^(up|down)/.test(word) || word === 'reset' || word === 'redo') ?? null],
  ['sqitch', (words) => anyIn(words, ['deploy', 'revert', 'rebase'])],
  ['migrate', (words) => anyIn(words, ['up', 'down', 'force', 'drop'])],
]);

function anyIn(words, verbs) {
  return words.find((word) => verbs.includes(word)) ?? null;
}

function pairIn(words, first, seconds) {
  const index = words.findIndex((word, at) => word === first && seconds.includes(words[at + 1]));
  return index === -1 ? null : `${first} ${words[index + 1]}`;
}

function sequelizeVerb(words) {
  return words.find((word) => word.startsWith('db:migrate') || word.startsWith('db:seed')
    || word === 'db:drop' || word === 'db:create') ?? null;
}

function ask(change, label) {
  return {
    decision: 'ask',
    reason: `database change: ${change} - ${label}. Approve only if this command changes one database and Claude has explained above, in plain English, what the change does to it, the rows and data at risk, and how to undo it. Rule: ${RULE}`,
  };
}

function credentialDeny(what) {
  return {
    decision: 'deny',
    reason: `database credentials stay out of the transcript: ${what} is refused; the human manages pg service and password files. Rule: ${RULE}`,
  };
}

function fault(cause) {
  return {
    decision: 'deny',
    reason: `database gate fault: ${cause} - the gate denies rather than allows; a repeat means it needs a human.`,
  };
}

class GateFault extends Error {}

class ReadingLedger {
  #readings = 0;
  #examinedWords = 0;
  #walks = new Set();

  examine(wordCount) {
    this.#examinedWords += wordCount;
    if (this.#examinedWords > MAX_EXAMINED_WORDS) throw new GateFault('the command has more possible readings than the gate can judge');
  }

  admitWalk(key) {
    return this.admit(this.#walks, key);
  }

  admit(seen, key) {
    if (seen.has(key)) return false;
    this.#readings += 1;
    if (this.#readings > MAX_READINGS) throw new GateFault('the command has more possible readings than the gate can judge');
    seen.add(key);
    return true;
  }
}

function readBalanced(text, start) {
  let depth = 1;
  let at = start;
  while (at < text.length) {
    const char = text[at];
    if (char === '\\') {
      at += 2;
    } else if (char === "'") {
      const close = text.indexOf("'", at + 1);
      at = close === -1 ? text.length : close + 1;
    } else if (char === '"') {
      at = skipDouble(text, at + 1);
    } else if (char === '(') {
      depth += 1;
      at += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) return { inner: text.slice(start, at), end: at };
      at += 1;
    } else {
      at += 1;
    }
  }
  return { inner: text.slice(start), end: text.length };
}

function skipDouble(text, start) {
  let at = start;
  while (at < text.length && text[at] !== '"') {
    if (text[at] === '\\') {
      at += 2;
    } else if (text[at] === '$' && text[at + 1] === '(') {
      at = readBalanced(text, at + 2).end + 1;
    } else if (text[at] === '`') {
      at = readBacktick(text, at + 1).end + 1;
    } else {
      at += 1;
    }
  }
  return at + 1;
}

function readBacktick(text, start) {
  let at = start;
  while (at < text.length && text[at] !== '`') at += text[at] === '\\' ? 2 : 1;
  return { inner: text.slice(start, Math.min(at, text.length)).replace(/\\`/g, '`'), end: at };
}

function substitutionsIn(body) {
  const found = [];
  let at = 0;
  while (at < body.length) {
    if (body[at] === '\\') {
      at += 2;
    } else if (body[at] === '$' && body[at + 1] === '(') {
      const { inner, end } = readBalanced(body, at + 2);
      found.push(inner);
      at = end + 1;
    } else if (body[at] === '`') {
      const { inner, end } = readBacktick(body, at + 1);
      found.push(inner);
      at = end + 1;
    } else {
      at += 1;
    }
  }
  return found;
}

const EXPANSION_START = /[A-Za-z_0-9{@*#?$!-]/;

function lex(text) {
  const segments = [];
  const nested = [];
  const pendingHeredocs = [];
  let segment = { words: [], redirects: [], heredocs: [], pipedIn: false };
  let word = null;
  let pendingRedirect = null;
  let at = 0;

  const start = () => {
    if (word === null) word = { text: '', expands: false, quoted: false };
    return word;
  };
  const append = (chars) => {
    start().text += chars;
  };
  const finishWord = () => {
    if (word === null) return;
    const done = word;
    word = null;
    if (pendingRedirect === null) {
      segment.words.push(done);
      return;
    }
    const op = pendingRedirect;
    pendingRedirect = null;
    if (op === '<<' || op === '<<-') {
      pendingHeredocs.push({ delimiter: done.text, strip: op === '<<-', quoted: done.quoted, segment });
    } else if (op === '<<<') {
      segment.heredocs.push({ body: done.text, expands: done.expands });
    } else {
      segment.redirects.push({ op, target: done });
    }
  };
  const endSegment = (pipeNext) => {
    finishWord();
    pendingRedirect = null;
    if (segment.words.length > 0 || segment.redirects.length > 0 || segment.heredocs.length > 0) {
      segments.push(segment);
    }
    segment = { words: [], redirects: [], heredocs: [], pipedIn: pipeNext };
  };
  const readHeredocBodies = (from) => {
    let cursor = from;
    for (const pending of pendingHeredocs.splice(0)) {
      const lines = [];
      while (cursor < text.length) {
        const newline = text.indexOf('\n', cursor);
        const lineEnd = newline === -1 ? text.length : newline;
        const raw = text.slice(cursor, lineEnd);
        cursor = newline === -1 ? text.length : newline + 1;
        const line = pending.strip ? raw.replace(/^\t+/, '') : raw;
        if (line === pending.delimiter) break;
        lines.push(line);
      }
      const body = lines.join('\n');
      const subs = pending.quoted ? [] : substitutionsIn(body);
      nested.push(...subs);
      pending.segment.heredocs.push({
        body,
        expands: !pending.quoted && (/\$[A-Za-z_{(]/.test(body) || body.includes('`')),
      });
    }
    return cursor;
  };

  while (at < text.length) {
    const char = text[at];
    const next = text[at + 1];
    if (char === '\n') {
      finishWord();
      const resume = pendingHeredocs.length > 0 ? readHeredocBodies(at + 1) : at + 1;
      endSegment(false);
      at = resume;
    } else if (char === ' ' || char === '\t' || char === '\r') {
      finishWord();
      at += 1;
    } else if (char === '\\') {
      if (next === '\n') {
        at += 2;
      } else {
        append(next ?? '');
        start().quoted = true;
        at += 2;
      }
    } else if (char === "'") {
      const close = text.indexOf("'", at + 1);
      const stop = close === -1 ? text.length : close;
      append(text.slice(at + 1, stop));
      start().quoted = true;
      at = stop + 1;
    } else if (char === '"') {
      start().quoted = true;
      at += 1;
      while (at < text.length && text[at] !== '"') {
        const inner = text[at];
        if (inner === '\\') {
          const escaped = text[at + 1];
          if (escaped !== undefined && '$`"\\\n'.includes(escaped)) {
            if (escaped !== '\n') append(escaped);
            at += 2;
          } else {
            append('\\');
            at += 1;
          }
        } else if (inner === '$' && text[at + 1] === '(') {
          const { inner: body, end } = readBalanced(text, at + 2);
          nested.push(body);
          append(text.slice(at, end + 1));
          word.expands = true;
          at = end + 1;
        } else if (inner === '`') {
          const { inner: body, end } = readBacktick(text, at + 1);
          nested.push(body);
          append(text.slice(at, end + 1));
          word.expands = true;
          at = end + 1;
        } else {
          if (inner === '$' && EXPANSION_START.test(text[at + 1] ?? '')) word.expands = true;
          append(inner);
          at += 1;
        }
      }
      at += 1;
    } else if (char === '$' && next === '(') {
      const { inner, end } = readBalanced(text, at + 2);
      nested.push(inner);
      append(text.slice(at, end + 1));
      word.expands = true;
      at = end + 1;
    } else if (char === '`') {
      const { inner, end } = readBacktick(text, at + 1);
      nested.push(inner);
      append(text.slice(at, end + 1));
      word.expands = true;
      at = end + 1;
    } else if (char === '$' && EXPANSION_START.test(next ?? '')) {
      append('$');
      word.expands = true;
      at += 1;
    } else if (char === '#' && word === null) {
      const newline = text.indexOf('\n', at);
      at = newline === -1 ? text.length : newline;
    } else if (char === ';') {
      endSegment(false);
      at += next === ';' ? 2 : 1;
    } else if (char === '&' && next === '&') {
      endSegment(false);
      at += 2;
    } else if (char === '&' && next === '>') {
      finishWord();
      const op = text[at + 2] === '>' ? '&>>' : '&>';
      pendingRedirect = op;
      at += op.length;
    } else if (char === '&') {
      endSegment(false);
      at += 1;
    } else if (char === '|') {
      if (next === '|') {
        endSegment(false);
        at += 2;
      } else {
        endSegment(true);
        at += next === '&' ? 2 : 1;
      }
    } else if ((char === '<' || char === '>') && next === '(') {
      const { inner, end } = readBalanced(text, at + 2);
      nested.push(inner);
      append(text.slice(at, end + 1));
      word.expands = true;
      at = end + 1;
    } else if (char === '(' || char === ')') {
      endSegment(false);
      at += 1;
    } else if (char === '<' || char === '>') {
      if (word !== null && /^\d+$/.test(word.text) && !word.quoted) {
        word = null;
      } else {
        finishWord();
      }
      const rest = text.slice(at, at + 3);
      const op = char === '<'
        ? ['<<<', '<<-', '<<', '<&', '<>'].find((candidate) => rest.startsWith(candidate)) ?? '<'
        : ['>>', '>&', '>|'].find((candidate) => rest.startsWith(candidate)) ?? '>';
      pendingRedirect = op;
      at += op.length;
    } else {
      append(char);
      at += 1;
    }
  }
  if (pendingHeredocs.length > 0) readHeredocBodies(text.length);
  endSegment(false);
  return { segments, nested };
}

function parseCommand(text, depth = 0) {
  if (depth > 8) throw new GateFault('command substitution nested too deeply');
  const { segments, nested } = lex(text);
  return [...segments, ...nested.flatMap((inner) => parseCommand(inner, depth + 1))];
}

function skipOptions(words, valueOptions) {
  let rest = words;
  while (rest.length > 0 && rest[0].text.startsWith('-') && rest[0].text !== '-') {
    const option = rest[0].text;
    if (option === '--') return rest.slice(1);
    rest = valueOptions.has(option) ? rest.slice(2) : rest.slice(1);
  }
  return rest;
}

function isOption(text) {
  return text.startsWith('-') && text !== '-';
}

function separateValueOf(option, grammar) {
  if (grammar.values.has(option)) return 'certain';
  if (option.startsWith('--')) return option.includes('=') || grammar.long.has(option) ? 'none' : 'possible';
  const letters = [...option.slice(1)];
  let earlierLettersKnown = true;
  for (const [at, letter] of letters.entries()) {
    if (grammar.letters.has(letter)) continue;
    const last = at === letters.length - 1;
    if (grammar.values.has(`-${letter}`)) {
      if (!last) return 'none';
      return earlierLettersKnown ? 'certain' : 'possible';
    }
    if (last) return 'possible';
    earlierLettersKnown = false;
  }
  return 'none';
}

function separateValueAt(words, index, grammar) {
  const option = words[index].text;
  if (!grammar.booleans.has(option)) return separateValueOf(option, grammar);
  return BOOLEAN_VALUE.test(words[index + 1]?.text ?? '') ? 'certain' : 'none';
}

function candidateRuns(words, grammar, ledger) {
  const runs = [];
  let maybeValue = false;
  for (let index = 0; index < words.length; index += 1) {
    const text = words[index].text;
    if (text === '--') ledger.examine(words.length - index - 1);
    if (text === '--' && !maybeValue) return [...runs, words.slice(index + 1)];
    if (text === '--') {
      runs.push(words.slice(index + 1));
      maybeValue = false;
      continue;
    }
    if (isOption(text)) {
      const value = separateValueAt(words, index, grammar);
      const next = words[index + 1];
      const skipsValue = value === 'certain' && !maybeValue && next !== undefined && !isOption(next.text);
      if (skipsValue) index += 1;
      maybeValue = !skipsValue && value !== 'none';
      continue;
    }
    ledger.examine(words.length - index);
    runs.push(words.slice(index));
    if (!maybeValue) return runs;
    maybeValue = false;
  }
  return runs;
}

function runnerRuns(words, runner, ledger) {
  return candidateRuns(words, runner.options, ledger)
    .map((run) => run.slice(runner.leadingOperands))
    .filter((run) => run.length > 0);
}

function findExecRuns(words) {
  return words.flatMap((word, index) => {
    if (!FIND_EXEC_ACTIONS.has(word.text)) return [];
    const tail = words.slice(index + 1);
    const end = tail.findIndex((part) => FIND_EXEC_ENDS.has(part.text));
    const run = end === -1 ? tail : tail.slice(0, end);
    return run.length === 0 ? [] : [run];
  });
}

function envOptions(words) {
  let rest = words;
  while (rest.length > 0 && rest[0].text.startsWith('-') && rest[0].text !== '-') {
    const option = rest[0].text;
    if (option === '--') return { rest: rest.slice(1), splitString: null };
    if (option.startsWith('--')) {
      const [written, attached] = option.split(/=(.*)/s);
      const name = envLongName(written);
      const takesValue = ENV_VALUE_LONG.has(name);
      const value = !takesValue ? null : attached ?? rest[1]?.text ?? '';
      const after = takesValue && attached === undefined ? rest.slice(2) : rest.slice(1);
      if (name === '--split-string') return { rest: after, splitString: value };
      rest = after;
      continue;
    }
    const letters = option.slice(1);
    const valueAt = [...letters].findIndex((letter) => ENV_VALUE_LETTERS.has(letter));
    if (valueAt === -1) {
      rest = rest.slice(1);
      continue;
    }
    const attached = letters.slice(valueAt + 1);
    const value = attached.length > 0 ? attached : rest[1]?.text ?? '';
    const after = attached.length > 0 ? rest.slice(1) : rest.slice(2);
    if (letters[valueAt] === 'S') return { rest: after, splitString: value };
    rest = after;
  }
  return { rest, splitString: null };
}

function envLongName(written) {
  if (written.length < 3) return written;
  return [...ENV_VALUE_LONG].find((name) => name.startsWith(written)) ?? written;
}

function stripWrappers(words, ledger) {
  let env = {};
  let rest = words;
  let addsHiddenArguments = false;
  for (;;) {
    if (rest.length === 0) return { env, addsHiddenArguments, rest };
    const first = rest[0].text;
    const assignment = ASSIGNMENT.exec(first);
    if (assignment) {
      env = { ...env, [assignment[1]]: assignment[2] };
      rest = rest.slice(1);
      continue;
    }
    const name = commandName(first);
    const second = rest[1]?.text;
    if (SHELL_KEYWORDS.has(first) || name === 'nohup') {
      rest = rest.slice(1);
    } else if (name === 'time') {
      return { env, addsHiddenArguments, rest: [], runs: candidateRuns(rest.slice(1), TIME_OPTIONS, ledger), scripts: [] };
    } else if (name === 'env') {
      const parsed = envOptions(rest.slice(1));
      if (parsed.splitString !== null) {
        return {
          env,
          addsHiddenArguments: addsHiddenArguments || parsed.rest.length > 0,
          rest: [],
          shellCommand: `env ${parsed.splitString}`,
        };
      }
      rest = parsed.rest;
    } else if (name === 'command') {
      if (second === '-v' || second === '-V') return { env, addsHiddenArguments, rest: [] };
      rest = skipOptions(rest.slice(1), new Set());
    } else if (name === 'exec') {
      rest = skipOptions(rest.slice(1), EXEC_VALUE_OPTIONS);
    } else if (COMMAND_RUNNERS.has(name)) {
      const runner = COMMAND_RUNNERS.get(name);
      const runs = runnerRuns(rest.slice(1), runner, ledger);
      const hidden = addsHiddenArguments || runner.suppliesArguments;
      return runner.runsShellText
        ? { env, addsHiddenArguments: hidden, rest: [], runs: [], scripts: runs.map((run) => run.map((word) => word.text).join(' ')) }
        : { env, addsHiddenArguments: hidden, rest: [], runs, scripts: [] };
    } else if (name === 'find' && findExecRuns(rest).length > 0) {
      return { env, addsHiddenArguments, rest, runs: findExecRuns(rest), runsAddHiddenArguments: true, scripts: [] };
    } else if (name === 'npx' || name === 'bunx' || name === 'uvx') {
      return { env, addsHiddenArguments, rest: [], ...packageRunnerReadings(rest.slice(1), PACKAGE_RUNNER_OPTIONS.get(name), ledger) };
    } else if (TWO_WORD_WRAPPERS.has(name) && TWO_WORD_WRAPPERS.get(name).has(second)) {
      const options = TWO_WORD_WRAPPER_OPTIONS.get(`${name} ${second}`) ?? NO_OPTION_GRAMMAR;
      return { env, addsHiddenArguments, rest: [], ...packageRunnerReadings(rest.slice(2), options, ledger) };
    } else if (name === 'dotenv' || name === 'dotenv-cli') {
      const dashes = rest.findIndex((word) => word.text === '--');
      if (dashes === -1) return { env, addsHiddenArguments, rest: [], runs: candidateRuns(rest.slice(1), DOTENV_OPTIONS, ledger), scripts: [] };
      rest = rest.slice(dashes + 1);
    } else if (name === 'env-cmd') {
      return { env, addsHiddenArguments, rest: [], runs: candidateRuns(rest.slice(1), ENV_CMD_OPTIONS, ledger), scripts: [] };
    } else if (name === 'cross-env' || name === 'cross-env-shell') {
      rest = rest.slice(1);
    } else if (PYTHON.test(name) && second === '-m' && rest.length > 2) {
      rest = rest.slice(2);
    } else if (PYTHON.test(name) && second !== undefined && basename(second) === 'manage.py') {
      rest = rest.slice(1);
    } else if (SHELLS.has(name)) {
      const shellCommand = shellCommandOf(rest.slice(1));
      return shellCommand === null ? { env, addsHiddenArguments, rest } : { env, addsHiddenArguments, rest: [], shellCommand };
    } else {
      return { env, addsHiddenArguments, rest };
    }
  }
}

function packageRunnerReadings(words, grammar, ledger) {
  return {
    runs: candidateRuns(words, grammar, ledger),
    scripts: callOptionsBeforeCommand(words, grammar),
  };
}

function callOptionsBeforeCommand(words, grammar) {
  const calls = [];
  let maybeValue = false;
  for (let index = 0; index < words.length; index += 1) {
    const text = words[index].text;
    if (text === '--' && !maybeValue) return calls;
    if (text.startsWith('--call=')) {
      calls.push(text.slice('--call='.length));
      maybeValue = false;
    } else if (text === '-c' || text === '--call') {
      const value = words[index + 1];
      if (value !== undefined) calls.push(value.text);
      maybeValue = true;
    } else if (text === '--' || !isOption(text)) {
      if (!maybeValue) return calls;
      maybeValue = false;
    } else {
      maybeValue = separateValueAt(words, index, grammar) !== 'none';
    }
  }
  return calls;
}

function shellCommandOf(words) {
  let rest = words;
  let wantsCommand = false;
  while (rest.length > 0 && rest[0].text.startsWith('-')) {
    const option = rest[0].text;
    if (!option.startsWith('--') && option.slice(1).includes('c')) wantsCommand = true;
    if (option === '-o' || option === '+o') rest = rest.slice(1);
    rest = rest.slice(1);
  }
  if (!wantsCommand || rest.length === 0) return null;
  return rest[0].text;
}

function commandName(text) {
  const lower = text.toLowerCase();
  if (lower.startsWith('@')) {
    const versionAt = lower.indexOf('@', 1);
    const pkg = versionAt === -1 ? lower : lower.slice(0, versionAt);
    const slash = pkg.indexOf('/');
    return SCOPED_COMMANDS.get(pkg) ?? (slash === -1 ? pkg : pkg.slice(slash + 1));
  }
  const base = basename(lower);
  const versionAt = base.indexOf('@');
  return versionAt > 0 ? base.slice(0, versionAt) : base;
}

function positionals(words) {
  return words.filter((word) => !word.text.startsWith('-')).map((word) => word.text);
}

function resolveLong(name, longAll) {
  if (longAll.includes(name)) return name;
  const candidates = longAll.filter((option) => option.startsWith(name));
  return candidates.length === 1 && name.length > 0 ? candidates[0] : null;
}

function parseClientOptions(args, shortValues, longValues, longAll = []) {
  const parsed = { positionals: [], options: [], unknown: false };
  let index = 0;
  let afterDashes = false;
  const add = (key, name, value) => {
    parsed.options = [...parsed.options, { key, name, value }];
  };
  while (index < args.length) {
    const word = args[index];
    const text = word.text;
    if (afterDashes || !text.startsWith('-') || text === '-') {
      parsed.positionals = [...parsed.positionals, word];
      index += 1;
    } else if (text === '--') {
      afterDashes = true;
      index += 1;
    } else if (text.startsWith('--')) {
      const equals = text.indexOf('=');
      const spelled = equals === -1 ? text.slice(2) : text.slice(2, equals);
      const resolved = longAll.length === 0 ? spelled : resolveLong(spelled, longAll);
      if (resolved === null) parsed.unknown = true;
      const name = resolved ?? spelled;
      if (equals !== -1) {
        add(name, name, { text: text.slice(equals + 1), expands: word.expands });
        index += 1;
      } else if (longValues.has(name)) {
        add(name, name, args[index + 1] ?? null);
        index += 2;
      } else {
        add(name, name, null);
        index += 1;
      }
    } else {
      let cursor = 1;
      let consumedNext = false;
      while (cursor < text.length) {
        const flag = text[cursor];
        if (shortValues.has(flag)) {
          const attached = text.slice(cursor + 1);
          if (attached !== '') {
            add(flag, flag, { text: attached, expands: word.expands });
          } else {
            add(flag, flag, args[index + 1] ?? null);
            consumedNext = true;
          }
          break;
        }
        add(flag, flag, null);
        cursor += 1;
      }
      index += consumedNext ? 2 : 1;
    }
  }
  return parsed;
}

const PSQL_SHORT_FOR_LONG = {
  command: 'c', dbname: 'd', file: 'f', host: 'h', output: 'o', port: 'p', username: 'U',
};

function optionValues(parsed, short) {
  const long = Object.keys(PSQL_SHORT_FOR_LONG).find((key) => PSQL_SHORT_FOR_LONG[key] === short);
  return parsed.options.filter((option) => option.key === short || option.key === long).map((option) => option.value);
}

function parseIni(text) {
  let current = null;
  let sections = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[(.*)\]$/.exec(line);
    if (header) {
      current = header[1].trim();
      sections = { ...sections, [current]: sections[current] ?? [] };
      continue;
    }
    const equals = line.indexOf('=');
    if (current === null || equals === -1) continue;
    const entry = { key: line.slice(0, equals).trim(), value: line.slice(equals + 1).trim() };
    sections = { ...sections, [current]: [...sections[current], entry] };
  }
  return sections;
}

function serviceLogsInAsReader(service, io) {
  let text;
  try {
    text = io.readFile(path.join(io.home, '.pg_service.conf'));
  } catch {
    return false;
  }
  if (typeof text !== 'string') return false;
  const entries = parseIni(text)[service];
  if (entries === undefined) return false;
  const users = entries.filter((entry) => entry.key === 'user').map((entry) => entry.value);
  return users.length > 0 && users.every((user) => user === 'claude_reader');
}

function readerService(segment, parsed, context) {
  const connectionWords = [
    ...parsed.positionals,
    ...optionValues(parsed, 'd'),
  ];
  const envService = segment.env.PGSERVICE;
  const sources = connectionWords.length + (envService === undefined ? 0 : 1);
  if (sources !== 1) return null;
  if (connectionWords.some((word) => word === null || word.expands)) return null;
  if (parsed.unknown) return null;
  if (parsed.options.some((option) => READER_BLOCKED_OPTIONS.has(option.key))) return null;
  const everyWord = segment.args.map((word) => word.text);
  if (everyWord.some((text) => /postgres(ql)?:\/\//i.test(text))) return null;
  const ownEnvWord = envService === undefined ? null : `PGSERVICE=${envService}`;
  const strayVariable = context.allWords.some((text) => PG_VARIABLE.test(text)
    && !(text === ownEnvWord && segment.envWords.includes(text)));
  if (strayVariable) return null;
  const spelled = connectionWords.length === 1 ? connectionWords[0].text : `service=${envService}`;
  const match = READER_SERVICE.exec(spelled);
  if (!match) return null;
  return serviceLogsInAsReader(match[1], context.io) ? match[1] : null;
}

function resolveFile(file, context) {
  const expanded = file === '~' || file.startsWith('~/') ? path.join(context.io.home, file.slice(1)) : file;
  if (path.isAbsolute(expanded)) return expanded;
  if (typeof context.cwd !== 'string' || context.cwd === '') return null;
  return path.resolve(context.cwd, expanded);
}

function readVisible(word, context) {
  if (word === null || word.expands) return null;
  const resolved = resolveFile(word.text, context);
  if (resolved === null) return null;
  try {
    const text = context.io.readFile(resolved);
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
}

function psqlSqlTexts(segment, parsed, context) {
  if (segment.pipedIn) return null;
  const commands = optionValues(parsed, 'c');
  if (commands.some((value) => value === null || value.expands)) return null;
  const outputs = optionValues(parsed, 'o');
  if (outputs.some((value) => value === null || value.text.trim().startsWith('|'))) return null;
  const stdinTexts = [];
  const heredocTexts = segment.heredocs.map((heredoc) => (heredoc.expands ? null : heredoc.body));
  if (heredocTexts.includes(null)) return null;
  const stdinRedirects = segment.redirects.filter((redirect) => redirect.op === '<');
  for (const redirect of stdinRedirects) {
    const text = readVisible(redirect.target, context);
    if (text === null) return null;
    stdinTexts.push(text);
  }
  const stdinSources = [...stdinTexts, ...heredocTexts];
  const fileTexts = [];
  for (const value of optionValues(parsed, 'f')) {
    if (value !== null && value.text === '-') {
      if (stdinSources.length === 0) return null;
      continue;
    }
    const text = readVisible(value, context);
    if (text === null) return null;
    fileTexts.push(text);
  }
  const texts = [...commands.map((value) => value.text), ...fileTexts, ...stdinSources];
  return texts.length === 0 ? null : texts;
}

function metaCommandsClean(sql) {
  for (const line of sql.split('\n')) {
    for (const match of line.matchAll(/\\([A-Za-z]+)/g)) {
      const name = match[1];
      const after = line.slice(match.index + match[0].length);
      if (name.startsWith('d') || META_ALLOWED.has(name)) continue;
      if ((name === 'g' || name === 'gx') && !after.includes('|')) continue;
      if (name === 'copy' && !/program/i.test(line)) continue;
      return false;
    }
  }
  return true;
}

function quotedEnd(sql, start, quote, escapes) {
  let cursor = start + 1;
  while (cursor < sql.length) {
    if (escapes && sql[cursor] === '\\') {
      cursor += 2;
    } else if (sql[cursor] === quote && sql[cursor + 1] === quote) {
      cursor += 2;
    } else if (sql[cursor] === quote) {
      return cursor + 1;
    } else {
      cursor += 1;
    }
  }
  return -1;
}

function blockCommentEnd(sql, start) {
  let depth = 0;
  let cursor = start;
  while (cursor < sql.length) {
    if (sql.startsWith('/*', cursor)) {
      depth += 1;
      cursor += 2;
    } else if (sql.startsWith('*/', cursor)) {
      depth -= 1;
      cursor += 2;
      if (depth === 0) return cursor;
    } else {
      cursor += 1;
    }
  }
  return -1;
}

function lineEnd(sql, start) {
  const end = sql.indexOf('\n', start);
  return end === -1 ? sql.length : end;
}

function scanSql(sql) {
  const code = [];
  const blanked = [];
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    const previous = sql[index - 1] ?? '';
    let end = index + 1;
    let blank = null;
    let comment = false;
    if (sql.startsWith('--', index)) {
      end = lineEnd(sql, index);
      comment = true;
    } else if (sql.startsWith('/*', index)) {
      end = blockCommentEnd(sql, index);
      if (end === -1) return null;
      comment = true;
    } else if (char === '\\') {
      end = lineEnd(sql, index);
    } else if (char === "'" || char === '"') {
      const escapes = char === "'" && /[eE]/.test(previous) && !IDENTIFIER_CHAR.test(sql[index - 2] ?? '');
      end = quotedEnd(sql, index, char, escapes);
      if (end === -1) return null;
      const variable = previous === ':' && sql[index - 2] !== ':';
      if (!variable) blank = char + char;
    } else if (char === '$' && !IDENTIFIER_CHAR.test(previous) && DOLLAR_TAG.test(sql.slice(index))) {
      const tag = DOLLAR_TAG.exec(sql.slice(index))[0];
      const close = sql.indexOf(tag, index + tag.length);
      if (close === -1) return null;
      end = close + tag.length;
      blank = tag + tag;
    }
    const text = comment ? ' ' : sql.slice(index, end);
    code.push(text);
    blanked.push(blank ?? text);
    index = end;
  }
  return { code: code.join(''), blanked: blanked.join('') };
}

function flatten(text) {
  return text.toLowerCase().replace(/\s+/g, ' ');
}

function sqlClean(sql) {
  const scanned = scanSql(sql);
  if (scanned === null) return false;
  const raw = flatten(sql);
  const code = flatten(scanned.code);
  if (READ_ONLY_OVERRIDES.some((phrase) => raw.includes(phrase) || code.includes(phrase))) return false;
  if (LEXER_SETTINGS.some((phrase) => raw.includes(phrase))) return false;
  const visible = scanned.blanked;
  if (SQL_NOT_CLEAN.some((pattern) => pattern.test(flatten(visible)))) return false;
  if (visible.includes('\\!') || visible.includes('`')) return false;
  return metaCommandsClean(visible);
}

function hostOf(text) {
  return text.startsWith('[') && text.includes(']') ? text.slice(1, text.indexOf(']')) : text.split(':')[0];
}

function uriHosts(uri) {
  const scheme = uri.slice(0, uri.indexOf('://')).toLowerCase();
  const rest = uri.slice(uri.indexOf('://') + 3);
  const authorityEnd = rest.search(/[/?]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const hostPart = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  const hosts = hostPart === '' ? [''] : hostPart.split(',').map(hostOf);
  const query = rest.includes('?') ? rest.slice(rest.indexOf('?') + 1) : '';
  const queryHosts = query.split('&')
    .map((pair) => pair.split('='))
    .filter(([key]) => key === 'host' || key === 'hostaddr')
    .flatMap(([, value]) => decodeURIComponent(value ?? '').split(','));
  return { scheme, hosts: [...hosts, ...queryHosts] };
}

function isLoopback(host) {
  return LOOPBACK_HOSTS.has(host.toLowerCase()) || (host.startsWith('/') && host.length > 1);
}

function conninfoHosts(text) {
  const hosts = [];
  for (const match of text.matchAll(/(?:^|\s)(host|hostaddr)\s*=\s*('([^']*)'|\S*)/g)) {
    hosts.push(match[3] ?? match[2]);
  }
  return hosts;
}

function isHostOption(key) {
  return key === 'h' || (key.length >= 2 && 'host'.startsWith(key));
}

function localTarget(segment, context) {
  const longValues = new Set(['host', 'hos', 'ho']);
  const parsed = parseClientOptions(segment.args, new Set(['h']), longValues);
  const flagHosts = parsed.options
    .filter((option) => isHostOption(option.key))
    .map((option) => (option.value === null ? '' : option.value.text));
  const texts = segment.args.map((word) => word.text);
  const uris = texts.flatMap((text) => [...text.matchAll(URI_PATTERN)].map((match) => match[0]));
  const uriParts = uris.map(uriHosts);
  const conninfo = texts.filter((text) => !text.includes('://')).flatMap(conninfoHosts);
  const hosts = [...flagHosts, ...uriParts.flatMap((part) => part.hosts), ...conninfo];
  if (hosts.length === 0) return false;
  if (!uriParts.every((part) => LOCAL_SCHEMES.has(part.scheme))) return false;
  if (!hosts.every(isLoopback)) return false;
  if (texts.some((text) => /(^|\s)service\s*=/.test(text))) return false;
  if (segment.args.some((word) => word.expands)) return false;
  return !context.allWords.some((text) => PG_VARIABLE.test(text) && !text.startsWith('PGPASSWORD='));
}

function urisAllLoopback(texts) {
  const uris = texts.flatMap((text) => [...text.matchAll(URI_PATTERN)].map((match) => match[0]));
  return uris.length > 0 && uris.map(uriHosts).every((part) => LOCAL_SCHEMES.has(part.scheme)
    && part.hosts.every(isLoopback));
}

function onlyAsksForClientInfo(segment) {
  return segment.args.length > 0
    && segment.args.every((word) => !word.expands && POSTGRES_CLIENT_INFO_FLAGS.has(word.text));
}

function classifyPostgresClient(segment, context) {
  if (onlyAsksForClientInfo(segment)) return null;
  const isDump = segment.command === 'pg_dump';
  const parsed = isDump
    ? parseClientOptions(segment.args, PG_DUMP_VALUE_OPTIONS, PG_DUMP_LONG_VALUE_OPTIONS, PG_DUMP_LONG_OPTIONS)
    : parseClientOptions(segment.args, PSQL_VALUE_OPTIONS, PSQL_LONG_VALUE_OPTIONS, PSQL_LONG_OPTIONS);
  const service = readerService(segment, parsed, context);
  if (service !== null) {
    if (isDump) return null;
    const texts = psqlSqlTexts(segment, parsed, context);
    if (texts !== null && texts.every(sqlClean)) return null;
    return ask('reader SQL that is not visible, overrides read-only or escapes psql', segment.command);
  }
  if (localTarget(segment, context)) return null;
  return ask('database client on a connection other than the reader service', segment.command);
}

function classifySupabase(segment) {
  const texts = segment.args.map((word) => word.text);
  const words = positionals(segment.args);
  const guarded = texts.some((text) => SUPABASE_GUARDED_FLAGS.some((flag) => text === flag || text.startsWith(`${flag}=`)));
  const label = ['supabase', ...words.slice(0, 2)].join(' ');
  const dbUrlIndex = texts.findIndex((text) => text === '--db-url' || text.startsWith('--db-url='));
  if (dbUrlIndex !== -1) {
    const value = texts[dbUrlIndex] === '--db-url' ? texts[dbUrlIndex + 1] ?? '' : texts[dbUrlIndex].slice('--db-url='.length);
    const linked = texts.some((text) => text === '--linked' || text.startsWith('--linked=')
      || text === '--project-ref' || text.startsWith('--project-ref='));
    if (!linked && urisAllLoopback([value])) return null;
  }
  if (words.length === 0) {
    if (texts.some((text) => SUPABASE_INFO_FLAGS.has(text))) return null;
    return ask('Supabase command that is remote or not on the read list', label);
  }
  const pair = words.slice(0, 2).join(' ');
  if (SUPABASE_LIST_PAIRS.has(pair)) return null;
  if (!guarded && (SUPABASE_LOCAL_SINGLE.has(words[0]) || SUPABASE_LOCAL_PAIRS.has(pair))) return null;
  return ask('Supabase command that is remote or not on the read list', label);
}

function classifyRailway(segment) {
  const texts = segment.args.map((word) => word.text);
  const words = positionals(segment.args);
  const label = ['railway', ...words.slice(0, 2)].join(' ');
  if (words.length === 0) {
    if (texts.some((text) => RAILWAY_INFO_FLAGS.has(text))) return null;
    return ask('Railway command outside the read list', label);
  }
  if (RAILWAY_VARIABLE_COMMANDS.has(words[0])) {
    const sets = texts.some((text) => text === '--set' || text.startsWith('--set=')) || words[1] === 'set';
    if (!sets) return credentialDeny(`railway ${words[0]}, which prints service variables,`);
  }
  if (RAILWAY_READ.has(words[0])) return null;
  return ask('Railway command outside the read list', label);
}

function readPackageOptions(words, state) {
  let rest = words;
  let { dir, unresolved } = state;
  while (rest.length > 0 && rest[0].text.startsWith('-') && rest[0].text !== '-') {
    const option = rest[0].text;
    const equals = option.indexOf('=');
    const name = equals === -1 ? option : option.slice(0, equals);
    const takesValue = equals === -1 && (PACKAGE_DIR_OPTIONS.has(name) || WORKSPACE_OPTIONS.has(name)
      || RUNNER_VALUE_OPTIONS.has(name) || RUN_VALUE_OPTIONS.has(name));
    const value = equals === -1 ? rest[1] : { text: option.slice(equals + 1), expands: rest[0].expands };
    if (PACKAGE_DIR_OPTIONS.has(name)) {
      if (value === undefined || value.expands) unresolved = true;
      else dir = value.text;
    }
    if (WORKSPACE_OPTIONS.has(name) || RECURSIVE_OPTIONS.has(name)) unresolved = true;
    rest = rest.slice(takesValue ? 2 : 1);
  }
  return { dir, unresolved, rest };
}

function packageInvocation(segment) {
  const invocation = readPackageOptions(segment.args, { dir: null, unresolved: false });
  if (invocation.rest[0]?.text === 'workspace' && segment.command === 'yarn') {
    return { ...invocation, unresolved: true, rest: invocation.rest.slice(2) };
  }
  return invocation;
}

function lifecycleNames(first) {
  const name = LIFECYCLE_SCRIPTS.get(first);
  return name === 'restart' ? ['restart', 'stop', 'start'] : [name];
}

function scriptCall(segment, invocation) {
  const rest = invocation.rest;
  const first = rest[0]?.text;
  if (first === undefined) return null;
  const npm = segment.command === 'npm';
  if (npm ? NPM_RUN.has(first) : first === 'run') {
    const options = readPackageOptions(rest.slice(1), invocation);
    return {
      ...options,
      names: [options.rest[0]?.text],
      args: options.rest.slice(1),
      fallback: npm ? [] : options.rest,
      hooks: npm,
    };
  }
  if (LIFECYCLE_SCRIPTS.has(first) && !(segment.command === 'bun' && first === 'test')) {
    return { ...invocation, names: lifecycleNames(first), args: rest.slice(1), fallback: [], hooks: npm };
  }
  if (npm || (segment.command === 'bun' && first === 'test') || PACKAGE_BUILTINS.has(first)) return null;
  return { ...invocation, names: [first], args: rest.slice(1), fallback: rest, hooks: false };
}

function quoteWord(word) {
  return word.expands
    ? `"${word.text.replace(/["\\]/g, '\\$&')}"`
    : `'${word.text.replace(/'/g, "'\\''")}'`;
}

function ancestors(dir) {
  const parent = path.dirname(dir);
  return parent === dir ? [dir] : [dir, ...ancestors(parent)];
}

function packageManifest(dir, context) {
  for (const current of ancestors(dir)) {
    try {
      return { dir: current, text: context.io.readFile(path.join(current, 'package.json')) };
    } catch {
      continue;
    }
  }
  return null;
}

function readScripts(dir, context) {
  if (typeof dir !== 'string' || dir === '') return null;
  const found = packageManifest(dir, context);
  if (found === null) return { dir, scripts: {} };
  const text = found.text;
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new GateFault('package.json is not valid JSON');
  }
  const scripts = manifest !== null && typeof manifest === 'object' && manifest.scripts !== null
    && typeof manifest.scripts === 'object' ? manifest.scripts : {};
  return { dir: found.dir, scripts };
}

function classifyFallback(segment, words, context) {
  if (words.length === 0) return null;
  return classifySegment({ ...segment, command: commandName(words[0].text), args: words.slice(1) }, context);
}

function packageScriptExpansion(segment, context) {
  const call = scriptCall(segment, packageInvocation(segment));
  if (call === null) return null;
  const names = call.names.filter((name) => typeof name === 'string' && name !== '');
  const args = call.args.filter((word) => word.text !== '--');
  const label = [segment.command, ...names].join(' ');
  const unexpanded = { fallback: call.fallback, unseen: null, bodies: [], inner: null };
  if (context.depth >= MAX_SCRIPT_DEPTH) {
    return { ...unexpanded, unseen: ask('package scripts nested too deeply to inspect', label) };
  }
  const dir = call.dir === null ? context.cwd : resolveFile(call.dir, context);
  const found = call.unresolved ? null : readScripts(dir, context);
  if (found === null) {
    const unseen = [...names, ...args.map((word) => word.text)].some((text) => DB_SCRIPT_NAME.test(text))
      ? ask('package script whose package.json the gate cannot locate', label)
      : null;
    return { ...unexpanded, unseen };
  }
  const forwarded = args.map(quoteWord).join(' ');
  const named = names.map((name) => found.scripts[name]).filter((body) => typeof body === 'string');
  if (named.length === 0) return unexpanded;
  const hooks = call.hooks ? names.flatMap((name) => [found.scripts[`pre${name}`], found.scripts[`post${name}`]]) : [];
  const bodies = [
    ...named.map((body) => (forwarded === '' ? body : `${body} ${forwarded}`)),
    ...hooks.filter((body) => typeof body === 'string'),
  ];
  return { ...unexpanded, bodies, inner: { ...context, cwd: found.dir, depth: context.depth + 1 } };
}

function classifyPackageScript(segment, context) {
  const expansion = packageScriptExpansion(segment, context);
  if (expansion === null) return null;
  const fallback = classifyFallback(segment, expansion.fallback, context);
  return combine([fallback, expansion.unseen, ...expansion.bodies.map((body) => classifyCommand(body, expansion.inner))]);
}

function migrateVerb(segment) {
  const words = [segment.command, ...segment.args.map((word) => word.text)];
  const scriptAt = words.findIndex((word) => basename(word).toLowerCase() === MIGRATE_SCRIPT);
  if (scriptAt === -1) return null;
  const later = words.slice(scriptAt + 1);
  if (later.includes('apply')) return 'apply';
  if (later.includes('plan')) return 'plan';
  return null;
}

function readerSetupThroughApi(segment) {
  const words = [{ text: segment.command, expands: false }, ...segment.args];
  const scriptAt = words.findIndex((word) => basename(word.text).toLowerCase() === READER_SETUP_SCRIPT);
  if (scriptAt === -1) return false;
  return words.slice(scriptAt + 1).some((word) => word.expands || word.text === READER_SETUP_API_FLAG);
}

function classifySegment(segment, context) {
  const command = segment.command;
  if (migrateVerb(segment) === 'apply') return ask('migrate.mjs apply, which changes Supabase databases', 'migrate.mjs apply');
  if (readerSetupThroughApi(segment)) {
    return ask('reader-setup.mjs through the Management API, which creates or re-grants the reader role on a live database', `reader-setup.mjs ${READER_SETUP_API_FLAG}`);
  }
  if (command === 'railway') return classifyRailway(segment);
  if (command === 'psql' || command === 'pg_dump') return classifyPostgresClient(segment, context);
  if (OTHER_CLIENTS.has(command) || (command === 'cockroach' && positionals(segment.args)[0] === 'sql')) {
    if (localTarget(segment, context)) return null;
    const label = command === 'cockroach' ? 'cockroach sql' : command;
    return ask('database client', label);
  }
  if (command === 'supabase') return classifySupabase(segment);
  if (MIGRATION_TOOLS.has(command)) {
    const verb = MIGRATION_TOOLS.get(command)(positionals(segment.args));
    if (verb === null) return null;
    if (command === 'prisma') {
      const url = segment.env.DATABASE_URL;
      const others = segment.args.map((word) => word.text).filter((text) => text.includes('://'));
      if (url !== undefined && urisAllLoopback([url]) && (others.length === 0 || urisAllLoopback(others))) return null;
    }
    return ask('migration apply verb', `${command} ${verb}`);
  }
  if (command === 'make' || command === 'just' || command === 'task') {
    const target = positionals(segment.args).find((word) => MAKE_TARGET.test(word));
    return target === undefined ? null : ask('make-style target that runs migrations', `${command} ${target}`);
  }
  if (PACKAGE_MANAGERS.has(command)) {
    return classifyPackageScript(segment, context);
  }
  return null;
}

function combine(results) {
  return results.find((result) => result?.decision === 'deny')
    ?? results.find((result) => result?.decision === 'ask')
    ?? null;
}

function credentialWord(texts) {
  const file = texts.find((text) => CREDENTIAL_FILES.has(basename(text)));
  if (file !== undefined) return `the pg credential file ${basename(file)}`;
  const variable = texts.find((text) => CREDENTIAL_VARIABLE.test(text));
  if (variable !== undefined) return `setting ${variable.split('=')[0]}`;
  return null;
}

function walkCommand(text, context, visitor) {
  if (context.depth > MAX_SCRIPT_DEPTH + 8) throw new GateFault('command nested too deeply');
  const ledger = context.ledger ?? new ReadingLedger();
  ledger.examine(context.allWords.length + 1);
  const walkKey = JSON.stringify([
    text, context.addsHiddenArguments === true, context.cwd ?? null, context.depth, [...new Set(context.allWords)].sort(),
  ]);
  if (!ledger.admitWalk(walkKey)) return [];
  const runReadings = new Set();
  const raw = parseCommand(text);
  const ownWords = raw.flatMap((segment) => [
    ...segment.words.map((word) => word.text),
    ...segment.redirects.map((redirect) => redirect.target.text),
  ]);
  const allWords = [...context.allWords, ...ownWords];
  const opening = visitor.open(allWords);
  if (opening.stop !== null) return [opening.stop];
  const visitWords = (segment, words, inner, outer, mover) => {
    ledger.examine(words.length);
    const readingKey = JSON.stringify([
      raw.indexOf(segment), words, inner.addsHiddenArguments === true, inner.cwd ?? null, outer.env, outer.envWords,
    ]);
    if (!ledger.admit(runReadings, readingKey)) return [];
    const stripped = stripWrappers(words, ledger);
    const hidden = inner.addsHiddenArguments === true || stripped.addsHiddenArguments;
    const nested = { ...inner, depth: inner.depth + 1, addsHiddenArguments: hidden };
    if (stripped.shellCommand !== undefined) return walkCommand(stripped.shellCommand, nested, visitor);
    const envWords = [
      ...outer.envWords,
      ...words.slice(0, words.length - stripped.rest.length).map((word) => word.text).filter((word) => ASSIGNMENT.test(word)),
    ];
    const env = { ...outer.env, ...stripped.env };
    const runInner = { ...inner, addsHiddenArguments: hidden || stripped.runsAddHiddenArguments === true };
    const runResults = (stripped.runs ?? []).flatMap((run) => visitWords(segment, run, runInner, { env, envWords }, mover.throughRun));
    const scriptResults = (stripped.scripts ?? []).flatMap((script) => walkCommand(script, nested, visitor));
    const delegated = [...runResults, ...scriptResults];
    if (stripped.rest.length === 0) return delegated;
    const head = commandName(stripped.rest[0].text);
    if (head === 'cd' || head === 'pushd') {
      const target = stripped.rest.slice(1).find((word) => !CD_OPTION.test(word.text));
      mover.moveTo(target === undefined || target.expands || target.text === '-' ? null : resolveFile(target.text, inner));
      return delegated;
    }
    const prepared = {
      ...segment,
      env,
      envWords,
      addsHiddenArguments: hidden,
      command: head,
      args: stripped.rest.slice(1),
    };
    return [...delegated, ...visitor.segment(prepared, inner)];
  };
  let possibleFolders = [context.cwd];
  const results = raw.flatMap((segment) => {
    const visits = possibleFolders.map((cwd) => {
      const moves = folderMoves(cwd);
      const judged = visitWords(segment, segment.words, { ...context, allWords, cwd, ledger }, { env: {}, envWords: [] }, moves.shell);
      return { judged, folders: moves.folders() };
    });
    possibleFolders = [...new Set(visits.flatMap((visit) => visit.folders))];
    return visits.flatMap((visit) => visit.judged);
  });
  return [...opening.extra, ...results];
}

function folderMoves(from) {
  let shellFolder = from;
  let runFolders = [];
  const throughRun = Object.freeze({
    moveTo: (folder) => { runFolders = [...runFolders, folder]; },
    get throughRun() { return throughRun; },
  });
  const shell = Object.freeze({
    moveTo: (folder) => { shellFolder = folder; },
    throughRun,
  });
  return Object.freeze({ shell, folders: () => [shellFolder, ...runFolders] });
}

const JUDGE_VISITOR = Object.freeze({
  open(allWords) {
    const credential = credentialWord(allWords);
    if (credential !== null) return { stop: credentialDeny(credential), extra: [] };
    const psqlrc = allWords.find((text) => /^PSQLRC=/.test(text) || basename(text).startsWith('.psqlrc'));
    const startupAsk = psqlrc === undefined ? null : ask('psql start-up file that runs unseen SQL', psqlrc.split('=')[0]);
    return { stop: null, extra: [startupAsk] };
  },
  segment: (segment, context) => [classifySegment(segment, context)],
});

function classifyCommand(text, context) {
  return combine(walkCommand(text, context, JUDGE_VISITOR));
}

function mcpParts(toolName) {
  const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (!match) throw new GateFault('MCP tool name has no server and tool part');
  const [, server, tool] = match;
  return { server, tool, lower: tool.toLowerCase(), railway: server.toLowerCase().includes('railway') };
}

function isSqlTool(parts) {
  return !parts.railway && (SQL_TOOL.test(parts.tool) || parts.lower === 'apply_migration');
}

function hasSupabaseCreateInput(input) {
  return typeof input.confirm_cost_id === 'string' || SUPABASE_PROJECT_REF.test(String(input.project_id ?? ''));
}

function classifyMcp(toolName, input) {
  const parts = mcpParts(toolName);
  const { tool, lower } = parts;
  if (parts.railway) {
    if (RAILWAY_MCP_CREDENTIAL.has(lower)) return credentialDeny(`the Railway tool ${tool}, which returns credentials,`);
    if (RAILWAY_MCP_READ.has(lower)) return null;
    return ask('Railway MCP tool outside the read list', toolName);
  }
  if (isSqlTool(parts)) return ask('SQL tool', toolName);
  if (parts.server.toLowerCase().includes('supabase')) {
    if (SUPABASE_MCP_READ.has(lower)) return null;
    return ask('Supabase MCP tool outside the read list', toolName);
  }
  if (SUPABASE_MCP_CHANGE.has(lower)) return ask('database project, branch or deploy tool', toolName);
  if (SUPABASE_MCP_CREATE.has(lower) && hasSupabaseCreateInput(input)) return ask('Supabase project or branch creation', toolName);
  return null;
}

function defaultIo() {
  return { readFile: (absolutePath) => readFileSync(absolutePath, 'utf8'), home: os.homedir() };
}

export function judge(payload, io = defaultIo()) {
  try {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return fault('the hook payload is not an object');
    }
    const toolName = payload.tool_name;
    if (typeof toolName !== 'string' || toolName === '') return fault('the hook payload has no tool_name');
    if (toolName === 'Bash') {
      const input = payload.tool_input;
      const command = input !== null && typeof input === 'object' ? input.command : undefined;
      if (typeof command !== 'string') return fault('the Bash command is not a string');
      return classifyCommand(command, { io, cwd: payload.cwd, depth: 0, allWords: [] });
    }
    if (toolName.startsWith('mcp__')) {
      const input = payload.tool_input;
      return classifyMcp(toolName, input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {});
    }
    return null;
  } catch (error) {
    return faultFrom(error);
  }
}

function faultFrom(error) {
  const message = String(error && error.message ? error.message : error).split('\n')[0].slice(0, 120);
  return fault(error instanceof GateFault ? message : `internal error: ${message}`);
}

function parserMissing() {
  return new GateFault(`the SQL parser could not load; run ${DEPS_COMMAND} in the dotfiles checkout to install it`);
}

function importDatabaseModule(name) {
  return import(new URL(`../lib/database/${name}`, import.meta.url).href);
}

async function loadDatabaseModule(io, name) {
  if (!DATABASE_MODULES.has(name)) throw new GateFault('an unknown database module was requested');
  const load = typeof io.loadDatabaseModule === 'function' ? io.loadDatabaseModule : importDatabaseModule;
  try {
    return await load(name);
  } catch {
    throw parserMissing();
  }
}

async function withParser(work) {
  try {
    return await work();
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ERR_MODULE_NOT_FOUND') throw parserMissing();
    throw error;
  }
}

function isBlocking(statement) {
  switch (statement.class) {
    case 'refused':
    case 'destructive':
      return true;
    case 'transaction-control':
    case 'opaque':
    case 'non-transactional':
    case 'plain':
      return false;
    default:
      throw new GateFault(`the SQL classifier returned an unknown statement class ${String(statement.class).slice(0, 40)}`);
  }
}

async function blockingStatements(sql, io) {
  const { classifyStatements } = await loadDatabaseModule(io, 'sql-statements.mjs');
  const parsed = await withParser(() => classifyStatements(sql));
  if (parsed.error) return [];
  return parsed.statements.filter(isBlocking);
}

function sqlDeny(statements, where) {
  const named = [...new Set(statements.map((statement) => {
    const described = [statement.kind, statement.objects.join(', ')].filter((part) => part !== '').join(' ');
    return statement.class === 'refused' ? `${described} (refused outright, never Claude's)` : described;
  }))];
  return {
    decision: 'deny',
    reason: `destructive SQL refused in ${where}: ${named.join('; ')}. A destructive statement reaches a Supabase project only through node ${INSTALLED_MIGRATE_SPELLED} plan and its one approved apply, and any other database only through the hand-over procedure. Rule: ${RULE}`,
  };
}

function outright(what) {
  return {
    decision: 'deny',
    reason: `${what} is refused outright: resetting a remote database or a Supabase branch and deleting or pausing a project are never Claude's, whatever approval exists; the owner does it by hand. Rule: ${RULE}`,
  };
}

function remotePushDeny(label) {
  return {
    decision: 'deny',
    reason: `${label} against a remote project is refused: a migration reaches a Supabase project only through node ${INSTALLED_MIGRATE_SPELLED} plan and its one approved apply. Rule: ${RULE}`,
  };
}

function tokenDeny(what) {
  return {
    decision: 'deny',
    reason: `the Supabase management token stays out of the transcript: ${what} would print, export or store the ${MANAGEMENT_TOKEN_SERVICE} item or an item it does not name, so it is refused; the owner stores the token in their own terminal. Rule: ${RULE}`,
  };
}

function applyNotAlone() {
  return {
    decision: 'deny',
    reason: `migrate.mjs apply refused: the apply must run as the whole command with nothing before it or beside it, by node, on the installed path, spelled node ${INSTALLED_MIGRATE_SPELLED} apply --plan <absolute plan file> --sha256 <digest> or with the home folder written out, with no assignment, export, node option, wrapper or other command, and with no NODE_OPTIONS in the gate's environment; another copy, which a worktree lets anyone edit, the script run directly and any other runner are never approved. Rule: ${RULE}`,
  };
}

function planDeny(defect) {
  return {
    decision: 'deny',
    reason: `migrate.mjs apply refused: ${defect}. Run migrate.mjs plan again and apply the command it prints. Rule: ${RULE}`,
  };
}

function homeOf(io) {
  if (typeof io.home !== 'string' || !path.isAbsolute(io.home)) throw new GateFault('the gate has no absolute home folder');
  return io.home;
}

function isInstalledMigrate(word, io) {
  if (word === undefined || word.expands) return false;
  if (word.text === INSTALLED_MIGRATE_SPELLED) return !word.quoted;
  return word.text === path.join(homeOf(io), INSTALLED_MIGRATE);
}

function installedApply(text, io) {
  const { segments, nested } = lex(text);
  if (segments.length !== 1 || nested.length > 0) return null;
  const [segment] = segments;
  if (segment.pipedIn || segment.redirects.length > 0 || segment.heredocs.length > 0) return null;
  if (![7, 9].includes(segment.words.length) || segment.words.some((word) => word.expands)) return null;
  const [runner, script, verb, planFlag, planWord, digestFlag, digestWord, profileFlag, profileWord] = segment.words;
  if (runner.text !== 'node' || !isInstalledMigrate(script, io)) return null;
  if (verb.text !== 'apply' || planFlag.text !== '--plan' || digestFlag.text !== '--sha256') return null;
  if (!path.isAbsolute(planWord.text) || !PLAN_DIGEST.test(digestWord.text)) return null;
  if (profileFlag !== undefined && (profileFlag.text !== '--profile' || !TOKEN_PROFILE.test(profileWord.text))) return null;
  return { planPath: planWord.text, digest: digestWord.text, profile: profileWord?.text ?? null };
}

function readPlanText(planPath, io) {
  try {
    const text = io.readFile(planPath);
    if (typeof text !== 'string') throw new GateFault('the plan file did not read as text');
    return { text };
  } catch (error) {
    if (error instanceof GateFault) throw error;
    const code = error !== null && typeof error === 'object' ? error.code : undefined;
    return { defect: code === 'ENOENT' ? `the plan file ${planPath} is missing` : `the plan file ${planPath} cannot be read (${code ?? 'unknown error'})` };
  }
}

async function reviewApply(command, io) {
  const env = io.env ?? process.env;
  const shape = installedApply(command, io);
  if (shape === null || env.NODE_OPTIONS !== undefined) return applyNotAlone();
  const read = readPlanText(shape.planPath, io);
  if (read.defect !== undefined) return planDeny(read.defect);
  const rules = await loadDatabaseModule(io, 'migration-plan.mjs');
  const digest = rules.planSha256(read.text);
  if (digest !== shape.digest) {
    return planDeny(`the plan file ${shape.planPath} has sha256 ${digest}, not the ${shape.digest} the command names, so it changed after it was written`);
  }
  let plan;
  try {
    plan = JSON.parse(read.text);
  } catch {
    return planDeny(`the plan file ${shape.planPath} is not valid JSON`);
  }
  const planIo = { readFile: (file) => io.readFile(file), now: typeof io.now === 'function' ? io.now : () => new Date() };
  const errors = await withParser(() => rules.validatePlan(plan, planIo));
  if (errors.length > 0) return planDeny(`the plan is not valid: ${errors.join('; ')}`);
  const profile = shape.profile === null ? '' : `\n\nManagement API token profile: ${shape.profile}`;
  return { decision: 'ask', reason: `${rules.summarizePlan(plan)}${profile}\n\nRule: ${RULE}` };
}

function planCopyDecision(segment, io) {
  const [runner, script] = segment.words;
  if (runner?.text === 'node' && isInstalledMigrate(script, io)) return null;
  return ask('migrate.mjs plan from a copy other than the installed one', 'migrate.mjs plan');
}

async function reviewPsql(visits, io) {
  const decisions = [];
  for (const { segment, context } of visits) {
    if (segment.command !== 'psql' || onlyAsksForClientInfo(segment) || localTarget(segment, context)) continue;
    const parsed = parseClientOptions(segment.args, PSQL_VALUE_OPTIONS, PSQL_LONG_VALUE_OPTIONS, PSQL_LONG_OPTIONS);
    for (const sql of psqlSqlTexts(segment, parsed, context) ?? []) {
      const blocking = await blockingStatements(sql, io);
      if (blocking.length > 0) decisions.push(sqlDeny(blocking, 'psql'));
    }
  }
  return combine(decisions);
}

function subcommandPairs(words) {
  return words.flatMap((word, index) => {
    const reach = words.slice(index + 1);
    const lastPartner = reach.findIndex((partner) => !partner.mayBeFlagValue);
    const partners = lastPartner === -1 ? reach : reach.slice(0, lastPartner + 1);
    return partners.map((partner) => `${word.text} ${partner.text}`);
  });
}

function supabaseCall(segment) {
  const texts = segment.args.map((word) => word.text);
  const valueAt = new Set(texts.flatMap((text, index) => (SUPABASE_VALUE_OPTIONS.has(text) ? [index + 1] : [])));
  const dbUrls = texts.flatMap((text, index) => {
    if (text === '--db-url') return [texts[index + 1] ?? ''];
    return text.startsWith('--db-url=') ? [text.slice('--db-url='.length)] : [];
  });
  const remoteValues = texts.filter((text) => text.startsWith('--remote=')).map((text) => text.slice('--remote='.length));
  const has = (flag) => texts.some((text) => text === flag || text.startsWith(`${flag}=`));
  const takesValue = (text) => text.startsWith('-') && !text.includes('=');
  const words = texts.flatMap((text, index) => (text.startsWith('-') ? [] : [{
    text,
    mayBeFlagValue: valueAt.has(index) || (index > 0 && takesValue(texts[index - 1])),
  }]));
  return {
    pairs: new Set(subcommandPairs(words)),
    linked: has('--linked') || has('--project-ref') || texts.includes('--remote')
      || remoteValues.some((value) => !urisAllLoopback([value])),
    local: has('--local'),
    remoteDbUrl: dbUrls.some((url) => !urisAllLoopback([url])),
    loopbackDbUrl: [...dbUrls, ...remoteValues].length > 0
      && [...dbUrls, ...remoteValues].every((url) => urisAllLoopback([url])),
  };
}

function supabaseRefusal(segment) {
  if (segment.command !== 'supabase') return null;
  if (segment.addsHiddenArguments) return outright('supabase run by a command that adds arguments the gate cannot see,');
  const call = supabaseCall(segment);
  const has = (pair) => call.pairs.has(pair);
  const remote = call.linked || call.remoteDbUrl;
  if (has('projects delete')) return outright('supabase projects delete');
  if (has('db reset') && remote) return outright('supabase db reset on a remote database');
  if (has('db push') && (remote || !(call.local || call.loopbackDbUrl))) return remotePushDeny('supabase db push');
  if (has('migration up') && remote) return remotePushDeny('supabase migration up');
  return null;
}

function namesManagementService(value) {
  return value === null || value.expands || value.text === MANAGEMENT_TOKEN_SERVICE;
}

function keychainServices(args, valueOptions) {
  const parsed = parseClientOptions(args, valueOptions, new Set());
  const hidden = parsed.positionals.some((word) => word.expands);
  return {
    prints: hidden || parsed.options.some((option) => option.key === 'w' || option.key === 'g'),
    services: [...parsed.options.filter((option) => option.key === 's').map((option) => option.value), ...(hidden ? [null] : [])],
  };
}

function keychainGlobalOptions(args) {
  let index = 0;
  const options = [];
  while (index < args.length && args[index].text.startsWith('-') && args[index].text !== '-') {
    if (args[index].text === '--') return { options, rest: args.slice(index + 1) };
    options.push(args[index]);
    index += KEYCHAIN_GLOBAL_VALUE_OPTIONS.has(args[index].text) ? 2 : 1;
  }
  return { options, rest: args.slice(index) };
}

function readsCommandsFromInput(options) {
  return options.some((option) => option.expands || (/^-[A-Za-z]+/.test(option.text) && /[ip]/.test(option.text.slice(1))));
}

function keychainRefusal(segment) {
  if (segment.command !== 'security') return null;
  if (segment.addsHiddenArguments) return tokenDeny('security run by a command that adds arguments the gate cannot see,');
  const { options, rest } = keychainGlobalOptions(segment.args);
  if (readsCommandsFromInput(options)) {
    return tokenDeny('security in interactive mode, which reads keychain commands from input the gate cannot see,');
  }
  if (rest[0]?.expands) return tokenDeny('security with a subcommand the gate cannot read');
  const subcommand = rest[0]?.text;
  const label = `security ${subcommand}`;
  if (subcommand === 'dump-keychain') return tokenDeny(label);
  if (KEYCHAIN_FIND.has(subcommand)) {
    const { prints, services } = keychainServices(rest.slice(1), KEYCHAIN_FIND_VALUE_OPTIONS);
    if (prints && (services.length === 0 || services.some(namesManagementService))) return tokenDeny(label);
    return null;
  }
  if (subcommand === 'add-generic-password') {
    const { services } = keychainServices(rest.slice(1), KEYCHAIN_ADD_VALUE_OPTIONS);
    return services.some(namesManagementService) ? tokenDeny(label) : null;
  }
  return null;
}

function fallbackSegment(segment, words) {
  return { ...segment, words, command: commandName(words[0].text), args: words.slice(1) };
}

function reviewVisits(segment, context) {
  const own = [{ segment, context }];
  if (!PACKAGE_MANAGERS.has(segment.command)) return own;
  const expansion = packageScriptExpansion(segment, context);
  if (expansion === null) return own;
  const fallback = expansion.fallback.length === 0 ? [] : reviewVisits(fallbackSegment(segment, expansion.fallback), context);
  const scripts = expansion.bodies.flatMap((body) => walkCommand(body, expansion.inner, REVIEW_VISITOR));
  return [...own, ...fallback, ...scripts];
}

const REVIEW_VISITOR = Object.freeze({
  open: () => ({ stop: null, extra: [] }),
  segment: reviewVisits,
});

async function reviewBash(payload, judged, io) {
  const input = payload.tool_input;
  const command = input !== null && typeof input === 'object' ? input.command : undefined;
  if (typeof command !== 'string') return judged;
  const visits = walkCommand(command, { io, cwd: payload.cwd, depth: 0, allWords: [] }, REVIEW_VISITOR);
  const verbs = visits.map(({ segment }) => migrateVerb(segment));
  const applies = verbs.includes('apply');
  const planPath = applies
    ? await reviewApply(command, io)
    : combine(visits.filter((visit, index) => verbs[index] === 'plan').map(({ segment }) => planCopyDecision(segment, io)));
  const sql = await reviewPsql(visits, io);
  const refusals = combine(visits.map(({ segment }) => supabaseRefusal(segment)));
  const token = combine(visits.map(({ segment }) => keychainRefusal(segment)));
  return combine([applies ? planPath : judged, applies ? null : planPath, sql, refusals, token]);
}

function sqlTexts(input) {
  if (input === null || typeof input !== 'object') return [];
  return SQL_FIELDS.flatMap((name) => [input[name]].flat()).filter((value) => typeof value === 'string');
}

async function reviewMcp(toolName, input, judged, io) {
  const parts = mcpParts(toolName);
  if (REFUSED_MCP_TOOLS.has(parts.lower)) return combine([judged, outright(`the MCP tool ${toolName}`)]);
  if (!isSqlTool(parts)) return judged;
  const blocking = [];
  for (const sql of sqlTexts(input)) blocking.push(...(await blockingStatements(sql, io)));
  return combine([judged, blocking.length > 0 ? sqlDeny(blocking, toolName) : null]);
}

export async function review(payload, io = defaultIo()) {
  const judged = judge(payload, io);
  try {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return judged;
    const toolName = payload.tool_name;
    if (typeof toolName !== 'string' || toolName === '') return judged;
    if (toolName === 'Bash') return await reviewBash(payload, judged, io);
    if (toolName.startsWith('mcp__')) return await reviewMcp(toolName, payload.tool_input, judged, io);
    return judged;
  } catch (error) {
    return faultFrom(error);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  if (import.meta.url === pathToFileURL(process.argv[1]).href) return true;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return basename(fileURLToPath(import.meta.url)) === basename(process.argv[1]);
  }
}

async function decide(text) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return fault('stdin is not valid JSON');
  }
  return review(payload);
}

if (isMainModule()) {
  let result;
  try {
    result = await decide(readFileSync(0, 'utf8'));
  } catch {
    result = fault('stdin could not be read');
  }
  if (result !== null) {
    const output = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: result.decision,
        permissionDecisionReason: result.reason,
      },
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
  }
  process.exitCode = 0;
}
