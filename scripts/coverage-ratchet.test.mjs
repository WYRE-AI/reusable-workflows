import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compare, readTotals, parseArgs, main, renderTable } from './coverage-ratchet.mjs';

const dir = mkdtempSync(join(tmpdir(), 'ratchet-'));
function summary(name, t, extra = {}) {
  const total = {};
  for (const [m, pct] of Object.entries(t)) total[m] = { total: 100, covered: pct, skipped: 0, pct };
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify({ total, ...extra }));
  return p;
}
const all = (v) => ({ lines: v, statements: v, functions: v, branches: v });

test('equal coverage passes', () => {
  const r = compare(all(80), all(80));
  assert.equal(r.ok, true);
  assert.equal(r.rows.length, 4);
});

test('improvement passes', () => {
  assert.equal(compare(all(90), all(80)).ok, true);
});

test('drop on one metric fails and names it', () => {
  const cur = { ...all(80), branches: 79.5 };
  const r = compare(cur, all(80));
  assert.equal(r.ok, false);
  assert.deepEqual(r.rows.filter((x) => !x.ok).map((x) => x.metric), ['branches']);
});

test('tolerance allows a small drop but not a larger one', () => {
  assert.equal(compare(all(79.5), all(80), 0.5).ok, true);
  assert.equal(compare(all(79.49), all(80), 0.5).ok, false);
});

test('floating point noise does not fail equal values', () => {
  assert.equal(compare(all(0.1 + 0.2), all(0.3)).ok, true);
});

test('readTotals reads pct and treats Unknown as 100', () => {
  const p = summary('u.json', { lines: 50, statements: 50, functions: 50 });
  const j = JSON.parse(readFileSync(p, 'utf8'));
  j.total.branches = { pct: 'Unknown' };
  writeFileSync(p, JSON.stringify(j));
  assert.deepEqual(readTotals(p), { lines: 50, statements: 50, functions: 50, branches: 100 });
});

test('readTotals rejects files without a total block', () => {
  const p = join(dir, 'bad.json');
  writeFileSync(p, '{"foo": 1}');
  assert.throws(() => readTotals(p), /no "total" block/);
  assert.throws(() => readTotals(join(dir, 'missing.json')), /cannot read/);
});

test('parseArgs validates input', () => {
  assert.throws(() => parseArgs([]), /--current is required/);
  assert.throws(() => parseArgs(['--current', 'a']), /--baseline/);
  assert.throws(() => parseArgs(['--current', 'a', '--baseline', 'b', '--tolerance', '-1']), /tolerance/);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
  assert.equal(parseArgs(['--current', 'a', '--baseline', 'b']).tolerance, 0);
});

test('main writes the delta table and exits 1 on regression', () => {
  const base = summary('base.json', all(80));
  const pr = summary('pr.json', { ...all(80), lines: 75 });
  const out = join(dir, 'step-summary.md');
  writeFileSync(out, '');
  assert.equal(main(['--current', pr, '--baseline', base, '--summary', out, '--baseline-label', 'main@abc1234']), 1);
  const md = readFileSync(out, 'utf8');
  assert.match(md, /\| lines \| 80\.00% \| 75\.00% \| -5\.00 \| REGRESSION \|/);
  assert.match(md, /Baseline: main@abc1234/);
  assert.match(md, /\*\*FAIL:\*\* coverage dropped on lines\./);
});

test('main exits 0 when nothing dropped', () => {
  const base = summary('base2.json', all(80));
  const pr = summary('pr2.json', all(81));
  assert.equal(main(['--current', pr, '--baseline', base, '--summary', '']), 0);
});

test('main passes with a note when the baseline is missing', () => {
  const pr = summary('pr3.json', all(10));
  const out = join(dir, 'missing.md');
  assert.equal(main(['--current', pr, '--baseline-missing', '--summary', out]), 0);
  assert.match(readFileSync(out, 'utf8'), /PASS \(no baseline\)/);
});

test('main fails when the PR summary is missing', () => {
  assert.equal(main(['--current', join(dir, 'nope.json'), '--baseline-missing', '--summary', '']), 1);
});

test('renderTable marks ok rows', () => {
  const { rows } = compare(all(80), all(80));
  assert.match(renderTable(rows), /PASS/);
});
