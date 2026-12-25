import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOST,
  NOTHING_LOST,
  NOT_SHOWN,
  commandFor,
  faultsOfFile,
  faultsOfLine,
  homesOf,
  isTestFile,
  loads,
  namedFor,
  outcomeOf,
  parseArguments,
  plant,
  refersTo,
  spread,
  testNames,
  verdict,
} from '../test-homes.mjs';

const SCRIPT = fileURLToPath(new URL('../test-homes.mjs', import.meta.url));
const STANDARD = fileURLToPath(new URL('../SKILL.md', import.meta.url));
const NODE = JSON.stringify(process.execPath);
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

const PRODUCT = [
  'export function classify(n) {',
  "  if (n < 0) return 'negative';",
  "  if (n === 0) return 'zero';",
  "  return 'positive';",
  '}',
  '',
].join('\n');

const HEAD_LINES = ["import { test } from 'node:test';", "import assert from 'node:assert/strict';"];
const BY_PATH = "import { classify } from '../src/classify.mjs';";
const BY_PARTS = "const { classify } = await import(new URL(['..', 'src', ['classify', 'mjs'].join('.')].join('/'), import.meta.url));";

function threeTests(load) {
  return [
    ...HEAD_LINES,
    load,
    "test('a negative number', () => assert.equal(classify(-1), 'negative'));",
    "test('zero', () => assert.equal(classify(0), 'zero'));",
    "test('a positive number', () => assert.equal(classify(1), 'positive'));",
    '',
  ].join('\n');
}

function tableTest(rows, load = BY_PATH) {
  return [
    ...HEAD_LINES,
    load,
    `const ROWS = ${JSON.stringify(rows)};`,
    "test('classify names the sign of a number', () => {",
    '  for (const [given, expected] of ROWS) assert.equal(classify(given), expected);',
    '});',
    '',
  ].join('\n');
}

const EVERY_ROW = [[-1, 'negative'], [0, 'zero'], [1, 'positive']];
const WITHOUT_ZERO = [[-1, 'negative'], [1, 'positive']];
const KEPT = /tests in the changed files: 3 before, 1 after\n.*the old tests caught 2; the merged tests caught 2 of those\nnothing lost/s;
const DROPPED = /the merged tests caught 1 of those\nlost: the merged tests miss src\/classify\.mjs:2 \(< -> <=\)\n$/;

function git(root, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

function put(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function repository(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'homes-repo-'));
  const scratch = mkdtempSync(join(tmpdir(), 'homes-tmp-'));
  t.after(() => [root, scratch].forEach((folder) => rmSync(folder, { recursive: true, force: true })));
  for (const [path, text] of Object.entries(files)) put(root, path, text);
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'start');
  return { root, scratch };
}

function signs(t, load = BY_PATH, testPath = 'test/classify.test.mjs') {
  return repository(t, { 'src/classify.mjs': PRODUCT, [testPath]: threeTests(load) });
}

function run({ root, scratch }, ...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, TMPDIR: scratch } });
  return { code: result.status, out: result.stdout };
}

function prove(repo, command, ...extra) {
  return run(repo, 'prove', '--run', command, ...extra);
}

function walk(folder, under = '') {
  return readdirSync(join(folder, under)).filter((name) => name !== '.git').sort().flatMap((name) => {
    const path = under ? `${under}/${name}` : name;
    const stat = lstatSync(join(folder, path));
    return stat.isDirectory() ? walk(folder, path) : [`${path} ${stat.mode.toString(8)} ${createHash('sha256').update(readFileSync(join(folder, path))).digest('hex')}`];
  });
}

function untouched(repo, act) {
  const before = walk(repo.root);
  const result = act();
  assert.deepEqual(walk(repo.root), before);
  assert.deepEqual(readdirSync(repo.scratch), []);
  return result;
}

test('a path is a test file by its folder or its name', () => {
  const cases = [
    ['test/ui/login_field_test.dart', true],
    ['tests/test_drive.py', true],
    ['src/__tests__/Button.tsx', true],
    ['src/button.spec.ts', true],
    ['lib/login_field_test.dart', true],
    ['integration_test/app.dart', true],
    ['lib/ui/login_field.dart', false],
    ['src/contest/entry.ts', false],
    ['src/latest.py', false],
  ];
  for (const [path, expected] of cases) assert.equal(isTestFile(path), expected, path);
});

test('a test file is named for a product file when its stem is that stem, alone or extended', () => {
  const cases = [
    ['test/ui/login_field_test.dart', 'lib/ui/login_field.dart', true],
    ['test/ui/login_field_golden_test.dart', 'lib/ui/login_field.dart', true],
    ['tests/test_drive.py', 'tool/drive.py', true],
    ['tests/test_drive_relock.py', 'tool/drive.py', true],
    ['src/button.test.tsx', 'src/button.tsx', true],
    ['src/button.spec.ts', 'src/button.ts', true],
    ['tests/test_driver.py', 'tool/drive.py', false],
    ['test/ui/login_test.dart', 'lib/ui/login_field.dart', false],
    ['tests/test_index.py', 'tool/index.py', false],
  ];
  for (const [testPath, product, expected] of cases) assert.equal(namedFor(testPath, product), expected, `${testPath} for ${product}`);
});

test('a test refers to a product file by an import that reaches it or by its whole name, never by a longer name', () => {
  const cases = [
    ['test/ui/a_test.dart', "import '../../lib/ui/login_field.dart';", 'lib/ui/login_field.dart', true],
    ['test/ui/a_test.dart', "import 'package:app/ui/login_field.dart';", 'lib/ui/login_field.dart', true],
    ['tests/test_a.py', 'from tool.drive import step', 'pipeline/tool/drive.py', true],
    ['tests/test_a.py', 'from tool import affected, drive', 'tool/drive.py', true],
    ['tests/test_a.py', 'from tool.driver import step', 'tool/drive.py', false],
    ['src/ui/a.test.ts', "import { Button } from './button';", 'src/ui/button.tsx', true],
    ['src/ui/tests/a.test.ts', "import { Button } from '../button';", 'src/ui/button.tsx', true],
    ['src/ui/a.test.ts', "import { Button } from './button';", 'src/forms/button.tsx', false],
    ['test/a.test.ts', "import { x } from '../src/apple';", 'src/app.ts', false],
    ['test/a.test.ts', "import x from '../src/index.js';", 'src/index.js', true],
    ['test/a.test.ts', "import x from '../lib/index.js';", 'src/index.js', false],
  ];
  for (const [testPath, text, product, expected] of cases) assert.equal(refersTo(testPath, text, product), expected, `${text} to ${product}`);
});

test('the tests of a file are read by the patterns of its language', () => {
  const cases = [
    ['tests/test_a.py', 'def test_one(self):\n    pass\nasync def test_two():\n    pass\ndef helper():\n    pass\n', ['test_one', 'test_two']],
    ['test/a_test.dart', "test('adds', () {});\ntestWidgets(\"shows a field\", (t) async {});\n", ['adds', 'shows a field']],
    ['src/a.test.ts', "it('adds', () => {});\ntest.each([1, 2])('doubles %i', (n) => {});\ndescribe('x', () => {});\n", ['adds', 'doubles %i']],
    ['src/b.test.ts', "it('matches', () => assert.ok(/x/.test('abc')));\n", ['matches']],
    ['pkg/a_test.go', 'func TestAdds(t *testing.T) {}\nfunc helper() {}\n', ['TestAdds']],
    ['spec/a_spec.rb', "it 'adds' do\nend\n", null],
  ];
  for (const [path, text, expected] of cases) assert.deepEqual(testNames(text, path), expected, path);
});

test('the homes of a product file are the tests named for it, then the ones that refer to it', () => {
  const tests = [
    { path: 'test/flow.test.mjs', text: `${BY_PATH}\ntest('a flow', () => {});\n` },
    { path: 'test/classify.test.mjs', text: threeTests(BY_PATH) },
    { path: 'test/other.test.mjs', text: "test('unrelated', () => {});\n" },
  ];
  assert.deepEqual(homesOf('src/classify.mjs', tests), [
    { path: 'test/classify.test.mjs', relation: 'named for it', names: ['a negative number', 'zero', 'a positive number'] },
    { path: 'test/flow.test.mjs', relation: 'refers to it', names: ['a flow'] },
  ]);
});

test('a line yields the faults its spaced operators allow, and none in a type, a string or a comment', () => {
  const cases = [
    ["  if (n < 0) return 'negative';", ['< -> <=', 'number +1']],
    ["  if (n === 0) return 'zero';", ['=== -> !==', 'number +1']],
    ['    return a and b', ['and -> or']],
    ['  const names: Array<string> = [];', []],
    ['  final counts = <String, int>{};', []],
    ["  const text = 'a < b and 1';", []],
    ['  // if (n < 0) return;', []],
    ['  # count = 1', []],
  ];
  for (const [line, expected] of cases) assert.deepEqual(faultsOfLine(line).map((fault) => fault.op), expected, line);
});

test('a file gives one fault a line outside its block quotes, and a planted fault changes only that line', () => {
  const faults = faultsOfFile('src/classify.mjs', PRODUCT);
  assert.deepEqual(faults.map((fault) => [fault.line, fault.op]), [[2, '< -> <='], [3, '=== -> !==']]);
  assert.equal(plant(PRODUCT, faults[0]), PRODUCT.replace('n < 0', 'n <= 0'));
  assert.equal(plant(PRODUCT.replace('export', 'export default'), { ...faults[0], line: 1 }), null);
  assert.deepEqual(faultsOfFile('docs/notes.md', 'a < b\n'), []);
  const python = 'def known(n):\n    """True when n < 3.\n\n    False when n == 0.\n    """\n    return n < 3\n';
  assert.deepEqual(faultsOfFile('src/known.py', python).map((fault) => fault.line), [6]);
});

test('faults are taken evenly along each file, and every file gets at least one', () => {
  const numbered = (file, count) => Array.from({ length: count }, (unused, index) => ({ file, line: index + 1 }));
  const lines = (faults) => faults.map((fault) => `${fault.file}:${fault.line}`);
  assert.deepEqual(lines(spread({ a: numbered('a', 8), b: numbered('b', 2) }, 6)), ['a:1', 'a:3', 'a:6', 'b:1', 'b:2']);
  assert.deepEqual(lines(spread({ a: numbered('a', 3), b: [], c: numbered('c', 4), d: numbered('d', 2) }, 2)), ['a:1', 'c:1', 'd:1']);
  assert.deepEqual(spread({}, 12), []);
});

test('a fault that stops its file parsing is not planted', { skip: !HAS_PYTHON }, () => {
  const cases = [
    ['src/a.mjs', "import { b } from './b.mjs';\nexport const a = b < 2;\n", true],
    ['src/a.mjs', 'export const a = ;\n', false],
    ['src/a.py', 'def f(n):\n    return n < 2\n', true],
    ['src/a.py', 'def f(n:\n    return n\n', false],
    ['lib/a.dart', 'anything at all', true],
  ];
  for (const [path, text, expected] of cases) assert.equal(loads(path, text), expected, text);
});

test('a run passed, failed, or was stopped and shows nothing', () => {
  const cases = [
    [{ status: 0, signal: null }, 'passed'],
    [{ status: 1, signal: null }, 'failed'],
    [{ status: 2, signal: null }, 'failed'],
    [{ status: null, signal: 'SIGTERM' }, 'stopped'],
    [{ status: null, signal: null, error: new Error('ETIMEDOUT') }, 'stopped'],
    [{ status: 126, signal: null }, 'stopped'],
    [{ status: 127, signal: null }, 'stopped'],
    [{ status: 137, signal: null }, 'stopped'],
  ];
  for (const [result, expected] of cases) assert.equal(outcomeOf(result), expected, JSON.stringify(result));
});

test('the command takes the test files quoted for the shell', () => {
  assert.equal(commandFor('flutter test {tests}', ['test/a_test.dart', "test/it's here_test.dart"]), "flutter test 'test/a_test.dart' 'test/it'\\''s here_test.dart'");
  assert.equal(commandFor('npm test', ['a.test.js']), 'npm test');
});

test('the verdict is lost when the merged tests miss a fault the old tests caught, and not shown when the old tests caught none', () => {
  const [one, two] = [{ file: 'a', line: 1 }, { file: 'a', line: 2 }];
  assert.equal(verdict([one, two], [one, two], [one, two]).exit, NOTHING_LOST);
  assert.deepEqual(verdict([one, two], [one, two], [one]), { exit: LOST, lost: [two], reason: null });
  assert.equal(verdict([one, two], [], []).exit, NOT_SHOWN);
  assert.equal(verdict([], [], []).exit, NOT_SHOWN);
});

test('the arguments name a verb with what it needs, or are refused', () => {
  assert.deepEqual(parseArguments(['list', 'src/a.py', 'src/b.py']), { verb: 'list', files: ['src/a.py', 'src/b.py'] });
  assert.deepEqual(parseArguments(['prove', '--run', 'npm test {tests}', '--base', 'HEAD~1', '--files', 'a.py', 'b.py', '--most', '4']), {
    verb: 'prove', base: 'HEAD~1', files: ['a.py', 'b.py'], most: 4, timeout: 600, run: 'npm test {tests}',
  });
  for (const refused of [[], ['list'], ['prove'], ['prove', '--run', 'x', '--most', '0'], ['prove', '--run', 'x', 'stray'], ['merge']]) {
    assert.equal(parseArguments(refused), null, refused.join(' '));
  }
});

function shellWords(command) {
  return [...command.matchAll(/'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2]);
}

test('every test-homes command and flag the standard names is one the tool takes', () => {
  const spans = readFileSync(STANDARD, 'utf8')
    .split('\n')
    .filter((line) => line.includes('test-homes.mjs'))
    .flatMap((line) => [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]));
  const commands = spans.filter((span) => span.includes('test-homes.mjs')).map((span) => shellWords(span.slice(span.indexOf('test-homes.mjs') + 'test-homes.mjs'.length)));
  const flags = spans.filter((span) => span.startsWith('--')).map((span) => shellWords(span));
  assert.deepEqual(commands.map((words) => words[0]).sort(), ['list', 'prove']);
  for (const words of commands) assert.notEqual(parseArguments(words), null, words.join(' '));
  assert.ok(flags.length >= 2);
  for (const words of flags) assert.notEqual(parseArguments(['prove', '--run', 'x', words[0], words[1] ?? 'value']), null, words.join(' '));
});

test('list prints each existing test file of a product file with its tests', (t) => {
  const repo = signs(t);
  const { code, out } = run(repo, 'list', 'src/classify.mjs', 'src/absent.mjs');
  assert.equal(code, 0);
  assert.match(out, /src\/classify\.mjs\n {2}test\/classify\.test\.mjs {2}\(named for it; 3 tests\)\n {4}- a negative number\n/);
  assert.match(out, /src\/absent\.mjs\n {2}no existing test file is named for it or refers to it/);
});

test('prove passes a merge that keeps every row and fails one that drops a row, uncommitted or committed, and never touches the tree', (t) => {
  const cases = [
    [EVERY_ROW, false, NOTHING_LOST, KEPT],
    [WITHOUT_ZERO, false, LOST, DROPPED],
    [EVERY_ROW, true, NOTHING_LOST, KEPT],
    [WITHOUT_ZERO, true, LOST, DROPPED],
  ];
  for (const [rows, committed, expected, said] of cases) {
    const repo = signs(t);
    put(repo.root, 'test/classify.test.mjs', tableTest(rows));
    if (committed) git(repo.root, 'commit', '-q', '-am', 'merge');
    const { code, out } = untouched(repo, () => prove(repo, `${NODE} --test {tests}`, ...(committed ? ['--base', 'HEAD~1'] : [])));
    assert.equal(code, expected, out);
    assert.match(out, said);
  }
});

test('prove takes the files to plant faults in when the old tests name none it can find', (t) => {
  const repo = signs(t, BY_PARTS, 'test/signs.test.mjs');
  put(repo.root, 'test/signs.test.mjs', tableTest(WITHOUT_ZERO, BY_PARTS));
  const unnamed = untouched(repo, () => prove(repo, `${NODE} --test {tests}`));
  assert.equal(unnamed.code, NOT_SHOWN);
  assert.match(unnamed.out, /not shown: no fault could be planted in the files the old tests test; name them with --files/);
  const named = untouched(repo, () => prove(repo, `${NODE} --test {tests}`, '--files', 'src/classify.mjs'));
  assert.equal(named.code, LOST, named.out);
});

test('prove shows nothing, and says why, whenever it cannot compare', (t) => {
  const merged = (repo) => put(repo.root, 'test/classify.test.mjs', tableTest(EVERY_ROW));
  const cases = [
    ['no test changed', () => {}, `${NODE} --test {tests}`, [], /not shown: no test file differs from HEAD/],
    ['the merged tests fail', (repo) => put(repo.root, 'test/classify.test.mjs', tableTest([[0, 'nought']])), `${NODE} --test {tests}`, [], /not shown: the merged tests fail before any fault is planted/],
    ['product code changed too', (repo) => { merged(repo); put(repo.root, 'src/classify.mjs', PRODUCT.replace('positive', 'above zero')); }, `${NODE} --test {tests}`, [], /a merge changes test files only, and these also differ from HEAD: src\/classify\.mjs/],
    ['the command is not installed', merged, 'no-such-test-runner {tests}', [], /not shown: a run of the tests was stopped, timed out or could not start/],
    ['a run is killed', merged, 'kill -TERM $$', [], /not shown: a run of the tests was stopped, timed out or could not start/],
    ['a run outlasts the limit', merged, `${NODE} -e "setTimeout(() => {}, 20000)"`, ['--timeout', '0.5'], /not shown: a run of the tests was stopped, timed out or could not start/],
    ['a changed test cannot be read', (repo) => { merged(repo); chmodSync(join(repo.root, 'test/classify.test.mjs'), 0o000); }, `${NODE} --test {tests}`, [], /not shown: EACCES/],
  ];
  for (const [name, arrange, command, extra, said] of cases) {
    const repo = signs(t);
    arrange(repo);
    const { code, out } = prove(repo, command, ...extra);
    assert.equal(code, NOT_SHOWN, `${name}: ${out}`);
    assert.match(out, said, name);
    assert.deepEqual(readdirSync(repo.scratch), [], name);
  }
});

test('prove sees a fault planted in a Python file that an earlier run compiled', { skip: !HAS_PYTHON }, (t) => {
  const product = 'def classify(n):\n    if n == 5:\n        return "five"\n    if n == 0:\n        return "zero"\n    return "other"\n';
  const load = 'import sys, unittest\nsys.path.insert(0, "src")\nfrom classify import classify\n';
  const two = `${load}class C(unittest.TestCase):\n    def test_five(self): self.assertEqual(classify(5), "five")\n    def test_zero(self): self.assertEqual(classify(0), "zero")\n`;
  const one = `${load}class C(unittest.TestCase):\n    def test_all(self):\n        for given, expected in [(5, "five")]: self.assertEqual(classify(given), expected)\n`;
  const repo = repository(t, { 'src/classify.py': product, 'tests/__init__.py': '', 'tests/test_classify.py': two, '.gitignore': '__pycache__/\n' });
  put(repo.root, 'tests/test_classify.py', one);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PYTHON')));
  const result = spawnSync(process.execPath, [SCRIPT, 'prove', '--run', 'python3 -m unittest {tests}'], { cwd: repo.root, encoding: 'utf8', env: { ...env, TMPDIR: repo.scratch } });
  assert.equal(result.status, LOST, result.stdout);
  assert.match(result.stdout, /lost: the merged tests miss src\/classify\.py:4 \(== -> !=\)/);
});
