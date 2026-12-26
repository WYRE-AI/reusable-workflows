import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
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

test('regex literal after a control-flow condition is not scanned as code', () => {
  assert.deepEqual(findExpectedFails("if (enabled) /it.fails('plain')/.test(text);"), []);
  assert.deepEqual(findExpectedFails("while (more()) /test.fails('plain')/.test(text);"), []);
  assert.deepEqual(findExpectedFails("for (const x of xs) /describe.fails('plain')/.test(x);"), []);
  // Division after a call is still division, and later code is still scanned.
  assert.deepEqual(titles("const half = total() / 2; it.fails('WYREAI-1 after division', () => {});"), [
    ['it.fails', 'WYREAI-1 after division', true],
  ]);
});

test('only it/test/describe expected-fail calls are checked', () => {
  assert.deepEqual(findExpectedFails("validator.fails('invalid');"), []);
  assert.deepEqual(findExpectedFails("obj.it.fails('not a test');"), []);
  assert.deepEqual(findExpectedFails("helpers.test.fails('not a test');"), []);
  assert.deepEqual(titles("it.concurrent.fails('WYREAI-7 c', () => {}); test.fails.each([1])('WYREAI-8 %i', () => {});"), [
    ['it.fails', 'WYREAI-7 c', true],
    ['test.fails.each', 'WYREAI-8 %i', true],
  ]);
});

test('a dynamic title is never pinned, even if it contains an issue ID', () => {
  for (const src of [
    "it.fails(false ? 'WYREAI-1' : 'plain', () => {});",
    "it.fails('WYREAI-1' + suffix, () => {});",
    "it.fails(titleFor('WYREAI-1'), () => {});",
    "it.fails(dynamicTitle, () => {});",
    "it.fails.each([1])(cond ? 'WYREAI-2' : 'plain', () => {});",
  ]) {
    const r = findExpectedFails(src);
    assert.equal(r.length, 1, src);
    assert.equal(r[0].title, null, src);
    assert.equal(r[0].pinned, false, src);
  }
  assert.equal(findExpectedFails("it.fails('WYREAI-1: bug', () => {})")[0].pinned, true);
});

test('a member call named if/while/for is not a control-flow condition', () => {
  for (const src of [
    "const ratio = counts.if(flag) / 2; it.fails('plain', () => {}); const re = /x/;",
    "const ratio = counts?.if(flag) / 2; it.fails('plain', () => {}); const re = /x/;",
    "const ratio = counts.while(flag) / 2; test.fails('plain', () => {}); const re = /x/;",
  ]) {
    const r = findExpectedFails(src);
    assert.equal(r.length, 1, src);
    assert.equal(r[0].pinned, false, src);
  }
  // Real control-flow conditions still allow a regex right after them.
  assert.deepEqual(findExpectedFails("if (enabled) /it.fails('plain')/.test(text);"), []);
});

test('a template literal title with interpolation is not statically pinned', () => {
  const bt = String.fromCharCode(96);
  const dynamic = 'it.fails(' + bt + 'case ' + '$' + '{ids.WYREAI - 1}' + bt + ', () => {});';
  const r = findExpectedFails(dynamic);
  assert.equal(r.length, 1);
  assert.equal(r[0].title, null);
  assert.equal(r[0].pinned, false);
  const staticTpl = 'it.fails(' + bt + 'WYREAI-8 static template' + bt + ', () => {});';
  assert.equal(findExpectedFails(staticTpl)[0].pinned, true);
});

test('an escaped interpolation marker in a static template title stays pinned', () => {
  const bt = String.fromCharCode(96);
  const bs = String.fromCharCode(92);
  const r = findExpectedFails('it.fails(' + bt + 'WYREAI-8: literal ' + bs + '${name}' + bt + ', () => {});');
  assert.equal(r.length, 1);
  assert.equal(r[0].pinned, true);
  const dyn = findExpectedFails('it.fails(' + bt + 'case ' + '${name}' + bt + ', () => {});');
  assert.equal(dyn[0].pinned, false);
  // Escaped backslash followed by interpolation is still interpolation.
  const dyn2 = findExpectedFails('it.fails(' + bt + 'WYREAI-8 ' + bs + bs + '${name}' + bt + ', () => {});');
  assert.equal(dyn2[0].pinned, false);
});

test('JavaScript escapes in titles are decoded before matching issue IDs', () => {
  const bs = String.fromCharCode(92);
  assert.equal(findExpectedFails("it.fails('" + bs + "u0057YREAI-9 escaped', () => {})")[0].pinned, true);
  assert.equal(findExpectedFails("it.fails('WYREAI-" + bs + "u0039 hex', () => {})")[0].issues[0], 'WYREAI-9');
  assert.equal(findExpectedFails("it.fails('" + bs + "x57YREAI-3', () => {})")[0].pinned, true);
});

test('the scan does not follow symlinks outside the root, and missing requested paths fail', () => {
  const outside = mkdtempSync(join(tmpdir(), 'pinned-outside-'));
  writeFileSync(join(outside, 'leak.test.ts'), "it.fails('unpinned outside', () => {});");
  const root = mkdtempSync(join(tmpdir(), 'pinned-links-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.test.ts'), "it.fails('WYREAI-1 ok', () => {});");
  symlinkSync(outside, join(root, 'linked-dir'));
  symlinkSync(join(outside, 'leak.test.ts'), join(root, 'linked.test.ts'));
  symlinkSync(join(root, 'src'), join(root, 'inside-link'));
  const res = scan(root);
  assert.equal(res.some((r) => /outside/.test(r.title ?? '')), false);
  assert.equal(res.length, 1); // src/a.test.ts, reached once (directly or via the inside symlink)
  assert.equal(main(['--root', root, '--summary', '']), 0);
  assert.equal(main(['--root', root, '--summary', '', 'does-not-exist']), 1);
  assert.equal(main(['--root', root, '--summary', '', outside]), 1);
});

test('an explicit path outside the root is never listed or scanned', () => {
  const outside = mkdtempSync(join(tmpdir(), 'pinned-outside2-'));
  const outsideFile = join(outside, 'a.test.ts');
  writeFileSync(outsideFile, "it.fails('WYREAI-5 outside', () => {});");
  const root = mkdtempSync(join(tmpdir(), 'pinned-root2-'));
  writeFileSync(join(root, 'a.test.ts'), "it.fails('WYREAI-1 ok', () => {});");
  symlinkSync(outsideFile, join(root, 'out-link.test.ts'));
  for (const p of [outsideFile, outside, 'out-link.test.ts']) {
    const missing = [];
    const files = listTestFiles(root, [p], missing);
    assert.deepEqual(files, [], p);
    assert.equal(missing.length, 1, p);
    assert.deepEqual(scan(root, [p]), [], p);
    assert.equal(main(['--root', root, '--summary', '', p]), 1, p);
  }
  // A symlink inside the root that resolves inside the root is still scanned.
  symlinkSync(join(root, 'a.test.ts'), join(root, 'in-link.test.ts'));
  assert.deepEqual(listTestFiles(root, ['in-link.test.ts']).map((f) => f.slice(root.length + 1)), ['in-link.test.ts']);
});

test('an explicitly requested dangling symlink fails, incidental ones are skipped', () => {
  const root = mkdtempSync(join(tmpdir(), 'pinned-dangling-'));
  writeFileSync(join(root, 'a.test.ts'), "it.fails('WYREAI-1 ok', () => {});");
  symlinkSync(join(root, 'does-not-exist.test.ts'), join(root, 'dangling.test.ts'));
  const missing = [];
  assert.deepEqual(listTestFiles(root, ['dangling.test.ts'], missing), []);
  assert.deepEqual(missing, ['dangling.test.ts']);
  assert.equal(main(['--root', root, '--summary', '', 'dangling.test.ts']), 1);
  // Walking the directory skips the dangling symlink and succeeds.
  assert.equal(main(['--root', root, '--summary', '']), 0);
});
