export const STATEMENT_CLASSES = Object.freeze([
  'refused',
  'transaction-control',
  'destructive',
  'opaque',
  'non-transactional',
  'plain',
]);

const PROTECTED_SCHEMAS = new Set([
  'public',
  'auth',
  'storage',
  'realtime',
  'extensions',
  'graphql',
  'graphql_public',
  'pgsodium',
  'pgsodium_masks',
  'vault',
  'net',
  'cron',
  'pgbouncer',
  'supabase_functions',
  'supabase_migrations',
  '_realtime',
  '_analytics',
]);

const PURE_FUNCTIONS = new Set([
  'count',
  'sum',
  'min',
  'max',
  'avg',
  'now',
  'coalesce',
  'nullif',
  'lower',
  'upper',
  'length',
  'greatest',
  'least',
  'gen_random_uuid',
]);

const TRANSACTION_KINDS = {
  TRANS_STMT_BEGIN: 'begin',
  TRANS_STMT_START: 'start-transaction',
  TRANS_STMT_COMMIT: 'commit',
  TRANS_STMT_ROLLBACK: 'rollback',
  TRANS_STMT_SAVEPOINT: 'savepoint',
  TRANS_STMT_RELEASE: 'release',
  TRANS_STMT_ROLLBACK_TO: 'rollback-to-savepoint',
  TRANS_STMT_PREPARE: 'prepare-transaction',
  TRANS_STMT_COMMIT_PREPARED: 'commit-prepared',
  TRANS_STMT_ROLLBACK_PREPARED: 'rollback-prepared',
};

const TABLE_SCOPED_DROPS = new Set(['OBJECT_TRIGGER', 'OBJECT_RULE', 'OBJECT_POLICY']);

const DATA_MODIFYING_NODES = new Set(['InsertStmt', 'UpdateStmt', 'DeleteStmt', 'MergeStmt']);

const BODY_FIELDS_NOT_RUN = new Map([['CreateFunctionStmt', new Set(['sql_body'])]]);

const PLAIN_IDENTIFIER = /^[a-z_][a-z0-9_$]*$/;

function quoteIdentifier(name) {
  if (PLAIN_IDENTIFIER.test(name)) return name;
  return `"${name.replaceAll('"', '""')}"`;
}

function qualified(parts) {
  const names = parts.length === 1 ? ['public', ...parts] : parts;
  return names.map(quoteIdentifier).join('.');
}

function nodeType(node) {
  const keys = Object.keys(node);
  if (keys.length !== 1) throw new Error(`unexpected parse node with keys ${keys.sort().join(',')}`);
  return keys[0];
}

function kebab(text) {
  return text.toLowerCase().replaceAll('_', '-');
}

function rangeVarName(rangeVar) {
  const relation = rangeVar.RangeVar ?? rangeVar;
  const parts = [relation.catalogname, relation.schemaname, relation.relname].filter(Boolean);
  return qualified(parts);
}

function stringValues(node) {
  if (Array.isArray(node)) return node.flatMap(stringValues);
  if (node === null || typeof node !== 'object') return [];
  if (typeof node.sval === 'string') return [node.sval];
  if (node.String) return [node.String.sval];
  if (node.TypeName) return stringValues(node.TypeName.names ?? []);
  if (node.ObjectWithArgs) return stringValues(node.ObjectWithArgs.objname ?? []);
  if (node.List) return stringValues(node.List.items ?? []);
  return Object.keys(node).sort().flatMap((key) => (key === 'location' ? [] : stringValues(node[key])));
}

function dropObjectName(removeType, object) {
  if (object.String) return quoteIdentifier(object.String.sval);
  const parts = stringValues(object);
  if (TABLE_SCOPED_DROPS.has(removeType) && parts.length === 2) return qualified(['public', ...parts]);
  return qualified(parts);
}

function roleName(role) {
  const spec = role.RoleSpec ?? role;
  if (spec.rolename) return quoteIdentifier(spec.rolename);
  return kebab((spec.roletype ?? 'ROLESPEC_UNKNOWN').replace(/^ROLESPEC_/, ''));
}

function isCascade(node) {
  return node.behavior === 'DROP_CASCADE';
}

function verdict(statementClass, kind, objects, intrinsicNonTransactional = false) {
  return { class: statementClass, kind, objects, intrinsicNonTransactional };
}

function classifyDrop(drop) {
  const kind = `drop-${kebab(drop.removeType.replace(/^OBJECT_/, ''))}`;
  const objects = (drop.objects ?? []).map((object) => dropObjectName(drop.removeType, object));
  const protectedSchema =
    drop.removeType === 'OBJECT_SCHEMA' &&
    (drop.objects ?? []).some((object) => PROTECTED_SCHEMAS.has(stringValues(object)[0]));
  if (protectedSchema || isCascade(drop)) return verdict('refused', kind, objects);
  return verdict('destructive', kind, objects, drop.concurrent === true);
}

const ALTER_TABLE_DESTRUCTIVE = {
  AT_DropColumn: 'drop-column',
  AT_AlterColumnType: 'alter-column-type',
  AT_DropConstraint: 'drop-constraint',
};

function classifyAlterTable(alter) {
  const table = rangeVarName(alter.relation);
  const commands = (alter.cmds ?? []).map((command) => command.AlterTableCmd ?? {});
  const destructive = commands.filter((command) => Object.hasOwn(ALTER_TABLE_DESTRUCTIVE, command.subtype));
  if (destructive.length === 0) return verdict('plain', 'alter-table', [table]);
  const objects = destructive.map((command) => `${table}.${quoteIdentifier(command.name)}`);
  const kinds = [...new Set(destructive.map((command) => ALTER_TABLE_DESTRUCTIVE[command.subtype]))];
  const kind = kinds.length === 1 ? kinds[0] : 'alter-table';
  if (destructive.some(isCascade)) return verdict('refused', kind, objects);
  return verdict('destructive', kind, objects);
}

function classifyAlterDomain(alter) {
  const domain = qualified(stringValues(alter.typeName ?? []));
  if (alter.subtype !== 'X') return verdict('plain', 'alter-domain', [domain]);
  const objects = [`${domain}.${quoteIdentifier(alter.name ?? '')}`];
  if (isCascade(alter)) return verdict('refused', 'drop-constraint', objects);
  return verdict('destructive', 'drop-constraint', objects);
}

function hasConcurrentlyOption(params) {
  return (params ?? []).some((param) => param.DefElem?.defname === 'concurrently');
}

function reindexObjects(reindex) {
  if (reindex.relation) return [rangeVarName(reindex.relation)];
  if (reindex.name) return [quoteIdentifier(reindex.name)];
  return [];
}

function classifyTopLevel(type, node) {
  switch (type) {
    case 'DropdbStmt':
      return verdict('refused', 'drop-database', [quoteIdentifier(node.dbname)]);
    case 'DropOwnedStmt':
      return verdict('refused', 'drop-owned', (node.roles ?? []).map(roleName));
    case 'DropRoleStmt':
      return verdict('refused', 'drop-role', (node.roles ?? []).map(roleName));
    case 'DropStmt':
      return classifyDrop(node);
    case 'DropTableSpaceStmt':
      return verdict('destructive', 'drop-tablespace', [quoteIdentifier(node.tablespacename)], true);
    case 'DropSubscriptionStmt':
      return verdict(isCascade(node) ? 'refused' : 'destructive', 'drop-subscription', [quoteIdentifier(node.subname)]);
    case 'DropUserMappingStmt':
      return verdict('destructive', 'drop-user-mapping', [quoteIdentifier(node.servername ?? '')]);
    case 'TruncateStmt': {
      const objects = (node.relations ?? []).map(rangeVarName);
      return verdict(isCascade(node) ? 'refused' : 'destructive', 'truncate', objects);
    }
    case 'AlterTableStmt':
      return classifyAlterTable(node);
    case 'AlterDomainStmt':
      return classifyAlterDomain(node);
    case 'DeleteStmt':
      return verdict('destructive', 'delete', [rangeVarName(node.relation)]);
    case 'UpdateStmt':
      return verdict('destructive', 'update', [rangeVarName(node.relation)]);
    case 'MergeStmt':
      return verdict('destructive', 'merge', [rangeVarName(node.relation)]);
    case 'InsertStmt':
      if (node.onConflictClause?.action === 'ONCONFLICT_UPDATE') {
        return verdict('destructive', 'upsert', [rangeVarName(node.relation)]);
      }
      return verdict('plain', 'insert', [rangeVarName(node.relation)]);
    case 'DoStmt':
      return verdict('opaque', 'do', []);
    case 'CallStmt':
      return verdict('opaque', 'call', [qualified(stringValues(node.funccall?.funcname ?? []))]);
    case 'TransactionStmt':
      return verdict('transaction-control', TRANSACTION_KINDS[node.kind] ?? 'transaction', []);
    case 'IndexStmt':
      if (node.concurrent === true) {
        return verdict('non-transactional', 'create-index-concurrently', [rangeVarName(node.relation)], true);
      }
      return verdict('plain', 'create-index', [rangeVarName(node.relation)]);
    case 'ReindexStmt':
      if (hasConcurrentlyOption(node.params)) {
        return verdict('non-transactional', 'reindex-concurrently', reindexObjects(node), true);
      }
      return verdict('plain', 'reindex', reindexObjects(node));
    case 'VacuumStmt': {
      const objects = (node.rels ?? []).map((rel) => rangeVarName(rel.VacuumRelation.relation));
      if (node.is_vacuumcmd === true) return verdict('non-transactional', 'vacuum', objects, true);
      return verdict('plain', 'analyze', objects);
    }
    case 'CreatedbStmt':
      return verdict('non-transactional', 'create-database', [quoteIdentifier(node.dbname)], true);
    case 'AlterSystemStmt':
      return verdict('non-transactional', 'alter-system', [node.setstmt?.name ?? ''].filter(Boolean), true);
    case 'CreateStmt':
      return verdict('plain', 'create-table', [rangeVarName(node.relation)]);
    case 'CreateFunctionStmt':
      return verdict('plain', node.is_procedure ? 'create-procedure' : 'create-function', [
        qualified(stringValues(node.funcname ?? [])),
      ]);
    case 'SelectStmt':
      return verdict('plain', 'select', []);
    default:
      return verdict('plain', kebab(type.replace(/Stmt$/, '').replace(/([a-z])([A-Z])/g, '$1_$2')), []);
  }
}

function* nestedNodes(value, skipFields = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) yield* nestedNodes(item);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const key of Object.keys(value).sort()) {
    if (skipFields.has(key)) continue;
    const child = value[key];
    if (/^[A-Z]/.test(key) && child !== null && typeof child === 'object' && !Array.isArray(child)) {
      yield { type: key, node: child };
      yield* nestedNodes(child, BODY_FIELDS_NOT_RUN.get(key));
    } else {
      yield* nestedNodes(child);
    }
  }
}

function functionNameAllowed(parts) {
  if (parts.length === 1) return PURE_FUNCTIONS.has(parts[0]);
  return parts.length === 2 && parts[0] === 'pg_catalog' && PURE_FUNCTIONS.has(parts[1]);
}

function inspectBody(type, node) {
  const modified = [];
  const called = [];
  for (const nested of nestedNodes(node, BODY_FIELDS_NOT_RUN.get(type))) {
    if (DATA_MODIFYING_NODES.has(nested.type)) modified.push(rangeVarName(nested.node.relation));
    if (nested.type === 'FuncCall') {
      const parts = stringValues(nested.node.funcname ?? []);
      if (!functionNameAllowed(parts)) called.push(qualified(parts));
    }
  }
  return { modified, called };
}

function unique(values) {
  return [...new Set(values)];
}

function classifyStatementNode(statement) {
  const type = nodeType(statement);
  const node = statement[type];
  const top = classifyTopLevel(type, node);
  const { modified, called } = inspectBody(type, node);
  const outcome = (() => {
    if (top.class === 'refused' || top.class === 'transaction-control' || top.class === 'destructive') return top;
    if (modified.length > 0) return { ...top, class: 'destructive', objects: unique([...top.objects, ...modified]) };
    if (top.class === 'opaque') return top;
    if (called.length > 0) return { ...top, class: 'opaque', objects: unique([...top.objects, ...called]) };
    return top;
  })();
  const nonTransactional =
    outcome.intrinsicNonTransactional && outcome.class !== 'refused' && outcome.class !== 'transaction-control';
  return { class: outcome.class, kind: outcome.kind, objects: outcome.objects, nonTransactional };
}

function characterOffset(bytes, byteOffset) {
  return bytes.subarray(0, byteOffset).toString('utf8').length;
}

function statementSpan(bytes, raw) {
  const startByte = raw.stmt_location ?? 0;
  const endByte = raw.stmt_len ? startByte + raw.stmt_len : bytes.length;
  const start = characterOffset(bytes, startByte);
  return { start, length: characterOffset(bytes, endByte) - start };
}

function parseFailure(error, bytes) {
  const details = error.sqlDetails ?? {};
  const message = details.message ?? error.message;
  const cursor = details.cursorPosition;
  if (Number.isInteger(cursor) && cursor >= 0 && cursor <= bytes.length) {
    return { error: { message, position: characterOffset(bytes, cursor) } };
  }
  return { error: { message } };
}

function isParserRejection(error) {
  return error !== null && typeof error === 'object' && (error.name === 'SqlError' || 'sqlDetails' in error);
}

export async function classifyStatements(sql) {
  if (typeof sql !== 'string') throw new TypeError('classifyStatements needs the SQL as a string');
  if (sql.trim() === '') return { statements: [] };
  const { parse } = await import('libpg-query');
  const bytes = Buffer.from(sql, 'utf8');
  let tree;
  try {
    tree = await parse(sql);
  } catch (error) {
    if (isParserRejection(error)) return parseFailure(error, bytes);
    throw error;
  }
  const statements = (tree.stmts ?? []).map((raw) => ({
    ...classifyStatementNode(raw.stmt),
    ...statementSpan(bytes, raw),
  }));
  return { statements };
}
