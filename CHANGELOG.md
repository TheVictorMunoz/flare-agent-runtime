# Changelog

Notable changes to `flare-agent-runtime`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Before 1.0, a minor version may change exported APIs. Any change to a default
that affects what an agent may do without the owner editing the policy is listed
under **Security defaults**. Read those entries before upgrading.

## [0.1.0] - Unreleased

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
  envelope.
- **FAssets.** Core Vault minting, legacy collateral reservation, minting
  payment preparation and redemption preparation.
- **Smart Accounts.** Account lookup and `0xFE`/`0xFF` memo instructions.
- **x402.** Client for the x402 v2 `exact` scheme with EIP-3009, compatible with
  `@x402/fetch` / `@x402/evm` v2. Policy check before signing, authorization
  stored before sending, reconciliation by nonce.
- **ProofRails.** Receipt polling and evidence verification with per-check
  results.
- **Reconciliation.** `runtime.reconcile()` and `flare-agent reconcile` settle
  open EVM, XRPL and x402 records from the chain. `flare_status` lists open
  records under `openActions`.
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
| `fcc.enabled` | `false` | FCC is off |

Rules that apply regardless of `recipients.default`:

- A recipient encoded in calldata or a minting memo must be this wallet or in
  `recipients.allow`.
- An FXRP redemption must pay out to this wallet's XRPL account or an address
  in `xrpl.allowedDestinations`.
- AssetManager value-moving calls are refused as raw contract calls.
- No XRP is sent to the Core Vault while FAssets is under an emergency pause.
- An action is refused while an identical action is still open, under any
  idempotency key (x402 excepted).

### Security

- Evidence verification downloads `bundle_url` only from the ProofRails API
  origin and does not follow redirects. A receipt could previously direct the
  verifier to any absolute URL.
- `ws` is overridden to 8.23.1 in this repository's lockfile to fix
  GHSA-37g9-w4hg-h9qr (memory exhaustion through automatic pong responses).
  `viem` up to 2.58.8 pins `ws` 8.21.0, so an npm `overrides` entry in this
  package does not apply to applications that install it. Applications should
  add `"overrides": { "ws": "8.23.1" }` to their own `package.json` until `viem`
  updates its pin.

### Notes

Defects found by internal review before this release, and their fixes, are
recorded in [`docs/reviews/`](docs/reviews). This release has not been audited by
an independent firm.

[0.1.0]: https://github.com/TheVictorMunoz/flare-agent-runtime/releases/tag/v0.1.0
