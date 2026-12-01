# Battle test findings

A nine-task battle test (T1 to T9), run from commit `d7cf820` on branch
`battle-test/2026-10-02`, between 2026-10-02 and 2026-10-05. Windows 11 and
WSL Ubuntu, Node 22.15.0. T2, T7, T8 and T9 ran on their own branches, each
writing up its results in `docs/reviews/battle/T<n>.md`; the rest are recorded here.
Every finding was written up before its fix, and each fix is its own commit.

## Verdict

**Ready with named caveats.** T1 to T9 all pass (see the task table). Every
blocking finding is fixed and pinned by a regression test. The caveats:

- the T4 cases with real value on Flare mainnet were not run, because each
  such run needs the owner's explicit approval;
- the "independent third-party audit" gate stays NO: there has been no
  third-party audit;
- the `0xFE` Smart Account route has not been executed (see Live evidence).

## Baseline

`npm test` at `d7cf820`: 24 files, 455 tests, all passing, matching the expected baseline.

## Task table

| Task                                  | Result                          | Command                                                                                                              | Outcome                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1 cross-process concurrency          | **pass** after F1, F2           | `node scripts/battle/t1-concurrency.mjs --processes 8 --actions 50 --runs 20`                                        | limit 20/20, busy 3/3, kill 35/35 after the fix (22/25 before), memory warns                                                                                                                                                                                                                                                                                                                                    |
| T2 policy schema fuzzing              | **pass** after 12 fixes         | `FAR_FUZZ_RUNS=10000 npx vitest run tests/policy-fuzz.test.ts`                                                       | 0 counterexamples in 2 x 10,000 cases (1,604 before the fixes). 55 defaults reviewed, see `docs/reviews/battle/T2.md`                                                                                                                                                                                                                                                                                                   |
| T3 live suites, Coston2 contradiction | **pass**                        | each `LIVE_*` flag separately, `npm run test:live`                                                                   | Coston2 read 5/5, XRPL read 3/3, Flare mainnet read 7/7, XRPL execute 6/6, Coston2 execute 8/8, ProofRails 2/2. The checklist's Coston2 NO was stale. Rerun on the release commit found the live suite moving WNat by raw `contract_call`, which T2-01 now denies; the test sends `token_transfer` (`87043ba`)                                                                                                  |
| T4 x402 failure injection             | **pass** after one blocking fix | `npx vitest run tests/attack/x402-fault-injection.test.ts`                                                           | 9 faults over a real socket, 1 signature each, 0 second payments. Mainnet value runs not done (need owner approval)                                                                                                                                                                                                                                                                                             |
| T5 interrupted EVM broadcast          | **pass** after fixes            | `FLARE_AGENT_EVM_PRIVATE_KEY=... node scripts/battle/t5-interrupt.mjs`                                               | 4 interruption cases on Coston2, exactly 1 payment each, every replay refused                                                                                                                                                                                                                                                                                                                                   |
| T6 MCP and store soak                 | **pass**                        | `node scripts/battle/t6-soak.mjs --hours 6`                                                                          | 6 h on `9a128f9`, 360 cycles, 3,756 calls: 72/72 executions and 24/24 owner approvals confirmed on Coston2, 0 thrown errors (the 24 counted errors are the expected approval-required replies), tool list unchanged, RSS 114 to 95 MB, handles 243 to 236. The harness's audit check was vacuous (limit above the 200 cap); read from the store instead: 120 audit rows (72 + 24 + 24), in order. Harness fixed |
| T7 hostile input fuzzing, secret scan | **pass** after 4 fixes          | `X402_FUZZ_CASES=20000 npx vitest run tests/x402-challenge-fuzz.test.ts`; `npx vitest run tests/secret-scan.test.ts` | 0 crashes and 0 mis-signed terms in 30,000 cases (371 and 82 before); 0 sentinel hits over 32 MCP tools and 27 CLI commands                                                                                                                                                                                                                                                                                     |
| T8 signer boundary, round 4           | **falsified, then fixed**       | `npx vitest run tests/attack/b3-round4.test.ts`                                                                      | 41 attempts, 13 got an unapproved signature or refund before the fixes, 0 after                                                                                                                                                                                                                                                                                                                                 |
| T9 install rehearsal, publish dry run | **pass** after 5 fixes          | see `docs/reviews/battle/T9.md`                                                                                              | README walk-through works from a packed tarball on Windows and Linux, Node 22 and 24; five packaging/README fixes                                                                                                                                                                                                                                                                                               |

## Live evidence

| What                                                    | When       | Evidence                                                                                                 |
| ------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------- |
| FXRP mint, one lot, end to end (closes I2)              | 2026-10-04 | reservation tx `0xf6684446...ccf6f1`, XRPL payment `A5C1CF84...286646`, 10 FXRP received after 1,798 s   |
| `0xFF` Smart Account instruction through direct minting | 2026-10-05 | XRPL tx `A6048CB3...542CFC`, account nonce 0 to 1, the user operation's FXRP transfer landed after 122 s |
| T5 interrupted broadcasts                               | 2026-10-04 | Coston2 transfers from `0xA0BB...a82c` to fresh sinks, one per case                                      |

The `0xFE` route was not executed: it needs an executor to deliver the
operation bytes, and running one means building the executor role, which this
runtime leaves out by design. Its hash is still pinned. The deployed
`MemoInstructions.execute` hashes exactly the bytes it then decodes as the
operation, and the live `0xFF` run decoded this runtime's encoding of those
bytes. The Flare contract authors also reproduced the test vector.

## T1 detail

First run at `d7cf820`, rerun after the fixes at `537425f`. After the fix the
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

## T3 detail

Each suite ran on its own flag on `c623dca`. The XRPL read suite first failed
because its fixture used the old 33-byte `FE` memo, which the new
executor-fee check refuses; it was corrected. `docs/release-checklist.md` said
Coston2 signed execution was NO for want of a funded key. It runs 8/8 with the
repository's test key, so the checklist was stale and is corrected.
`.env.example` gained `LIVE_FLARE_MAINNET_READ_TESTS`,
`LIVE_FASSETS_MINT_TESTS` and `LIVE_SMART_ACCOUNT_MEMO_TESTS`.

## T4 detail

`tests/attack/x402-fault-injection.test.ts` puts a real HTTP server on a local
socket in front of the x402 client and injects one fault per case: TCP reset
after the request, headers then a cut body, a genuine 409, 500, 503, a 200
past the client timeout, a lying 200, a 400 and a 402. After each, the same
obligation is requested again and the recording signer counts signatures.

Seven faults already stopped with `X402ReconciliationRequiredError`. **A 400
or 402 after signing did not (F3, blocking).** The payment was marked failed
and the hold released, so the retry signed a second authorization while the
first stayed valid on chain until `validBefore`. A server could reject the
request, submit the first authorization anyway, and collect the retry too.
Fixed in `dc8a7b4`: every non-2xx after signing keeps the hold, and
`x402.reconcile()` releases only an authorization that EIP-3009
`authorizationState` shows unused **and** expired. A lying 200 is checked
against the same on-chain state when it can be read.

## T5 detail

`scripts/battle/t5-interrupt.mjs` sends real Coston2 transfers through a local
JSON-RPC proxy that kills the worker at an exact point:
`kill-before-broadcast`, `kill-after-broadcast`, `accepted-then-unknown` (the
RPC keeps hiding the receipt, even after restart) and
`accepted-then-unknown-honest-restart`.

Before the fix no case paid twice, but **kill-after-broadcast left a reserved
spend with no hash (F4)**: the payment landed, the budget stayed held forever,
and no restart could resolve it. Fixed in `66a00fd`: the executor stores the
signed transaction before broadcast, and `runtime.reconcile()` (CLI:
`flare-agent reconcile`) settles each open record from the chain.

**The first version of `reconcile()` paid twice (F5, blocking, caught before
commit).** It released a record whose nonce was spent but whose receipt the
RPC withheld, and the replay then sent a second payment on Coston2. That
branch now stays open. Final run: every case ends with exactly one payment
and a refused replay.

## Findings index

| ID             | Severity        | Finding                                                                   | Fix                                          |
| -------------- | --------------- | ------------------------------------------------------------------------- | -------------------------------------------- |
| F1             | blocking        | Store opened under contention fell back to a private in-memory ledger     | `195d8ee`                                    |
| F2             | low             | Explicit in-memory store gave no warning                                  | `537425f`                                    |
| F3             | blocking        | x402 400/402 after signing released the hold; a retry paid twice          | `dc8a7b4`                                    |
| F4             | high            | Crash after broadcast left a spend no restart could resolve               | `66a00fd`                                    |
| F5             | blocking        | First `reconcile()` released a spent-nonce record; a replay paid twice    | `66a00fd`                                    |
| F6             | high            | `0xFE`/`0xFF` memos lacked the 10-byte header                             | `894832f`                                    |
| F7             | high            | Memo instructions were routed to a provider wallet, where they do nothing | `4be6b82`                                    |
| F8             | medium          | Executor fee in the memo was unbounded by policy                          | `c623dca`                                    |
| F9             | medium          | MCP results redacted every transaction hash and nonce                     | `f3e28f8`                                    |
| F10            | medium          | `prepareExecuteMinting` selector did not match its calldata               | `16f9281`                                    |
| T2-01 to T2-12 | high to low     | Policy schema and engine, see `docs/reviews/battle/T2.md`                         | 11 commits from `battle/T2`, T2-12 `4cda009` |
| T7-F1 to F4    | blocking to low | Challenge parser, MCP startup, NOT_FOUND, see `docs/reviews/battle/T7.md`         | commits from `battle/T7`                     |
| T8-1 to T8-6   | high to low     | Signer boundary, see `docs/reviews/battle/T8.md`                                  | commits from `battle/T8`                     |

### F1. Store open under contention fails open to the in-memory store (blocking, fixed in `195d8ee`)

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

### F2. An explicitly chosen in-memory store gives no warning (low, fixed in `537425f`)

**What.** `openStore({ kind: 'memory' })` returns a store that enforces limits
per process, with no log line. Eight processes each enforced their own $100.

**Severity.** Low. It is an explicit choice, and `runtime.status()` reports the
store kind. A silent per-process limit should still be loud.

**Minimal fix.** Warn once on open that cumulative limits hold only within this
process and do not survive a restart.

### Observation: orphaned reservations after a kill

A process killed between `COMMIT` and receiving its grant leaves a `reserved`
row nobody holds: 1 to 9 per run of 38 kills. This fails closed, because the
spend stays counted. For EVM, `flare-agent reconcile` now releases such a row
when it never reached the signer (F4's fix marks signing before it starts).

## Residual doubt

- T1's kill path ran on Windows, where it uses `TerminateProcess`. Linux
  `SIGKILL` should behave the same for SQLite but has not been run.
- Network filesystems are out of scope for SQLite locking and were not tested.
- T4 never touched real value. The mainnet cases need owner approval per run.
- `reconcile()` for EVM trusts one RPC. An RPC that hides a receipt leaves the
  record open, which is safe but needs an operator to check another node.
- The executor fee ceiling defaults to 1 XRP, a judgement call with no
  published executor price list to check it against.
- No FXRP redemption and no payment-window expiry have been observed live.
