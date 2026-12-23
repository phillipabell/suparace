// CLI tests: init writes the example, run loads race files and returns the right exit code. No Supabase needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init, run, findRaceFiles, loadRaces, helpers } from '../src/cli.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'suparace-cli-'));
const quiet = () => {};
const tick = () => new Promise((r) => setImmediate(r));

// in-memory spend race as a race file (function export; no import of suparace needed)
const RACE = (kind: string) => `
export default () => ['naive', 'atomic'].map((kind) => ({
  name: 'mem:' + kind, defaults: { n: 20, runs: 2 },
  setup: ({ items }) => ({ balance: items, start: items }),
  actor: async (_w, db) => {
    if (kind === 'atomic') { await new Promise((r) => setImmediate(r)); if (db.balance < 1) return null; return --db.balance; }
    const read = db.balance; await new Promise((r) => setImmediate(r)); if (read < 1) return null; db.balance = read - 1; return read - 1;
  },
  invariants: (db, o) => ({ no_overspend: o.successes.length <= db.start, balance_matches: db.balance === db.start - o.successes.length }),
}));`;

test('init writes the SQL and race file, never overwrites', () => {
  const d = join(tmp(), 'suparace');
  assert.equal(init(d, quiet).length, 2);
  assert.match(readFileSync(join(d, 'quickstart.sql'), 'utf8'), /create or replace function public\.suparace_spend/);
  writeFileSync(join(d, 'spend.race.mjs'), '// mine');
  assert.equal(init(d, quiet).length, 0);
  assert.equal(readFileSync(join(d, 'spend.race.mjs'), 'utf8'), '// mine');
});

test('init --ci also writes the workflow pinned to a tag, never overwrites it', () => {
  const cwd = process.cwd(); const base = tmp(); process.chdir(base);
  try {
    const wrote = init('suparace', quiet, true);
    assert.equal(wrote.length, 3);
    const wf = readFileSync(join(base, '.github', 'workflows', 'suparace.yml'), 'utf8');
    assert.match(wf, /phillipabell\/suparace@v\d+\.\d+\.\d+/);
    assert.doesNotMatch(wf, /@main/);
    assert.equal(wf.match(/^  [a-z-]+:\s*$/gm)?.length, 1, 'one job on the first run');
    writeFileSync(join(base, '.github', 'workflows', 'suparace.yml'), '# mine');
    assert.equal(init('suparace', quiet, true).length, 0);
    assert.equal(readFileSync(join(base, '.github', 'workflows', 'suparace.yml'), 'utf8'), '# mine');
  } finally { process.chdir(cwd); }
});

test('the init race file loads and builds two races with lazy clients', async () => {
  const d = join(tmp(), 'suparace'); init(d, quiet);
  const env = { SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'x' };
  const races = await loadRaces(findRaceFiles([d]), helpers(env));
  assert.deepEqual(races.map((r) => r.name), ['spend:naive', 'spend:atomic']);
});

test('the init race file declares its promises, and the workflow pin is this version', async () => {
  const cwd = process.cwd(); const base = tmp(); process.chdir(base);
  try {
    init('suparace', quiet, true);
    const env = { SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'x' };
    const races = await loadRaces(findRaceFiles(['suparace']), helpers(env));
    for (const r of races) {
      assert.ok(Array.isArray(r.invariants), `${r.name} uses the declared form`);
      assert.deepEqual((r.invariants as { name: string }[]).map((i) => i.name), ['balance_ge_0', 'no_overspend', 'balance_matches']);
    }
    const version = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).version;
    const pins = readFileSync(join(base, '.github', 'workflows', 'suparace.yml'), 'utf8').match(/suparace@v[\d.]+/g);
    assert.deepEqual([...new Set(pins)], [`suparace@v${version}`]);
  } finally { process.chdir(cwd); }
});

test('missing env is a config error naming the variable', async () => {
  const d = join(tmp(), 'suparace'); init(d, quiet);
  await assert.rejects(run([d], {}, quiet), /SUPABASE_URL/);
});

test('run: naive fails (exit 1), atomic passes (exit 0), --race filters, --out writes JSON', async () => {
  const d = tmp(); writeFileSync(join(d, 'mem.race.mjs'), RACE(''));
  const lines: string[] = [];
  const all = await run([d], {}, (s) => lines.push(s));
  assert.equal(all.code, 1);
  assert.match(lines.join('\n'), /FAIL mem:naive .*failed: no_overspend/);
  assert.match(lines.join('\n'), /PASS mem:atomic/);
  const out = join(d, 'r.json');
  const fixed = await run([d, '--race', 'mem:atomic', '--n', '10', '--runs', '1', '--out', out], {}, quiet);
  assert.equal(fixed.code, 0);
  assert.equal(fixed.reports[0].n, 10);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).pass, true);
});

test('bad flags and unknown races are config errors', async () => {
  const d = tmp(); writeFileSync(join(d, 'mem.race.mjs'), RACE(''));
  await assert.rejects(run([d, '--race', 'nope'], {}, quiet), /no race named nope/);
  await assert.rejects(run([d, '--n', '0'], {}, quiet), /--n must be/);
  await assert.rejects(run([d, '--mode', 'x'], {}, quiet), /bad --mode/);
  await assert.rejects(run([join(d, 'missing.race.mjs')], {}, quiet), /not found/);
});

test('a .ts race file loads (Node strips types outside node_modules)', async () => {
  const d = tmp();
  writeFileSync(join(d, 'one.race.ts'), `const n: number = 1;
export default { name: 'ts:one', setup: () => ({}), actor: async (): Promise<number | null> => n, invariants: () => ({ ok: true }) };`);
  const races = await loadRaces(findRaceFiles([d]), helpers({}));
  assert.equal(races[0].name, 'ts:one');
});

// the same in-memory race with declared invariants, next to a closure-form race
const DECLARED = `
const tick = () => new Promise((r) => setImmediate(r));
export default () => ['naive', 'atomic'].map((kind) => ({
  name: 'dec:' + kind, defaults: { n: 20, runs: 2 },
  setup: ({ items }) => ({ balance: items, start: items }),
  actor: async (_w, db) => {
    if (kind === 'atomic') { await tick(); if (db.balance < 1) return null; return --db.balance; }
    const read = db.balance; await tick(); if (read < 1) return null; db.balance = read - 1; return read - 1;
  },
  invariants: [
    { name: 'balance_ge_0', kind: 'state', sql: 'balance >= 0', promise: 'The wallet never ends below zero.',
      check: (db) => db.balance >= 0 },
    { name: 'balance_matches', kind: 'agreement', promise: 'The final balance equals the start minus every approved spend.',
      check: (db, o) => db.balance === db.start - o.successes.length },
  ],
}));`;

test('run prints the broken promise for a failed declared check, and only for failed ones', async () => {
  const d = tmp(); writeFileSync(join(d, 'dec.race.mjs'), DECLARED);
  const lines: string[] = [];
  const out = join(d, 'r.json');
  const res = await run([d, '--out', out], {}, (s) => lines.push(s));
  assert.equal(res.code, 1);
  const text = lines.join('\n');
  assert.match(text, /FAIL dec:naive .*failed: balance_matches/);
  assert.match(text, /broken promise balance_matches \(agreement\): The final balance equals the start minus every approved spend\./);
  assert.doesNotMatch(text, /broken promise balance_ge_0/);
  assert.equal(lines.filter((l) => l.includes('broken promise')).length, 1);     // nothing under the passing race
  const saved = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(saved.reports[0].promises.length, 2);
  assert.equal(saved.reports[0].promises[0].sql, 'balance >= 0');
});

test('promises lists declared invariants without a database, and says so for a closure race', async () => {
  const { promises } = await import('../src/cli.ts');
  const d = tmp();
  writeFileSync(join(d, 'dec.race.mjs'), DECLARED); writeFileSync(join(d, 'mem.race.mjs'), RACE(''));
  const lines: string[] = [];
  const list = await promises([d], {}, (s) => lines.push(s));
  assert.deepEqual(list.map((l) => [l.race, l.declared, l.promises.length]),
    [['dec:naive', true, 2], ['dec:atomic', true, 2], ['mem:naive', false, 0], ['mem:atomic', false, 0]]);
  const text = lines.join('\n');
  assert.match(text, /balance_ge_0 {5}state {6}The wallet never ends below zero\./);
  assert.match(text, /suggested constraint \(not applied\): CHECK \(balance >= 0\)/);
  assert.match(text, /balance_matches {2}agreement {2}The final balance/);
  assert.match(text, /mem:naive {2}\(expect clean\)\n {2}invariants are a closure/);
  const json: string[] = [];
  await promises([d, '--race', 'dec:atomic', '--json'], {}, (s) => json.push(s));
  const parsed = JSON.parse(json[0]);
  assert.equal(parsed.length, 1); assert.equal(parsed[0].promises[1].kind, 'agreement');
  await assert.rejects(promises([d, '--race', 'nope'], {}, () => {}), /no race named nope/);
  await assert.rejects(promises([d, '--n', '3'], {}, () => {}), /unknown option --n/);
});

test('the declared example file loads and lists three promises per race', async () => {
  const { promises } = await import('../src/cli.ts');
  // no environment at all: the file builds a client while loading, and listing must still work
  const list = await promises([join(import.meta.dirname, '..', 'examples', 'spend-declared.race.mjs')], {}, () => {});
  assert.deepEqual(list.map((l) => l.race), ['spend:naive', 'spend:atomic']);
  for (const l of list) assert.deepEqual(l.promises.map((p) => p.kind), ['state', 'agreement', 'agreement']);
});
