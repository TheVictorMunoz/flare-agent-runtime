# Third-party notices

`flare-agent-runtime` is MIT licensed.

No source files were copied from upstream repositories. One compiled contract
includes OpenZeppelin code; see below. This file records
where concepts, interfaces and on-chain ABIs were derived from other projects.

---

## flare-foundation/flare-ai-kit (Apache-2.0)

Copyright the Flare Foundation contributors.
<https://github.com/flare-foundation/flare-ai-kit>

**Derived:** the wallet permission model in
`src/flare_ai_kit/wallet/permissions.py`: `PolicyAction` as ALLOW / DENY /
REQUIRE_APPROVAL, per-transaction and daily value limits, time-window rate
limiting, allowed and blocked destinations, contract-interaction restrictions, gas
limits, and "most restrictive action wins" aggregation.

**Where:** `src/policy/schema.ts`, `src/policy/engine.ts`. Reimplemented in
TypeScript and extended with per-selector allowlisting, durable atomic spend
accounting, deterministic unit limits, x402 / XRPL / FCC rule blocks and grant
expiry.

**Not derived:** the Turnkey HTTP and stamping code in `wallet/turnkey_wallet.py`,
which targets an older API shape. `src/signers/turnkey.ts` targets the current
`@turnkey/sdk-server` + `@turnkey/viem` mechanism instead.

Apache-2.0 permits this use. The license text is at
<https://www.apache.org/licenses/LICENSE-2.0>.

---

## flare-foundation/flare-ai-skills (MIT)

Copyright the Flare Foundation contributors.
<https://github.com/flare-foundation/flare-ai-skills>

Used as an external knowledge source, not copied. The agent skill in this package
refers agents to the Flare AI Skills for protocol knowledge.

---

## flare-foundation/fce-weather-insurance-x402-agent

<https://github.com/flare-foundation/fce-weather-insurance-x402-agent>

No `LICENSE` file was present when the repository was inspected on 2026-08-10.

**Derived:** the architectural pattern only: a public TEE proxy fronting a
non-public TEE machine, with submit-then-poll invocation semantics, MCP exposure
and an x402 gateway. Its `.mcp.json` / `.cursor/mcp.json` informed the shape of the
configuration examples.

**Where:** `src/fcc/adapter.ts`, generalised so any extension registers as a tool.

**Not derived:** no Go, Solidity, TypeScript or configuration content was copied.
The insurance application is not reproduced.

---

## x402 protocol packages (`@x402/core`, `@x402/evm`, `@x402/fetch`)

**Not a dependency.** Version 2.19.0 was installed in a scratch directory and its
compiled output read to determine the exact v2 wire format, which is then matched
byte-for-byte by an in-tree implementation: type shapes, header names, base64 JSON
encoding, the EIP-712 `TransferWithAuthorization` types and nonce construction.

**Where:** `src/x402/types.ts`, `src/x402/headers.ts`, `src/x402/challenge.ts`,
`src/x402/client.ts`.

**Why reimplemented:** the library's `wrapFetchWithPaymentFromConfig` decides when
to pay. In this runtime that decision is made by the policy engine.

---

## ProofRails

<https://docs.proofrails.com/> · <https://app.proofrails.com>

A hosted service used through its documented public API. No ProofRails source is
included or reimplemented.

Contract addresses are resolved at runtime from
`https://docs.proofrails.com/contracts.json`; the in-source constant is a
documented fallback.

The service's stated limitations are summarized in `docs/proofrails.md` and in
the verifier's `scope` field.

---

## On-chain contract ABIs

ABI fragments in `src/smart-accounts/abi.ts` and `src/fassets/abi.ts` were read
from **deployed, publicly verified contracts** on Coston2 on 2026-08-10, via the
Coston2 block explorer's verified-contract API:

- `MasterAccountController` facets: PersonalAccounts, Reader, MemoInstructions,
  Instructions, XrplProviderWallets
- `AssetManagerFXRP` facets: CollateralReservations, Minting, RedemptionRequests,
  DirectMinting, AvailableAgents, SystemInfo

Only the functions this runtime calls are included. Contract addresses themselves
are resolved at runtime through `FlareContractRegistry` and are not hardcoded.

---

## Runtime dependencies

| Package | License | Use |
|---|---|---|
| `viem` | MIT | EVM client, ABI encoding, EIP-712 signing |
| `xrpl` | ISC | XRPL client and transaction handling |
| `zod` | MIT | Policy schema validation |
| `yaml` | ISC | Policy file parsing |
| `@modelcontextprotocol/sdk` | MIT | MCP server |

Optional, dynamically imported, not installed by default:

| Package | License | Use |
|---|---|---|
| `@turnkey/sdk-server` | Apache-2.0 | Turnkey signer adapter |
| `@turnkey/viem` | Apache-2.0 | Turnkey signer adapter |

Development-only: `typescript`, `vitest`, `eslint`, `prettier`, `tsx`,
`@types/node`, `@typescript-eslint/*`.

Full license texts are in each package's `node_modules` directory.

---

## OpenZeppelin Contracts 5.7.0 (MIT)

Copyright (c) 2016-2026 Zeppelin Group Ltd.
<https://github.com/OpenZeppelin/openzeppelin-contracts>

`contracts/LoopDelegation.sol` imports `SafeERC20`, `ReentrancyGuard`, `IERC20`
and `IERC4626`. Their compiled code is part of `LOOP_DELEGATION_BYTECODE` in
`src/delegation/loop-artifact.ts`. The sources are a development dependency and
are not included in this package.

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in the
Software without restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions: The above copyright notice and this
permission notice shall be included in all copies or substantial portions of the
Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
