# Research notes

What was inspected before writing code, what was reused, what was deliberately
not reused, and what turned out to differ from expectation.

All checks were performed on **2026-08-10**. No upstream repository was modified.

---

## Sources inspected

| Source | How | What came of it |
|---|---|---|
| `flare-foundation/flare-ai-skills` | Local clone | Confirmed as the knowledge layer; not duplicated |
| `flare-foundation/flare-ai-kit` | `gh api`, source read | Permission model salvaged, transport code rejected |
| `flare-foundation/fce-weather-insurance-x402-agent` | Repo tree | FCC invoke/poll pattern generalised |
| `dev.flare.network` | Web | Registry address, Smart Account semantics, FCC structure |
| `docs.proofrails.com` | `llms.txt`, `llms-full.txt`, `.well-known`, `contracts.json`, `capabilities.json` | Full API surface and boundaries |
| `app.proofrails.com/openapi.json` | HTTP | **HTTP 502 at time of build**; routes taken from the documented reference instead |
| `@x402/core`, `@x402/evm`, `@x402/fetch` 2.19.0 | npm install + source read | Exact v2 wire format |
| XRPL AI starter kit and skills | Web | Competitive reference, deliberately not cloned |
| Flare mainnet + Coston2 | Live RPC | Registry contents, FTSO, FAssets, Smart Accounts |
| Coston2 block explorer | Verified ABI API | Real diamond facet ABIs |

---

## Reused

### The permission model from `flare-ai-kit`

`src/flare_ai_kit/wallet/permissions.py` (Apache-2.0) contributed the shape:
`PolicyAction` as ALLOW / DENY / REQUIRE_APPROVAL, per-transaction and daily value
limits, time windows for rate limiting, allowed/blocked destinations,
contract-interaction restrictions, gas limits, and "most restrictive action wins"
aggregation.

Ported to TypeScript and extended substantially. No code was copied; the concepts
were reimplemented. See `THIRD_PARTY_NOTICES.md`.

What was added on top:

- per-**selector** contract allowlisting, not just per-address;
- durable, atomic spend accounting instead of an in-process list;
- deterministic unit limits alongside USD, so an oracle is optional;
- x402, XRPL and FCC rule blocks;
- explicit expiry on the authority grant itself;
- fail-closed handling for undecodable calldata and unresolvable prices.

### The FCC invocation pattern

`fce-weather-insurance-x402-agent` showed the shape: a TEE proxy fronting a
non-public TEE machine, with submit-then-poll semantics, MCP exposure and an x402
gateway. Generalised into `FccAdapter` + `createFccTool` so any extension
registers without core changes. Its `.mcp.json` and `.cursor/mcp.json` informed
the configuration examples.

### The x402 v2 wire format

`@x402/core` 2.19.0 was installed and its compiled output read to extract the
exact format rather than guessing:

- `PaymentRequirements` = `{scheme, network, asset, amount, payTo, maxTimeoutSeconds, extra}`
- `PaymentRequired` = `{x402Version, error?, resource, accepts, extensions?}`
- `PaymentPayload` = `{x402Version, resource?, accepted, payload, extensions?}`
- headers `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE`, plus
  legacy `X-PAYMENT` / `X-PAYMENT-RESPONSE`
- encoding: base64 of UTF-8 JSON (`safeBase64Encode`)
- EIP-3009 types, domain from `extra.name` / `extra.version`, `verifyingContract`
  = the asset, `validAfter: '0'`, `validBefore: now + maxTimeoutSeconds`, nonce =
  32 random bytes as hex

Reimplemented in-tree, byte-compatible. Re-checked against 2.21.0.

---

## Deliberately not reused

### `flare-ai-kit`'s Turnkey transport

`wallet/turnkey_wallet.py` hand-rolls HTTP requests and stamping against an older
API shape. Not ported. The current supported mechanism is `@turnkey/sdk-server`
plus `@turnkey/viem`'s `createAccount`, which returns a viem `LocalAccount` whose
signing happens inside Turnkey. That is what the adapter targets.

### `flare-ai-kit`'s REQUIRE_APPROVAL behaviour

`wallet/turnkey_wallet.py:246-249`:

```python
if action == PolicyAction.REQUIRE_APPROVAL:
    logger.warning("Transaction requires approval", violations=violations)
    # In a real implementation, this would trigger an approval workflow
    # For now, we'll proceed but log the requirement
```

It logs the requirement and signs anyway. This is the single most important thing
found in the audit, and it is **not** reproduced. Here, REQUIRE_APPROVAL stops the
run before any reservation or signature, with a test asserting the signer call
count is zero.

### `@x402/fetch`'s `wrapFetchWithPaymentFromConfig`

The convenient path hands the pay/don't-pay decision to the library. That is
precisely the decision that must sit behind owner policy, so the client is
implemented natively and the library's format is matched instead of its control
flow.

### Python in the new runtime

`flare-ai-kit` is Python. Concepts were ported to TypeScript rather than shelling
out or maintaining a bridge.

### The XRPL architecture

The XRPL AI starter kit and its `xrpl-payments` / `xrpl-agent-wallet` skills do
two things well: they separate payment *knowledge* from wallet *execution*, and
they keep agent ergonomics simple. Both ideas are honoured — knowledge lives in
Flare AI Skills, execution lives here.

Not cloned, because Flare's problem is larger. XRPL makes payments agent-native;
Flare has the primitives for cross-chain financial *authority*, which needs
policy, approvals, simulation, evidence and cross-chain workflow state — none of
which a payments-only design has to solve.

### Specific Flare dApp integrations

No DEX or lending addresses are baked in. Stale addresses are worse than none. The
generic ERC-20 / ERC-4626 / ABI-configurable path plus `contract + selector`
allowlisting covers the same ground without rotting.

---

## Live verification

### FlareContractRegistry

`0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019` on both Flare and Coston2, confirmed
by `getAllContracts()`: 69 entries on Coston2, 67 on Flare.

Notably present, which removed any need to hardcode:

| Name | Coston2 | Flare |
|---|---|---|
| `FtsoV2` | `0xC4e9…304d` | `0x7BDE…1d20` |
| `AssetManagerFXRP` | `0xc1Ca…bDFA` | `0x2a3F…B6A8` |
| `MasterAccountController` | `0x4349…D37c` | `0x4349…D37c` |
| `FdcHub`, `FdcVerification`, `WNat`, … | present | present |

### FTSOv2

`getFeedById(bytes21)` is declared `payable`; a zero-value static call works for
the free feeds. Feed IDs are derived, not tabulated: category byte `0x01` plus the
ASCII name, right-padded to 21 bytes. `FLR/USD` →
`0x01464c522f55534400000000000000000000000000`.

Live values read: FLR/USD, XRP/USD, USDT/USD — all with fresh timestamps.

### FAssets

`AssetManagerFXRP` is an EIP-2535 diamond with 33 facets. The needed ABIs were
taken from the verified facet contracts rather than from a published interface
that might drift:

```
CollateralReservationsFacet  collateralReservationFee, reserveCollateral
MintingFacet                 executeMinting
RedemptionRequestsFacet      redeem, redeemAmount, maxRedemptionFromAgent
DirectMintingFacet           directMintingPaymentAddress, directMintingDelayState
AvailableAgentsFacet         getAvailableAgentsDetailedList
SystemInfoFacet              collateralReservationInfo, redemptionRequestInfo, mintingPaused
```

Confirmed by live call on Coston2: `lotSize() = 10000000`,
`assetMintingDecimals() = 6`, `fAsset() = 0x0b6A…3dc7`,
`collateralReservationFee(1) ≈ 1.7 FLR`, and a populated available-agents list.

**Upstream difference worth noting:** the deployed `reserveCollateral` signature is
`(address agentVault, uint256 lots, uint256 maxMintingFeeBIPS, address executor)` —
four arguments, no `underlyingAddresses` array. Some older documentation and
examples show a different arity.

### Smart Accounts

`MasterAccountController` is also a diamond. Facet ABIs read from the verified
contracts and embedded in `src/smart-accounts/abi.ts`.

Live calls on Coston2:

- `getXrplProviderWallets()` → `['rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq']`
- `getPersonalAccount('rHb9…tyTh')` → a deterministic address, stable across calls

### ProofRails

Machine-readable indexes fetched successfully. `openapi.json` returned **HTTP 502**
during this build, so routes were taken from the documented API reference. The
ProofRails agent guidance itself says to fetch the OpenAPI and require the intended
operation to exist — production integrations should.

Confirmed from `contracts.json` (Flare mainnet, chain 14):
`EvidenceAnchor 0x235f…a5EA`, `X402Facilitator 0xa78F…a4aE`,
USD₮0 `0xe7cd…c82D`, hosted recipient `0x0A61…0ef4`.

---

## Security observations

1. **`flare-ai-kit` signs when approval is required.** Detailed above. The single
   most consequential finding.
2. **Convenience x402 clients bypass authorisation by design.** Any wrapper that
   retries a 402 with a signer has made the payment decision for you.
3. **Trusting a challenge's token name is a real attack.** A 402 carries an
   EIP-712 domain name the counterparty chose. Pricing on it would let a server
   declare a worthless token to be a dollar and slip under a USD cap. Stablecoins
   are therefore pinned by contract address only.
4. **A stale oracle must tighten, not loosen.** An FTSO feed past its staleness
   bound resolves to `null`, and a USD window with no price denies.
5. **Both key Flare contracts are upgradeable diamonds.** A stable address does not
   imply stable behaviour. Hence `contract + selector` allowlisting rather than
   address-only.
6. **`payment submitted` ≠ `receipt anchored`.** ProofRails states this explicitly,
   and conflating them is how an integration reports success prematurely.
7. **Ambiguity must never resolve to "pay again."** ProofRails warns against
   automatic retry after signing. Implemented as a hard rule, not documentation.

---

## Licensing

| Upstream | License | Use here |
|---|---|---|
| `flare-ai-skills` | MIT | Referenced, not copied |
| `flare-ai-kit` | Apache-2.0 | Concepts ported, no code copied |
| `fce-weather-insurance-x402-agent` | No `LICENSE` at time of check | Architectural pattern only, no code |
| `@x402/*` | Third-party npm | Wire format matched; not a dependency |
| ProofRails | Hosted service | Public API consumed per its documentation |
| Contract ABIs | Public verified contracts | Read from chain and explorer |

No source files were copied from any upstream repository. Concept-level derivation
is recorded in `THIRD_PARTY_NOTICES.md`.

A note on the weather agent repo: no `LICENSE` file was present when checked. Only
its architectural pattern was used — submit, poll, surface — which is not
copyrightable expression. If a license is added later that constrains derivation,
this note is the record of what was and was not taken.
