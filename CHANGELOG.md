# Changelog

Notable changes to `flare-agent-runtime`. Follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Pre-1.0, a minor version may change any exported signature. A **Security
defaults** heading is used whenever an upgrade changes what an agent is allowed
to do without the owner editing their policy. Read those entries before
upgrading; nothing else in a release can widen your agent's authority.

## [Unreleased]

### Added

- **`openActions` in `flare_status`.** Writes that were signed or reserved and
  never settled, with their transaction hash. An agent recovering from a crash
  reads this before deciding whether to retry.
- **XRPL in `flare-agent reconcile`.** The XRPL submit path now records the
  payment's `LastLedgerSequence`. Reconcile confirms a validated payment and
  releases one the ledger proves absent from every ledger up to that bound once
  it has passed (`XrplClient.finalOutcome`). Anything less certain stays open.

- **Signing for the Flare MCP server.** The Flare MCP server
  (`https://mcp.flare.network`) is read-only and returns unsigned transactions.
  This runtime is now the wallet for them. `runtime.actionFromTransaction()`
  takes a builder's `transaction` unchanged, checks the chain id, and attributes
  the bytes to what they do: ERC-20 calldata becomes `token_transfer` /
  `token_approve`, AssetManager `redeem`, `redeemAmount` and `reserveCollateral`
  become FAssets actions, and everything else is a contract call decoded
  against Flare protocol ABIs (WNat, delegation, RewardManager, FdcHub,
  FastUpdateIncentiveManager, MintingTagManager, AssetManager).
  `runtime.actionFromXrplPayment()` does the same for an XRPL `payment` plan.
  MCP tools: `flare_evaluate_transaction`, `flare_execute_transaction`,
  `xrpl_evaluate_payment`, `xrpl_execute_payment`. The MCP server now sends
  instructions at initialize that tell an agent how the two servers split the
  work. Every builder's real output is a test fixture
  (`tests/fixtures/flare-mcp-builders.json`).
- **Core Vault minting.** `fassets.prepareDirectMintingPayment()` builds the
  standard one-payment FXRP mint; the direct-minting memo codec
  (`src/fassets/direct-minting.ts`) follows the Developer Hub layout and was
  checked against the Flare MCP server's encoder for both the 32- and 48-byte
  forms.
- **Policy rules by registry name.** A `contracts.allow` rule may give
  `registry: WNat` instead of an address. It is resolved through
  FlareContractRegistry when the runtime starts, so one policy works on every
  network; a name that does not resolve stops startup.
- ABI conformance now also covers IWNat, IVPToken, IRewardManager, IFdcHub,
  IFastUpdateIncentiveManager and IMintingTagManager, and the snapshot moved to
  `@flarenetwork/flare-wagmi-periphery-package` 3.9.0.

### Removed

- MCP tools `flare_read_ftso`, `flare_network_info`, `flare_resolve_contract`,
  `fassets_get_state`, `fassets_prepare_mint`, `fassets_prepare_minting_payment`
  and `fassets_prepare_redeem`. The Flare MCP server covers each of them, with
  live fee quotes and Core Vault minting; its output is signed here through the
  new tools. The library methods behind them are unchanged.

### Security defaults

- **A receiver named inside calldata or a minting memo must be this wallet or
  on `recipients.allow`**, whatever `recipients.default` says. This covers the
  `_recipient` of `RewardManager.claim`, `WNat.depositTo`,
  `MintingTagManager.setMintingRecipient` and the recipient of a direct-minting
  memo. The receiver is re-derived from the signed bytes, so a summary cannot
  drop or rewrite it. A minting memo must also go to the Core Vault address read
  from the AssetManager, or the payment is denied.
- **An FXRP redemption must pay out to this wallet's XRPL account or an address
  in `xrpl.allowedDestinations`.** Before, the payout address of a redemption was
  not checked at all.
- **AssetManager value calls are refused as raw contract calls.** `redeem`,
  `redeemAmount`, `redeemWithTag`, `redeemFromCoreVault` and `reserveCollateral`
  sent through `contract_call` would have burned or reserved FXRP with no FXRP
  accounting and no payout check; they are now denied there, the way ERC-20
  calldata already was.

- **No XRP is sent to the Core Vault while FAssets is emergency-paused.** A
  direct mint checks `emergencyPaused()`: any pause level makes
  `executeDirectMinting` revert with `EmergencyPauseActive()`. On Coston2 on
  2026-11-26 that happened while `mintingPaused()` read false, leaving a paid
  mint stranded until the pause lifts. The refusal names the time it lifts.
  `mintingPaused()` is still checked for legacy reservations, the only path it
  stops, and no longer blocks Core Vault mints.
- **The same action is refused while an earlier copy is open.** Found in the
  2026-12-01 joint test: the MCP server was killed after broadcasting an unwrap,
  and the agent's retry would have carried a fresh idempotency key, which the
  runtime treated as a new intent and would have signed again. A reservation is
  now refused when a reserved or submitted record exists for the same action
  hash and type, under any key, with the earlier key and transaction hash in the
  error. x402 is excluded (nonce-bound, reconciled by `x402.reconcile()`).
- **FCC is off by default.** The integration is paused and its MCP tools were
  removed, but an omitted `fcc` section still read as `enabled: true`. It now
  defaults to `false`.

### Fixed

- **cross-spawn 7.1.2** (lockfile pin, through `@modelcontextprotocol/sdk` and
  eslint). Clears GHSA-ghv9-86vm-4v8m (critical, published 2026-12-01) and
  GHSA-w3gc-668g-rf8f (high): command injection on Windows when spawning batch
  files.
- **A failure before signing no longer leaves a hold that needs an owner.** An
  EVM or XRPL execution that threw was always recorded as
  `needs_reconciliation`, even when nothing had been signed (a failed gas
  estimate, a refused envelope). Now only a grant that signed is kept;
  one that never reached the signer is released (`wallet.closeAfterFailure`).
- **The example policies expired on 2026-12-31.** `agent-policy.yaml` and the
  README example would have denied every write a month after release, with no
  obvious cause. Moved to 2027-12-31, and a test now fails when the shipped
  policy is within 90 days of expiry.
- **`flare-agent --version` printed the usage text and exited 1.** It now prints
  the installed version (`--json` gives `{"version": ...}`), and the MCP server
  reports the same version, both read from `package.json` instead of a
  hardcoded string.
- **Dependency advisories GHSA-qv5m-9pm6-hqp3 and GHSA-jpvv-r467-5p4w**
  (`@hono/node-server`, reached through the MCP SDK) and the related `hono` and
  `minimatch` advisories. Locked to `hono` 4.13.19 and `@hono/node-server`
  2.1.8, the newest patched releases at least ten days old; dev tooling moved
  to `typescript-eslint` 8.74.0. `npm audit` reports zero advisories.
- **A write right after another write from the same wallet could run out of
  gas.** Gas was estimated in the block of the previous write, where WNat and
  other checkpointed contracts update an existing per-block checkpoint instead
  of pushing a new one. On Coston2 an unwrap right after a wrap estimated 114521
  gas, got a 137425 limit and reverted; it needs about 177000. The estimate now
  waits (up to 15 s) until the chain is past the block of the wallet's last
  confirmed transaction.
- **Overloaded functions were decoded under the wrong signature.** The decoder
  picked the ABI fragment by name, so WNat `deposit()` was reported as ERC-4626
  `deposit(uint256,address)`, and a policy allowing `deposit()` refused it. It
  now matches on the selector.

The October 2026 battle test (`docs/battle-test-findings.md`) found and fixed
the entries below marked T1 to T9. Read **Security** and **Security defaults**
before upgrading.

### Fixed

- **ABIs are now checked against Flare's official periphery package.**
  `tests/flare-periphery-conformance.test.ts` compares every function the
  runtime calls on the contract registry, FTSOv2, AssetManager and
  MasterAccountController with `@flarenetwork/flare-wagmi-periphery-package`
  3.7.0 on Coston2 and Flare mainnet. The snapshot is made by
  `scripts/sync-flare-periphery-abis.mjs` from the integrity-pinned tarball; the
  package itself is not a dependency. The check found two defects, fixed here:
  `assetMintingDecimals()` was declared as returning `uint8` where the interface
  returns `uint256`, and `maxRedemptionFromAgent`, which the runtime never
  called and the interface does not define, has been removed from the ABI.
- **ProofRails receipts were dropped from hosted x402 payments.** The hosted
  service sends `receipt_id`, `receipt_url` and `verify_url` in
  `PAYMENT-RESPONSE`; the client read only camelCase, so no receipt was ever
  recorded. Both spellings are now read, and non-string values are ignored.
- **Evidence verification failed on every genuine hosted receipt.** The service
  returns `flare_txid` without a `0x` prefix, which an RPC rejects, and writes
  `public_key.pem` as a bare 32-byte key under `BEGIN ED25519 PUBLIC KEY`, which
  OpenSSL cannot parse. Both forms are now accepted; a `flare_txid` that is not a
  hash fails without a chain call, and a key that is not Ed25519 is refused.
  Verified end to end on Flare mainnet on 2026-11-03.

### Security

- **Dependency advisories cleared before release.** `npm audit` reported one
  critical and six high advisories, several in runtime dependencies:
  `@modelcontextprotocol/sdk` <=1.31.0 (and through it `proxy-addr`,
  `body-parser`, `qs`, `ip-address`) and `zod` <4.6.6 (memory exhaustion on
  oversized constrained collections). Upgraded to `@modelcontextprotocol/sdk`
  1.32.2 and `zod` 4.6.7; dev-only `vitest` 5 and `@x402/core` 2.29.
  `npm audit` now reports 0.
- **zod 4 would have dropped section defaults; the schema now uses
  `.prefault`.** zod 4's `.default(value)` returns the value unparsed, so an
  omitted policy section would lose every field default not repeated in the
  fallback literal. Concretely, an omitted `xrpl` section would have had no
  `maxExecutorFeeDrops`, leaving the executor fee unbounded. All twelve section
  fallbacks use `.prefault`, which parses them, and
  `tests/policy-defaults.test.ts` fails if an omitted section and an empty one
  ever parse differently.
- **A grant kept a live reference to the caller's action (T8-1).** Changing
  the action object after `authorize()` changed what the signing check
  compared against, so a grant for 1 wei signed a 1000-unit transfer to a
  different recipient. `authorize()` now works on a frozen deep copy, the grant
  is frozen, and execution uses `grant.action`.
- **A pre-built action could tell policy one thing and sign another (T8-2).**
  `selector`, `signature`, vault arguments and `chainId` were trusted as given:
  an unlimited `approve` passed as an allowlisted `deposit`, and a coston2
  action was signed for chain 14. They are now checked against the calldata and
  the network before evaluation.
- **An x402 challenge could steer the signature to an unevaluated chain (T7-F1,
  T8-3).** A network such as `solana:114` or `eip155:0x72` skipped the network
  allowlist and was signed for whatever chain `parseInt` produced. Only
  canonical `eip155:<id>` is accepted, and the wallet refuses typed data whose
  network and chain id disagree.
- **One owner approval could be redeemed twice (T8-4).** Consumption read and
  then wrote, so two concurrent `authorize()` calls both redeemed it. Both
  stores now consume atomically. A custom `Store` must implement
  `consumeApproval()`.
- **`release()` after signing refunded the budget (T8-5).** It now records
  `needs_reconciliation` and keeps the hold.
- **Typed-data `types` and extra domain keys were not bound (T8-6).** Signing
  now requires the canonical EIP-3009 struct and exactly four domain keys.
- **ERC-20 calldata sent as a raw `contract_call` skipped every token limit
  (T2-01).** It is now denied; use `token_transfer` and `token_approve`.
- **ERC-20 movements were valued at an assumed 18 decimals (T2-02).** Over MCP
  that valued 1,000,000 USD₮0 at $0.000001. The runtime reads decimals from the
  token; unknown decimals mean unpriced, which USD limits deny.
- **x402 tokens with unknown decimals were valued at 6 (T2-12).** They are now
  unpriced unless the owner declares `tokenDecimals` or the chain can be read.


- **A worker that opened the SQLite store under contention could silently
  enforce limits against an empty private ledger.** `openStore` caught every
  error from opening the database and fell back to the in-memory store, as if
  `node:sqlite` were missing. `PRAGMA busy_timeout` was set after
  `PRAGMA journal_mode`, so a process starting while another held the write
  lock failed that first statement at once and fell back. Found by battle test
  T1 (F1): in 3 of 25 kill runs one restarted worker was granted between 23 and
  419 reservations that never reached the shared file. `busy_timeout` is now the
  first statement, and only a missing `node:sqlite` module falls back. Any error
  opening or initialising the database now throws.
- **A crash between signing and broadcast left an EVM spend nothing could
  resolve.** The transaction hash was stored only after the node answered, so
  a process killed after broadcast left a `reserved` record with no hash: the
  payment landed, the budget stayed held forever, and no restart could tell
  what happened. Battle test T5 reproduced it on Coston2 with real kills. The
  executor now records the signed transaction (hash, raw bytes, nonce) before
  broadcast, and `reconcile()` settles it from the chain. T5 also caught a
  first version of `reconcile()` that released a record whose nonce was spent
  but whose receipt the RPC withheld, which let a replay pay a second time on
  Coston2. That branch now stays open.
- **An x402 server could answer 400 after a payment was signed and still get
  paid twice.** A 4xx other than 409 was taken as proof that nothing settled:
  the payment was marked failed, the hold released, and a retry for the same
  obligation signed a fresh authorization. The first one stays valid on chain
  until `validBefore`, so a server could reject the request, submit that
  authorization anyway, and collect the retry too. Battle test T4 reproduced it
  with a real socket. Every non-2xx answer after signing, 4xx and 402 included,
  now raises `X402ReconciliationRequiredError` and keeps the hold.
  `x402.reconcile()` (also run by `flare-agent reconcile`) settles held payments
  by reading EIP-3009 `authorizationState` on the token. It releases only an
  authorization that is unused on chain and already expired, the one state in
  which releasing is provably safe. A facilitator's `success` is also checked
  against the chain when it can be read, and recorded as `unknown` rather than
  `settled` when the chain disagrees.
- **`prepareExecuteMinting` built a selector that did not match its
  calldata.** It named the call `executeMinting(tuple,uint256)` instead of the
  canonical expanded signature, so the selector differed from the first four
  bytes of the data. Once `authorize()` began binding the two (T8-2), every
  self-executed mint was refused. Signatures now come from viem's
  `toFunctionSignature`, with a test for this path, which had none.
- **`0xFE`/`0xFF` Smart Account instructions were sent to the wrong XRPL
  address by default.** `prepareInstruction` paid the first registered
  provider wallet. The deployed Coston2 contracts show that memo instructions
  arrive only through FAssets direct minting:
  `DirectMintingFacet` mints into the sender's personal account, and
  `MemoInstructionsFacet.handleMintedFAssets` executes the memo. Provider
  wallets carry the 32-byte payment-reference instructions, where these memos
  do nothing. The default destination is now the AssetManager's
  direct-minting address, and preparation refuses rather than guesses when a
  network has none. `xrpl.requireSmartAccountDestination` accepts that
  address.
- **MCP results hid every transaction hash from the agent.** Redaction
  replaced any `0x` + 64-hex string, the shape of a private key, so
  transaction hashes, action hashes, user-operation hashes, x402 nonces and
  payment references all reached the agent as `[redacted]`. An agent could not
  report or reconcile its own transaction. Found by the T6 soak. An exact
  32-byte hex value under a field named for a public hash or nonce now passes
  through. The same value under any other name, or inside free text, is still
  redacted, and the T7 sentinel secret scan still finds nothing.
- **Choosing the in-memory store now logs a warning.** `openStore({ kind:
  'memory' })` previously gave no sign that cumulative limits hold only within
  one process. Battle test T1 (F2) ran eight processes on it, each enforcing its
  own $100 limit, for $400 reserved without a word.

### Security defaults

- **`approval.requireWhenUnpriced` defaults to `true` (T2-05).**
- **Unit-limit keys are validated and lowercased (T2-03).** A checksummed
  address or `xrpl:xrp` key was silently never enforced. A key that cannot name
  an asset is now a policy error, so an old policy may refuse to load.
- **x402 on a chain outside `networks` needs `x402.allowedNetworks` (T2-04).**
- **`assets.blocked` entries given by symbol now bind (T2-06)**, and an
  explicit `assets.allowed: []` allows nothing (T2-07).
- **`contracts.block` covers the token contract of a token transfer or approval
  (T2-08)**, and allowed method signatures match case-sensitively (T2-09).
- **USD values round up to the micro-dollar and XRP caps convert to drops
  exactly (T2-10, T2-11).** Each let a value one unit over a cap through.


- **New `xrpl.maxExecutorFeeDrops`, default 1 XRP.** The executor fee sits in
  the Smart Account memo header the agent builds, so nothing bounded what an
  agent could hand an executor. The policy now decodes the fee from the memo
  bytes that are signed, not from the instruction summary, and denies a fee
  above the ceiling, a fee larger than the payment that carries it, a summary
  whose declared fee no memo carries, and an `FE` memo that is not 42 bytes.
  An owner whose executor charges more than 1 XRP must raise the ceiling.


- `ExternalChainSigner.chain` narrowed from `'xrpl' | 'btc' | 'doge'` to
  `'xrpl'`. This does not widen any authority; it removes an overclaim. The PMW
  contract reports only `XRP` and `EVM` key types, PMW documentation names XRPL
  and BTC with BTC unsupported on chain, and DOGE appeared in neither. No
  adapter ships, so nothing implements this interface today.

### Fixed

- **The declared Node floor was wrong (T9-1).** `engines` said 22.5.0, where
  the first import fails inside xrpl, and on 22.12 `node:sqlite` still needs a
  flag. The floor is now 22.13.0.
- **The first tagged release would have failed to publish (T9-3).** npm
  rejects a provenance publish without a matching `repository`; it is now
  declared.
- **CommonJS TypeScript consumers type-checked an import Node refuses
  (T9-2).** Type declarations now sit inside the `import` condition.
- **The README walk-through did not work from a fresh install (T9-5)**, and
  the shipped `SKILL.md` named three removed MCP tools. Both are corrected and
  the README policy and action are now tested.
- **A release dry run never ran `npm publish --dry-run` (T9-4).**
- **Malformed x402 challenges crashed the client (T7-F2)**, sometimes after the
  payment record was written. They are now rejected as invalid challenges.
- **`flare-agent mcp` exited before answering a request (T7-F3).**
- **`approval_get` and `workflow_get` returned a protocol error for a missing
  id (T7-F4).** They now return `NOT_FOUND`.


- **Smart Account `0xFE` and `0xFF` memos were missing their 10-byte header,
  so the MasterAccountController would have rejected every one.** Both opcodes
  start with `opcode | walletId (1 byte) | executorFeeUBA (8 bytes, big
  endian)`. The runtime wrote the opcode and went straight to the hash or the
  inline operation, giving a 33-byte `0xFE` memo where 42 are required. The
  Flare contract authors confirmed the layout on 2026-10-02, and confirmed that
  the hash preimage was already right: `keccak256(abi.encode(op))` as one tuple,
  `signature` included, not the ERC-4337 `userOpHash`.

  **Breaking:** `encodeInstructionMemo` and `smartAccounts.prepareInstruction`
  now require `walletId` (0 to 255) and `executorFeeUBA` (bigint). The CLI's
  `smart-account prepare` needs `--wallet-id` and `--executor-fee`, and the
  `smart_account_prepare_instruction` and `smart_account_execute_instruction`
  MCP tools take `walletId` and `executorFeeUBA`. Neither has a default: a
  guessed wallet id or fee is a wrong memo. Both appear in the instruction
  summary, so they are part of the action hash an approval binds to. The
  encoders are now checked byte for byte against
  `@flarenetwork/smart-accounts-encoder` 0.1.2, added as a dev dependency.

### Added

- **`runtime.reconcile()` and `flare-agent reconcile`** settle EVM spend
  records that an interrupted process left open, by asking the chain. A signed
  transaction with a receipt is confirmed (or released if it reverted). One
  with no receipt and a free nonce is rebroadcast from its stored bytes, which
  is the same signature and cannot become a second payment. A reservation that
  never reached the signer is released. Anything ambiguous, including a spent
  nonce with no receipt, is reported and left open, because releasing it
  would let a replay pay twice.


- **`FAssets.prepareMintingPayment`**, the step that turns a collateral
  reservation into the XRPL payment that completes a mint. The runtime could
  previously reserve collateral and self-execute a mint given an FDC proof, but
  had nothing for the step between them, so a mint could not be completed
  through it. The module documentation had claimed this method existed since the
  first release. Exposed over MCP as `fassets_prepare_minting_payment`, taking
  the tool count to 32.

  It pays `valueUBA + mintingFeeUBA` rather than the lot value alone, carries the
  payment reference as bare uppercase hex under MemoType `text/plain`, surfaces
  both reservation deadlines so a caller can refuse a payment that cannot land in
  time, and refuses a reservation that is no longer active. Each of those is a
  way to lose the reservation fee, or the XRP, with no error at the time.

- **Offline tests for FAssets.** The module previously had none: its only test
  was the opt-in live Coston2 suite, so every minting rule was enforced only by
  reading the code. Fourteen offline tests now cover the minting payment,
  reservation and redemption paths.

### Changed

- **FCC and PMW are paused and are no longer supported integrations.** The FCC
  adapter moved from the package root to `flare-agent-runtime/experimental`,
  which carries no compatibility promise. Its three MCP tools
  (`fcc_get_extension_info`, `fcc_invoke`, `fcc_wait_for_result`) were removed,
  so an agent can no longer reach it. `runtime.registerFccExtension` and
  `runtime.fcc()` are unchanged for direct callers. The exposed MCP tool count
  goes from 34 to 31, then to 32 with `fassets_prepare_minting_payment`.

  FCC is still moving upstream: no Flare mainnet deployment, contract source not
  public, no published audit, specification behind the implementation, cosigner
  gate inert on both testnets. A live probe of two Flare-run Coston2 proxies also
  found the adapter's assumed `POST /invoke` route absent (404 on both); the real
  invocation route is `POST /direct`. Its route table was a guess and the guess
  was wrong, which is the argument for pausing rather than shipping it.

## [0.1.0] - 2026-08-16

First published release.

### Added

- **Policy gate.** Every value-moving action goes
  `normalize → evaluate → approval → reserve → sign → broadcast → settle → audit`.
  A `REQUIRE_APPROVAL` decision throws before any reservation and before any
  signer is touched.
- **Signers.** EVM and XRPL, reachable only by presenting an
  `AuthorizationGrant` the wallet minted itself and still recognises. Grants are
  single-use and tracked by object identity.
- **Flare integrations.** FTSO v2 reads, contract registry resolution, FAssets
  settings and action preparation, Smart Account and XRPL payment preparation.
  See the integration status table in `README.md` for exactly how far each one
  goes; several are prepare-only by design.
- **x402 client** with EIP-3009 authorization, policy-gated payment, and
  reconciliation that never pays twice on a lost or conflicting response.
- **MCP server** exposing 31 tools, and a CLI.
- **Persistence** via `node:sqlite`, falling back to in-memory with a warning.

### Security

Seventeen defects found by adversarial review and fixed before this release.
The full record, including two cases where a fix introduced or missed a defect,
is in `docs/b3-findings.md`.

- **FLARE-RT-001 (High).** The XRPL signing route compared payment identity
  fields and signed whatever else the caller supplied. A valid 1 XRP grant could
  reach the signer carrying `Fee: 1000000000`. The transaction envelope is now
  bounded: `xrpl.maxFeeDrops` ceiling, mandatory `Fee`/`Sequence`/
  `LastLedgerSequence`, a strict field allowlist, `Flags` absent or zero, and
  `xrpl.maxLedgerValidityWindow` on the replay window.
- **FLARE-RT-002 (Medium).** Consumed grants were evicted past 512 entries,
  which silently revoked the ability to settle an already-signed transaction.
  Eviction is gone; the runtime now refuses to sign with
  `ReconciliationRequiredError` rather than forgetting a signature.
- **FLARE-RT-003 (Medium).** `x402` `inspect` and `fetch` reached the network
  before policy ran, so an agent-chosen URL could read internal addresses. All
  outbound requests now pass a shared guard first.
- **FLARE-RT-004 (Low).** Redaction missed URL query credentials, bearer tokens
  and the OAuth fragment, and x402 payment rows bypassed it entirely.
- **FLARE-RT-005 (Medium).** Evidence bundles were downloaded and inflated
  without bounds.

### Added

- **`FAssets.prepareMintingPayment`**, the step that turns a collateral
  reservation into the XRPL payment that completes a mint. The runtime could
  previously reserve collateral and self-execute a mint given an FDC proof, but
  had nothing for the step between them, so a mint could not be completed
  through it. The module documentation had claimed this method existed since the
  first release. Exposed over MCP as `fassets_prepare_minting_payment`, taking
  the tool count to 32.

  It pays `valueUBA + mintingFeeUBA` rather than the lot value alone, carries the
  payment reference as bare uppercase hex under MemoType `text/plain`, surfaces
  both reservation deadlines so a caller can refuse a payment that cannot land in
  time, and refuses a reservation that is no longer active. Each of those is a
  way to lose the reservation fee, or the XRP, with no error at the time.

- **Offline tests for FAssets.** The module previously had none: its only test
  was the opt-in live Coston2 suite, so every minting rule was enforced only by
  reading the code. Fourteen offline tests now cover the minting payment,
  reservation and redemption paths.

### Security defaults

These are the defaults a new policy gets. All of them fail closed.

| Setting | Default | Effect |
|---|---|---|
| `xrpl.maxFeeDrops` | `1000` | Caps the XRPL fee at 0.001 XRP |
| `xrpl.maxLedgerValidityWindow` | `200` | Bounds how long a signed blob stays submittable |
| `http.allowedSchemes` | `['https:']` | Plaintext outbound requests are refused |
| `http.allowPrivateNetworks` | `false` | Loopback, RFC1918 and link-local are unreachable |
| `http.maxRedirects` | `3` | Every hop is re-checked |
| `gas.maxFeePerGasWei` | `5000` gwei | Non-null, because unset used to mean unbounded |
| `contracts.default` | `deny` | Unknown contracts are not callable |
| `simulation.requireForEvmWrites` | `true` | A failing simulation blocks the write |
| `networks` | none | Mainnet is never implicit |

### Known limitations

Stated in full under "Current limitations" in `README.md`. The short version:
FDC attestation is not performed, FAssets minting is prepare-only, the FCC
adapter is generic and mock-tested, Protocol Managed Wallets are interface-only,
and this software has not been audited by a third-party security firm.

[0.1.0]: https://github.com/TheVictorMunoz/flare-agent-runtime/releases/tag/v0.1.0
