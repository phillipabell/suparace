// suparace CLI (the npm bin). `suparace init` writes an example; `suparace run` runs race files.
// Repo-local v0.1/v0.2 scenario runner is src/race.ts (./run.sh), unchanged.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { defineRace, runRace, exitCode, promisesOf, type Mode, type Score, type Race, type Report, type Promised } from './lib.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VERSION: string = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const RACE_FILE = /\.race\.(mjs|js|ts|mts)$/;

const HELP = `suparace ${VERSION}: race tests for supabase-js read-then-write bugs

Usage:
  suparace init [dir] [--ci] write <dir>/quickstart.sql and <dir>/spend.race.mjs (default dir: suparace);
                             --ci also writes .github/workflows/suparace.yml (the GitHub Action, pinned to a release tag)
  suparace run [files|dirs]  run race files (default: suparace/*.race.{mjs,js,ts,mts})
  suparace promises [files|dirs] [--race a,b] [--json]
                             list the declared invariants of each race: name, kind, promise (no database needed)

run options:
  --race a,b                 only races with these names
  --n N                      concurrent clients (default 50, or the race's defaults.n)
  --runs R                   runs per race (default 3)
  --mode burst|drain         burst: N/2 items, one try per client (default). drain: 5N items, loop until refused
  --score invariant|response|both   default invariant
  --out FILE                 also write the JSON report to FILE
  --json                     print the JSON report on stdout

Environment (run): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_KEY); optional SUPABASE_ANON_KEY.
Race files get ({ client, anonClient, env }); client() is a new supabase-js client with the service role key.
Exit code: 0 every race matched its expect, 1 a race failed, 2 bad config. Never point it at production data.`;

class ConfigError extends Error {}
const fail = (m: string): never => { throw new ConfigError(m); };

export interface Helpers {
  client: () => SupabaseClient;
  anonClient: () => SupabaseClient;
  env: NodeJS.ProcessEnv;
}

export function helpers(env: NodeJS.ProcessEnv = process.env): Helpers {
  const url = env.SUPABASE_URL ?? env.SUPARACE_URL;
  const opts = { auth: { persistSession: false, autoRefreshToken: false } };
  const mk = (key: string | undefined, name: string) => () => {
    if (!url) fail('set SUPABASE_URL (your project API URL)');
    if (!key) fail(`set ${name}`);
    return createClient(url!, key!, opts);
  };
  return {
    client: mk(env.SUPABASE_SERVICE_ROLE_KEY ?? env.SUPABASE_KEY ?? env.SUPARACE_KEY, 'SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_KEY)'),
    anonClient: mk(env.SUPABASE_ANON_KEY ?? env.SUPARACE_ANON_KEY, 'SUPABASE_ANON_KEY'),
    env,
  };
}

export function init(dir = 'suparace', log = console.log, ci = false): string[] {
  mkdirSync(dir, { recursive: true });
  const wrote: string[] = [];
  const copy = (from: string, dest: string) => {
    if (existsSync(dest)) { log(`exists, left as is: ${dest}`); return; }
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(ROOT, 'templates', from), dest); wrote.push(dest); log(`wrote ${dest}`);
  };
  for (const f of ['quickstart.sql', 'spend.race.mjs']) copy(f, join(dir, f));
  if (ci) copy('suparace.yml', join('.github', 'workflows', 'suparace.yml'));
  return wrote;
}

export function findRaceFiles(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths.length ? paths : ['suparace']) {
    if (!existsSync(p)) fail(paths.length ? `not found: ${p}` : 'no race files: run `suparace init` first, or pass files');
    if (statSync(p).isDirectory()) out.push(...readdirSync(p).filter((f) => RACE_FILE.test(f)).sort().map((f) => join(p, f)));
    else out.push(p);
  }
  if (!out.length) fail(`no *.race.{mjs,js,ts,mts} files in ${paths.join(' ') || 'suparace'}`);
  return out;
}

type RaceWithDefaults = Race & { defaults?: { n?: number; mode?: Mode; runs?: number } };

export async function loadRaces(files: string[], h: Helpers): Promise<RaceWithDefaults[]> {
  const races: RaceWithDefaults[] = [];
  for (const f of files) {
    let mod: any;
    try { mod = await import(pathToFileURL(resolve(f)).href); }
    catch (e: any) {
      const ts = /\.m?ts$/.test(f) ? ' (.ts race files need Node 22.18+ and erasable TypeScript only; or use .mjs)' : '';
      fail(`cannot load ${f}: ${e?.message ?? e}${ts}`);
    }
    let exp = mod.default;
    if (exp === undefined) fail(`${f}: no default export (export a race, an array of races, or ({ client }) => races)`);
    if (typeof exp === 'function') exp = await exp(h);
    for (const r of ([] as any[]).concat(exp)) {
      try { races.push(defineRace(r) as RaceWithDefaults); } catch (e: any) { fail(`${f}: ${e.message}`); }
    }
  }
  const names = races.map((r) => r.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) fail(`duplicate race name ${dup}`);
  return races;
}

function parse(argv: string[]) {
  const a = [...argv];
  const flag = (name: string) => { const i = a.indexOf(name); return i >= 0 ? (a.splice(i, 1), true) : false; };
  const opt = (name: string) => {
    const i = a.indexOf(name); if (i < 0) return undefined;
    const v = a[i + 1]; if (v === undefined || v.startsWith('--')) fail(`${name} needs a value`);
    a.splice(i, 2); return v;
  };
  const o = { race: opt('--race'), n: opt('--n'), runs: opt('--runs'), mode: opt('--mode'), score: opt('--score'),
    out: opt('--out'), json: flag('--json') };
  const unknown = a.find((x) => x.startsWith('--')); if (unknown) fail(`unknown option ${unknown}`);
  const num = (v: string | undefined, name: string) => {
    if (v === undefined) return undefined;
    const x = Number(v); if (!(Number.isInteger(x) && x >= 1)) fail(`${name} must be a whole number >= 1`); return x;
  };
  if (o.mode && !['burst', 'drain'].includes(o.mode)) fail(`bad --mode ${o.mode}`);
  if (o.score && !['invariant', 'response', 'both'].includes(o.score)) fail(`bad --score ${o.score}`);
  return { files: a, race: o.race?.split(','), n: num(o.n, '--n'), runs: num(o.runs, '--runs'),
    mode: o.mode as Mode | undefined, score: o.score as Score | undefined, out: o.out, json: o.json };
}

export async function run(argv: string[], env = process.env, log = (s: string) => console.error(s)): Promise<{ code: number; reports: Report[] }> {
  const o = parse(argv);
  let races = await loadRaces(findRaceFiles(o.files), helpers(env));
  if (o.race) {
    const missing = o.race.filter((r) => !races.some((x) => x.name === r));
    if (missing.length) fail(`no race named ${missing.join(', ')} (have: ${races.map((r) => r.name).join(', ')})`);
    races = races.filter((r) => o.race!.includes(r.name));
  }
  const reports: Report[] = [];
  for (const race of races) {
    const n = o.n ?? race.defaults?.n ?? 50, mode = o.mode ?? race.defaults?.mode ?? 'burst', runs = o.runs ?? race.defaults?.runs ?? 3;
    const t0 = performance.now();
    const rep = await runRace(race, { n, mode, runs, score: o.score ?? 'invariant' });
    reports.push(rep);
    const bad = new Set<string>();
    for (const row of rep.rows) for (const [k, v] of Object.entries({ ...row.invariants, ...row.response })) if (!v) bad.add(k);
    const errs = rep.rows.reduce((s, r) => s + r.errors, 0);
    log(`${rep.pass ? 'PASS' : 'FAIL'} ${race.name}  N=${n} ${mode} expect=${rep.expect}  flagged ${rep.flagged_runs}/${runs}` +
      (bad.size ? `  failed: ${[...bad].join(', ')}` : '') + (errs ? `  errors: ${errs}` : '') +
      `  successes/run: ${rep.rows.map((r) => r.successes).join(',')}  ${((performance.now() - t0) / 1000).toFixed(1)}s`);
    // declared invariants: say which promise each failed check stands for
    for (const p of rep.promises ?? []) if (bad.has(p.name)) log(`  broken promise ${p.name} (${p.kind}): ${p.promise}`);
  }
  const code = exitCode(reports);
  const summary = { suparace: VERSION, pass: code === 0, reports };
  if (o.out) { const { writeFileSync } = await import('node:fs'); writeFileSync(o.out, JSON.stringify(summary, null, 1)); log(`wrote ${o.out}`); }
  if (o.json) console.log(JSON.stringify(summary));
  return { code, reports };
}

export interface PromiseList { race: string; expect: 'clean' | 'violation'; declared: boolean; promises: Promised[] }

/** `suparace promises`: what each race promises, read from the declarations. Runs no race and opens no connection. */
export async function promises(argv: string[], env = process.env, out = (s: string) => console.log(s)): Promise<PromiseList[]> {
  const a = [...argv];
  const j = a.indexOf('--json'); const json = j >= 0; if (json) a.splice(j, 1);
  let only: string[] | undefined;
  const r = a.indexOf('--race');
  if (r >= 0) {
    const v = a[r + 1]; if (v === undefined || v.startsWith('--')) fail('--race needs a value');
    only = v.split(','); a.splice(r, 2);
  }
  const unknown = a.find((x) => x.startsWith('--')); if (unknown) fail(`unknown option ${unknown}`);
  // Race files often build a client while loading. Listing never sends a request, so placeholders stand in for
  // whatever is not set and the command works with no environment at all.
  const h = helpers({ SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'not-used-for-listing',
    SUPABASE_ANON_KEY: 'not-used-for-listing', ...env });
  let races = await loadRaces(findRaceFiles(a), h);
  if (only) {
    const missing = only.filter((n) => !races.some((x) => x.name === n));
    if (missing.length) fail(`no race named ${missing.join(', ')} (have: ${races.map((x) => x.name).join(', ')})`);
    races = races.filter((x) => only!.includes(x.name));
  }
  const list: PromiseList[] = races.map((x) => ({ race: x.name, expect: x.expect ?? 'clean',
    declared: Array.isArray(x.invariants), promises: promisesOf(x) }));
  if (json) { out(JSON.stringify(list)); return list; }
  for (const l of list) {
    out(`${l.race}  (expect ${l.expect})`);
    if (!l.declared) { out('  invariants are a closure: no declared promises to list'); continue; }
    const w = Math.max(...l.promises.map((p) => p.name.length));
    for (const p of l.promises) {
      out(`  ${p.name.padEnd(w)}  ${p.kind.padEnd(9)}  ${p.promise}`);
      if (p.sql) out(`  ${''.padEnd(w)}  ${''.padEnd(9)}  suggested constraint (not applied): CHECK (${p.sql})`);
    }
  }
  return list;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { console.log(HELP); return cmd ? 0 : 2; }
    if (cmd === '--version' || cmd === '-v') { console.log(VERSION); return 0; }
    if (cmd === 'init') {
      const ci = rest.includes('--ci');
      init(rest.find((a) => !a.startsWith('--')), console.log, ci);
      console.log(ci ? 'next: commit suparace/ and .github/workflows/suparace.yml and push; the Action runs the races on the runner'
        : 'next: run quickstart.sql in your project, then `npx suparace run`');
      return 0;
    }
    if (cmd === 'run') return (await run(rest)).code;
    if (cmd === 'promises') { await promises(rest); return 0; }
    fail(`unknown command ${cmd} (try --help)`);
  } catch (e: any) {
    console.error(e instanceof ConfigError ? `suparace: ${e.message}`
      : `suparace: error: ${e?.message ?? JSON.stringify(e)}${e?.hint ? ` (hint: ${e.hint})` : ''}`);
    return 2;
  }
  return 2;
}

