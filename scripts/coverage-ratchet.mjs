#!/usr/bin/env node
// Coverage ratchet: fail when a PR's Vitest coverage drops below the base
// (main) baseline on any of lines, statements, functions or branches.
//
// Usage:
//   node coverage-ratchet.mjs --current <coverage-summary.json> \
//        (--baseline <coverage-summary.json> | --baseline-missing) \
//        [--tolerance <pct>] [--baseline-label <text>] [--summary <file>]
//
// --baseline-missing means the base ref has no coverage summary (for example
// the base predates coverage). The ratchet then passes and says so, because
// there is nothing to compare against.
//
// Exit codes: 0 = no regression, 1 = regression or invalid input.
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const METRICS = ['lines', 'statements', 'functions', 'branches'];

export function parseArgs(argv) {
  const opts = { tolerance: 0, baselineMissing: false, summary: process.env.GITHUB_STEP_SUMMARY || '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(a + ' needs a value');
      return argv[++i];
    };
    switch (a) {
      case '--current': opts.current = next(); break;
      case '--baseline': opts.baseline = next(); break;
      case '--baseline-missing': opts.baselineMissing = true; break;
      case '--tolerance': opts.tolerance = Number(next()); break;
      case '--baseline-label': opts.baselineLabel = next(); break;
      case '--summary': opts.summary = next(); break;
      default: throw new Error('unknown argument: ' + a);
    }
  }
  if (!opts.current) throw new Error('--current is required');
  if (!opts.baseline && !opts.baselineMissing) throw new Error('--baseline or --baseline-missing is required');
  if (!Number.isFinite(opts.tolerance) || opts.tolerance < 0) throw new Error('--tolerance must be a number >= 0');
  return opts;
}

/** Read the 'total' block of a Vitest/Istanbul json-summary file. */
export function readTotals(file) {
  let json;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error('cannot read coverage summary ' + file + ': ' + err.message);
  }
  const total = json && json.total;
  if (!total || typeof total !== 'object') throw new Error(file + ': no "total" block (is this a json-summary report?)');
  const out = {};
  for (const m of METRICS) {
    const pct = total[m] && total[m].pct;
    // Istanbul writes "Unknown" when a metric has zero items; treat as 100.
    if (pct === 'Unknown') { out[m] = 100; continue; }
    if (typeof pct !== 'number' || !Number.isFinite(pct)) throw new Error(file + ': total.' + m + '.pct is missing or not a number');
    out[m] = pct;
  }
  return out;
}

/**
 * Compare PR totals with baseline totals.
 * Returns { rows: [{ metric, base, current, delta, ok }], ok }.
 */
export function compare(current, baseline, tolerance = 0) {
  const rows = METRICS.map((metric) => {
    const base = baseline[metric];
    const cur = current[metric];
    const delta = cur - base;
    // Small epsilon so binary floating point noise never fails an equal value.
    const ok = cur + 1e-9 >= base - tolerance;
    return { metric, base, current: cur, delta, ok };
  });
  return { rows, ok: rows.every((r) => r.ok) };
}

const fmt = (n) => n.toFixed(2) + '%';
const fmtDelta = (n) => (n > 0 ? '+' : '') + n.toFixed(2);

export function renderTable(rows, { baselineLabel = 'base', tolerance = 0 } = {}) {
  const lines = [
    '## Coverage ratchet',
    '',
    'Baseline: ' + baselineLabel + '. Tolerance: ' + tolerance + ' percentage point(s).',
    '',
    '| Metric | Base | PR | Delta (pp) | Result |',
    '| --- | ---: | ---: | ---: | --- |',
  ];
  for (const r of rows) {
    lines.push('| ' + r.metric + ' | ' + fmt(r.base) + ' | ' + fmt(r.current) + ' | ' + fmtDelta(r.delta) + ' | ' + (r.ok ? 'ok' : 'REGRESSION') + ' |');
  }
  const bad = rows.filter((r) => !r.ok).map((r) => r.metric);
  lines.push('');
  lines.push(bad.length ? '**FAIL:** coverage dropped on ' + bad.join(', ') + '.' : '**PASS:** no coverage metric dropped.');
  return lines.join('\n') + '\n';
}

export function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error('coverage-ratchet: ' + err.message);
    return 1;
  }
  const write = (text) => {
    process.stdout.write(text);
    if (opts.summary) {
      try { appendFileSync(opts.summary, text + '\n'); } catch (err) { console.error('coverage-ratchet: cannot write summary: ' + err.message); }
    }
  };
  try {
    const current = readTotals(opts.current);
    if (!opts.baseline || opts.baselineMissing) {
      const text = [
        '## Coverage ratchet',
        '',
        'PR coverage: lines ' + fmt(current.lines) + ', statements ' + fmt(current.statements) + ', functions ' + fmt(current.functions) + ', branches ' + fmt(current.branches) + '.',
        '',
        '**PASS (no baseline):** the base ref produced no coverage summary, so there is nothing to compare against. Later PRs are compared against this branch once it is on the base.',
        '',
      ].join('\n');
      write(text);
      return 0;
    }
    const baseline = readTotals(opts.baseline);
    const { rows, ok } = compare(current, baseline, opts.tolerance);
    write(renderTable(rows, { baselineLabel: opts.baselineLabel || opts.baseline, tolerance: opts.tolerance }));
    return ok ? 0 : 1;
  } catch (err) {
    console.error('coverage-ratchet: ' + err.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
