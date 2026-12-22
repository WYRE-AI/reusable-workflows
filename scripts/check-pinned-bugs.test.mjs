import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findExpectedFails, listTestFiles, scan, main } from './check-pinned-bugs.mjs';

const BT = String.fromCharCode(96);
const titles = (src) => findExpectedFails(src).map((f) => [f.callee, f.title, f.pinned]);

test('detects it.fails, test.fails and describe.fails with issue IDs', () => {
  assert.deepEqual(titles("it.fails('WYREAI-12: bug', () => {});\ntest.fails(\"broken #34\", () => {});\ndescribe.fails('x', () => {});"), [
    ['it.fails', 'WYREAI-12: bug', true],
    ['test.fails', 'broken #34', true],
    ['describe.fails', 'x', false],
  ]);
});

test('handles modifiers and .each', () => {
  assert.deepEqual(titles("it.concurrent.fails('WYREAI-7 c', () => {});\nit.fails.each([1, 2])('case %i #9', () => {});"), [
    ['it.fails', 'WYREAI-7 c', true],
    ['it.fails.each', 'case %i #9', true],
  ]);
});

test('.each table data does not count as the title', () => {
  const r = findExpectedFails("it.fails.each([{ id: 'WYREAI-1' }])('plain %s', () => {});");
  assert.equal(r.length, 1);
  assert.equal(r[0].title, 'plain %s');
  assert.equal(r[0].pinned, false);
});

test('template literal titles are read', () => {
  const r = findExpectedFails('it.fails(' + BT + 'WYREAI-8 tpl' + BT + ', () => {});');
  assert.equal(r[0].pinned, true);
});

test('ignores comments, strings and regex literals', () => {
  const src = [
    "// it.fails('commented', () => {})",
    "/* test.fails('block') */",
    "const s = \"it.fails('in string')\";",
    'const t = ' + BT + "it.fails('in template')" + BT + ';',
    'const re = /it\\.fails\\(/;',
    "it('mentions it.fails in a normal title', () => {});",
  ].join('\n');
  assert.deepEqual(findExpectedFails(src), []);
});

test('a dynamic title cannot be pinned', () => {
  const r = findExpectedFails('it.fails(dynamicTitle, () => {});');
  assert.equal(r[0].title, null);
  assert.equal(r[0].pinned, false);
});

test('issue match is case-insensitive and does not match HTML entities', () => {
  assert.equal(findExpectedFails("it.fails('wyreai-99 lower', () => {})")[0].pinned, true);
  assert.equal(findExpectedFails("it.fails('entity &#39; only', () => {})")[0].pinned, false);
});

test('reports line numbers', () => {
  const r = findExpectedFails("\n\nit.fails(\n  'WYREAI-1 multi',\n  () => {},\n);");
  assert.equal(r[0].line, 3);
});

test('scan walks test files and skips node_modules and dist', () => {
  const root = mkdtempSync(join(tmpdir(), 'pinned-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'node_modules'));
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'src', 'a.test.ts'), "it.fails('WYREAI-1 a', () => {});");
  writeFileSync(join(root, 'src', 'b.spec.js'), "test.fails('unpinned', () => {});");
  writeFileSync(join(root, 'src', 'helper.ts'), "it.fails('not a test file', () => {});");
  writeFileSync(join(root, 'node_modules', 'x.test.js'), "it.fails('dep', () => {});");
  writeFileSync(join(root, 'dist', 'a.test.js'), "it.fails('built', () => {});");
  assert.deepEqual(listTestFiles(root).map((f) => f.slice(root.length + 1)), ['src/a.test.ts', 'src/b.spec.js']);
  const res = scan(root);
  assert.equal(res.length, 2);
  const out = join(root, 'summary.md');
  assert.equal(main(['--root', root, '--summary', out]), 1);
  const md = readFileSync(out, 'utf8');
  assert.match(md, /UNPINNED/);
  assert.match(md, /WYREAI-1/);
});

test('main exits 0 when all expected-fail tests are pinned or none exist', () => {
  const root = mkdtempSync(join(tmpdir(), 'pinned-ok-'));
  writeFileSync(join(root, 'a.test.ts'), "it.fails('WYREAI-2 ok', () => {}); it('normal', () => {});");
  assert.equal(main(['--root', root, '--summary', '']), 0);
  const empty = mkdtempSync(join(tmpdir(), 'pinned-empty-'));
  assert.equal(main(['--root', empty, '--summary', '']), 0);
  assert.equal(main(['--nope']), 1);
});
