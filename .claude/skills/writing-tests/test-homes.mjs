#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

export const USAGE = [
  'usage: test-homes.mjs list FILE...',
  "       test-homes.mjs prove --run 'COMMAND {tests}' [--base REF] [--files FILE...] [--most N] [--timeout SECONDS]",
].join('\n');

export const NOTHING_LOST = 0;
export const LOST = 1;
export const NOT_SHOWN = 2;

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
  [JS_EXTS, /(?<![.\w])(?:it|test)(?:\.\w+)*(?:\s*\([^()]*\))?\s*\(\s*(['"`])(.*?)\1/g, 2],
  [new Set(['go']), /^func\s+(Test\w+)\s*\(/gm, 1],
];
const NUMBER = /(?<![\w.])\d+(?![\w.])/;
const OPERATORS = [
  ['=== -> !==', /\s===\s/, () => ' !== '],
  ['!== -> ===', /\s!==\s/, () => ' === '],
  ['== -> !=', /\s==\s/, () => ' != '],
  ['!= -> ==', /\s!=\s/, () => ' == '],
  ['<= -> <', /\s<=\s/, () => ' < '],
  ['< -> <=', /\s<\s/, () => ' <= '],
  ['>= -> >', /\s>=\s/, () => ' > '],
  ['> -> >=', /\s>\s/, () => ' >= '],
  ['&& -> ||', /\s&&\s/, () => ' || '],
  ['|| -> &&', /\s\|\|\s/, () => ' && '],
  ['and -> or', /\band\b/, () => 'or'],
  ['or -> and', /\bor\b/, () => 'and'],
  ['true -> false', /\btrue\b/, () => 'false'],
  ['false -> true', /\bfalse\b/, () => 'true'],
  ['True -> False', /\bTrue\b/, () => 'False'],
  ['False -> True', /\bFalse\b/, () => 'True'],
  ['number +1', NUMBER, (match) => String(Number(match[0]) + 1)],
];
const BLOCK_QUOTE = /"""|'''/g;
const STOPPED_FROM = 126;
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

function relativeImports(testPath, text) {
  return [...text.matchAll(/['"](\.{1,2}\/[^'"]+)['"]/g)].map((match) => {
    const target = posix.normalize(posix.join(posix.dirname(testPath), match[1]));
    return extname(target) ? target.slice(0, target.length - extname(target).length) : target;
  });
}

export function refersTo(testPath, text, productPath) {
  const name = basename(productPath);
  const product = stem(productPath);
  const folder = basename(dirname(productPath));
  const whole = productPath.slice(0, productPath.length - extname(productPath).length);
  if (relativeImports(testPath, text).includes(whole)) return true;
  if (GENERIC_STEMS.has(product)) return false;
  const nested = folder && folder !== '.' ? [`${folder}/${product}`, `${folder}.${product}`] : [];
  if ([whole, ...nested].some((reference) => hasWord(text, reference))) return true;
  if (folder && folder !== '.' && new RegExp(`\\bfrom\\s+(?:[\\w.]+\\.)?${folder}\\s+import\\s+[^\\n]*\\b${product}\\b`).test(text)) return true;
  return hasWord(text, name);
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

function insideBlockQuotes(lines) {
  return lines.reduce(({ inside, flags }, line) => {
    const marks = (line.match(BLOCK_QUOTE) ?? []).length;
    return { inside: marks % 2 === 1 ? !inside : inside, flags: [...flags, inside || marks > 0] };
  }, { inside: false, flags: [] }).flags;
}

export function faultsOfFile(path, text) {
  if (!CODE_EXTS.has(extension(path))) return [];
  const lines = text.split('\n');
  const quoted = extension(path) === 'py' ? insideBlockQuotes(lines) : lines.map(() => false);
  return lines.flatMap((line, index) => (quoted[index] ? [] : faultsOfLine(line).slice(0, 1).map((fault) => ({ file: path, line: index + 1, ...fault }))));
}

function evenly(items, count) {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (unused, index) => items[Math.floor((index * items.length) / count)]);
}

export function spread(faultsByFile, most) {
  const files = Object.keys(faultsByFile).filter((file) => faultsByFile[file].length > 0).sort();
  if (files.length === 0 || most < 1) return [];
  const share = Math.max(1, Math.floor(most / files.length));
  return files.flatMap((file) => evenly(faultsByFile[file], share));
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
    const relation = namedFor(path, productPath) ? NAMED : refersTo(path, text, productPath) ? REFERS : null;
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

function readBytes(root, path) {
  const full = join(root, path);
  return existsSync(full) ? readFileSync(full) : null;
}

function writeBytes(root, path, data) {
  const full = join(root, path);
  rmSync(full, { force: true });
  if (data === null) return;
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
}

class NotShown extends Error {}

export function outcomeOf(result) {
  if (result.error || result.signal || result.status === null || result.status >= STOPPED_FROM) return 'stopped';
  return result.status === 0 ? 'passed' : 'failed';
}

function runTests(folder, template, tests, timeout) {
  const kept = Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT');
  const env = { ...Object.fromEntries(kept), PYTHONDONTWRITEBYTECODE: '1' };
  const result = spawnSync('sh', ['-c', commandFor(template, tests)], { cwd: folder, env, timeout: timeout * 1000, stdio: 'ignore' });
  const outcome = outcomeOf(result);
  if (outcome === 'stopped') throw new NotShown('a run of the tests was stopped, timed out or could not start, so it shows nothing');
  return outcome === 'passed';
}

function copyOf(root) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'test-homes-')));
  const names = readdirSync(root).filter((name) => name !== '.git');
  const sources = names.map((name) => join(root, name));
  const cloned = process.platform === 'darwin' ? ['-cRp'] : ['-a', '--reflink=auto'];
  const attempts = names.length === 0 ? [] : [cloned, ['-Rp']];
  const copied = attempts.length === 0 || attempts.some((flags) => spawnSync('cp', [...flags, ...sources, folder], { stdio: 'ignore' }).status === 0);
  if (!copied) {
    rmSync(folder, { recursive: true, force: true });
    throw new NotShown('the working tree could not be copied');
  }
  return folder;
}

function baseEntry(root, base, path) {
  const listed = gitText(root, ['ls-tree', '-z', base, '--', path]);
  if (!listed) return null;
  const shown = git(root, ['show', `${base}:${path}`]);
  return shown.code === 0 ? { mode: listed.split(' ')[0], data: shown.out } : null;
}

function placeBase(folder, path, entry) {
  writeBytes(folder, path, null);
  if (entry === null) return;
  const full = join(folder, path);
  mkdirSync(dirname(full), { recursive: true });
  if (entry.mode === '120000') {
    symlinkSync(entry.data.toString('utf8'), full);
    return;
  }
  writeFileSync(full, entry.data);
  chmodSync(full, entry.mode === '100755' ? 0o755 : 0o644);
}

function placeWorking(root, folder, path) {
  writeBytes(folder, path, null);
  if (!existsSync(join(root, path))) return;
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  cpSync(join(root, path), join(folder, path), { verbatimSymlinks: true });
}

function parsesAsPython(text) {
  const result = spawnSync('python3', ['-c', 'import ast,sys; ast.parse(sys.stdin.read())'], { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
  return result.error ? true : result.status === 0;
}

function parsesAsJavaScript(text, ext) {
  const folder = mkdtempSync(join(tmpdir(), 'test-homes-check-'));
  try {
    const file = join(folder, `fault.${ext}`);
    writeFileSync(file, text);
    return spawnSync(process.execPath, ['--check', file], { stdio: 'ignore' }).status === 0;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export function loads(path, text) {
  const ext = extension(path);
  if (ext === 'py') return parsesAsPython(text);
  return ['js', 'mjs', 'cjs'].includes(ext) ? parsesAsJavaScript(text, ext) : true;
}

function counted(tests, textOf) {
  const counts = tests.map((path) => testNames(textOf(path), path));
  return counts.some((names) => names === null) ? null : counts.reduce((sum, names) => sum + names.length, 0);
}

function place(fault) {
  return `${fault.file}:${fault.line} (${fault.op})`;
}

function plan(root, options) {
  const changed = changedSince(root, options.base);
  const outside = changed.filter(({ path }) => !isTestFile(path)).map(({ path }) => path);
  if (outside.length > 0) throw new NotShown(`a merge changes test files only, and these also differ from ${options.base}: ${outside.join(', ')}`);
  if (changed.length === 0) throw new NotShown(`no test file differs from ${options.base}`);
  const paths = changed.map(({ path }) => path);
  const before = Object.fromEntries(paths.map((path) => [path, baseEntry(root, options.base, path)]));
  const after = Object.fromEntries(paths.map((path) => [path, readBytes(root, path)]));
  const oldTests = paths.filter((path) => before[path] !== null);
  const newTests = paths.filter((path) => after[path] !== null);
  const products = options.files.length > 0
    ? options.files
    : knownFiles(root).filter((path) => !isTestFile(path) && CODE_EXTS.has(extension(path)))
      .filter((path) => oldTests.some((test) => namedFor(test, path) || refersTo(test, before[test].data.toString('utf8'), path)));
  const sources = Object.fromEntries(products.map((path) => [path, readBytes(root, path)]).filter(([, data]) => data !== null));
  const chosen = spread(Object.fromEntries(Object.entries(sources).map(([path, data]) => [path, faultsOfFile(path, data.toString('utf8'))])), options.most);
  const planted = chosen.filter((fault) => loads(fault.file, plant(sources[fault.file].toString('utf8'), fault)));
  return { paths, before, after, oldTests, newTests, sources, planted };
}

function compare(root, folder, options, { paths, before, oldTests, newTests, sources, planted }) {
  const caught = (tests, faults) => faults.filter((fault) => {
    writeBytes(folder, fault.file, Buffer.from(plant(sources[fault.file].toString('utf8'), fault), 'utf8'));
    const passed = runTests(folder, options.run, tests, options.timeout);
    writeBytes(folder, fault.file, sources[fault.file]);
    return !passed;
  });
  if (!runTests(folder, options.run, newTests, options.timeout)) throw new NotShown('the merged tests fail before any fault is planted');
  for (const path of paths) placeBase(folder, path, before[path]);
  if (!runTests(folder, options.run, oldTests, options.timeout)) throw new NotShown(`the tests at ${options.base} fail on today's code before any fault is planted`);
  const caughtByOld = caught(oldTests, planted);
  for (const path of paths) placeWorking(root, folder, path);
  const caughtByNew = caught(newTests, caughtByOld);
  return { caughtByOld, caughtByNew };
}

function prove(root, options, write) {
  const planned = plan(root, options);
  write(`planting ${planned.planted.length} faults in ${Object.keys(planned.sources).length} files, in a copy of the working tree; each takes one run of the old tests and, when they catch it, one run of the merged tests`);
  const folder = copyOf(root);
  const { caughtByOld, caughtByNew } = (() => {
    try {
      return compare(root, folder, options, planned);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  })();
  const outcome = verdict(planned.planted, caughtByOld, caughtByNew);
  const testsBefore = counted(planned.oldTests, (path) => planned.before[path].data.toString('utf8'));
  const testsAfter = counted(planned.newTests, (path) => planned.after[path].toString('utf8'));
  if (testsBefore !== null && testsAfter !== null) write(`tests in the changed files: ${testsBefore} before, ${testsAfter} after`);
  write(`planted ${planned.planted.length} faults; the old tests caught ${caughtByOld.length}; the merged tests caught ${caughtByNew.length} of those`);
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
  try {
    return options.verb === 'list' ? list(root, options.files, write) : prove(root, options, write);
  } catch (error) {
    write(`not shown: ${error instanceof NotShown ? error.message : `${error.code ?? error.name}: ${error.message}`}`);
    return NOT_SHOWN;
  }
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : null;
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2), process.cwd(), (line) => process.stdout.write(`${line}\n`));
}
