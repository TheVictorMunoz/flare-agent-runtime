# Changelog

Notable changes to `flare-agent-runtime`. Follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Pre-1.0, a minor version may change any exported signature. A **Security
defaults** heading is used whenever an upgrade changes what an agent is allowed
to do without the owner editing their policy. Read those entries before
upgrading; nothing else in a release can widen your agent's authority.

## [Unreleased]

### Security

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

### Fixed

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

### Security defaults

- **New `xrpl.maxExecutorFeeDrops`, default 1 XRP.** The executor fee sits in
  the Smart Account memo header the agent builds, so nothing bounded what an
  agent could hand an executor. The policy now decodes the fee from the memo
  bytes that are signed, not from the instruction summary, and denies a fee
  above the ceiling, a fee larger than the payment that carries it, a summary
  whose declared fee no memo carries, and an `FE` memo that is not 42 bytes.
  An owner whose executor charges more than 1 XRP must raise the ceiling.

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

- `ExternalChainSigner.chain` narrowed from `'xrpl' | 'btc' | 'doge'` to
  `'xrpl'`. This does not widen any authority; it removes an overclaim. The PMW
  contract reports only `XRP` and `EVM` key types, PMW documentation names XRPL
  and BTC with BTC unsupported on chain, and DOGE appeared in neither. No
  adapter ships, so nothing implements this interface today.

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
