# Changelog

## 0.4.0 (2026-12-23)

- `suparace init` now writes the declared form: `suparace/spend.race.mjs` carries three promises (`balance_ge_0`,
  `no_overspend`, `balance_matches`), the same race as `examples/spend-declared.race.mjs`. `init --ci` pins the
  workflow to the `v0.4.0` tag, the first tag whose action understands a promise list. A workflow pinned to `v0.3.0`
  keeps working with closure-form race files; move the pin to `v0.4.0` before using a list.
- The JSON report's `suparace` field says `0.4.0`.
- Checked before the tag, from the packed 0.4.0 tarball in an empty folder against a throwaway local stack (Postgres
  17.6 and PostgREST 12.2.12 in Podman, 2026-12-23): `init --ci`, apply `quickstart.sql`, then 3 passes of N=50 burst,
  3 runs each. `spend:naive` flagged 9 of 9 runs (50 told yes on 25 credits, `no_overspend` and `balance_matches`
  printed with their promises, exit 1); `spend:atomic` flagged 0 of 9 (25 successes each, exit 0). Not measured:
  other N, a hosted project.

- Declared invariants: `invariants` may be a list of `{ name, kind: 'state' | 'agreement', promise, check, sql? }`
  beside the closure form, which is unchanged. A failed check prints its promise; reports carry `promises`;
  new `suparace promises [files|dirs] [--race a,b] [--json]` lists them with no database. `defineRace` validates the
  list. New exports `promisesOf`, types `Invariant`, `InvariantKind`, `Promised`. Example
  `examples/spend-declared.race.mjs` (loads in tests; run against a local Podman stack 2026-12-23: naive flagged 9/9, atomic 0/9, N=50).
- The built-in races (claim, spend, spend-ledger, transfer, webhook, crash, and the RLS spend and claim races) now
  declare their invariants as promises (same check names, same checks). Compared on a local Podman stack, old code
  against new at N=50 (burst x3: claim, spend, spend-ledger, webhook, transfer; drain x2: crash): every race has the
  same flagged-run count, the same expect result and the same failing check names. The RLS races were compared
  the same way on a second throwaway stack with the auth service (Postgres 17.6, PostgREST 12.2.12 and GoTrue 2.186.0
  in Podman, 2026-12-23), old code against new, 3 passes of N=50 burst x3 runs each: all 36 race x role cells have the
  same flagged-run count (72 of 324 runs on each side, all in the 8 cells that expect a violation), the same expect
  result and the same failing check names; every cell matched its expected outcome.
- Tests: 31.
## Changes between the 0.3.0 entry and the `v0.3.0` tag (2026-11-07)

- `suparace init --ci` also writes `.github/workflows/suparace.yml` (template `templates/suparace.yml`, replaces
  `examples/suparace-ci.yml`): one job, action pinned to the `v0.3.0` tag; the throwaway-project job is a comment.
- Action: `mailpit` added to the default `exclude-services` (fewer images to pull; gotrue stays for the RLS races).
- Git tag and GitHub release `v0.3.0` cut 2026-11-07 at the commit that adds `init --ci`, so it includes everything
  listed here as well as the 0.3.0 entry below.
- Crash-safe pgmq race (`src/crash.ts`, `sql/007_crash.sql`): P% of workers crash holding a job, P% stall past the
  visibility timeout. `pop` vs `read` + vt + archive without and with an `on conflict do nothing` guard. Invariants: no
  lost jobs, no double completion. `--race crash[:m@P]`, drain mode. Measured self-hosted N=100 x5 at P=10 and 30
  (README). Results `results/crash-drain-2026-10-23.json[l]`.
- Fix: `src/race.ts` imported `./scenarios.ts` twice.
- Two-wallet transfer scenario (`transferRace`, `sql/005_transfer.sql`): naive client read-then-write, `FOR UPDATE` in
  caller order, and the fix (both rows locked in id order in one function). Invariants: total constant, no negative
  balance, no deadlock (client 40P01 or `pg_stat_database.deadlocks` delta), no client error. `--race transfer`,
  `transfer:<method>@<pause_ms>`. Measured self-hosted burst N=100 x5 (README).
- Exactly-once webhook race (`src/webhook.ts`, `sql/006_webhook.sql`): same event id delivered K times at once;
  naive check-then-process vs `insert ... on conflict do nothing returning` vs advisory lock. `--race webhook[:m@K]`.
  Measured self-hosted N=100 burst x5 at K=2/10/100: naive 44.8 / 67.8 / 71.2 extra side effects (mean), both
  fixes 0 in every run. Results `results/webhook-burst-2026-10-22.json[l]`.
- Tests: 17.

## 0.3.0 (2026-10-22)

- npm packaging: `bin: suparace`, compiled ESM JS + `.d.ts` in `dist/` (no TypeScript needed to use it), Node >=22
  (supabase-js 2.118 requires it). Library exports kept (`suparace`, `suparace/scenarios`, `suparace/cli`).
- `suparace init` writes `suparace/quickstart.sql` + `suparace/spend.race.mjs` (naive vs atomic spend).
- `suparace run [files|dirs]`: loads `*.race.{mjs,js,ts,mts}`, env `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`,
  PASS/FAIL lines, `--json` / `--out`, exit 0/1/2.
- README 5-minute quickstart, timed on a local Podman stack (6.5 s of command time); cloud timing is a hypothesis.
- Tests: 13 (6 new CLI tests).

## 0.2.0 (2026-10-22)

- Library API (`src/lib.ts`): `defineRace({ setup, worker, actor, invariants, response, measure, teardown, expect })`,
  `runRace(race, { n, mode: 'burst' | 'drain', runs, maxLoops, score })`, `exitCode(reports)`.
- Response-only vs invariant scoring on any race (`score: 'response' | 'invariant' | 'both'`).
- CI output: JSON row per run, JSON report with per-race pass/fail, exit code 0/1 (2 = bad config).
- v0.1 claim, spend and ledger (`--score`) scenarios ported onto the library (`src/scenarios.ts`); results match v0.1
  (burst N=100 x3, see README "v0.2 port check").
- Claim races gain a `none_left` invariant, so `atomic_update`'s burst stall now fails CI.
- Tests: `npm test` (node:test, 7 tests, no database needed).
- RLS matrix (`src/rls.ts`, `sql/004_rls.sql`): claim and spend as anon / user A / user B / service_role with real
  JWTs from throwaway users (created and deleted per run). INVOKER vs DEFINER (unchecked, checked) fixes.

## 0.1.0 (2026-10-21)

- Schema, naive client code, Postgres RPC fixes (atomic update, SKIP LOCKED, pgmq, conditional decrement, FOR UPDATE),
  race harness, burst and drain measurements, hosted free-tier reproduction.
