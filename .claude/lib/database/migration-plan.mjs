import crypto from 'node:crypto';
import path from 'node:path';

export const PLAN_FORMAT = 'migration-plan/1';

const ENVIRONMENTS = new Set(['development', 'staging', 'production']);
const MINIMUM_REASON_WORDS = 20;
const BACKUP_FRESHNESS_MS = 24 * 60 * 60 * 1000;
const RUNS_ALONE_KINDS = new Set(['call', 'do']);
const READER_SERVICE = /^[A-Za-z0-9_.-]+-reader$/;
const READ_ONLY_CLASSES = new Set(['plain', 'opaque']);
const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

export function planSha256(bytes) {
  if (typeof bytes !== 'string' && !(bytes instanceof Uint8Array)) {
    throw new TypeError('planSha256 needs the plan file bytes');
  }
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function statementLabel(file, index) {
  return `${file} statement ${index}`;
}

function describeStatement(statement) {
  return [statement.kind, ...asList(statement.objects)].join(' ');
}

function splitIdentifierPath(objectName) {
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

function namedPhrase(objectName) {
  const parts = splitIdentifierPath(objectName);
  return (parts.length === 1 ? parts : parts.slice(1)).join('.');
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function namesAsWholeWord(reason, phrase) {
  return new RegExp(`(?<![\\w$])${escapeRegExp(phrase)}(?![\\w$])`, 'i').test(reason);
}

function wordCount(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function sameStatement(recorded, parsed) {
  return (
    recorded?.class === parsed.class &&
    recorded?.kind === parsed.kind &&
    recorded?.nonTransactional === parsed.nonTransactional &&
    JSON.stringify(asList(recorded?.objects)) === JSON.stringify(parsed.objects)
  );
}

function evidenceFor(entries, file, index) {
  return asList(entries).find((entry) => entry?.file === file && entry?.statement === index);
}

async function readBytes(io, file) {
  try {
    return { bytes: await io.readFile(file) };
  } catch (error) {
    return { failure: error.code === 'ENOENT' ? 'is missing' : `cannot be read (${error.code ?? 'unknown error'})` };
  }
}

function targetErrors(targets) {
  if (targets.length === 0) return ['the plan has no targets'];
  const errors = [];
  const seen = new Set();
  let otherSeen = null;
  for (const target of targets) {
    const ref = target?.ref;
    if (!nonEmptyText(ref)) {
      errors.push('a target has no project ref');
      continue;
    }
    if (seen.has(ref)) errors.push(`target ${ref} is listed twice`);
    seen.add(ref);
    if (typeof target.readerService !== 'string' || !READER_SERVICE.test(target.readerService)) {
      errors.push(`target ${ref} has no reader service ending in -reader and holding only letters, digits, dots, hyphens and underscores`);
    }
    if (!ENVIRONMENTS.has(target.environment)) {
      errors.push(`target ${ref} has environment ${JSON.stringify(target.environment)}, not development, staging or production`);
    } else if (target.environment === 'development' && otherSeen) {
      errors.push(`development target ${ref} comes after ${otherSeen.environment} target ${otherSeen.ref}`);
    } else if (target.environment !== 'development' && !otherSeen) {
      otherSeen = target;
    }
  }
  return errors;
}

function pendingErrors(targets, files) {
  const listed = new Set(files.map((file) => file?.path));
  const pending = new Set();
  const errors = [];
  for (const target of targets) {
    for (const file of asList(target?.pending)) {
      pending.add(file);
      if (!listed.has(file)) errors.push(`target ${target.ref} has pending file ${file} that the plan does not list`);
    }
  }
  for (const file of files) {
    if (!pending.has(file?.path)) errors.push(`file ${file?.path} is pending on no target`);
  }
  return errors;
}

async function fileErrors(file, io, classifyStatements) {
  if (!nonEmptyText(file?.path) || !path.isAbsolute(file.path)) {
    return { errors: [`file ${JSON.stringify(file?.path)} is not an absolute path`], statements: [] };
  }
  const read = await readBytes(io, file.path);
  if (read.failure) return { errors: [`file ${file.path} ${read.failure}`], statements: [] };
  if (planSha256(read.bytes) !== file.sha256) {
    return { errors: [`file ${file.path} changed since its sha256 was recorded`], statements: [] };
  }
  const parsed = await classifyStatements(Buffer.from(read.bytes).toString('utf8'));
  if (parsed.error) {
    const where = Number.isInteger(parsed.error.position) ? ` at position ${parsed.error.position}` : '';
    return {
      errors: [`file ${file.path} cannot be parsed${where}: ${parsed.error.message}; it cannot go through a plan`],
      statements: [],
    };
  }
  const statements = parsed.statements;
  const errors = [];
  const recorded = asList(file.statements);
  if (recorded.length !== statements.length) {
    errors.push(`file ${file.path} records ${recorded.length} statements but holds ${statements.length}`);
  }
  statements.forEach((statement, index) => {
    const label = statementLabel(file.path, index);
    if (index < recorded.length && !sameStatement(recorded[index], statement)) {
      errors.push(`${label} is recorded as ${describeStatement(recorded[index] ?? {})} but parses as ${describeStatement(statement)}`);
    }
    if (statement.class === 'refused') {
      errors.push(`${label} (${describeStatement(statement)}) is refused and cannot go through a plan`);
    }
    if (statement.class === 'transaction-control') {
      errors.push(`${label} (${describeStatement(statement)}) is transaction control and cannot go through a plan`);
    }
    if (statement.nonTransactional && statements.length > 1) {
      errors.push(
        `${label} (${describeStatement(statement)}) cannot run in a transaction and cannot go through a plan beside other statements in its file`,
      );
    }
  });
  return { errors, statements };
}

function validDependent(dependent) {
  return dependent !== null && typeof dependent === 'object' && typeof dependent.kind === 'string'
    && typeof dependent.name === 'string' && typeof dependent.possible === 'boolean';
}

function validMeasurement(entry) {
  if (entry === undefined || !Number.isSafeInteger(entry.rowsLost) || entry.rowsLost < 0) return false;
  if (typeof entry.rowsLostExact !== 'boolean' || typeof entry.absent !== 'boolean') return false;
  if (!Array.isArray(entry.dependents) || !entry.dependents.every(validDependent)) return false;
  return !entry.absent || (entry.rowsLost === 0 && entry.dependents.length === 0);
}

function measurementErrors(label, targets, file, index) {
  return targets
    .filter((target) => asList(target?.pending).includes(file))
    .filter((target) => !validMeasurement(evidenceFor(target.measured, file, index)))
    .map((target) => `${label} has no measurement of rows lost and dependents on target ${target.ref}`);
}

export function verificationQuery(verification) {
  return `select row_to_json(verification) from (\n${verification.trim().replace(/[;\s]+$/, '')}\n) as verification`;
}

async function verificationErrors(verification, classifyStatements) {
  if (!nonEmptyText(verification)) return ['the plan has no verification query'];
  const alone = await classifyStatements(verification);
  if (alone.error) return [`the verification query cannot be parsed: ${alone.error.message}`];
  const [statement, ...others] = alone.statements;
  if (statement === undefined || others.length > 0 || statement.kind !== 'select' || !READ_ONLY_CLASSES.has(statement.class)) {
    return ['the verification query must be exactly one SELECT that changes nothing'];
  }
  const wrapped = await classifyStatements(verificationQuery(verification));
  if (wrapped.error || wrapped.statements.length !== 1) {
    return ['the verification query does not stay one SELECT inside the query that runs it'];
  }
  return [];
}

function measuredDependents(targets, file, index) {
  return targets.flatMap((target) =>
    asList(target?.measured)
      .filter((entry) => entry?.file === file && entry?.statement === index)
      .flatMap((entry) => asList(entry.dependents)),
  );
}

async function rollbackErrors(label, rollback, io) {
  if (!rollback || !nonEmptyText(rollback.path) || !path.isAbsolute(rollback.path)) {
    return [`${label} has no rollback file at an absolute path`];
  }
  const read = await readBytes(io, rollback.path);
  if (read.failure) return [`${label} rollback file ${rollback.path} ${read.failure}`];
  if (planSha256(read.bytes) !== rollback.sha256) {
    return [`${label} rollback file ${rollback.path} changed since its sha256 was recorded`];
  }
  return [];
}

async function destructiveErrors(label, statement, entry, dependents, io) {
  if (!entry) return [`${label} (${describeStatement(statement)}) has no evidence entry with a reason, rollback and review`];
  const errors = [];
  const reason = typeof entry.reason === 'string' ? entry.reason : '';
  if (wordCount(reason) < MINIMUM_REASON_WORDS) {
    errors.push(`${label} reason has ${wordCount(reason)} words, fewer than ${MINIMUM_REASON_WORDS}`);
  }
  for (const objectName of statement.objects) {
    const phrase = namedPhrase(objectName);
    if (!namesAsWholeWord(reason, phrase)) errors.push(`${label} reason does not name ${phrase} as a whole word`);
  }
  errors.push(...(await rollbackErrors(label, entry.rollback, io)));
  const acknowledged = new Set(asList(entry.dependentsAcknowledged));
  const unacknowledged = [...new Set(dependents.map((dependent) => dependent?.name))].filter(
    (name) => !acknowledged.has(name),
  );
  for (const name of unacknowledged) errors.push(`${label} dependent ${name} is not acknowledged`);
  if (!entry.review || !nonEmptyText(entry.review.reviewer)) {
    errors.push(`${label} has no review with a reviewer`);
  } else if (entry.review.verdict !== 'approve') {
    errors.push(`${label} review by ${entry.review.reviewer} has verdict ${JSON.stringify(entry.review.verdict)}, not approve`);
  }
  return errors;
}

function runsAloneErrors(evidence, classified) {
  return asList(evidence?.runsAlone).flatMap((file) => {
    const statements = classified.get(file);
    if (!statements) return [`runs-alone file ${file} is not a file of the plan`];
    if (statements.length !== 1) return [`runs-alone file ${file} holds ${statements.length} statements, not one`];
    if (!RUNS_ALONE_KINDS.has(statements[0].kind)) {
      return [`runs-alone file ${file} holds ${statements[0].kind}, not a CALL or DO`];
    }
    return [];
  });
}

function backupIsCurrent(backup, nowMs) {
  if (backup?.pitrEnabled === true) return true;
  const completed = Date.parse(backup?.latestCompletedAt ?? '');
  return Number.isFinite(completed) && nowMs - completed <= BACKUP_FRESHNESS_MS;
}

function backupErrors(targets, destructiveFiles, nowMs) {
  return targets
    .filter((target) => asList(target?.pending).some((file) => destructiveFiles.has(file)))
    .filter((target) => !backupIsCurrent(target.backup, nowMs))
    .map(
      (target) =>
        `target ${target.ref} has a destructive statement but neither point-in-time recovery nor a completed backup newer than 24 hours`,
    );
}

function clockMs(io) {
  const nowMs = new Date(io.now()).getTime();
  if (!Number.isFinite(nowMs)) throw new TypeError('validatePlan needs io.now to return a time');
  return nowMs;
}

export async function validatePlan(plan, io) {
  if (typeof io?.readFile !== 'function' || typeof io?.now !== 'function') {
    throw new TypeError('validatePlan needs io with readFile and now');
  }
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) return ['the plan is not a JSON object'];
  if (plan.format !== PLAN_FORMAT) {
    return [`the plan format is ${JSON.stringify(plan.format)}, not ${PLAN_FORMAT}`];
  }
  const nowMs = clockMs(io);
  const { classifyStatements } = await import('./sql-statements.mjs');
  const targets = asList(plan.targets);
  const files = asList(plan.files);
  const evidence = plan.evidence ?? {};
  const errors = [...targetErrors(targets), ...pendingErrors(targets, files)];
  const classified = new Map();
  const destructiveFiles = new Set();
  for (const file of files) {
    const checked = await fileErrors(file, io, classifyStatements);
    errors.push(...checked.errors);
    classified.set(file?.path, checked.statements);
    for (const [index, statement] of checked.statements.entries()) {
      const label = statementLabel(file.path, index);
      if (statement.class === 'destructive') {
        destructiveFiles.add(file.path);
        const entry = evidenceFor(evidence.destructive, file.path, index);
        const dependents = measuredDependents(targets, file.path, index);
        errors.push(...(await destructiveErrors(label, statement, entry, dependents, io)));
        errors.push(...measurementErrors(label, targets, file.path, index));
      }
      if (statement.class === 'opaque' && !nonEmptyText(evidenceFor(evidence.opaque, file.path, index)?.reason)) {
        errors.push(`${label} (${describeStatement(statement)}) is opaque and has no reason`);
      }
    }
  }
  errors.push(...runsAloneErrors(evidence, classified));
  errors.push(...backupErrors(targets, destructiveFiles, nowMs));
  errors.push(...(await verificationErrors(evidence.verification, classifyStatements)));
  return errors;
}

function targetTitle(target) {
  return `${target.name} (ref ${target.ref}, ${target.environment})`;
}

function rowsLostText(entry) {
  if (!entry) return 'rows lost not measured';
  if (entry.absent) return 'object absent, no rows lost';
  if (entry.rowsLostExact === false) return `at most ${entry.rowsLost} rows lost (upper bound)`;
  return `${entry.rowsLost} rows lost`;
}

function dependentsText(entry) {
  const dependents = asList(entry?.dependents);
  if (dependents.length === 0) return 'no dependents';
  const names = dependents.map(
    (dependent) => `${dependent.kind} ${dependent.name}${dependent.possible ? ' (possible)' : ''}`,
  );
  return `dependents: ${names.join(', ')}`;
}

function backupText(backup) {
  const recovery = backup?.pitrEnabled === true ? 'on' : 'off';
  const latest = backup?.latestCompletedAt ?? 'none';
  return `point-in-time recovery ${recovery}, latest completed backup ${latest}`;
}

function targetLines(targets) {
  return targets.flatMap((target, index) => [
    `${index + 1}. ${targetTitle(target)}`,
    `   pending: ${asList(target.pending).join(', ') || 'none'}`,
    `   baseline: ${target.baseline ?? 'none'}`,
    `   reader service: ${target.readerService ?? 'none'}`,
  ]);
}

function statementsOfClass(files, statementClass) {
  return files.flatMap((file) =>
    asList(file.statements)
      .map((statement, index) => ({ file: file.path, index, statement }))
      .filter(({ statement }) => statement.class === statementClass),
  );
}

function destructiveLines(plan, targets, files) {
  const found = statementsOfClass(files, 'destructive');
  if (found.length === 0) return ['none'];
  return found.flatMap(({ file, index, statement }) => {
    const entry = evidenceFor(plan.evidence?.destructive, file, index) ?? {};
    const perTarget = targets
      .filter((target) => asList(target.pending).includes(file))
      .map((target) => {
        const measured = evidenceFor(target.measured, file, index);
        return `   on ${target.name} (ref ${target.ref}): ${rowsLostText(measured)}; ${dependentsText(measured)}`;
      });
    return [
      `- ${statementLabel(file, index)}: ${describeStatement(statement)}`,
      `   reason: ${entry.reason ?? 'missing'}`,
      `   rollback: ${entry.rollback?.path ?? 'missing'}`,
      ...perTarget,
      `   acknowledged dependents: ${asList(entry.dependentsAcknowledged).join(', ') || 'none'}`,
      `   review: ${entry.review?.reviewer ?? 'missing'}, verdict ${entry.review?.verdict ?? 'missing'}`,
    ];
  });
}

function opaqueLines(plan, files) {
  const found = statementsOfClass(files, 'opaque');
  if (found.length === 0) return ['none'];
  return found.flatMap(({ file, index, statement }) => [
    `- ${statementLabel(file, index)}: ${describeStatement(statement)}`,
    `   reason: ${evidenceFor(plan.evidence?.opaque, file, index)?.reason ?? 'missing'}`,
  ]);
}

function fileLines(files) {
  return files.map(
    (file, index) => `${index + 1}. ${file.path} (version ${file.version}, ${file.name}, sha256 ${file.sha256})`,
  );
}

function shownOnOneLine(line) {
  return String(line).replace(UNSAFE_DISPLAY, (character) => `\\u${character.codePointAt(0).toString(16).padStart(4, '0')}`);
}

export function summarizePlan(plan) {
  const targets = asList(plan?.targets);
  const files = asList(plan?.files);
  return [
    `Migration plan ${plan?.format}, written ${plan?.createdAt}`,
    '',
    'Targets in run order:',
    ...targetLines(targets),
    '',
    'Destructive statements:',
    ...destructiveLines(plan, targets, files),
    '',
    'Opaque statements:',
    ...opaqueLines(plan, files),
    '',
    'Files in run order:',
    ...fileLines(files),
    '',
    'Verification query:',
    plan?.evidence?.verification ?? 'missing',
    '',
    'Backups:',
    ...targets.map((target) => `- ${target.name} (ref ${target.ref}): ${backupText(target.backup)}`),
  ].map(shownOnOneLine).join('\n');
}
