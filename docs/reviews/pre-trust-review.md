# What must be reviewed before trusting this with funds

This runtime has **not been audited by a third party**. It was written by one
author, and the security properties in `docs/security.md` and
`docs/threat-model.md` start as that author's assessment of their own design.

Since then it has been through two rounds of adversarial review and a
production-readiness audit of the signer boundary (`docs/reviews/b3-findings.md`), a
nine-task battle test (`docs/reviews/battle-test-findings.md`, per-task reports in
`docs/reviews/battle/`), and live runs on Coston2, XRPL testnet and Flare mainnet. Each
of those found real defects, and each defect is fixed with a regression test.
That is more than a self-assessment and less than an audit. This document lists
what has and has not been checked, so nobody has to guess.

## Do not use this with real funds yet

Concretely: do not point it at Flare mainnet, do not give it a signer holding
value, and do not enable the hosted ProofRails x402 path, until at minimum the
items marked **Blocking** below have been closed.

Coston2 and XRPL testnet use is fine. That is what it was built and exercised for.

---

## Blocking: must be closed before any mainnet use

### B1. x402 double-payment guarantee: CLOSED on Flare mainnet

**Closed 2026-08-10.** `tests/live/x402-mainnet.test.ts` runs the full paid flow
against the hosted ProofRails endpoint on Flare mainnet with real USD₮0:

- the 402 challenge is inspected and matched against the documented tuple, with
  the payer's balance confirming that inspection moved nothing;
- one payment settles, and the settlement transaction is decoded to confirm
  exactly one `Transfer` from the payer for exactly 1000 base units;
- a duplicate request under the same idempotency key raises
  `X402ReconciliationRequiredError`, and **the payer's balance is unchanged**:
  the runtime did not pay twice;
- the recorded payment ends as a single `settled` row.

```bash
LIVE_X402_MAINNET_TESTS=true FLARE_AGENT_ALLOW_MAINNET=true npm run test:live
```

Two defects were found by this run that no mock could have caught. Both are
recorded in `docs/proofrails.md`:

1. **The runtime's payload was rejected by the real facilitator.** The x402 v2
   reference shape sends a packed 65-byte `signature`; the ProofRails facilitator
   reverted with `ECRecover: invalid signature 'v' value` until `v`, `r` and `s`
   were also included inside the authorization object. The signature itself was
   provably correct: the computed EIP-712 domain separator matches the on-chain
   USDT0 `DOMAIN_SEPARATOR`, and the signature recovers to the payer.
2. **The deployed endpoint returns no `receiptId`.** See I4 below.

**Still open:** the induced-failure cases. A connection dropped mid-settlement, a
genuine 409 `nonce_already_used` from the server, and a 5xx during settlement are
still only covered by mocks. Reproducing them requires cooperation from the
service or a fault-injecting proxy.

### B2. EVM broadcast: CLOSED on Coston2 and on Flare mainnet

**Closed for testnet as of 2026-08-10.** `tests/live/evm-execute.test.ts` runs the
full path against Coston2 and verifies every result by reading the chain:

- native transfer signed, broadcast, confirmed, recipient balance checked;
- `WNat.deposit()` executed, wrapped balance checked;
- ERC-20 `transfer` executed, recipient token balance checked;
- an over-limit transfer denied before the signer;
- a non-allowlisted selector denied on an allowlisted contract;
- a reverting call blocked by simulation;
- an idempotency-key replay refused;
- REQUIRE_APPROVAL raised, a tampered action rejected against the granted
  approval, then the exact action executed and confirmed on chain.

```bash
LIVE_COSTON2_EXECUTE_TESTS=true npm run test:live
```

**Closed on Flare mainnet 2026-11-03.** `tests/live/flare-mainnet-execute.test.ts`
ran the same path on chain 14 with FLR priced by the live FTSO feed, 7/7:
native transfer `0x100e69c2…a7e8`, `WNat.deposit()` `0xf3a1fd0f…99a3`, WNat
`transfer` `0xe2effd11…98ec`, approved transfer `0xa2ddda7a…7a1b`. After the
approved transfer the runtime was closed and reopened over the same SQLite file;
the consumed approval was refused under the original and a fresh idempotency key,
and the recipient balance did not move. That is the scenario behind the NO-GO claim
of the 2026-10-30 release review, run live.

```bash
LIVE_FLARE_MAINNET_EXECUTE_TESTS=true FLARE_AGENT_ALLOW_MAINNET=true FLARE_AGENT_EVM_PRIVATE_KEY=0x… npm run test:live -- tests/live/flare-mainnet-execute.test.ts
```

**Closed 2026-10-05 by battle test T5:** broadcasts were interrupted on Coston2
at exact points with real `SIGKILL`s through a fault-injecting RPC proxy. That
found a crash window with no stored hash, fixed by persisting the signed
transaction before broadcast and adding `runtime.reconcile()`. After the fix
every case ends with exactly one payment on chain and every replay refused
(`scripts/battle/t5-interrupt.mjs`).

### B3. The signer boundary needs an adversarial review: REVIEWED, NOT AUDITED

The central claim is that there is no route from caller to signer that bypasses
`AgentWallet.authorize`.

**One bypass in this class was found and fixed** by the author, while
preparing the adversarial review. That is not reassuring; it is the opposite. It means the surface had a hole that a year of the author
staring at it had not surfaced, and it was found only when the question changed
from "is this right?" to "how do I break it?".

**The bypass:** `assertGrant` verified that a grant was live but never that the
*request* being signed matched the action the grant authorised. A grant obtained
for a 1-wei transfer to an allowed recipient could be passed to
`signEvmTransaction` with an arbitrary `to`, `value`, `data` and `chainId`.
Policy evaluated action A; the signer produced a signature over transaction B. In
effect every grant was a bearer token for one signature over anything.

**The fix:** all three signing methods now re-derive the expected request from
`grant.action` and refuse a mismatch: EVM against `encodeEvmAction`, typed data
against the x402 payment's token, recipient, amount and chain, XRPL against the
payment's account, destination and amount. Regression tests are in
`tests/attack/grant-scope.test.ts`.

Three pre-existing tests broke when the check landed, because they had
been passing deliberately mismatched requests and only succeeded because nothing
checked. The tests were asserting the bypass, not the property.

**Since then:** two adversarial review rounds and a production-readiness audit
asked what *else* is in the same class, and the answer was not "nothing": they
found seventeen defects, all fixed (`docs/reviews/b3-findings.md`). A fourth round in
the battle test (T8, `docs/reviews/battle/T8.md`) got 13 unapproved signatures or
refunds out of 41 attempts before its fixes and 0 after. None of this is a
third-party audit, and that remains the open item.

### B4. Concurrency has only been tested in one process: CLOSED 2026-10-02

The SQLite `BEGIN IMMEDIATE` reservation is designed for cross-process safety and
was tested only within a single process.

**Closed by battle test T1** (`scripts/battle/t1-concurrency.mjs`, findings in
`docs/reviews/battle-test-findings.md`). Eight processes racing a $100 limit reserved
exactly $100 in 20 of 20 runs, `busy_timeout` fails cleanly under a held lock,
and `SIGKILL` mid-reservation leaves no torn row. The run also found that a
process opening the store under contention silently fell back to the in-memory
store (F1). That is fixed in `195d8ee`: an open or init error now throws.

### B5. Policy schema fuzzing: CLOSED by battle test T2

`policySchema` is the boundary between an owner's intent and what is enforced. A
policy that parses but means something other than intended is a silent authority
escalation.

**Needed:** property-based testing that a parsed policy never permits an action a
reasonable reading of the file would forbid, plus review of every `.default()` in
`src/policy/schema.ts` for whether the default is the safe direction.

**Closed by battle test T2** (`docs/reviews/battle/T2.md`). Twelve findings were fixed;
afterwards 2 x 10,000 fuzz cases produced 0 counterexamples (1,604 before the
fixes), and all 55 defaults were reviewed.

---

## Important: should be closed before a public release is promoted

### I1. The `0xFE` memo preimage is an inference: CLOSED 2026-10-02

`keccak256` over the ABI-encoded `PackedUserOperation`, derived from the
documented phrase "carry `keccak256(PackedUserOperation)` in the memo".

**Closed by the Flare contract authors.** The preimage was right: `abi.encode`
of the struct as one tuple, `signature` included, not the ERC-4337
`userOpHash`. They reproduced our test vector. The memo layout was wrong: both
custom opcodes carry a 10-byte header, `opcode | walletId (1) | executorFeeUBA
(8, big endian)`, which this runtime omitted, so every `0xFE` and `0xFF` memo it
built would have been rejected. Fixed, with a conformance test against
`@flarenetwork/smart-accounts-encoder`. Still not accepted by a live executor;
that waits on an end-to-end run.

**Live, 2026-10-05:** an `0xFF` instruction built by this runtime executed on
Coston2 (`LIVE_SMART_ACCOUNT_MEMO_TESTS=true`). The route, read from the
deployed contracts, is FAssets direct minting: an XRPL payment to the
AssetManager's direct-minting address with the memo mints FXRP into the
sender's personal account, and `MemoInstructionsFacet.handleMintedFAssets`
executes it. XRPL tx
`A6048CB36CFC171BF6491573493D2A8B47D0085D8F61207A83309A24AE542CFC`, 810-byte
memo; the account nonce went 0 to 1 and the user operation's FXRP transfer
landed, 122 seconds after payment.

### I2. FXRP minting has never completed: CLOSED 2026-10-04

Collateral reservation is prepared and policy-evaluated against live Coston2
state. Nothing beyond that has run. The workflow crash-safety tests use synthetic
steps, not real cross-chain timing.

**Probed live on 2026-09-29.** Everything needed to complete a mint is available
on Coston2 today, so this is work rather than a dependency on anyone:

- `AssetManager` resolves to `0xc1Ca88b937d0b528842F95d5731ffB586f4fbDFA`;
- **four agents are accepting business**, with 151, 754, 5 and 14 free lots
  (924 total);
- the collateral reservation fee for one lot computes to 2043733153638814016 wei,
  about 2.04 C2FLR.

**The missing code was written on 2026-09-29.** `prepareMintingPayment` now turns
a live reservation into the XRPL payment that pays it. Before that the runtime
could reserve collateral and could self-execute a mint given an FDC proof, but had
nothing for the step in between, so a mint could not be completed through it at
all. The module doc had claimed this method existed since the first release.

**`prepareExecuteMinting` is not on the ordinary path.** The agent's executor
watches for the minter's payment, obtains the FDC proof and calls `executeMinting`
itself, so a minter completing a normal mint never needs an FDC round trip. That
matters for scope: FDC being registry-aware only does not block FAssets minting.
`prepareExecuteMinting` covers the self-execution case, and only that call needs a
proof.

Three details in the payment are load-bearing, each taken from the deployed system
rather than assumed, and each covered by a test in `tests/fassets.test.ts`:
amount is `valueUBA + mintingFeeUBA` and not the value alone; the payment
reference travels as bare uppercase hex with no `0x` prefix under MemoType
`text/plain`; and a reservation that is not active is refused rather than paid.

Also on 2026-09-29: FAssets had **no offline test coverage at all** before this,
only the opt-in live Coston2 test. It now has 14 offline tests.

**Closed 2026-10-04.** One lot was minted end to end through the runtime
(`LIVE_FASSETS_MINT_TESTS=true`, `tests/live/fassets-mint.test.ts`):

- collateral reserved on Coston2, tx
  `0xf6684446730a44387096d2251493df5d4c7341bf53643ff248eba06227ccf6f1`,
  reservation 60730636, fee 2.09 C2FLR;
- the agent paid 10.025 XRP on the XRPL testnet with the payment reference,
  tx `A5C1CF84A49F88456269FECE168A4D0D9B5CA2D0D0D8F0D3DA102EA536286646`;
- 10 FXRP (10,000,000 UBA) received, exactly the lot value.

The agent executed the mint 1,798 seconds after payment. Payment-window expiry
has not been observed.

### I3. No real TEE proxy has been contacted: NOT BLOCKED, and one route is wrong

The FCC adapter is tested against an in-process fake. Route shapes are generalised
from one reference implementation and may not match other extensions.

**Probed live on 2026-09-29.** Two Flare-run TEE proxies on Coston2 answer right
now, so this was never blocked on finding an operator:

| Route the adapter assumes | `tee-proxy-coston2-1` | `tee-proxy-coston2-transfers` |
|---|---|---|
| `GET /info` | **200, correct** | **200, correct** |
| `POST /invoke` | **404** | **404** |
| `POST /direct` | 404 | **401**, so the route exists and needs auth |

`/info` returns a real attestation payload: `teeInfo` (challenge, public key x/y,
signing policy id and hash, chain id, state, TEE timestamp), plus `machineData`,
`dataSignature`, `attestation` and `proxySignature`.

So the guessed `/info` shape matched reality and **the guessed `/invoke` route did
not exist on either live proxy**. The invocation path on the transfers proxy is
`POST /direct`, which returns `401 unauthorized` without credentials. That is a
real defect in `DEFAULT_ROUTES` in `src/fcc/adapter.ts`, found by pointing the
adapter at live infrastructure rather than at the fake, in the same class as the
x402 facilitator `v`/`r`/`s` defect and the ProofRails relative-URL defect.

**Needed:** point the adapter at a live proxy, correct the invoke route, obtain
credentials for `/direct`, and validate `attestation` and `proxySignature` rather
than ignoring them. None of that waits on anyone outside Flare.

### I4. ProofRails evidence verification: partially advanced, still open

Progress on 2026-08-10. A project was registered via SIWE, an API key obtained,
and the real x402 mainnet settlement
(`0x802c267bfb9e8c84c7e63b45c094b616ea0ab84d019e19a9003cd7748009cb1c`) was
recorded through `POST /v1/iso/record-tip`, producing receipt
`07519658-ed03-42c5-872e-d143b05c2dc9`.

**One real bug was found and fixed by doing this.** The deployed API returns
`bundle_url` and `xml_url` as **paths relative to the service root**
(`/files/<id>/evidence.zip`), while the documentation shows them absolute. The
verifier passed the value straight to `fetch`, which throws on a relative path,
so evidence verification would have failed against every real receipt. Fixed by
`resolveArtifactUrl` in `src/proofrails/verify.ts`, covered by three tests.

**Still open, and now blocked service-side.** The receipt stayed `pending` for
over 20 minutes with `bundle_hash: null`, `flare_txid: null` and an empty
`/v1/anchors/{rid}`. `/v1/iso/events/{rid}` times out after 20 seconds. No
evidence bundle has been produced, so the verifier still has never opened a real
one, and the `manifest_inventory` and `manifest_signature` checks remain tested
only against synthetic ZIPs.

The runtime behaved correctly throughout: bounded exponential
backoff, and the timeout surfaced as `ProofRailsTimeoutError` with
`recommendedNextAction: 'wait'` and an explicit "must never trigger another
payment". That is the designed behaviour, demonstrated against a real stalled
receipt rather than a mock.

**Needed:** the receipt to reach `anchored`. Either the platform worker processes
it, or the project is in tenant mode and must submit the anchor itself and call
`POST /v1/iso/confirm-anchor`. Which of those applies is not visible from the
public API. Re-run verification once the receipt anchors; nothing in the client
needs to change.

### I5. The OpenAPI spec was unreachable during the build

`app.proofrails.com/openapi.json` returned HTTP 502. Routes come from the prose
documentation. ProofRails' own agent guidance says to fetch the OpenAPI and
require the operation to exist before relying on it; this runtime does not
currently do that check at startup.

### I6. Turnkey has never authenticated

The adapter targets the current SDK mechanism but has never held a session. Only
its failure modes are tested.

### I7. Redaction is a denylist

`redact()` matches known secret shapes and key names. Denylists miss things. It is
defence in depth behind "signers never return key material", and should not be
relied on alone.

---

## Worth doing

- **W1.** No CI until this build; "tests pass" meant "on the author's machine".
- **W2.** No dependency vulnerability scanning or SBOM.
- **W3.** No fuzzing of the x402 challenge parser, which parses hostile input.
- **W4.** No test asserts that MCP tool output is free of secrets; redaction is
  tested at the function level only.
- **W5.** The audit log is append-only by convention, not by construction. Anything
  with database write access can rewrite history.
- **W6.** Coston2 addresses in the example policies will go stale. They are
  documented with the date they were verified.
- **W7.** No multi-agent story. One policy and one store per runtime instance.

---

## What has actually been verified live

For balance, this has been exercised against real infrastructure, dated
2026-08-10:

| Verified | How |
|---|---|
| Contract registry resolution | `getAllContracts()` on Flare and Coston2 |
| FTSOv2 feed reads | `FLR/USD`, `XRP/USD`, `USDT/USD`, fresh timestamps |
| FAssets settings and agents | `lotSize`, `fAsset`, `collateralReservationFee`, agent list on Coston2 |
| Smart Account reads | `getPersonalAccount`, `getBalances`, `getNonce`, `getExecutor`, `getXrplProviderWallets` |
| Verified facet ABIs | Read from the deployed diamonds, not from documentation |
| **XRPL signed execution** | **Real 2 XRP payment on testnet, `tesSUCCESS`, validated, memo intact on ledger** |
| **XRPL policy enforcement** | Over-limit and wrong-destination denied before the signer; cumulative limit bound; idempotency replay refused |
| **EVM signed execution** | **Real Coston2 native transfer, `WNat.deposit()` and ERC-20 transfer, each confirmed and balance-checked on chain** |
| **EVM policy enforcement** | Over-limit denied; non-allowlisted selector denied; reverting call blocked by simulation; idempotency replay refused |
| **EVM approval binding** | REQUIRE_APPROVAL raised, tampered action rejected, exact action executed on chain, approval consumed |
| **x402 on Flare mainnet** | **Real USD₮0 payment settled through the ProofRails facilitator; challenge validated before signing** |
| **x402 never pays twice** | **Duplicate request refused with the payer's on-chain balance unchanged** |
| Approval round trip | Propose, approve via CLI, redeem, tamper rejected, replay rejected, against the durable store |
| MCP server | 32 tools over stdio (34 at the time of that run; the 3 FCC tools were removed 2026-09-29), live FTSO read, no forbidden tools exposed |

All three value-moving paths (XRPL, EVM and x402) have now been demonstrated
end to end with externally observable results. The evidence layer has not: no
ProofRails receipt has been polled to `anchored` and no real evidence bundle has
been verified, because the deployed endpoint did not return a receipt reference.

---

## How to help

The most valuable contribution is **B3**: try to reach a signer without going
through `authorize()`, or make it sign something `authorize()` did not approve.
One bypass of exactly that kind was already found and fixed. Assume there are
more.

`docs/reviews/b3-findings.md` and `docs/reviews/battle/T8.md` record what has already been
tried, so start from what they did not cover.

The battle test (`docs/reviews/battle-test-findings.md`) covered the rest of this page
that was not blocked on a third party, as nine ordered tasks with pass
criteria. B4 and B5 above are T1 and T2 there.
