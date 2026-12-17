# Threat model

Threats the runtime addresses, how, and what evidence supports each claim. This
is the project's own assessment; no independent firm has reviewed it.

**Status** values:

- **Prevented**: the supported API does not allow it, and tests exercise the
  case.
- **Mitigated**: likelihood or impact is reduced; the residual risk is stated.
- **Out of scope**: not addressed.

**Evidence** values:

- **Live**: tested against a public network with an independent check of the
  result. See [`verification.md`](verification.md).
- **Test**: covered by automated tests in this repository.
- **Design**: follows from the structure of the code; no direct test.

## Summary

| # | Threat | Status | Evidence |
|---|---|---|---|
| 1 | Malicious or prompt-injected model output | Prevented | Test, Live |
| 2 | Malicious tool or API response | Prevented (policy); Mitigated (content) | Design |
| 3 | Prompt injection through purchased content | Prevented (policy) | Design |
| 4 | Arbitrary calldata | Prevented | Test, Live |
| 5 | Destination substitution | Prevented where allowlists are set | Test, Live |
| 6 | Tampered x402 payment requirements | Prevented | Test |
| 7 | Replay and duplicate payment | Prevented | Test, Live |
| 8 | Concurrent spending race | Prevented | Test |
| 9 | Price oracle failure | Mitigated | Test, Live |
| 10 | Token names chosen by the counterparty | Prevented | Design, Test |
| 11 | Signer compromise | Out of scope; impact bounded | Design |
| 12 | Key exposure through the environment or host | Out of scope; mitigated for logs | Test |
| 13 | Approval replay | Prevented | Test, Live |
| 14 | Expired approval | Prevented | Test |
| 15 | Policy changed at runtime | Prevented | Design |
| 16 | Cross-chain partial failure | Mitigated | Test, Live |
| 17 | Retry after crash or restart | Prevented | Test, Live |
| 18 | Malicious tool metadata | Mitigated | Test |
| 19 | Contract upgrades and address changes | Mitigated | Live |
| 20 | RPC failure | Mitigated | Test |
| 21 | Malicious RPC endpoint | Out of scope | |
| 22 | Chain reorganisation | Out of scope beyond configured depth | Design |
| 23 | Denial of service against the agent | Out of scope | |
| 24 | Approval request flooding | Mitigated | Design |
| 25 | Dependency supply chain | Mitigated | Design |
| 26 | Smart Account instruction runs unchecked calls | Prevented by default; Mitigated when enabled | Test |
| 27 | Core Vault payment minting to an unchecked recipient | Prevented | Test |
| 28 | Redirect carries a payment or credential to another host | Prevented | Test |
| 29 | Forged or substituted ProofRails evidence | Mitigated | Test |
| 30 | Terminal control sequences in owner output | Mitigated | Test |
| 31 | Agent edits its own policy or store | Mitigated | Test |
| 32 | Executor exceeds a user's delegation | Prevented by the contract, which is unaudited | Test, Live |
| 33 | Compromised executor spends the rest of a grant | Mitigated | Test |

## Details

### 1. Malicious or prompt-injected model output

Model output is converted to an action, evaluated by the policy engine, and
allowed or refused. The policy is loaded once from the owner's file and no
runtime API or MCP tool changes it. The most an adversarial model can do is
spend within the limits it was given, so limits and `agent.expiresAt` should be
set accordingly.

A defect in this class was found and fixed during internal review: a grant could
be used to sign a transaction other than the one it authorized. Signing methods
now re-derive the transaction from the grant
([`reviews/b3-findings.md`](reviews/b3-findings.md)).

Evidence: `tests/policy.test.ts`, `tests/wallet.test.ts`,
`tests/attack/grant-scope.test.ts`, `tests/attack/b3-*.test.ts`. Live: over-cap
and unlisted-selector actions denied before signing on Flare mainnet. The claim
that no other route to a signer exists is a design claim.

### 2. Malicious tool or API response

Responses are returned as data and never read as configuration. A response with
false content can still lead the agent to act on it within its limits. Use
`contracts.allow`, recipient allowlists and spending limits to bound what any
response can lead to.

### 3. Prompt injection through purchased content

Follows from 1 and 2. A paid response that says "send funds to 0x…" changes
nothing about policy; any resulting action is evaluated on its own. The agent
skill tells the agent to report such content.

### 4. Arbitrary calldata

Calldata is decoded against the supplied ABI, Flare protocol ABIs and standard
interfaces. A selector the built-in ABI (ERC-20, ERC-4626, Flare protocol)
defines is decoded only with the built-in fragment; the caller's ABI is used
only for selectors the runtime does not know. Receivers and owners are found by
selector, so a colliding fragment cannot rename a call or hide its receiver.
Undecodable calldata is denied unless `contracts.allowUndecodable` is set.
Decoded calls are checked against contract and selector, so allowing a contract
does not allow all of its methods.

Amounts must be canonical base-unit integers, and the action hash lowercases
all `0x` hex, so a second spelling of an open action is refused as the same
action.

Evidence: `tests/policy.test.ts`, `tests/attack/decode-audit-2026-12.test.ts`. Live: a non-allowlisted selector on an
allowlisted contract denied on Flare mainnet; an unlisted `undelegateAll` built
by the Flare MCP server refused on Coston2.

### 5. Destination substitution

Recipients are checked against `recipients.allow` and `recipients.block`, x402
recipients against `x402.allowedRecipients`, and XRPL destinations against
`xrpl.allowedDestinations` and optionally the on-chain Smart Account provider
list. Recipients encoded in calldata or minting memos (reward claims,
`depositTo`, FXRP mint recipients, ERC-4626 receivers) are subject to the same
rules, and the owner of the shares an ERC-4626 `withdraw` or `redeem` spends
must be this wallet. A redemption payout address must be a valid classic XRPL
address, read from the raw calldata bytes. A changed recipient changes the
action hash and invalidates an approval.

Residual: with `recipients.default: allow` and no allowlist, any destination is
permitted within the spending limits.

Live: an XRPL destination outside the allowlist denied on XRPL mainnet; a reward
claim to another address refused on Coston2.

### 6. Tampered x402 payment requirements

Before signing, the runtime checks network, chain ID, token address, amount,
recipient, facilitator, validity window, endpoint host and the configured
maximum. Malformed challenges, including those without EIP-712 domain
parameters, are rejected before policy evaluation. Policy rules on the URL that
returned the 402, after any redirects.

Evidence: `tests/x402.test.ts`, `tests/attack/x402-audit-2026-12.test.ts`, each
case asserting no signature and no paid retry. Tested against local servers
only.

### 7. Replay and duplicate payment

x402 authorizations are stored with their nonce before the request is sent. Any
non-2xx answer after signing (3xx included), a lost response, an unreadable
`PAYMENT-RESPONSE` or an oversize paid response marks the payment `unknown` and
raises `X402ReconciliationRequiredError`. A second request with the same
idempotency key is refused. `reconcile` releases an unused authorization only
when the chain's block time is more than 120 seconds past `validBefore`, and
reads a released payment once more in case it settled late.

Live: on Flare mainnet, a duplicate request was refused and the payer balance
did not change. Fault injection over real sockets (TCP reset, truncated body,
409, 500, 503, timeout, false 200, 400, second 402) produced one signature and no
second payment in each case.

### 8. Concurrent spending race

Reservations are atomic (`BEGIN IMMEDIATE` in SQLite, a mutex in memory). Five
concurrent $30 requests against a $100 cap produce three grants in both stores.
Eight OS processes on one SQLite file reserved exactly the limit in 20 of 20
runs.

Spend transitions are guarded in the same atomic step: a record does not leave
`confirmed`, `failed` or `released` except to `confirmed`, and `reconcile` keeps
a never-signed reservation younger than `inFlightLeaseMs` (10 minutes) open as
`in_progress`. An execution whose reservation was released elsewhere stops with
`RECONCILIATION_REQUIRED` before signing. Evidence:
`tests/attack/surface-audit-2026-12.test.ts`.

Residual: a custom `Store` that does not implement atomic reservation
reintroduces the race.

### 9. Price oracle failure

An FTSO feed older than `maxAgeSeconds` (300 by default) is treated as
unavailable, and a USD limit with no price denies the action.

Residual: a fresh but wrong feed is used. `perAsset` unit limits avoid price
feeds entirely.

### 10. Token names chosen by the counterparty

Stablecoins are priced by contract address only. The EIP-712 domain name in an
x402 challenge is not used for pricing.

### 11. Signer compromise

The runtime limits what it asks a signer to sign. It does not protect a key
that is compromised elsewhere. Use hardware-backed or remote custody for
material balances.

### 12. Key exposure through the environment or host

Development signers read keys from environment variables. Any process running
as the same user, including an agent with shell access, can read them and sign
outside the policy. This is out of scope for the runtime and is the main reason
to use a remote signer with its own policy in production.

`redact()` removes key material from logs, audit records and tool results.
Configured RPC and XRPL endpoints are reduced to their origin, and
`flare_status` reports the RPC origin only, so a provider key in the URL is not
returned. Development signers, EVM and XRPL, refuse mainnet unless
`FLARE_AGENT_ALLOW_MAINNET=true`. Evidence: `tests/wallet.test.ts`,
`tests/attack/surface-audit-2026-12.test.ts`.

### 13. Approval replay

An approval is consumed before signing and authorizes one execution. Reuse
raises `ApprovalMismatchError`.

Live: on Flare mainnet, a consumed approval was refused after a restart on the
same SQLite file, under both the original and a new idempotency key.

### 14. Expired approval

Approvals expire after `approval.expiryMinutes`. Redeeming an expired approval
raises `ApprovalExpiredError`.

### 15. Policy changed at runtime

The policy has no setter, and no MCP tool or CLI command writes it. Changing it
requires editing the file and restarting. `policy_get_effective_limits` is
read-only.

### 16. Cross-chain partial failure

Cross-chain operations are persisted workflows. An interrupted value-moving step
stays `running` and the workflow moves to `needs_reconciliation`; the step is not
repeated until a `reconcile` hook or the owner resolves it.

Residual: the runtime guarantees the step is not repeated; it cannot guarantee
that the follow-up steps complete.

Evidence: `tests/workflow.test.ts`. Live: FXRP mints completed on Coston2
through both the Core Vault and the collateral reservation paths.

### 17. Retry after crash or restart

A write that may have been signed stays open after a crash. The same action is
refused under any idempotency key until `reconcile` settles it from the chain.
A failure before signing releases the reservation.

Evidence: `tests/reconcile.test.ts`, `tests/xrpl-final-outcome.test.ts`. Live:
broadcasts interrupted with `SIGKILL` on Coston2 ended with one transaction on
chain and every replay refused; reused idempotency keys refused on Flare and
XRPL mainnet.

### 18. Malicious tool metadata

Tool metadata is supplied by the application and is not used for security
decisions. A tool declared as a read that produces a value-moving action is
still evaluated. A tool declared as value-moving that cannot produce an action
is refused at registration.

### 19. Contract upgrades and address changes

Protocol addresses are resolved through `FlareContractRegistry` at startup.

Residual: FAssets `AssetManager` and `MasterAccountController` are EIP-2535
diamonds, so their behaviour can change at a fixed address. Allow specific
selectors and review policies after upgrades. Addresses listed with `address:`
are the owner's responsibility.

### 20. RPC failure

RPC errors raise `RpcError` with `recommendedNextAction: 'retry'`. A failure
before signing releases the reservation; a failure after signing leaves the
record open for reconciliation.

### 21. Malicious RPC endpoint

Simulations and reads, including precondition readings, are only as reliable
as the configured endpoint.

### 22. Chain reorganisation

Receipts are awaited at a configurable confirmation depth (1 by default). A
reorganisation deeper than that can undo a recorded transaction; the audit
record keeps the hash for reconciliation.

### 23. Denial of service against the agent

`rateLimits` bound how much an agent can do, not how often it can be
interrupted. Polling has bounded budgets, so a stalled service causes a timeout
rather than an endless loop.

### 24. Approval request flooding

Proposing an identical action reuses the open approval request. An agent that
proposes many different actions above the approval threshold can fill the
owner's queue; `rateLimits` bound the rate.

### 25. Dependency supply chain

Runtime dependencies are `viem`, `xrpl`, `zod`, `yaml` and the MCP SDK. The x402
client and the ZIP reader are implemented in this repository, and persistence
uses Node's built-in `node:sqlite`. Turnkey packages are optional. CI runs
`npm audit`, checks that no dependency has install scripts, and regenerates the
license inventory. Third-party GitHub Actions are pinned to commit SHAs, and
checkouts use `persist-credentials: false`. Releases are published with npm
provenance and an SBOM.

### 26. Smart Account instruction runs unchecked calls

An `0xFE`/`0xFF` memo makes the payer's personal account run arbitrary calls.
Every such memo is denied unless `smartAccounts.allowInstructions` is true. When
it is, the full user operation is required, each `executeUserOp` call is
checked against `contracts` and `recipients`, and the owner approves every
instruction with the decoded calls shown.

Residual: the calls are not counted against spending limits. The owner's
approval is the control.

Evidence: `tests/attack/decode-audit-2026-12.test.ts`.

### 27. Core Vault payment minting to an unchecked recipient

FAssets reads a destination tag before the memo, so a tagged payment to the Core
Vault mints to the tag's registered recipient. A tag to the Core Vault is
refused, the payment must carry exactly one direct-minting or instruction memo,
and minting must be known to be open. While the Core Vault address cannot be
read, every tagged XRPL payment is refused.

Evidence: `tests/attack/decode-audit-2026-12.test.ts`.

### 28. Redirect carries a payment or credential to another host

The paid x402 request goes to the URL that issued the 402 and does not follow
redirects. Other requests drop caller headers and the body on a cross-origin
redirect, and a cross-origin 307/308 with a body is refused. The ProofRails
client and the FCC adapter's unpaid requests refuse redirects. Response bodies
are capped by `http.maxResponseBytes`.

Evidence: `tests/attack/x402-audit-2026-12.test.ts`,
`tests/attack/proofrails-audit-2026-12.test.ts`.

### 29. Forged or substituted ProofRails evidence

The anchor contract and chain 14 are pinned, and the registry is only a
cross-check. A bundle must be signed and its manifest must list every archive
file. Ambiguous ZIP archives are refused. `bundle_receipt_id` checks the
receipt id, and `expectedTransactionHash` binds a receipt to a payment.

Residual: the signing key travels in the bundle and is not pinned. Without
`expectedTransactionHash`, which payment a receipt records is not established.

Evidence: `tests/attack/proofrails-audit-2026-12.test.ts`.

### 30. Terminal control sequences in owner output

The CLI escapes control and bidi characters in everything it prints, log lines
escape C1 and bidi characters, and MCP text and URL inputs with control or
invisible formatting characters are refused. Approval requests store the x402
endpoint in its normalized form.

Evidence: `tests/attack/surface-audit-2026-12.test.ts`.

### 31. Agent edits its own policy or store

An agent that can write the policy file or the store can widen its own grant.
`flare-agent mcp` warns on stderr when either is inside its working directory;
`--policy` and `--store` place them elsewhere. The `flare-agent-mcp` entry point
does not warn.

Residual: the warning does not stop the server. File permissions are the
owner's responsibility.

Evidence: `tests/attack/surface-audit-2026-12.test.ts`.

### 32. Executor exceeds a user's delegation

The `LoopDelegation` contract checks the executor, budget, per-execution cap,
interval, expiry, revocation, nonce and operation on every call, without this
runtime. `tests/attack/delegation-onchain.test.ts` sends transactions signed with
the executor's real key straight to a node; `tests/live/delegation-coston2.test.ts`
does the same on Coston2.

Residual: the contract has not been audited.

### 33. Compromised executor spends the rest of a grant

Whoever holds the executor key can run the operations the user listed until the
budget is gone or the user revokes. It cannot add a recipient, name itself as
one, redirect vault shares or deposit below the share rate the user signed. The interval, cap and expiry decide how fast it can go.

Residual: loss up to the remaining budget if a listed recipient is hostile, or is
a contract that lets anyone collect what it receives, or if a listed vault is
malicious; and up to the signed margin (5% by default) of each deposit through
share price manipulation.
