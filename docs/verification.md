# Verification status

What has been tested against real networks, what is covered only by automated
tests, and what has not been tested. The code has not been audited by a third
party.

Dates are when the test last passed; "Not recorded" means it passed on an
earlier commit and the date was not kept. "Live" means the test signed or read
against a public network and checked the result with an independent read.

## Live tests

All live tests are in `tests/live/` and are skipped unless their environment
variable is set. The read-only Coston2, XRPL testnet and Flare mainnet suites run
in CI on every push to `main`; the others are run manually.

### Flare mainnet (chain 14)

| Test | Result | Last run |
|---|---|---|
| `flare-mainnet-read.test.ts` | Registry resolution, FTSO feeds, FAssets and Smart Accounts reads | 2026-12-01 |
| `flare-mainnet-execute.test.ts` | Over-cap transfer and unlisted selector denied before signing. Native transfer, `WNat.deposit()` and WNat `transfer` signed and confirmed. Reused idempotency key refused. Approval bound to one action, used once, and refused after the runtime was restarted on the same SQLite file | 2026-12-01 |
| `x402-mainnet.test.ts` | 402 challenge inspected without payment. One USD₮0 payment of 0.001 through the ProofRails facilitator, decoded on chain as exactly one transfer of the exact amount. Duplicate request refused with the payer balance unchanged. ProofRails receipt polled to `anchored` and the evidence bundle verified on all seven checks | 2026-12-01 |

```bash
LIVE_FLARE_MAINNET_EXECUTE_TESTS=true FLARE_AGENT_ALLOW_MAINNET=true npm run test:live -- tests/live/flare-mainnet-execute.test.ts
LIVE_X402_MAINNET_TESTS=true FLARE_AGENT_ALLOW_MAINNET=true npm run test:live -- tests/live/x402-mainnet.test.ts
```

### XRPL mainnet

| Test | Result | Last run |
|---|---|---|
| `xrpl-mainnet-execute.test.ts` | Over-limit amount and unlisted destination denied before signing. Payment signed, submitted and confirmed, then read back independently. Cumulative daily limit enforced against the real spend. Reused idempotency key refused | 2026-12-01 |

### Coston2

| Test | Result | Last run |
|---|---|---|
| `coston2.test.ts` | Registry, FTSO and balance reads | 2026-12-01 (CI) |
| `evm-execute.test.ts` | The mainnet EVM cases, plus a reverting call blocked by simulation and a tampered action rejected against a granted approval | Not recorded |
| `flare-mcp-coston2.test.ts` | Against the live `mcp.flare.network`: `wnat_build_wrap` and `wnat_build_unwrap` output signed and confirmed; a built reward claim to another address and an unlisted `undelegateAll` refused without signing. With `LIVE_FLARE_MCP_MINT=true`: a Core Vault FXRP mint, from the XRPL payment through FDC attestation to FXRP received | 2026-12-01 |
| `fassets-mint.test.ts` | FXRP mint through the legacy collateral reservation path: reservation, XRPL payment, FXRP received | 2026-10-04 |
| `smart-account-memo.test.ts` | An `0xFF` user operation built by this runtime, executed through FAssets direct minting | 2026-10-05 |
| `preconditions-coston2.test.ts` | Policy preconditions read from a real contract, the FXRP AssetManager's ERC-165 `supportsInterface`: a precondition that returns `true` allows a native transfer, one that returns `false` denies it, and one pointed at an address with no code denies it. No signer; evaluation only | 2026-12-08 |
| `delegation-coston2.test.ts` | Delegated execution. A user authorized a capped WC2FLR budget with two transactions; the runtime, holding only a separate executor key, then ran two transfers and one ERC-4626 deposit with no further user transaction. The executor key was then used directly, with this runtime bypassed: over the per-execution cap, a replayed nonce, an unlisted operation, a deposit after the vault's share price was doubled, over the budget, a direct `transferFrom`, and an execution after revocation were each broadcast and reverted on chain, with the contract's own error confirmed for every `executeLoop` refusal. The vault was a test contract | 2026-12-17 |

`delegation-coston2.test.ts` and `examples/delegated-loop` last ran against
`LOOP_DELEGATION_ADDRESS` on Coston2,
`0x09436efc6977e2D8dDC1D04CEd2931A6168935d5`. The contract has not been audited by
an independent firm.

### Delegated execution on Flare mainnet, 2026-12-30

`LoopDelegation` was deployed on Flare mainnet at the same address
([deployment](https://flare-explorer.flare.network/tx/0x299cc9211eb22b313af9997f221b5a46f508dfeafece3cc0dff4bf32260f26a6)),
and its source is verified on the Flare and Coston2 explorers. The run used the
published `flare-agent-runtime@0.2.1` from npm, real WFLR and a fresh executor key:

- The deployed code hash matched `LOOP_DELEGATION_CODE_HASH` in the package.
- The user authorized a 0.5 WFLR budget, at most 0.2 per execution, to one fixed
  recipient, with two transactions
  ([approve](https://flare-explorer.flare.network/tx/0xeb047a6e92b3fed4c207a2e0365795f65c593e24ebb95f1202ca1ce5dd63c1aa),
  [authorize](https://flare-explorer.flare.network/tx/0xe521ef44755455ae3ce33eff5abe69ba6e6fbb1ddcf9af34215f5ff5fa1963a0)).
- The runtime ran two 0.1 WFLR transfers with no user transaction
  ([1](https://flare-explorer.flare.network/tx/0xb96e6109745287b824cef092b8aa6efce44c6148fe0bbc48da4fcf11e3f8a04e),
  [2](https://flare-explorer.flare.network/tx/0xfee9bc312e55069f789e77225b5f93ad948c4e1c33efea430a01c9122621b94a)).
- The executor key, used directly with the runtime bypassed, was refused on chain
  with the contract's own error for: over the per-execution cap
  ([AmountOutOfBounds](https://flare-explorer.flare.network/tx/0x4cbc4ef261e1db7f09c994637f2a7ca0f955a303588feb878eb137c1fdfd0b97)),
  a replayed nonce ([BadNonce](https://flare-explorer.flare.network/tx/0xf22b100f805f99530382fe0f90a571a8f40c08b61dbb890002c3093e1310e231)),
  an unlisted operation ([InvalidOperation](https://flare-explorer.flare.network/tx/0xaf6a340d186beff951a08ef8b25f464cd5ec9559f4111cf0cc6bd29f65e85113)),
  over the budget after a permitted 0.2 run
  ([success](https://flare-explorer.flare.network/tx/0x1055ca5ae1bfbe9caf4ca5d8b3420c8060b11b941803d5cf199b96fd1342060b),
  [BudgetExceeded](https://flare-explorer.flare.network/tx/0x3767bd3f294e80e746881572f44925caa58579bda71f7dfe9a9e0df78f8cf392)),
  and a direct `transferFrom` of the user's WFLR
  ([reverted](https://flare-explorer.flare.network/tx/0xffad453eb35e244ac256fbfe3dd696f497547c192ab2cc1950e712deddefe54a)).
  The recipient received exactly 0.4 WFLR and the executor none.
- After the user revoked the grant and cleared the allowance
  ([revoke](https://flare-explorer.flare.network/tx/0x0391163da65c9e14f644489e2fcf285e5cfd07b76aa2ca40a41a1a849a9f27a1)),
  the runtime refused to execute and the executor key was refused on chain
  ([GrantRevoked](https://flare-explorer.flare.network/tx/0xe1617ebb95994d03c639cba01dbe8798b35d7f2957ca51b66d13ae89fa9196ee)).

Only the transfer operation ran on mainnet; ERC-4626 deposits ran on Coston2 and on
a fork of mainnet state.

Flare removed payment-reference provider wallets from the Coston2
MasterAccountController on 2026-12-03 (`getXrplProviderWallets()` reverts with
`FunctionNotFound(bytes4)`); only direct-minting instructions are supported.
`coston2.test.ts` checks that `lookup` still works there, reports the
direct-minting address and an empty provider list, and that
`xrpl.requireSmartAccountDestination` accepts the direct-minting address and
refuses the old provider wallet (2026-12-08).

### XRPL testnet

| Test | Result | Last run |
|---|---|---|
| `xrpl.test.ts` | Reads and prepare-only payments | 2026-12-01 (CI) |
| `xrpl-execute.test.ts` | The XRPL mainnet cases, on testnet, with faucet-funded accounts | 2026-12-01 |

### ProofRails

| Test | Result | Last run |
|---|---|---|
| `proofrails.test.ts` | Health, contract registry resolution, and verification of an existing receipt when `PROOFRAILS_RECEIPT_ID` is set | Not recorded |

## Fault injection

Run against real processes and sockets, with local servers in place of the
counterparty:

- **Cross-process concurrency.** Eight OS processes on one SQLite file reserved
  exactly the daily limit in 20 of 20 runs (`scripts/battle/t1-concurrency.mjs`).
- **x402 settlement faults.** TCP reset, truncated body, 409, 500, 503,
  timeout, a 200 that reports success falsely, 400, and a second 402. Each case
  produced one signature and no second payment.
- **Interrupted broadcasts.** The process was killed with `SIGKILL` at fixed
  points of a Coston2 broadcast through a fault-injecting RPC proxy. Each case
  ended with one transaction on chain and every replay refused
  (`scripts/battle/t5-interrupt.mjs`).
- **Soak.** Six hours, 360 cycles of MCP calls with 72 executions and 24 owner
  approvals confirmed on Coston2. Memory (RSS) and open handles did not grow.

Details are in [`reviews/battle-test-findings.md`](reviews/battle-test-findings.md).

## Automated tests only

- x402 settlement faults from a real counterparty (only local servers have been
  used).
- The Turnkey signer adapter.
- Delegated execution: expiry, interval, hostile tokens and vaults, and races
  between executions (local EVM only).
- `0xFE` Smart Account instructions.
- The XRPL reconciliation of a payment that never reached the ledger.
- Policy behaviour on Songbird and Coston.
- Policy preconditions on Flare mainnet (tested live on Coston2 only).
- macOS: not in CI. An outside tester ran the full suite, the policy and x402
  fuzzers and the secret scan on macOS 15.6.1 (Apple M3, Node 24.23) for 0.1.1
  and 0.1.2, all passing (#7). Reported, not reproduced by the maintainers.

## Not tested

- FAssets redemption on any network.
- ERC-4626 vault deposits through delegated execution on Flare mainnet. FXRP, WNat
  and the Firelight stXRP vault were exercised only on a local fork of mainnet
  state; the transfer operation ran on mainnet.
- The Flare mainnet signing suites since 0.1.2. The 0.2.0 changes to action checks
  were run on Coston2 only, apart from delegated execution, which ran on mainnet.
- FXRP payment-window expiry.
- Flare Confidential Compute (not supported; see [`fcc.md`](fcc.md)).
- A malicious RPC endpoint, and chain reorganisations.

## Reviews

The signer boundary was reviewed in two adversarial rounds and one
production-readiness review. Seventeen defects were found and fixed, each with a
regression test in `tests/attack/`. These reviews were done by the project, not
by an independent firm. Records are in [`reviews/`](reviews).
