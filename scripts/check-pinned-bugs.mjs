#!/usr/bin/env node
// Pinned expected-fail ("xfail") bug tests.
//
// A known bug is encoded as a Vitest expected-fail test whose title cites the
// tracking issue:
//
//   it.fails('WYREAI-1234: list returns duplicates', async () => { ... });
//
// Vitest fails the run with "Expect test to fail" the moment the body starts
// passing, so the pinned test tells you when the bug is fixed. This script
// adds the other half: every '.fails(' test must cite a tracking issue
// (WYREAI-<number> or #<number>), otherwise CI fails. It also prints a table
// of all active pinned bugs.
//
// Usage:
//   node check-pinned-bugs.mjs [--root <dir>] [--summary <file>] [paths...]
//
// Default paths: the root directory, scanned recursively for
// *.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}. node_modules, dist, build,
// coverage and .git are skipped.
//
// Exit codes: 0 = every expected-fail test is pinned, 1 = unpinned or invalid.
import { appendFileSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const BT = String.fromCharCode(96);

export const ISSUE_RE = /\bWYREAI-\d+\b|(?:^|[^\w&])#\d+\b/i;
const TEST_FILE_RE = /\.(test|spec)\.(js|mjs|cjs|ts|mts|cts|jsx|tsx)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', '.reusable-workflows']);
// Modifiers that can sit between the callee and '.fails' or after it.
const TEST_ROOTS = new Set(['it', 'test', 'describe']);
const MODIFIERS = new Set(['concurrent', 'sequential', 'skip', 'only', 'todo', 'shuffle']);

export function parseArgs(argv) {
  const opts = { root: process.cwd(), paths: [], summary: process.env.GITHUB_STEP_SUMMARY || '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') opts.root = argv[++i];
    else if (a === '--summary') opts.summary = argv[++i];
    else if (a.startsWith('--')) throw new Error('unknown argument: ' + a);
    else opts.paths.push(a);
  }
  if (opts.root === undefined) throw new Error('--root needs a value');
  return opts;
}

const insideRoot = (rootReal, p) => {
  const rel = relative(rootReal, p);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};

/**
 * List test files under root. Symlinks are followed only when their real
 * target stays inside the real root, so the scan never leaves the checkout.
 * Requested paths that do not exist are returned in 'missing'.
 */
export function listTestFiles(root, paths = [], missing = []) {
  const out = [];
  let rootReal;
  try { rootReal = realpathSync(root); } catch { rootReal = resolve(root); }
  const seenDirs = new Set();
  const visit = (p) => {
    let lst;
    try { lst = lstatSync(p); } catch { return false; }
    let st = lst;
    if (lst.isSymbolicLink()) {
      let real;
      try { real = realpathSync(p); st = statSync(real); } catch { return true; }
      if (!insideRoot(rootReal, real)) return true;
    }
    if (st.isDirectory()) {
      let real;
      try { real = realpathSync(p); } catch { return true; }
      if (seenDirs.has(real)) return true;
      seenDirs.add(real);
      for (const name of readdirSync(p).sort()) {
        if (SKIP_DIRS.has(name)) continue;
        visit(join(p, name));
      }
    } else if (st.isFile() && TEST_FILE_RE.test(p)) {
      out.push(p);
    }
    return true;
  };
  for (const p of paths.length ? paths : [root]) {
    const target = resolve(root, p);
    // Validate an explicitly requested path BEFORE visiting it, so a file
    // outside the root is never read. Missing paths and dangling symlinks
    // are recorded so the caller fails instead of scanning nothing.
    let real;
    try {
      real = realpathSync(target);
    } catch {
      missing.push(p);
      continue;
    }
    if (!insideRoot(rootReal, real)) {
      missing.push(p + ' (resolves outside the root)');
      continue;
    }
    visit(target);
  }
  return [...new Set(out)].sort();
}

/**
 * Decode one JavaScript string escape starting at src[j] (src[j] === '\\').
 * Returns [decoded, nextIndex]. Unknown escapes decode to the escaped char.
 */
function decodeEscape(src, j) {
  const e = src[j + 1];
  if (e === undefined) return ['', j + 1];
  const simple = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' };
  if (e === '\n') return ['', j + 2]; // line continuation
  if (e === '\r') return ['', src[j + 2] === '\n' ? j + 3 : j + 2];
  if (e === 'x' && /^[0-9a-fA-F]{2}$/.test(src.slice(j + 2, j + 4))) {
    return [String.fromCharCode(parseInt(src.slice(j + 2, j + 4), 16)), j + 4];
  }
  if (e === 'u') {
    if (src[j + 2] === '{') {
      const end = src.indexOf('}', j + 3);
      const hex = end > 0 ? src.slice(j + 3, end) : '';
      if (/^[0-9a-fA-F]{1,6}$/.test(hex) && parseInt(hex, 16) <= 0x10ffff) {
        return [String.fromCodePoint(parseInt(hex, 16)), end + 1];
      }
    } else if (/^[0-9a-fA-F]{4}$/.test(src.slice(j + 2, j + 6))) {
      return [String.fromCharCode(parseInt(src.slice(j + 2, j + 6), 16)), j + 6];
    }
    return ['u', j + 2];
  }
  if (Object.prototype.hasOwnProperty.call(simple, e)) return [simple[e], j + 2];
  return [e, j + 2];
}

/**
 * Tokenize JS/TS well enough to tell code from comments, strings, template
 * literals and regex literals. Returns tokens:
 *   { type: 'id'|'punct'|'string'|'template'|'regex'|'number', value, line }
 * Comments and whitespace are dropped. A template literal is one token whose
 * text includes the raw text of its interpolation expressions.
 */
export function tokenize(src) {
  const toks = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  // True when the ')' at idx closes the condition of if/while/for/with.
  const closesControlFlowCondition = (idx) => {
    let depth = 0;
    for (let k = idx; k >= 0; k--) {
      const t = toks[k];
      if (t.type !== 'punct') continue;
      if (t.value === ')' || t.value === ']' || t.value === '}') depth++;
      else if (t.value === '(' || t.value === '[' || t.value === '{') {
        depth--;
        if (depth === 0) {
          if (t.value !== '(') return false;
          const before = toks[k - 1];
          if (!(before && before.type === 'id' && /^(if|while|for|with)$/.test(before.value))) return false;
          // A member call such as counts.if(flag) or counts?.if(flag) is not control flow.
          const dot = toks[k - 2];
          if (dot && dot.type === 'punct' && dot.value === '.') return false;
          return true;
        }
      }
    }
    return false;
  };
  const regexAllowed = () => {
    const p = toks[toks.length - 1];
    if (!p) return true;
    if (p.type === 'punct') {
      // After ')' a '/' is division, except when ')' closes an if/while/for/with condition.
      if (p.value === ')') return closesControlFlowCondition(toks.length - 1);
      return !/^(\)|\]|\})$/.test(p.value);
    }
    if (p.type === 'id') return /^(return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/.test(p.value);
    return false;
  };
  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const startLine = line;
      let j = i + 1;
      let val = '';
      while (j < n && src[j] !== c) {
        if (src[j] === '\\') { const [d, nj] = decodeEscape(src, j); val += d; j = nj; continue; }
        if (src[j] === '\n') line++;
        val += src[j];
        j++;
      }
      toks.push({ type: 'string', value: val, line: startLine });
      i = j + 1;
      continue;
    }
    if (c === BT) {
      const startLine = line;
      let j = i + 1;
      let val = '';
      let depth = 0;
      let interpolated = false;
      while (j < n) {
        const d = src[j];
        if (depth === 0 && d === BT) break;
        // An escaped backslash or escaped '$' is literal text, not interpolation.
        if (d === '\\') { const [dec, nj] = decodeEscape(src, j); if (depth === 0) val += dec; else val += src.slice(j, nj); j = nj; continue; }
        if (depth === 0 && d === '$' && src[j + 1] === '{') { depth = 1; interpolated = true; val += '$' + '{'; j += 2; continue; }
        if (depth > 0 && d === '{') depth++;
        if (depth > 0 && d === '}') depth--;
        if (d === '\n') line++;
        val += d;
        j++;
      }
      toks.push({ type: 'template', value: val, line: startLine, interpolated });
      i = j + 1;
      continue;
    }
    if (c === '/' && regexAllowed()) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      let ok = false;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (src[j] === '/' && !inClass) { ok = true; break; }
        j++;
      }
      if (ok) {
        j++;
        while (j < n && /[a-z]/i.test(src[j])) j++;
        toks.push({ type: 'regex', value: src.slice(i, j), line: startLine });
        i = j;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(src[j])) j++;
      toks.push({ type: 'id', value: src.slice(i, j), line });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(src[j])) j++;
      toks.push({ type: 'number', value: src.slice(i, j), line });
      i = j;
      continue;
    }
    toks.push({ type: 'punct', value: c, line });
    i++;
  }
  return toks;
}

const isPunct = (t, v) => t && t.type === 'punct' && t.value === v;
const isId = (t, v) => t && t.type === 'id' && (v === undefined || t.value === v);

/** Index of the ')' matching the '(' at open, or -1. */
function matchParen(toks, open) {
  let depth = 0;
  for (let k = open; k < toks.length; k++) {
    if (isPunct(toks[k], '(') || isPunct(toks[k], '[') || isPunct(toks[k], '{')) depth++;
    else if (isPunct(toks[k], ')') || isPunct(toks[k], ']') || isPunct(toks[k], '}')) {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

/**
 * Find expected-fail tests in a source file.
 * Returns [{ line, callee, title, issues, pinned }].
 */
export function findExpectedFails(src) {
  const toks = tokenize(src);
  const found = [];
  for (let k = 0; k < toks.length; k++) {
    if (!(isPunct(toks[k], '.') && isId(toks[k + 1], 'fails'))) continue;
    // Must be a member access on a callee (it, test, describe, or a modifier chain).
    const before = toks[k - 1];
    if (!(isId(before) || isPunct(before, ')') || isPunct(before, ']'))) continue;

    // Walk back to the root callee name for reporting.
    // Chain identifiers are at k-1, k-3, ... ; the leftmost non-modifier one is the root callee.
    let callee = before && before.type === 'id' ? before.value : '(expression)';
    for (let b = k - 1; b >= 0; b -= 2) {
      if (!isId(toks[b])) break;
      if (!MODIFIERS.has(toks[b].value)) callee = toks[b].value;
      if (!(b >= 1 && isPunct(toks[b - 1], '.'))) break;
    }
    // Leftmost identifier of the chain, and whether it is itself a property (x.it.fails).
    let left = k - 1;
    while (left >= 2 && isPunct(toks[left - 1], '.') && isId(toks[left - 2])) left -= 2;
    const root = {
      name: isId(toks[left]) ? toks[left].value : '',
      isProperty: left >= 2 && (isPunct(toks[left - 1], '.') || isPunct(toks[left - 1], '?.')),
    };

    // Walk forward over modifiers: .fails.each(...)(...) or .fails.each tagged template.
    let p = k + 2;
    let isEach = false;
    while (isPunct(toks[p], '.') && isId(toks[p + 1])) {
      const mod = toks[p + 1].value;
      if (mod === 'each') {
        isEach = true;
        p += 2;
        if (isPunct(toks[p], '(')) {
          const e = matchParen(toks, p);
          if (e < 0) break;
          p = e + 1;
        } else if (toks[p] && toks[p].type === 'template') {
          p += 1;
        }
        continue;
      }
      if (MODIFIERS.has(mod)) { p += 2; continue; }
      break;
    }
    if (!isPunct(toks[p], '(')) continue; // e.g. a property named fails, not a call

    // Only it/test/describe (with modifier chains) define expected-fail tests.
    // Reject helpers such as validator.fails(...) and properties such as obj.it.fails(...).
    if (!TEST_ROOTS.has(root.name) || root.isProperty) continue;

    // Title: first string/template literal among the top-level arguments.
    // Title: the first argument must itself be a single string/template literal.
    // A dynamic expression (ternary, concatenation, call, identifier) is not a
    // statically known title, even if it contains a literal that cites an issue.
    let title = null;
    const first = toks[p + 1];
    const after = toks[p + 2];
    if (first && (first.type === 'string' || first.type === 'template') && (isPunct(after, ',') || isPunct(after, ')'))) {
      // A template literal with interpolation is computed at runtime; an issue ID
      // inside the expression may not appear in the rendered title.
      const interpolated = first.type === 'template' && first.interpolated === true;
      if (!interpolated) title = first.value;
    }
    const issues = title ? (title.match(new RegExp(ISSUE_RE.source, 'gi')) || []).map((s) => s.replace(/^[^W#]+/i, '')) : [];
    found.push({
      line: toks[k + 1].line,
      callee: callee + '.fails' + (isEach ? '.each' : ''),
      title,
      issues,
      pinned: issues.length > 0,
    });
  }
  return found;
}

export function scan(root, paths = [], missing = []) {
  const results = [];
  for (const file of listTestFiles(root, paths, missing)) {
    const rel = relative(root, file) || file;
    for (const f of findExpectedFails(readFileSync(file, 'utf8'))) results.push({ file: rel, ...f });
  }
  return results;
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function renderTable(results) {
  const unpinned = results.filter((r) => !r.pinned);
  const lines = ['## Pinned expected-fail bug tests', ''];
  if (!results.length) {
    lines.push('No expected-fail (.fails) tests found.', '');
  } else {
    lines.push('| File | Line | Call | Title | Issue | Status |', '| --- | ---: | --- | --- | --- | --- |');
    for (const r of results) {
      lines.push('| ' + cell(r.file) + ' | ' + r.line + ' | ' + BT + r.callee + BT + ' | ' + cell(r.title ?? '(no literal title)') + ' | ' + (r.issues.join(', ') || '-') + ' | ' + (r.pinned ? 'pinned' : 'UNPINNED') + ' |');
    }
    lines.push('');
  }
  lines.push(unpinned.length
    ? '**FAIL:** ' + unpinned.length + ' expected-fail test(s) do not cite a tracking issue. Put the issue ID (WYREAI-1234 or #1234) in the test title.'
    : '**PASS:** ' + results.length + ' expected-fail test(s), all pinned to a tracking issue.');
  return lines.join('\n') + '\n';
}

export function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error('check-pinned-bugs: ' + err.message);
    return 1;
  }
  const root = resolve(opts.root);
  const missing = [];
  const results = scan(root, opts.paths, missing);
  if (missing.length) {
    const msg = 'check-pinned-bugs: requested path(s) not found or outside the root: ' + missing.join(', ');
    console.error(msg);
    if (opts.summary) {
      try { appendFileSync(opts.summary, '## Pinned expected-fail bug tests\n\n**FAIL:** ' + msg + '\n'); } catch {}
    }
    return 1;
  }
  const text = renderTable(results);
  process.stdout.write(text);
  if (opts.summary) {
    try { appendFileSync(opts.summary, text + '\n'); } catch (err) { console.error('check-pinned-bugs: cannot write summary: ' + err.message); }
  }
  for (const r of results.filter((x) => !x.pinned)) {
    console.log('::error file=' + r.file + ',line=' + r.line + '::expected-fail test ' + r.callee + ' is not pinned to a tracking issue (cite WYREAI-<n> or #<n> in the title)');
  }
  return results.some((r) => !r.pinned) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
