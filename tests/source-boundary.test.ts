import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SOURCES } from '../src/sources/registry.ts';

// DECISION-1 rule 5: no file in src or scripts outside src/sources/ may contain a source key.
// EXCEPTIONS only shrinks: delete an entry or lower its `lines`. Never add one, never raise one.
interface Exception { readonly file: string; readonly lines: number; readonly until: 'step 3'; readonly reason: string }
const DEMO = 'v1 fixture demo and ingest over fixtures/watchlist-v1.json; goes with the v1 code';
const EXCEPTIONS: readonly Exception[] = [
  { file: 'src/domain/reviewed-config.ts', lines: 16, until: 'step 3', reason: 'v1 deployment membership, ReviewedSourceKey and frozen boundary pins; replaced by registry order and sources.lock.json' },
  { file: 'src/domain/daily-review.ts', lines: 1, until: 'step 3', reason: 'ADR 0012 one-time replay exception, bound to the v1 ledger' },
  { file: 'scripts/regard.ts', lines: 9, until: 'step 3', reason: DEMO },
  { file: 'scripts/lib/watchlist-ingest.ts', lines: 21, until: 'step 3', reason: DEMO },
  { file: 'scripts/lib/regard-captures.ts', lines: 3, until: 'step 3', reason: DEMO },
  { file: 'scripts/lib/citilink-captures.ts', lines: 3, until: 'step 3', reason: DEMO },
];

/** A hit is the lowercase key with no lowercase letter or digit on either side. Keys are slugs, so no escaping. */
const matcher = (keys: readonly string[]): RegExp => new RegExp(`(?<![a-z0-9])(?:${keys.join('|')})(?![a-z0-9])`);

/** Hit lines of one file; line 0 is its path. */
function hits(file: string, text: string, key: RegExp): string[] {
  const lines = text.split('\n').flatMap((line, i) => (key.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : []));
  return key.test(file) ? [`${file}:0: path`, ...lines] : lines;
}

function problems(files: ReadonlyMap<string, string>, keys: readonly string[], exceptions: readonly Exception[]): string[] {
  const key = matcher(keys);
  const out: string[] = [];
  for (const [file, text] of files) {
    const found = hits(file, text, key);
    const allowed = exceptions.find((e) => e.file === file);
    if (!allowed) out.push(...found.map((hit) => `source key outside src/sources/ — ${hit}`));
    else if (found.length === 0) out.push(`${file}: no key left — delete its exception`);
    else if (found.length < allowed.lines) out.push(`${file}: ${found.length} key lines left — lower its exception from ${allowed.lines}`);
    else if (found.length > allowed.lines) out.push(`${file}: exception allows ${allowed.lines} key lines, found ${found.length} — exceptions only shrink`, ...found);
  }
  for (const e of exceptions) if (!files.has(e.file)) out.push(`${e.file}: file is gone — delete its exception`);
  return out;
}

function walk(dir: string, out = new Map<string, string>()): Map<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (file === 'src/sources') continue;
    if (entry.isDirectory()) walk(file, out);
    else if (entry.isFile()) out.set(file, readFileSync(file, 'utf8'));
  }
  return out;
}

const KEYS = SOURCES.map((source) => source.key);

test('no source key in src or scripts outside src/sources/', () => {
  const files = new Map([...walk('src'), ...walk('scripts')]);
  assert.ok(files.has('src/public-page/catalog.ts') && files.has('scripts/page-manual.ts'));
  assert.ok(![...files.keys()].some((file) => file.startsWith('src/sources/')));
  assert.deepEqual(problems(files, KEYS, EXCEPTIONS), []);
});

test('a key hit is the lowercase slug as a word, an identifier part or a path segment', () => {
  const key = matcher(KEYS);
  for (const hit of ["key === 'regard'", 'regard: 1', "'asus-eshop-us': 1", 'regardSeeds(x)', 'regard_captures', "from '../src/sources/citilink/adapter.js'", '// only kns does this', 'x-hssl-y']) assert.match(hit, key);
  for (const miss of ['regardless of state', 'new RegardAdapter()', 'KNS_SOURCE_KEYS', 'disregards', 'staples2']) assert.doesNotMatch(miss, key);
  assert.deepEqual(hits('scripts/regard.ts', 'a\nregard\n', key), ['scripts/regard.ts:0: path', 'scripts/regard.ts:2: regard']);
});

test('the exception list only shrinks', () => {
  const listed = (lines: number): Exception[] => [{ file: 'src/a.ts', lines, until: 'step 3', reason: 'r' }];
  const run = (text: string, lines: number) => problems(new Map([['src/a.ts', text]]), ['newshop'], listed(lines));
  assert.deepEqual(run("'newshop'\nnewshop()", 2), []);
  assert.match(run("'newshop'\nnewshop()\nnewshop", 2)[0]!, /only shrink/);
  assert.match(run("'newshop'", 2)[0]!, /lower its exception from 2/);
  assert.match(run('clean', 2)[0]!, /delete its exception/);
  assert.match(problems(new Map(), ['newshop'], listed(1))[0]!, /file is gone/);
  // A key is banned from the moment it is registered, with no edit to this test.
  assert.match(problems(new Map([['scripts/b.ts', "x === 'newshop'"]]), ['newshop'], [])[0]!, /^source key outside src\/sources\/ — scripts\/b\.ts:1/);
  assert.equal(new Set(EXCEPTIONS.map((e) => e.file)).size, EXCEPTIONS.length);
  assert.ok(EXCEPTIONS.every((e) => e.lines > 0 && e.reason.length > 0));
});
