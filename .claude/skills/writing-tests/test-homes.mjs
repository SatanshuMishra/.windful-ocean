#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const USAGE = [
  'usage: test-homes.mjs list FILE...',
  "       test-homes.mjs prove --run 'COMMAND {tests}' [--base REF] [--files FILE...] [--most N] [--timeout SECONDS]",
].join('\n');

export const NOTHING_LOST = 0;
export const LOST = 1;
export const NOT_SHOWN = 2;
export const NOT_RESTORED = 3;

const TEST_FOLDERS = new Set(['test', 'tests', '__tests__', 'spec', 'e2e', 'integration_test']);
const TEST_NAMES = [/^test_/, /_test\.[^.]+$/, /\.test\.[^.]+$/, /\.spec\.[^.]+$/];
const GENERIC_STEMS = new Set(['index', 'main', 'mod', 'lib', 'init', '__init__', 'types', 'utils', 'util', 'helpers', 'constants', 'app']);
const JS_EXTS = new Set(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs']);
const CODE_EXTS = new Set([
  ...JS_EXTS, 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'cs', 'php', 'swift', 'scala', 'c', 'h', 'cc', 'cpp',
  'hpp', 'm', 'mm', 'sh', 'bash', 'zsh', 'lua', 'ex', 'exs', 'dart', 'groovy', 'vue', 'svelte',
]);
const NAME_PATTERNS = [
  [new Set(['py']), /^[ \t]*(?:async[ \t]+)?def[ \t]+(test\w*)[ \t]*\(/gm, 1],
  [new Set(['dart']), /\b(?:test|testWidgets|testGoldens|blocTest)\s*(?:<[^>]*>)?\(\s*(['"])(.*?)\1/g, 2],
  [JS_EXTS, /\b(?:it|test)(?:\.\w+)*(?:\s*\([^()]*\))?\s*\(\s*(['"`])(.*?)\1/g, 2],
  [new Set(['go']), /^func\s+(Test\w+)\s*\(/gm, 1],
];
const NUMBER = /(?<![\w.])\d+(?![\w.])/;
const OPERATORS = [
  ['=== -> !==', /===/, () => '!=='],
  ['!== -> ===', /!==/, () => '==='],
  ['== -> !=', /(?<![=!<>])==(?!=)/, () => '!='],
  ['!= -> ==', /(?<![!<>=])!=(?!=)/, () => '=='],
  ['<= -> <', /<=/, () => '<'],
  ['< -> <=', /(?<![<=!-])<(?![=<])/, () => '<='],
  ['>= -> >', />=/, () => '>'],
  ['> -> >=', /(?<![>=-])>(?![=>])/, () => '>='],
  ['&& -> ||', /&&/, () => '||'],
  ['|| -> &&', /\|\|/, () => '&&'],
  ['and -> or', /\band\b/, () => 'or'],
  ['or -> and', /\bor\b/, () => 'and'],
  ['true -> false', /\btrue\b/, () => 'false'],
  ['false -> true', /\bfalse\b/, () => 'true'],
  ['True -> False', /\bTrue\b/, () => 'False'],
  ['False -> True', /\bFalse\b/, () => 'True'],
  ['+ -> -', /(?<![+\w"'`])\s\+\s(?![+=])/, () => ' - '],
  ['- -> +', /(?<![-\w"'`])\s-\s(?![-=>])/, () => ' + '],
  ['number +1', NUMBER, (match) => String(Number(match[0]) + 1)],
];
const QUOTED = /(["'`])((?:\\.|(?!\1).)*)\1/g;
const COMMENT_LINE = /^\s*(\/\/|#|\*|\/\*)/;

function extension(path) {
  return extname(path).slice(1).toLowerCase();
}

function stem(path) {
  const name = basename(path);
  const dot = name.indexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export function isTestFile(path) {
  const parts = path.split('/');
  const name = parts[parts.length - 1];
  return parts.slice(0, -1).some((part) => TEST_FOLDERS.has(part)) || TEST_NAMES.some((pattern) => pattern.test(name));
}

export function testStem(path) {
  const name = basename(path);
  const bare = name.replace(/\.(test|spec)\.[^.]+$/, '').replace(/\.[^.]+$/, '');
  return bare.replace(/^test_/, '').replace(/(_test|_spec)$/, '');
}

export function namedFor(testPath, productPath) {
  const product = stem(productPath);
  if (GENERIC_STEMS.has(product)) return false;
  const tested = testStem(testPath);
  return tested === product || ['_', '-', '.'].some((joint) => tested.startsWith(product + joint));
}

function hasWord(text, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w.-])${escaped}(?![\\w-])`).test(text);
}

export function refersTo(text, productPath) {
  const name = basename(productPath);
  const product = stem(productPath);
  const folder = basename(dirname(productPath));
  const whole = productPath.slice(0, productPath.length - extname(productPath).length);
  const nested = folder && folder !== '.' ? [`${folder}/${product}`, `${folder}.${product}`] : [];
  if ([whole, ...nested].some((reference) => text.includes(reference))) return true;
  return !GENERIC_STEMS.has(product) && hasWord(text, name);
}

export function testNames(text, path) {
  const found = NAME_PATTERNS.find(([extensions]) => extensions.has(extension(path)));
  if (!found) return null;
  const [, pattern, group] = found;
  return [...text.matchAll(pattern)].map((match) => match[group]);
}

function maskStrings(line) {
  return line.replace(QUOTED, (whole, quote, inner) => quote + inner.replace(/\S/g, ' ') + quote);
}

export function faultsOfLine(line) {
  if (COMMENT_LINE.test(line)) return [];
  const masked = maskStrings(line);
  return OPERATORS.flatMap(([op, pattern, replacement]) => {
    const match = pattern.exec(masked);
    if (!match) return [];
    const after = line.slice(0, match.index) + replacement(match) + line.slice(match.index + match[0].length);
    return after === line ? [] : [{ op, before: line, after }];
  });
}

export function faultsOfFile(path, text) {
  if (!CODE_EXTS.has(extension(path))) return [];
  return text.split('\n').flatMap((line, index) => faultsOfLine(line).slice(0, 1).map((fault) => ({ file: path, line: index + 1, ...fault })));
}

function evenly(items, count) {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (unused, index) => items[Math.floor((index * items.length) / count)]);
}

export function spread(faultsByFile, most) {
  const files = Object.keys(faultsByFile).filter((file) => faultsByFile[file].length > 0).sort();
  if (files.length === 0 || most < 1) return [];
  const share = Math.max(1, Math.floor(most / files.length));
  const first = files.flatMap((file) => evenly(faultsByFile[file], share));
  return first.slice(0, most);
}

export function plant(text, fault) {
  const lines = text.split('\n');
  const index = fault.line - 1;
  if (lines[index] !== fault.before) return null;
  return [...lines.slice(0, index), fault.after, ...lines.slice(index + 1)].join('\n');
}

function quoted(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function commandFor(template, tests) {
  return template.split('{tests}').join(tests.map(quoted).join(' '));
}

export function verdict(planted, caughtByOld, caughtByNew) {
  const lost = caughtByOld.filter((fault) => !caughtByNew.includes(fault));
  if (planted.length === 0) return { exit: NOT_SHOWN, lost, reason: 'no fault could be planted in the files the old tests test; name them with --files' };
  if (caughtByOld.length === 0) {
    return { exit: NOT_SHOWN, lost, reason: `the old tests caught none of the ${planted.length} planted faults, so the comparison shows nothing; name the files they test with --files` };
  }
  return lost.length > 0 ? { exit: LOST, lost, reason: null } : { exit: NOTHING_LOST, lost, reason: null };
}

export function parseArguments(argv) {
  const [verb, ...rest] = argv;
  if (verb === 'list') {
    const files = rest.filter((value) => !value.startsWith('--'));
    return files.length > 0 ? { verb, files } : null;
  }
  if (verb !== 'prove') return null;
  const single = { '--base': 'base', '--run': 'run', '--most': 'most', '--timeout': 'timeout' };
  const numeric = new Set(['most', 'timeout']);
  const start = { options: { verb, base: 'HEAD', files: [], most: 12, timeout: 600, run: null }, target: null, known: true };
  const read = rest.reduce(({ options, target, known }, value) => {
    if (value === '--files') return { options, target: 'files', known };
    if (single[value]) return { options, target: single[value], known };
    if (target === 'files') return { options: { ...options, files: [...options.files, value] }, target, known };
    if (target) return { options: { ...options, [target]: numeric.has(target) ? Number(value) : value }, target: null, known };
    return { options, target, known: false };
  }, start);
  const { options } = read;
  const counted = Number.isInteger(options.most) && options.most > 0 && options.timeout > 0;
  return read.known && options.run && counted ? options : null;
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, maxBuffer: 1 << 28 });
  return { code: result.status, out: result.stdout ?? Buffer.alloc(0) };
}

function gitText(root, args) {
  const result = git(root, args);
  return result.code === 0 ? result.out.toString('utf8') : null;
}

function nulSeparated(text) {
  return (text ?? '').split('\0').filter((entry) => entry !== '');
}

function repositoryRoot(cwd) {
  const top = gitText(cwd, ['rev-parse', '--show-toplevel']);
  return top === null ? null : top.trim();
}

function knownFiles(root) {
  return nulSeparated(gitText(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']));
}

function workingText(root, path) {
  try {
    return readFileSync(join(root, path), 'utf8');
  } catch {
    return null;
  }
}

const NAMED = 'named for it';
const REFERS = 'refers to it';

export function homesOf(productPath, tests) {
  const found = tests.flatMap(({ path, text }) => {
    const relation = namedFor(path, productPath) ? NAMED : refersTo(text, productPath) ? REFERS : null;
    return relation ? [{ path, relation, names: testNames(text, path) }] : [];
  });
  return [...found.filter(({ relation }) => relation === NAMED), ...found.filter(({ relation }) => relation === REFERS)];
}

function listLines(product, homes, shown) {
  if (homes.length === 0) return [product, '  no existing test file is named for it or refers to it'];
  return [
    product,
    ...homes.flatMap(({ path, relation, names }) => [
      `  ${path}  (${relation}; ${names === null ? 'tests not counted for this file type' : `${names.length} tests`})`,
      ...(names ?? []).slice(0, shown).map((name) => `    - ${name}`),
      ...(names !== null && names.length > shown ? [`    ... and ${names.length - shown} more`] : []),
    ]),
  ];
}

function list(root, files, write) {
  const tests = knownFiles(root)
    .filter(isTestFile)
    .map((path) => ({ path, text: workingText(root, path) }))
    .filter(({ text }) => text !== null);
  for (const product of files) write(listLines(product, homesOf(product, tests), 40).join('\n'));
  return 0;
}

function changedSince(root, base) {
  const names = nulSeparated(gitText(root, ['diff', '--name-status', '--no-renames', '-z', base, '--']));
  const tracked = Array.from({ length: names.length / 2 }, (unused, index) => ({ status: names[index * 2], path: names[index * 2 + 1] }));
  const untracked = nulSeparated(gitText(root, ['ls-files', '-z', '--others', '--exclude-standard'])).map((path) => ({ status: 'A', path }));
  return [...tracked, ...untracked];
}

function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

function readBytes(root, path) {
  const full = join(root, path);
  return existsSync(full) ? readFileSync(full) : null;
}

function writeBytes(root, path, data) {
  const full = join(root, path);
  if (data === null) {
    rmSync(full, { force: true });
    return;
  }
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
}

function runTests(root, template, tests, timeout) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT'));
  const result = spawnSync('sh', ['-c', commandFor(template, tests)], { cwd: root, env, timeout: timeout * 1000, stdio: 'ignore' });
  return result.status === 0;
}

function counted(root, tests, textOf) {
  const counts = tests.map((path) => testNames(textOf(path) ?? '', path));
  return counts.some((names) => names === null) ? null : counts.reduce((sum, names) => sum + names.length, 0);
}

function place(fault) {
  return `${fault.file}:${fault.line} (${fault.op})`;
}

function prove(root, options, write) {
  const changed = changedSince(root, options.base);
  const outside = changed.filter(({ path }) => !isTestFile(path)).map(({ path }) => path);
  if (outside.length > 0) {
    write(`not shown: a merge changes test files only, and these also differ from ${options.base}: ${outside.join(', ')}`);
    return NOT_SHOWN;
  }
  if (changed.length === 0) {
    write(`not shown: no test file differs from ${options.base}`);
    return NOT_SHOWN;
  }
  const baseBytes = (path) => {
    const shown = git(root, ['show', `${options.base}:${path}`]);
    return shown.code === 0 ? shown.out : null;
  };
  const before = Object.fromEntries(changed.map(({ path }) => [path, baseBytes(path)]));
  const after = Object.fromEntries(changed.map(({ path }) => [path, readBytes(root, path)]));
  const oldTests = changed.map(({ path }) => path).filter((path) => before[path] !== null);
  const newTests = changed.map(({ path }) => path).filter((path) => after[path] !== null);
  const products = options.files.length > 0
    ? options.files
    : knownFiles(root).filter((path) => !isTestFile(path) && CODE_EXTS.has(extension(path)))
      .filter((path) => oldTests.some((test) => namedFor(test, path) || refersTo(before[test].toString('utf8'), path)));
  const sources = Object.fromEntries(products.map((path) => [path, readBytes(root, path)]).filter(([, data]) => data !== null));
  const planted = spread(Object.fromEntries(Object.entries(sources).map(([path, data]) => [path, faultsOfFile(path, data.toString('utf8'))])), options.most);
  const touched = { ...after, ...sources };
  const restore = () => {
    for (const [path, data] of Object.entries(touched)) writeBytes(root, path, data);
  };
  const stopped = () => {
    restore();
    process.exit(NOT_RESTORED);
  };
  const swap = (state) => {
    for (const path of Object.keys(state)) writeBytes(root, path, state[path]);
  };
  const caught = (tests, faults) => faults.filter((fault) => {
    const text = plant(sources[fault.file].toString('utf8'), fault);
    if (text === null) return false;
    writeBytes(root, fault.file, Buffer.from(text, 'utf8'));
    const passed = runTests(root, options.run, tests, options.timeout);
    writeBytes(root, fault.file, sources[fault.file]);
    return !passed;
  });
  write(`planting ${planted.length} faults in ${Object.keys(sources).length} files; each takes one run of the old tests and, when they catch it, one run of the merged tests`);
  process.on('SIGINT', stopped);
  process.on('SIGTERM', stopped);
  let outcome;
  try {
    if (!runTests(root, options.run, newTests, options.timeout)) {
      write('not shown: the merged tests fail before any fault is planted');
      return NOT_SHOWN;
    }
    swap(before);
    if (!runTests(root, options.run, oldTests, options.timeout)) {
      write(`not shown: the tests at ${options.base} fail on today's code before any fault is planted`);
      return NOT_SHOWN;
    }
    const caughtByOld = caught(oldTests, planted);
    swap(after);
    const caughtByNew = caught(newTests, caughtByOld);
    outcome = { ...verdict(planted, caughtByOld, caughtByNew), caughtByOld, caughtByNew };
  } finally {
    restore();
    process.removeListener('SIGINT', stopped);
    process.removeListener('SIGTERM', stopped);
  }
  const unrestored = Object.entries(touched).filter(([path, data]) => {
    const now = readBytes(root, path);
    return (now === null) !== (data === null) || (now !== null && digest(now) !== digest(data));
  });
  if (unrestored.length > 0) {
    write(`not restored: ${unrestored.map(([path]) => path).join(', ')}`);
    return NOT_RESTORED;
  }
  const testsBefore = counted(root, oldTests, (path) => before[path].toString('utf8'));
  const testsAfter = counted(root, newTests, (path) => after[path].toString('utf8'));
  if (testsBefore !== null && testsAfter !== null) write(`tests in the changed files: ${testsBefore} before, ${testsAfter} after`);
  write(`planted ${planted.length} faults; the old tests caught ${outcome.caughtByOld.length}; the merged tests caught ${outcome.caughtByNew.length} of those`);
  if (outcome.exit === NOT_SHOWN) write(`not shown: ${outcome.reason}`);
  if (outcome.exit === LOST) write(`lost: the merged tests miss ${outcome.lost.map(place).join('; ')}`);
  if (outcome.exit === NOTHING_LOST) write('nothing lost: every planted fault the old tests caught, the merged tests catch');
  return outcome.exit;
}

export function main(argv, cwd, write) {
  const options = parseArguments(argv);
  if (options === null) {
    write(USAGE);
    return NOT_SHOWN;
  }
  const root = repositoryRoot(cwd);
  if (root === null) {
    write('not shown: not inside a git repository');
    return NOT_SHOWN;
  }
  return options.verb === 'list' ? list(root, options.files, write) : prove(root, options, write);
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : null;
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2), process.cwd(), (line) => process.stdout.write(`${line}\n`));
}
