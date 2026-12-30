# Changelog

Notable changes to `flare-agent-runtime`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Before 1.0, a minor version may change exported APIs. Any change to a default
that affects what an agent may do without the owner editing the policy is listed
under **Security defaults**. Read those entries before upgrading.

## [Unreleased]

## [0.2.2] - 2026-12-30

No code changes. The README published to npm now matches the repository.

### Documentation

- `LoopDelegation` is deployed on Flare mainnet at `LOOP_DELEGATION_ADDRESS`, with
  its source verified on the Flare and Coston2 explorers. A live mainnet run is
  recorded in `docs/verification.md`.

## [0.2.1] - 2026-12-30

The first published release with the 0.2.0 changes below. 0.2.0 was tagged but
never reached npm: the release gate's `npm audit` check stopped it on two new
dependency advisories.

### Fixed

- hono 4.13.28 (GHSA-fchq-xxfc-3c5m, low). hono comes in through
  `@modelcontextprotocol/sdk`; the advisory is in its AWS Lambda adapter, which this
  package does not use.
- minimatch 11.0.31 (GHSA-p9q2-3w37-w9wr, moderate), a development dependency only.

## [0.2.0] - 2026-12-17 (not published to npm)

### Security

- **A hand-built action could carry a call policy did not see.** A
  `smart_account_execute` or `fasset_*` action accepted any calldata, so code
  passing its own action object to `runtime.execute()` could send, for example, an
  ERC-20 `transfer` to a contract the policy allowed, with the recipient, asset and
  spending rules not applied. Present in 0.1.0 to 0.1.2. No MCP tool accepts such an
  action. These types now accept only MasterAccountController and AssetManager
  calls.
- **Caller-stated token decimals and symbol are dropped** when the token's own
  cannot be read. Previously they were kept, and could get past USD limits and
  symbol allowlists.
- **The FXRP amount of a lot-based action is taken from its lots** and the live lot
  size, and the AssetManager must be the live one.
- **An EVM action for a network other than the runtime's is refused.** It used to be
  evaluated without chain facts, signed for that network and sent to the wrong node,
  and the error quoted the signed transaction. Broadcast errors no longer do.
- `runtime.evaluate()` refuses malformed actions, as `execute()` does, instead of
  answering ALLOW.

### Security defaults

- **The executor address in an FAssets `redeem`, `redeemAmount` or
  `reserveCollateral` call** must be zero, this wallet, or on `recipients.allow`. It can
  collect the native value attached for it, and was neither checked nor shown.
- A `smart_account_execute` action must name the live MasterAccountController and the
  XRPL account in its calldata.

### Added

- **Delegated execution.** A user authorizes a capped ERC-20 budget once, in the
  new `LoopDelegation` reference contract, and the agent spends from it with its
  own executor key. `runtime.delegations` prepares the user's unsigned
  authorization and revocation, and the agent's `delegated_execute` action,
  which `runtime.execute()` runs through the existing policy, simulation,
  approval, spending and audit path. MCP: `delegation_get_grant` and
  `delegation_execute`. The contract enforces every limit itself. It was reviewed
  by the project, not by an independent firm. See `docs/delegation.md`.
- `contracts/` ships in the package, with the compiled ABI, bytecode and code hash
  exported as `LOOP_DELEGATION_*`.
- `runtime.xrplNetwork`: the configured XRPL network, read from config with no
  RPC call.

### Fixed

- `flare-agent smart-account prepare` no longer reads the Coston2 block height
  before preparing; it only needed the XRPL network. Its unit test failed with
  no network access (#7, reported by @AnubisCrypto666).
- `give-agent-10`: steps 9-10 claimed an allowed action but the vault deposit
  is denied, correctly, because the demo vault cannot be priced. The heading,
  comments and output (now with the reasons) say so. Step 1 no longer reads the
  network, and the README no longer calls it a fake chain (#7).
- Base URL trimming no longer uses a regex with quadratic backtracking (CodeQL
  js/polynomial-redos), and an invalid XRPL seed error no longer quotes the
  decoder message, which could name a character of the seed.

### CI

- CodeQL code scanning on every PR, push to `main` and weekly.
- Unit tests and the example run with every Flare RPC pointed at a closed port,
  so a hidden network read fails CI.

## [0.1.2] - 2026-12-08

### Added

- **On-chain preconditions.** `preconditions` in the policy names view functions
  that must return `true` before any value-moving action is allowed, for
  example `isVerified(string)` on a verification contract. The engine reads them
  itself through a `PreconditionReader` on every evaluation, with no cache and no
  evaluation-context field a caller could fill. A `false`, a failed read or a
  return that is not exactly one ABI-encoded `bool` denies the action. A
  precondition for a network other than the runtime's stops the runtime at
  startup. The runtime reads with a plain `eth_call`, so an EIP-3668
  `OffchainLookup` revert counts as a failed read and is not followed.
  `PolicyEngine` takes the reader as an optional fourth constructor argument;
  `PreconditionReader` is exported, and `effectiveLimits()` lists the
  preconditions. A policy without `preconditions` behaves as before.
  Contributed by @TonyMaccaroni79 (#6).
- **Live Coston2 test for preconditions** (`tests/live/preconditions-coston2.test.ts`),
  run with the read-only Coston2 suite: a real contract's `true` allows, its
  `false` denies, and an address with no code denies.

### Security defaults

- **`xrpl.requireSmartAccountDestination` accepts only the FAssets
  direct-minting address.** Flare supports only direct-minting Smart Account
  instructions; payment-reference instructions to "provider wallets" are no
  longer supported (removed on Coston2 on 2026-12-03). Provider wallets are no
  longer accepted as a destination on any network, so XRP is not sent to an
  address that no longer runs instructions.

### Fixed

- **Smart Accounts on Coston2.** `lookup` failed there because
  `getXrplProviderWallets()` now reverts with `FunctionNotFound`. It now returns
  `providerWallets: []` in that case (any other read failure still throws) and
  a new `directMintingAddress` field. `prepareInstruction` no longer falls back
  to a provider wallet when built without a direct-minting reader; it refuses.

### Dependencies

- `viem` floor raised to `^2.58.10`, which depends on the patched `ws` 8.23.1.
  A clean install no longer reports
  [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr), so
  the `ws` override the README suggested is no longer needed.
- Only `viem` (and its `ox`) moved in the lockfile; other dependencies stay on
  the versions already tested. `npm audit --omit=dev` reports 0
  vulnerabilities.

## [0.1.1] - 2026-12-03

### Added

- **Welcome screen.** `flare-agent` with no arguments shows the network, whether
  a policy file and signers are present, and the first commands to run. It makes
  no network calls.
- **`flare-agent init`.** Writes a starter `agent-policy.yaml` for `--network`
  (small limits, contracts denied by default, an approval threshold, expiry in
  30 days). Refuses to replace an existing file without `--force`.
- **Readable output on a terminal** for `status`, `ftso`, `balances`, `help` and
  errors. Piped output and `--json` are unchanged. Colour follows `NO_COLOR`,
  `FORCE_COLOR` and `TERM=dumb`.

### Fixed

- Explorer links in execution results were redacted to `.../tx/[redacted]`
  because the transaction hash looks like a private key. An `explorerUrl` of the
  exact form `https://<host>/tx/0x<64 hex>` is now kept; anything else in that
  field is still scrubbed.
- `approvals list` and `approvals show` print the amount in coin units next to
  the base units, for example `1.5 C2FLR (1500000000000000000 base units of
  coston2:native)`. Records written by 0.1.0 still show base units only.
- Node 22's SQLite `ExperimentalWarning` is no longer printed by `flare-agent`
  and `flare-agent-mcp`. Other warnings still are.

### Dependencies

- `ws` `^8.23.1` added as a direct dependency, so the XRPL client loads a `ws`
  not affected by GHSA-37g9-w4hg-h9qr. `viem` still pins `ws` 8.21.0 for its
  own copy, so `npm audit` reports it until `viem` updates; the override in the
  README clears it.

## [0.1.0] - 2026-12-02

First release.

### Added

- **Policy engine.** Per-transaction, daily and total limits in USD or token
  units; per-asset, recipient, contract and function-selector allowlists;
  approval thresholds; rate limits; policy expiry. Contracts can be listed by
  Flare registry name, resolved at startup.
- **AgentWallet.** EVM and XRPL signers reachable only through single-use
  authorization grants issued after policy evaluation, approval and an atomic
  spend reservation.
- **Persistence.** SQLite store (`node:sqlite`) with atomic reservations across
  processes; in-memory store for tests.
- **Approvals.** Bound to an action hash, single use, expiring, and granted only
  through the CLI.
- **Flare.** FTSO v2 reads with a staleness bound, contract registry
  resolution, EVM transfers, ERC-20, ERC-4626 and allowlisted contract calls.
- **Flare MCP server integration.** `actionFromTransaction()` and
  `actionFromXrplPayment()` evaluate and sign transactions and XRPL payments
  built by the Flare MCP server, decoding calldata and memos rather than trusting
  the builder's summary.
- **XRPL.** Signed and prepare-only payments with a bounded transaction
  envelope. The development XRPL signer refuses XRPL mainnet unless
  `FLARE_AGENT_ALLOW_MAINNET=true`.
- **FAssets.** Core Vault minting, legacy collateral reservation, minting
  payment preparation and redemption preparation. A payment to the Core Vault
  needs exactly one direct-minting or Smart Account instruction memo, no
  destination tag, and minting known to be open. The redemption payout address
  must be a valid classic XRPL address.
- **Smart Accounts.** Account lookup and `0xFE`/`0xFF` memo instructions, off
  unless `smartAccounts.allowInstructions` is set. An instruction takes the full
  `PackedUserOperation`; each `executeUserOp` call is checked against
  `contracts` and `recipients`, and the owner approves every instruction with
  the decoded calls shown.
- **ERC-4626.** Receiver and owner checks on raw calls and `vault_*` actions.
  `deposit` and `withdraw` are priced with the asset decimals read from chain;
  `mint` and `redeem` share amounts are unpriced.
- **x402.** Client for the x402 v2 `exact` scheme with EIP-3009, compatible with
  `@x402/fetch` / `@x402/evm` v2. Policy check before signing, authorization
  stored before sending, reconciliation by nonce. Policy and the stored
  endpoint use the URL that issued the 402; the paid request does not follow
  redirects. Any outcome after signing other than a 2xx with a readable
  `PAYMENT-RESPONSE` leaves the payment `unknown` and raises
  `X402ReconciliationRequiredError`.
- **Outbound HTTP.** `http.maxResponseBytes` caps response bodies. A
  cross-origin redirect drops caller headers and the body.
- **ProofRails.** Receipt polling and evidence verification with per-check
  results. The `EvidenceAnchor` contract and chain 14 are pinned, and `verified`
  requires a signed bundle whose manifest lists every archive file.
  `verifyReceipt` and `runtime.verifyEvidence` accept `expectedTransactionHash`
  (check `receipt_matches_payment`); `bundle_receipt_id` checks that the bundle
  names the requested receipt.
- **Reconciliation.** `runtime.reconcile()` and `flare-agent reconcile` settle
  open EVM, XRPL and x402 records from the chain. `flare_status` lists open
  records under `openActions`. A reservation that never reached the signer is
  reported as `in_progress` until it is older than `inFlightLeaseMs`.
- **Owner output.** The CLI and log lines escape control and bidi characters.
  MCP text and URL inputs with control or invisible formatting characters are
  refused. `flare-agent mcp` warns when the policy file or store is inside its
  working directory.
- **Workflows.** Persisted cross-chain workflows that stop at
  `needs_reconciliation` instead of repeating an interrupted value-moving step.
- **MCP server** with 29 tools, an owner CLI, and an agent skill in
  `skills/flare-agent-runtime/`.
- **Experimental** FCC adapter at `flare-agent-runtime/experimental`, not
  covered by compatibility guarantees.

### Security defaults

Defaults for a new policy:

| Setting | Default | Effect |
|---|---|---|
| `networks` | none | Every network must be listed |
| `contracts.default` | `deny` | Unlisted contracts cannot be called |
| `contracts.allowUndecodable` | `false` | Undecodable calldata is denied |
| `simulation.requireForEvmWrites` | `true` | A failing simulation blocks the write |
| `approval.requireWhenUnpriced` | `true` | An action that cannot be priced needs approval |
| `approval.expiryMinutes` | `30` | Approval requests expire |
| `gas.maxFeePerGasWei` | 5000 gwei | Upper bound on EVM fee per gas |
| `gas.maxTransactionFeeWei` | 10 FLR | Upper bound on EVM transaction fee |
| `xrpl.maxFeeDrops` | `1000` | Upper bound on XRPL fee (0.001 XRP) |
| `xrpl.maxLedgerValidityWindow` | `200` | Bounds how long a signed XRPL transaction can be submitted |
| `http.allowedSchemes` | `['https:']` | Plain HTTP is refused |
| `http.allowPrivateNetworks` | `false` | Internal addresses are refused |
| `http.maxRedirects` | `3` | Each redirect is checked |
| `http.maxResponseBytes` | 4 MiB (at most 64 MiB) | Larger response bodies are cancelled |
| `smartAccounts.allowInstructions` | `false` | Every `0xFE`/`0xFF` memo instruction is denied |
| `fcc.enabled` | `false` | FCC is off |

Defaults outside the policy file:

| Setting | Default | Effect |
|---|---|---|
| x402 reconcile grace | 120 s of chain time | An unused authorization is released only when the chain's block time is this far past `validBefore` |
| `reconcile({ inFlightLeaseMs })` | 10 minutes | A never-signed reservation younger than this stays open as `in_progress` |
| `ProofRailsClient` `maxResponseBytes` | 1 MiB | Larger ProofRails JSON responses are refused |

Rules that apply regardless of `recipients.default`:

- A recipient encoded in calldata or a minting memo must be this wallet or in
  `recipients.allow`.
- An FXRP redemption must pay out to this wallet's XRPL account or an address
  in `xrpl.allowedDestinations`.
- AssetManager value-moving calls are refused as raw contract calls.
- No XRP is sent to the Core Vault while FAssets is under an emergency pause,
  or while the pause state cannot be read.
- A destination tag on a payment to the Core Vault is refused. While the Core
  Vault address cannot be read, every tagged XRPL payment is refused.
- An ERC-4626 receiver must be this wallet or in `recipients.allow`, and the
  owner whose shares are spent must be this wallet.
- An action is refused while an identical action is still open, under any
  idempotency key (x402 excepted).

### Security

- Evidence verification downloads `bundle_url` only from the ProofRails API
  origin and does not follow redirects. A receipt could previously direct the
  verifier to any absolute URL.
- `flare_status`, `networkInfo().rpcUrl` and `RpcError` report the RPC origin
  only. Configured RPC and XRPL endpoints are reduced to their origin in
  redacted output, and query parameters such as `dkey` and `apikey` are
  redacted.
- When the live Core Vault address cannot be read, the runtime falls back to
  the last address read in the process, then to the address pinned for the
  network (`KNOWN_CORE_VAULT_ADDRESSES`), and refuses any tagged XRPL payment,
  any payment to that address and any direct-minting memo until the live read
  succeeds.
- `runtime.callTool` evaluates and authorizes an owner-registered tool's action
  with the same preparation and chain context as `evaluate()` and `execute()`.
- The ProofRails anchor RPC URL is registered for redaction like the main RPC.
- CI pins third-party GitHub Actions to commit SHAs and checks out with
  `persist-credentials: false`.
- `ws` is overridden to 8.23.1 in this repository's lockfile to fix
  GHSA-37g9-w4hg-h9qr (memory exhaustion through automatic pong responses).
  `viem` up to 2.58.8 pins `ws` 8.21.0, so an npm `overrides` entry in this
  package does not apply to applications that install it. Applications should
  add `"overrides": { "ws": "8.23.1" }` to their own `package.json` until `viem`
  updates its pin.

### Changed

- `Store.updateSpendState` returns a boolean and refuses transitions out of
  `confirmed`, `failed` and `released`, except `failed` or `released` to
  `confirmed`.
- `ReconcileOutcome.outcome` includes `in_progress`.
- `NetworkInfo.rpcUrl` is the RPC origin, not the full URL.
- The SQLite store adds the `authorizer` and `spend_id` columns to
  `x402_payments` on startup. Existing rows are kept and read back without them.
- The `smart_account_prepare_instruction` and
  `smart_account_execute_instruction` MCP tools take `userOperation` in place of
  `userOperationHash`. `SmartAccounts.prepareInstruction` no longer takes
  `targets` and refuses a `userOperationHash` without `userOperation`.
- Base-unit amounts must be canonical integers with no leading zeros.
- `flare-agent smart-account prepare` takes `--user-op <file.json>` (the full
  `PackedUserOperation` as JSON, integers as decimal strings) in place of
  `--uop-hash`.
- `flare-agent reconcile` accepts `--in-flight-lease-minutes <n>`.
- The MCP `proofrails_verify` tool accepts `expectedTransactionHash`.
- CLI commands that build a runtime report their errors through the same
  redacted error output as the others; some previously escaped it.
- `EVIDENCE_ANCHOR_ADDRESS`, `EVIDENCE_ANCHOR_CHAIN_ID`, `PERSONAL_ACCOUNT_ABI`,
  `decodePackedUserOperation`, `decodeUserOperationCalls`,
  `parseUserOperationJson` and `userOperationInputSchema` are exported from the
  package root.

### Security review

A five-part internal review in December 2026 found 16 defects (4 high, 7
medium, 5 low) and a set of hardening items. A second independent review of the
fixes found three more fail-open paths around the FAssets Core Vault and
owner-registered tools. All are fixed in this release, each with a regression
test in `tests/attack/*-audit-2026-12.test.ts`. The reviews were done by the
project, not by an independent firm.

### Notes

Defects found by internal review before this release, and their fixes, are
recorded in [`docs/reviews/`](docs/reviews). This release has not been audited by
an independent firm.

[0.2.2]: https://github.com/TheVictorMunoz/flare-agent-runtime/releases/tag/v0.2.2
[0.2.1]: https://github.com/TheVictorMunoz/flare-agent-runtime/releases/tag/v0.2.1
[0.2.0]: https://github.com/TheVictorMunoz/flare-agent-runtime/releases/tag/v0.2.0
[0.1.2]: https://github.com/TheVictorMunoz/flare-agent-runtime/releases/tag/v0.1.2
[0.1.1]: https://github.com/TheVictorMunoz/flare-agent-runtime/releases/tag/v0.1.1
[0.1.0]: https://github.com/TheVictorMunoz/flare-agent-runtime/releases/tag/v0.1.0
