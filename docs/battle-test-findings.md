# Battle test findings

Run against `docs/battle-test.md`, starting at commit `1294a99` on branch
`battle-test/2026-10-02`. Windows 11, Node 22.15.0. Recorded as each task
finishes, not at the end.

## Verdict

**Not ready.** T1 now passes, after fixing a fail-open path it found (F1), but
T2 to T9 have not run.

## Baseline

`npm test` at `1294a99`: 24 files, 455 tests, all passing. Reproduces the brief.

## Task table

| Task                                  | Result                | Command                                                                                                                   | Outcome                                                                                         |
| ------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| T1 cross-process concurrency          | **pass** after F1, F2 | `FLARE_AGENT_STORE=.flare-agent/battle-t1.db node scripts/battle/t1-concurrency.mjs --processes 8 --actions 50 --runs 20` | at `6e32807`: limit 20/20, busy 3/3, kill 5/5, memory 1/1. At `1294a99`: kill 22/25, memory 0/1 |
| T2 policy schema fuzzing              | not run               |                                                                                                                           |                                                                                                 |
| T3 live suites, Coston2 contradiction | not run               |                                                                                                                           |                                                                                                 |
| T4 x402 failure injection             | not run               |                                                                                                                           |                                                                                                 |
| T5 interrupted EVM broadcast          | not run               |                                                                                                                           |                                                                                                 |
| T6 MCP and store soak                 | not run               |                                                                                                                           |                                                                                                 |
| T7 hostile input fuzzing, secret scan | not run               |                                                                                                                           |                                                                                                 |
| T8 signer boundary, round 4           | not run               |                                                                                                                           |                                                                                                 |
| T9 install rehearsal, publish dry run | not run               |                                                                                                                           |                                                                                                 |

## T1 detail

First run at `1294a99`, rerun after the fixes at `6e32807`. After the fix the
kill scenario was run 35 times with no fallback and no lost reservation, against
3 failures in 25 runs before it.

`scripts/battle/t1-concurrency.mjs` drives real OS processes through
`AgentWallet.authorize` with a recording signer against one store file. Every
action is a 1 C2FLR native transfer priced at $1.

- **limit** (20 runs): 8 processes, 50 actions each, against `dailyUsd` and
  `totalUsd` of 100. Half the keys are shared across processes so duplicate
  intents race. Every run reserved exactly $100, with 100 reservations, 125
  denials, 175 duplicates, no key reserved twice, every grant backed by a row
  and every row backed by a grant. **Pass.**
- **busy** (3 runs): one process holds `BEGIN IMMEDIATE` for 8 s while 4
  others reserve. Every attempt during the hold failed with a clean
  `database is locked` after waiting at least 5 s, none succeeded while the
  lock was held, all succeeded after, and `integrity_check` was `ok`. **Pass.**
- **kill** (25 runs): 8 looping processes, 38 `SIGKILL`s per run with
  replacements. No torn row, `integrity_check` always `ok`, and no lock outlived
  the process that held it. **Fail in 3 of 25 runs**, F1.
- **memory** (1 run): the same race on the in-memory store reserved $400
  against the $100 limit, as expected, with no warning from any process.
  **Fail**, F2.

## Findings

### F1. Store open under contention fails open to the in-memory store (blocking, fixed in `843e7d3`)

**What.** `openStore({ kind: 'sqlite' })` catches every error from opening and
initialising the database and falls back to `MemoryStore`, treating it as
"node:sqlite unavailable". A `database is locked` during `init()` is not that.
`SCHEMA` runs `PRAGMA journal_mode = WAL` before `PRAGMA busy_timeout = 5000`, so
that first statement runs with no busy timeout and fails immediately when
another process holds the lock. The process then keeps running with a private,
empty ledger.

**Achieved.** In 3 of 25 kill runs one restarted worker got the memory store
and was granted 23, 217 and 419 reservations that never reached the shared
file. With a real limit, that worker can spend the full budget again on top of
everything the other processes spent. The only signal is a `warn` log line that
names the wrong cause.

**Proof.** `node scripts/battle/t1-concurrency.mjs --runs 5 --scenario kill`,
repeated with a fresh `FLARE_AGENT_STORE` until a run reports `FELL BACK` and
`LOST`. Roughly one run in seven on this machine.

**Severity.** Blocking. It defeats cumulative limits in any multi-process
deployment where a worker starts while another is writing. That is the
product's one job.

**Minimal fix.** Set `busy_timeout` before any other statement, and fall back
to memory only when `node:sqlite` itself cannot be loaded. An error opening or
initialising a database must throw.

### F2. An explicitly chosen in-memory store gives no warning (low, fixed in `6e32807`)

**What.** `openStore({ kind: 'memory' })` returns a store that enforces limits
per process, with no log line. Eight processes each enforced their own $100.

**Severity.** Low. It is an explicit choice, and `runtime.status()` reports the
store kind. The brief still requires it to fail loudly.

**Minimal fix.** Warn once on open that cumulative limits hold only within this
process and do not survive a restart.

### Observation: orphaned reservations after a kill

A process killed between `COMMIT` and receiving its grant leaves a `reserved`
row nobody holds: 1 to 9 per run of 38 kills. This fails closed. The spend
stays counted and the row is listed by `wallet.outstandingSignedActions()`. No
CLI or MCP command releases one, so recovering that budget needs direct store
access. Not a finding against the invariant; noted for the operator runbook.

## Residual doubt

- Windows only. The kill path uses `TerminateProcess`; Linux `SIGKILL` should
  behave the same for SQLite but has not been run.
- One machine, local disk. Network filesystems are out of scope for SQLite
  locking and are not tested.
