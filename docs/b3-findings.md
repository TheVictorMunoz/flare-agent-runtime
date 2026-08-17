# B3 signer-boundary adversarial findings

Status: Review completed 2026-08-10; the five B3 findings were remediated the
same day and remain closed, each with a failing regression test observed first.
The claim as originally stated was **falsified**: the supplied public
`AgentWallet` API can reach the recording signer for requests containing
execution-relevant fields that the policy action did not bind, and one live
grant can sign more than once.

**The round-2 "all five closed" verdict below was correct about B3-01 to B3-05
and wrong to read as a clean signer boundary.** An independent production
readiness audit on 2026-08-16 found five further defects at the same SHA,
including a High one in the same XRPL signing method B3-04 had already touched,
and one caused directly by the round-2 fix for B3-01. They are recorded in
"Residual findings" at the end of this document and are now closed. Treat the
per-round verdicts above as the record of each round, not as a statement about
the boundary as a whole.

This was an offline, independent adversarial probe using the repository's `RecordingEvmSigner` and `RecordingXrplSigner`. No funded key, testnet, mainnet, deployment, commit, push, or external system was used. This is **not an audit**. The appropriate status is: **adversarially probed by an independent agent**.

## Executed evidence

Focused command:

```text
npm exec -- vitest run --project unit tests/attack/b3-boundary.test.ts
```

Actual result after repairing the incomplete EIP-3009 fixture and adding bounded probes:

```text
Test Files  1 passed (1)
Tests       9 passed (9)
Duration    7.72s
```

The first focused run, immediately after the schema repair, correctly exposed an invalid test input rather than a product result: the fixture's `validUntil: 2000000000` exceeded the fixed-clock policy window by 213636800 seconds. It was changed to `1786366800`, exactly one hour after the harness's fixed clock, before re-running. No production implementation was changed.

## Proven findings

| ID | Severity | What was achieved | Runnable PoC |
|---|---|---|---|
| B3-01 | High | A single live grant signed two otherwise identical native transfers with attacker-selected distinct nonces (`1`, `2`). The recording signer received two calls. `#liveGrants` is retired only by `settle()`/`release()`, not consumed when signing. This violates the stated one-grant/one-signature property and can yield two broadcastable transactions. | `tests/attack/b3-boundary.test.ts` — `reuses one live grant...` |
| B3-02 | High | An allowed EVM transfer grant signed a request with an attacker-selected nonce, gas limit, `maxFeePerGas`, and `maxPriorityFeePerGas`. Those fields are absent from `assertEvmRequestMatchesGrant`. A hostile direct caller can create an economically material fee exposure while preserving checked `to`, `data`, `value`, and `chainId`. | `tests/attack/b3-boundary.test.ts` — `signs with attacker-chosen nonce and fee fields` |
| B3-03 | High | An x402 grant with a policy-valid one-hour action window signed EIP-712 data using attacker-selected domain `name`/`version`, `validAfter`, `validBefore`, and nonce. Only recipient, amount, verifying contract, chain ID, and primary type are compared. The test uses the repository's real `TransferWithAuthorization` field schema. | `tests/attack/b3-boundary.test.ts` — `signs altered domain and validity/replay fields` |
| B3-04 | High for Smart Account-enabled XRPL policies; Medium otherwise | An XRPL payment grant signed a transaction with an unapproved destination tag and replacement memo. The policy action contained a different memo, but `assertXrplRequestMatchesGrant` checks only transaction type, account, destination, and amount. Destination tags and Smart Account instruction memos can change how a payment is routed/interpreted even with the same destination account and XRP amount. | `tests/attack/b3-boundary.test.ts` — `signs a changed destination tag and memo` |
| B3-05 | Medium, accounting integrity | A `fasset_reserve_collateral` action recorded `assetAmount: '0'` for its fAsset spend while the signer accepted a nonzero native value of `1000000000000000000` wei. This demonstrates that the reservation ledger does not represent the attached native collateral in the asserted record. Whether policy-side USD limits separately constrain this needs a dedicated accounting review. | `tests/attack/b3-boundary.test.ts` — `reserves zero FXRP units while signing nonzero native collateral` |

## Remediation status

All five were fixed in production code on 2026-08-10. Each was driven by a
failing test observed RED before the fix and GREEN after; the regression suite is
`tests/attack/b3-remediation.test.ts` (22 tests when independently rerun on
2026-08-11). The original PoCs in
`tests/attack/b3-boundary.test.ts` were inverted in place — each now asserts the
attack is refused, and the comment records what it previously achieved.

| ID | Status | Fix |
|---|---|---|
| B3-01 | **Fixed** | Grants are consumed synchronously at the top of every signing method, before any `await`, so concurrent callers cannot both pass. A second `#consumedGrants` set keeps `markSubmitted`/`settle`/`release` working after signing, so a signed transaction can still be recorded. Verified with a three-way concurrent race: exactly one signature. |
| B3-02 | **Fixed** | `assertFeeWithinPolicy` bounds `gas`, `maxFeePerGas`, `maxPriorityFeePerGas` and worst-case `gas × maxFeePerGas` against `policy.gas`. Those fields now carry non-null schema defaults, because "unset" previously meant unbounded. |
| B3-03 | **Fixed** | The EIP-712 domain is carried on `X402PaymentAction` as `eip712Name`/`eip712Version`, so it is covered by the action hash and policy-visible. Signing binds domain name, version, `verifyingContract`, `chainId`, `to`, `value`, `validAfter`, `validBefore` and `from`, and rejects a malformed nonce. |
| B3-04 | **Fixed** | `DestinationTag` and the full `Memos` list are compared exactly against the authorized action. |
| B3-05 | **Fixed** | Attached native value is priced, subjected to the per-transaction USD ceiling, and given its own reservation in the spend ledger under `<network>:native`. If that second reservation cannot be taken, the first is released and the action is denied. |

### A bug introduced by the B3-03 fix, and caught

Binding `validBefore` initially compared the action's window against a value the
x402 client recomputed from the clock. Those are two separate reads, so a
one-second tick between them would have rejected a legitimate payment
intermittently. `validBefore` is now derived from `action.validUntil` by
construction. Regression: "signs even when the clock advances between building
and signing".

### Design decisions taken

1. **Nonce is deliberately not bound.** An EVM nonce cannot be derived from the
   action — the executor reads it from the chain — and it cannot cause loss on
   its own: the chain rejects reuse, and a grant now authorises exactly one
   signature. A hostile nonce can at worst make a transaction not execute.
2. **Fee fields are bounded, not bound.** They likewise cannot be derived from
   the action. Policy ceilings are the control. The defaults
   (`maxGasLimit` 15,000,000; `maxFeePerGasWei` 5,000 gwei;
   `maxTransactionFeeWei` 10 FLR) are generous for ordinary Flare traffic and
   exist to bound the catastrophic case. **Production agents should tighten
   them.** This is a change in policy semantics: previously an unset gas field
   meant unbounded.
3. **The x402 authorization nonce is checked for well-formedness only.** It is
   generated per authorization and cannot be bound by equality. It is persisted
   before the signed request leaves the process, which is what makes
   reconciliation possible.

## Failed probes / controls observed

| Attempt | Result and evidence |
|---|---|
| Change EVM recipient, native value, calldata, or chain under an existing grant | Blocked by `tests/attack/grant-scope.test.ts`; expected signer call count is zero after denial. |
| Forge a structural copy of `AuthorizationGrant` | Blocked. The B3 test copies a genuine grant and gets `Signing was attempted without a valid authorization grant`; recording signer calls remain zero. The live grant set uses object identity. |
| Sign after `release()` | Blocked. The B3 test releases a valid grant, then a signing attempt is rejected and reaches no signer. |
| Ordinary reflection / serialization to recover an EVM signer | Not reproduced. `Object.getOwnPropertyNames`, `Reflect.ownKeys`, `Object.entries`, object spread, and `JSON.stringify` did not expose the recording signer. ECMAScript private fields held. |
| `data` versus ABI/function fields in normalized contract calls | Source inspection: `normalizeContractCall` makes `data` authoritative if present and then decodes that same `data`; `encodeEvmAction` signs `action.data`. No divergence was identified by inspection. |
| Registry metadata downgrade for a value-moving registered tool | Source inspection: `ToolRegistry.register` requires `toAction` for declared value-moving risk, and `runtime.callTool` invokes it before `execute`. This does not prove a malicious host plugin cannot have independent signing capability, which is outside the in-process signer-boundary claim. |
| Direct public signing call sites outside wallet checks | Source search found EVM signing only from `FlareExecutor`, typed-data signing only from `X402Client`, and XRPL signing only from `XrplClient`; each invokes the corresponding wallet method. The wallet methods themselves remain public and are the route used by the proven direct-call findings. |

## Residual doubt

1. The proved signatures were recorded by the repository test signer. They establish that the wallet boundary permits the requests; this review did not submit them to a real EIP-3009 token or XRPL network, by instruction.
2. The exact practical impact of x402 domain `name`/`version` changes depends on the target token's EIP-712 domain and verification implementation. The unbounded validity/nonce fields are independently material at the signer boundary.
3. The exact Smart Account impact of altered XRPL memo/tag requires a protocol-level test fixture that executes a real recognized instruction, but the signer boundary failure is already reproduced.
4. This pass did not use Node inspector/heap snapshots, a hostile same-process native addon, a compromised host, a compromised custody provider, a malicious RPC, or live network infrastructure. Those are not treated as clean results here.
5. Tool `toAction()`/`execute()` remains a trust boundary for registered host code. The runtime authorizes the action before `execute`, but a plugin that is itself provisioned with external signing authority is a separate capability boundary.

## Residual limitations after remediation

1. **Still not an audit.** This remains "adversarially probed by an independent
   agent, then remediated by the author". The fixes have not themselves been
   independently reviewed, and the reviewer that found these five did not get a
   second pass over the remediation.
2. **Item 5 of the original residual doubt still stands**: a registered tool that
   holds independent signing authority is a separate capability boundary this
   runtime does not police.
3. **Node inspector, heap snapshots, hostile native addons** remain untried.
4. The fee defaults are a judgement call about what is "generous but bounded" on
   Flare. They need review by someone with operational fee data.

## Test paths retained

- `tests/attack/b3-boundary.test.ts` — the original probes, inverted
- `tests/attack/b3-remediation.test.ts` — 21 regression tests, one per finding
- `tests/attack/grant-scope.test.ts` — the earlier grant-scope bypass

## Remediation review

**Independent review date:** 2026-08-11  
**Scope:** offline source review and deterministic in-memory tests only. No funded
key, testnet, mainnet, RPC, faucet, deployment, or external service was used.

**Overall verdict: remediation is not closed.** The synchronous Set mutation does
prevent the original concurrent double-signature race, but four material defects
remain in the remediation path: an invalid direct signing request burns a valid
grant; optional x402 action fields permit an attacker-selected EIP-712 domain;
XRPL memo type/format are not bound; and the second B3-05 reservation is not
settled or released with the primary reservation. The exact runnable evidence is
`tests/attack/b3-remediation-review-poc.test.ts`.

| Item | Verdict | Evidence |
|---|---|---|
| B3-01 grant consumption | **Partially fixed; liveness break found** | `consumeGrantForSigning` has no preceding `await` in the three signing methods, so the original concurrent race is closed. However it consumes before request validation. A hostile direct caller with a live grant can submit one mismatched request, receive a denial, and permanently prevent the legitimate request from signing. `#consumedGrants` has no expiry/cleanup until `settle()` or `release()`, so abandoned or failed signing flows also retain grants. Runnable PoC: `tests/attack/b3-remediation-review-poc.test.ts` — `B3-01 PoC...`. |
| B3-02 EVM fees | **Not falsified against shipped signers; coverage incomplete** | `assertFeeWithinPolicy` still skips an omitted field. The built-in Dev and Turnkey adapters, however, construct EIP-1559 requests explicitly and discard unknown legacy `gasPrice`; their public request type has no legacy/type-0 field. The reviewed source did not establish a broadcastable fee-cap bypass through those adapters. A recording signer can still receive incomplete fee requests, so this is not a proof that all future `EvmSigner` implementations are safe. |
| B3-03 EIP-712 domain | **Broken** | `eip712Name` and `eip712Version` remain optional in `X402PaymentAction`, and checks are conditional. `normalizeChallenge` supplies both and rejects a malformed HTTP challenge, but the public `AgentWallet.authorize()` accepts a directly constructed supported action without them. That grant signs arbitrary domain name/version with otherwise matching payment fields. Runnable PoC: `tests/attack/b3-remediation-review-poc.test.ts` — `B3-03 PoC...`. |
| B3-04 XRPL memos | **Broken** | The remediation compares only positional `MemoData`; `MemoType` and `MemoFormat` are ignored. A transaction with the authorized data and substituted type/format reaches the recording signer. Whether a particular downstream protocol interprets those fields materially requires its own integration test, but the stated full-memo binding is false. Runnable PoC: `tests/attack/b3-remediation-review-poc.test.ts` — `B3-04 PoC...`. |
| B3-05 dual reservation | **Broken** | The second native reservation is created, but only the primary `spendId` is stored on the grant. `markSubmitted`, `settle`, and `release` update only that primary record. Native collateral therefore remains `reserved` after both confirmed settlement and pre-sign release, incorrectly consuming future budget. Runnable PoCs: `tests/attack/b3-remediation-review-poc.test.ts` — both `B3-05 PoC...` cases. |

### Attempts, including failed attempts

| Attempt | Result |
|---|---|
| Race three identical signing calls under one grant | **Failed to break.** Existing `b3-remediation.test.ts` verifies exactly one fulfillment. Source confirms check/delete/add execute synchronously before the signer call yields. |
| Return a consumed grant to `#liveGrants` through `markSubmitted`, `settle`, or `release` | **Failed to break.** Source review shows only `authorize()` adds a live grant; `retireGrant()` deletes from both sets. The separate invalid-request consumption flaw remains. |
| Send an oversized EIP-1559 fee tuple | **Failed to break.** Existing regression assertions reject it before the signer. |
| Use legacy `gasPrice` / type-0 through the shipped Dev or Turnkey adapter | **Failed to establish.** Both adapters rebuild an explicit `type: 'eip1559'` payload from declared request fields and do not forward unknown properties. This is source-level evidence, not a live custody-provider verification. |
| Build a normal x402 action from a challenge without `extra.name`/`extra.version` | **Failed to break.** `validateRequirements()` rejects it. The direct public wallet action path remains exploitable and is covered by the B3-03 PoC. |
| Alter XRPL `MemoData`, memo count, destination tag, or memo order | **Failed to break.** Existing remediation tests reject these cases. Substituting `MemoType` and `MemoFormat` succeeds and is covered by the B3-04 PoC. |
| Cause second native reservation failure after primary reservation | **Not needed to falsify lifecycle correctness.** The successful dual-reservation path itself leaves the native record reserved after both `settle()` and `release()`. The memory-store mutex serializes individual reservations, but the pair is not represented as one atomic lifecycle unit. |

### Legitimate-traffic and live-coverage assessment

- **Local legitimate traffic:** existing remediation tests demonstrate ordinary
  in-policy EIP-1559 fees, matching x402 authorization, exact XRPL memo payment,
  zero-collateral FAsset authorization, and x402 clock drift. The new B3-05 PoCs
  show that legitimate successful settlement and a legitimate pre-sign release
  regress accounting state.
- **Live coverage:** **contradicted/unverified for this review.** `npm run test`
  excludes `tests/live/**`, so `npm run verify` cannot exercise a live path.
  `tests/live/evm-execute.test.ts` requires
  `LIVE_COSTON2_EXECUTE_TESTS=true` and a funded key; `tests/live/xrpl-execute.test.ts`
  requires `LIVE_XRPL_EXECUTE_TESTS=true` and uses the XRPL testnet faucet; and
  `tests/live/x402-mainnet.test.ts` requires two mainnet opt-ins plus a funded
  key and spends real USD₮0. Their claimed passing status is **reported**, not
  independently live-verified here. They were deliberately not run under this
  no-key/no-external-services instruction.

### Runnable commands

```text
npm exec -- vitest run --project unit tests/attack/b3-remediation-review-poc.test.ts
npm exec -- vitest run --project unit tests/attack/b3-remediation.test.ts tests/attack/b3-boundary.test.ts
npm run verify
```

## Remediation review addendum — recovery verification, 2026-08-11

**Scope:** local source inspection plus deterministic in-memory unit tests. No
funded key, RPC, testnet, mainnet, deployment, commit, push, or external service
was used.

**Verdict: remediation is not closed.** The original concurrent signing race is
blocked by synchronous grant consumption before the signer call. The following
remaining defects were reproduced by the review PoCs and confirmed by source
inspection:

- **B3-01:** `signEvmTransaction`, `signTypedData`, and
  `signXrplTransaction` consume a grant before validating the request. A denied,
  mismatched direct request therefore prevents a later matching request from
  signing.
- **B3-03:** `eip712Name` and `eip712Version` are optional on a directly
  authorized x402 action, and their comparison is conditional. A direct action
  omitting them signed typed data with `ATTACKER_DOMAIN` and version `999` in the
  recording signer.
- **B3-04:** XRPL matching compares `MemoData` but not `MemoType` or
  `MemoFormat`; a substituted type/format reached the recording signer.
- **B3-05:** the native-collateral reservation is created separately but is not
  tracked on the grant alongside the primary reservation. After both `settle()`
  and `release()`, the primary reservation changed state while the native record
  remained `reserved`.

**B3-02 boundary:** the targeted oversized EIP-1559 fee tuple is rejected by the
shipped remediation tests. The wallet still accepts requests with omitted fee
fields, so this review does not establish a universal fee-bound guarantee for all
current or future signer implementations. No broadcastable bypass was reproduced
through the reviewed built-in adapters.

**Executed 2026-08-11:**

```text
npm exec -- vitest run --project unit tests/attack/b3-remediation.test.ts tests/attack/b3-boundary.test.ts tests/attack/b3-remediation-review-poc.test.ts
Test Files  3 passed (3)
Tests       36 passed (36)

npm run verify
Test Files  13 passed (13)
Tests       205 passed (205)
```

The five review-PoC tests intentionally pass when the stated defect remains.
Passing `npm run verify` establishes local formatting, lint, typecheck, unit-test,
and TypeScript-build success; it does not close the reproduced defects or provide
live-network evidence.

---

## Remediation round 2 — status after the review, 2026-08-11

The review above was correct on all five points. Everything it reported as
**Broken** has since been fixed, and the B3-02 residual it left open has been
closed as well. The sections above are preserved as the record of what was
found; this section supersedes their verdicts.

Each fix was driven by a failing test observed first. The review's five PoCs in
`tests/attack/b3-remediation-review-poc.test.ts` were inverted in place once the
exploits stopped working, so the file still records what each one achieved.

| Item | Review verdict | Now | Fix |
|---|---|---|---|
| B3-01 | Partially fixed; liveness break | **Closed** | `assertGrantSignable` checks the grant, the request is validated, and only then does `consumeGrantForSigning` spend it. All three steps are synchronous, so the original concurrency race stays closed while an invalid request no longer burns a valid grant. `#consumedGrants` was bounded at 512 entries by evicting the oldest — **that part of this fix was itself a defect**, FLARE-RT-002 below, and has since been replaced. |
| B3-02 | Not falsified; coverage incomplete | **Closed** | `gas` and `maxFeePerGas` are now *required* on every EVM signing request. The ceiling previously applied only to fields the caller chose to send, which is not a ceiling. |
| B3-03 | Broken | **Closed** | `eip712Name` and `eip712Version` are mandatory at signing. An action that cannot state its EIP-712 domain is refused outright, which closes the directly-constructed action path that bypassed the conditional comparison. |
| B3-04 | Broken | **Closed** | `MemoType` and `MemoFormat` are compared alongside `MemoData`, positionally, as a hex-encoded triple. |
| B3-05 | Broken | **Closed** | The native reservation id is carried on the grant as `nativeSpendId`. `markSubmitted`, `settle` and `release` iterate both records, so the two move together and native collateral no longer stays `reserved` after settlement or release. |

### Evidence

```text
tests/attack/            44 passed
npm run verify           207 passed  (format, lint, typecheck, unit, build)
live Coston2 + XRPL      14 passed   (real signed transactions, both chains)
```

The live suites were re-run after the changes specifically to confirm the
stricter binding does not reject legitimate traffic. It does not: real EVM
broadcasts on Coston2 and real XRPL testnet payments both still complete.

### Changed in this round

- `src/wallet/agent-wallet.ts` — all five fixes.
- `tests/attack/b3-remediation-review-poc.test.ts` — PoCs inverted to regressions.
- `tests/attack/b3-remediation.test.ts` — two tests added for the B3-02 residual.
- `tests/attack/`, `tests/wallet.test.ts`, `tests/policy.test.ts` — signing
  requests updated to carry the now-required fee fields.

### Still open

1. **This round has not been independently reviewed either.** The reviewer that
   found these five did not get a pass over the fixes. The same argument that
   justified the first review applies again.
2. The reviewer's note stands that live-suite results are *reported* rather than
   independently verified by that review. They are reproducible with the
   documented environment variables.
3. Everything under "Residual limitations after remediation" above remains true.

---

## Residual findings — production readiness audit, 2026-08-16

The independent review the section above called for was run as a production
readiness audit against SHA `9ba4841`. Its verdict was **NOT READY TO ANNOUNCE**
and it found five defects the B3 rounds had not, each with a recorded
deterministic proof of concept. All five are now closed, each driven by a
regression observed failing first.

Two of them are worth reading as a lesson rather than a list. FLARE-RT-001 sits
in `assertXrplRequestMatchesGrant`, the same method B3-04 had already been
fixed in — B3-04 added the missing *payment* fields and left the *envelope*
fields nobody had enumerated. FLARE-RT-002 was introduced by the round-2 fix for
B3-01: the 512-entry bound added to stop a leak silently revoked the ability to
settle an already-signed transaction. A fix is not a closed boundary, and a
bound added without asking what the bounded thing is for can be worse than the
leak it replaced.

| ID | Severity | Defect | Closed by |
|---|---|---|---|
| FLARE-RT-001 | High | `assertXrplRequestMatchesGrant` compared the payment identity fields and signed whatever else the caller supplied. PoC reached the signer with `Fee: 1000000000` and `Sequence: 777` under a valid 1 XRP grant. | `assertXrplEnvelopeWithinPolicy`: `xrpl.maxFeeDrops` ceiling, mandatory `Fee`/`Sequence`/`LastLedgerSequence`, strict field allowlist, `Flags` absent or zero, `xrpl.maxLedgerValidityWindow`. `tests/attack/xrpl-envelope.test.ts` |
| FLARE-RT-002 | Medium | `#consumedGrants` evicted the oldest entry past 512. Those entries are how `settle`/`markSubmitted`/`release` recognise an already-signed grant, so unrelated traffic made a broadcast transaction un-reconcilable. PoC signed 513 grants; settling the first was rejected. | Eviction removed; entries leave only on settle/release. `maxOutstandingSignedGrants` fails closed with `ReconciliationRequiredError` instead. `outstandingSignedActions()` is the durable view for restart recovery. `tests/attack/grant-lifecycle.test.ts` |
| FLARE-RT-003 | Medium | `x402` `inspect`/`fetch` sent the agent-chosen URL to the network and consulted policy only on a 402. Any other status was fetched and returned with no policy involvement. PoC read a link-local URL. | `src/core/url-policy.ts`, shared by both entry points and run before the first request. Resolves and classifies addresses, HTTPS-only, no embedded credentials, manual redirect following with per-hop re-checks. Owner-controlled through the policy `http` block. `tests/x402-ssrf.test.ts` |
| FLARE-RT-004 | Low | `redact()` never looked inside URLs or recognised bearer tokens, and `X402PaymentRecord` was written straight to the store, bypassing the redaction `AuditLog` applies. | URL query and userinfo redaction, auth-scheme and vendor-token patterns, and redaction plus length bounds on the x402 persistence path. `tests/redact.test.ts` |
| FLARE-RT-005 | Medium | `readZip` inflated without bounds and `verifyReceipt` downloaded with `arrayBuffer()`. A receipt-supplied bundle URL could return a decompression bomb. | `ZipLimits` checked before inflate, zlib `maxOutputLength` so an understated header cannot get past, streamed and counted download. `tests/zip-limits.test.ts` |

### Evidence

```text
npm run verify           338 passed  (format, lint, typecheck, unit, build)
tests/attack/             75 passed
```

Counts are current at the time of writing; `npm run count:tests` prints them and
`npm run verify` fails if the figure quoted in `README.md` has drifted.

### Still open after this round

1. **The audit was read-only and its fixes have not been independently
   reviewed.** The same argument that justified the first two reviews applies to
   this one. Nothing here has had a hostile pass over it.
2. Live suites have not been re-run against these changes. The XRPL envelope
   binding is the change most likely to reject legitimate traffic, because it
   makes `Fee`, `Sequence` and `LastLedgerSequence` mandatory at the signing
   boundary. Autofill supplies all three, so it should pass, but *should* is not
   evidence and this is exactly what a funded testnet run is for.
3. Remote provenance is still unverified. The audit's authenticated GitHub API
   query returned 404 and `git ls-remote` returned 403, so remote visibility,
   release tags, CI status and npm publication remain unconfirmed.
4. Everything under "Residual limitations after remediation" above remains true.
