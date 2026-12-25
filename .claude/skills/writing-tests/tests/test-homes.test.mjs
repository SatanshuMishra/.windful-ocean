import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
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
  namedFor,
  parseArguments,
  plant,
  refersTo,
  spread,
  testNames,
  verdict,
} from '../test-homes.mjs';

const SCRIPT = fileURLToPath(new URL('../test-homes.mjs', import.meta.url));
const STANDARD = fileURLToPath(new URL('../SKILL.md', import.meta.url));

const PRODUCT = [
  'export function classify(n) {',
  "  if (n < 0) return 'negative';",
  "  if (n === 0) return 'zero';",
  "  return 'positive';",
  '}',
  '',
].join('\n');

const THREE_TESTS = [
  "import { test } from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { classify } from '../src/classify.mjs';",
  "test('a negative number', () => assert.equal(classify(-1), 'negative'));",
  "test('zero', () => assert.equal(classify(0), 'zero'));",
  "test('a positive number', () => assert.equal(classify(1), 'positive'));",
  '',
].join('\n');

function tableTest(rows) {
  return [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { classify } from '../src/classify.mjs';",
    `const ROWS = ${JSON.stringify(rows)};`,
    "test('classify names the sign of a number', () => {",
    '  for (const [given, expected] of ROWS) assert.equal(classify(given), expected);',
    '});',
    '',
  ].join('\n');
}

const EVERY_ROW = [[-1, 'negative'], [0, 'zero'], [1, 'positive']];
const WITHOUT_ZERO = [[-1, 'negative'], [1, 'positive']];

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

function put(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), 'test-homes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(root, 'src/classify.mjs', PRODUCT);
  put(root, 'test/classify.test.mjs', THREE_TESTS);
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'start');
  return root;
}

function run(root, ...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' });
  return { code: result.status, out: result.stdout };
}

function prove(root, ...extra) {
  return run(root, 'prove', '--run', `${JSON.stringify(process.execPath)} --test {tests}`, ...extra);
}

function fingerprint(root) {
  const hash = createHash('sha256');
  for (const path of ['src/classify.mjs', 'test/classify.test.mjs']) hash.update(readFileSync(join(root, path)));
  return hash.digest('hex') + readdirSync(join(root, 'test')).join(',');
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

test('a test refers to a product file by its path, its folder and name, or its file name', () => {
  const cases = [
    ["import '../../lib/ui/login_field.dart';", 'lib/ui/login_field.dart', true],
    ['from tool.drive import step', 'pipeline/tool/drive.py', true],
    ["require('./drive.py')", 'tool/drive.py', true],
    ["import { x } from './overdrive.py'", 'tool/drive.py', false],
    ["import x from './index.js'", 'src/index.js', false],
  ];
  for (const [text, product, expected] of cases) assert.equal(refersTo(text, product), expected, `${text} to ${product}`);
});

test('the tests of a file are read by the patterns of its language', () => {
  const cases = [
    ['tests/test_a.py', 'def test_one(self):\n    pass\nasync def test_two():\n    pass\ndef helper():\n    pass\n', ['test_one', 'test_two']],
    ['test/a_test.dart', "test('adds', () {});\ntestWidgets(\"shows a field\", (t) async {});\n", ['adds', 'shows a field']],
    ['src/a.test.ts', "it('adds', () => {});\ntest.each([1, 2])('doubles %i', (n) => {});\ndescribe('x', () => {});\n", ['adds', 'doubles %i']],
    ['pkg/a_test.go', 'func TestAdds(t *testing.T) {}\nfunc helper() {}\n', ['TestAdds']],
    ['spec/a_spec.rb', "it 'adds' do\nend\n", null],
  ];
  for (const [path, text, expected] of cases) assert.deepEqual(testNames(text, path), expected, path);
});

test('the homes of a product file are the tests named for it, then the ones that refer to it', () => {
  const tests = [
    { path: 'test/flow.test.mjs', text: "import { classify } from '../src/classify.mjs';\ntest('a flow', () => {});\n" },
    { path: 'test/classify.test.mjs', text: THREE_TESTS },
    { path: 'test/other.test.mjs', text: "test('unrelated', () => {});\n" },
  ];
  assert.deepEqual(homesOf('src/classify.mjs', tests), [
    { path: 'test/classify.test.mjs', relation: 'named for it', names: ['a negative number', 'zero', 'a positive number'] },
    { path: 'test/flow.test.mjs', relation: 'refers to it', names: ['a flow'] },
  ]);
});

test('a line yields the faults its operators allow, and none inside a string or a comment', () => {
  const cases = [
    ["  if (n < 0) return 'negative';", ['< -> <=', 'number +1']],
    ["  if (n === 0) return 'zero';", ['=== -> !==', 'number +1']],
    ['    return a and b', ['and -> or']],
    ["  const text = 'a < b and 1';", []],
    ['  // if (n < 0) return;', []],
    ['  # count = 1', []],
  ];
  for (const [line, expected] of cases) assert.deepEqual(faultsOfLine(line).map((fault) => fault.op), expected, line);
});

test('a file gives one fault a line, a planted fault changes only that line, and a moved line is not planted', () => {
  const faults = faultsOfFile('src/classify.mjs', PRODUCT);
  assert.deepEqual(faults.map((fault) => [fault.line, fault.op]), [[2, '< -> <='], [3, '=== -> !==']]);
  assert.equal(plant(PRODUCT, faults[0]), PRODUCT.replace('n < 0', 'n <= 0'));
  assert.equal(plant(PRODUCT.replace('export', 'export default'), { ...faults[0], line: 1 }), null);
  assert.deepEqual(faultsOfFile('docs/notes.md', 'a < b\n'), []);
});

test('faults are shared across files and taken evenly along each file', () => {
  const numbered = (file, count) => Array.from({ length: count }, (unused, index) => ({ file, line: index + 1 }));
  const lines = (faults) => faults.map((fault) => `${fault.file}:${fault.line}`);
  assert.deepEqual(lines(spread({ a: numbered('a', 8), b: numbered('b', 2) }, 6)), ['a:1', 'a:3', 'a:6', 'b:1', 'b:2']);
  assert.deepEqual(lines(spread({ a: numbered('a', 3), b: [] }, 12)), ['a:1', 'a:2', 'a:3']);
  assert.deepEqual(spread({}, 12), []);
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

test('list prints each existing test file of a product file with its tests', (t) => {
  const root = repository(t);
  const { code, out } = run(root, 'list', 'src/classify.mjs', 'src/absent.mjs');
  assert.equal(code, 0);
  assert.match(out, /src\/classify\.mjs\n {2}test\/classify\.test\.mjs {2}\(named for it; 3 tests\)\n {4}- a negative number\n/);
  assert.match(out, /src\/absent\.mjs\n {2}no existing test file is named for it or refers to it/);
});

test('prove passes a merge that keeps every row, fails one that drops a row, and leaves the tree as it was', (t) => {
  const root = repository(t);
  const cases = [
    [tableTest(EVERY_ROW), NOTHING_LOST, /tests in the changed files: 3 before, 1 after\n.*the old tests caught 2; the merged tests caught 2 of those\nnothing lost/s],
    [tableTest(WITHOUT_ZERO), LOST, /the merged tests caught 1 of those\nlost: the merged tests miss src\/classify\.mjs:2 \(< -> <=\)\n$/],
  ];
  for (const [merged, expected, said] of cases) {
    put(root, 'test/classify.test.mjs', merged);
    const before = fingerprint(root);
    const { code, out } = prove(root);
    assert.equal(code, expected, out);
    assert.match(out, said);
    assert.equal(fingerprint(root), before);
  }
});

test('prove shows nothing when product code changed too, when no test changed, or when the merged tests fail as they stand', (t) => {
  const root = repository(t);
  assert.match(prove(root).out, /not shown: no test file differs from HEAD/);
  put(root, 'test/classify.test.mjs', tableTest([[0, 'nought']]));
  const failing = prove(root);
  assert.equal(failing.code, NOT_SHOWN);
  assert.match(failing.out, /not shown: the merged tests fail before any fault is planted/);
  put(root, 'test/classify.test.mjs', tableTest(EVERY_ROW));
  put(root, 'src/classify.mjs', PRODUCT.replace('positive', 'above zero'));
  const mixed = prove(root);
  assert.equal(mixed.code, NOT_SHOWN);
  assert.match(mixed.out, /a merge changes test files only, and these also differ from HEAD: src\/classify\.mjs/);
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
