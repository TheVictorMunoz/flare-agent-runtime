# Flare Agent Runtime

Give an AI agent a wallet and a spending policy, and let it act on Flare, the
XRP Ledger and x402 paid APIs without ever holding signing authority itself.

Policy is enforced by deterministic code outside the model. Signers sit behind
a wallet gate that only accepts an authorization grant the wallet minted
itself, after policy evaluation, any required approval and an atomic spend
reservation. There is no supported path to a signer that skips that gate.

It is built to sit next to the [Flare MCP server](https://mcp.flare.network),
which reads Flare and builds transactions but never signs them. The agent plans
with the Flare MCP server, then hands each unsigned transaction to this runtime,
which works out what it really does and signs it only if the owner's policy
allows it. See [Use with the Flare MCP server](#use-with-the-flare-mcp-server).

## Install

```bash
npm install flare-agent-runtime
```

Node 22.13 or newer, or 24. ESM only. See [Compatibility](#compatibility).

The first call needs no key and no config file, and spends nothing:

```js
// first.mjs
import { createFlareAgentRuntime } from 'flare-agent-runtime';

const runtime = await createFlareAgentRuntime({
  network: 'coston2',
  policy: { agent: { name: 'demo' }, networks: ['coston2'] },
});

const feed = await runtime.flare.ftso.getFeed('FLR/USD');
console.log('FLR/USD =', feed.price);
```

```bash
node first.mjs
# {"ts":"…","level":"info","msg":"flare-agent-runtime ready","network":"coston2","store":"sqlite",…}
# (node:1234) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# FLR/USD = 0.00721833
```

That is a live FTSO v2 read from Coston2. The first two lines go to stderr: the
runtime's startup log (`logLevel: 'warn'` hides it) and, on Node 22 only, Node's
notice that `node:sqlite` is experimental. No signer is configured, so nothing
here can move value.

On first use the runtime creates `.flare-agent/runtime.db` in the working
directory for the spend ledger; add `.flare-agent/` to your `.gitignore`. Use
`store: { kind: 'sqlite', path: 'data/agent.db' }` to move it, or
`store: { kind: 'memory' }` to keep nothing on disk, in which case cumulative
limits only last as long as the process.

## Contents

- [Status](#status)
- [How it works](#how-it-works)
- [Quickstart](#quickstart)
- [Configure policy](#configure-policy)
- [Configure a signer](#configure-a-signer)
- [Connect an MCP client](#connect-an-mcp-client)
- [Use with the Flare MCP server](#use-with-the-flare-mcp-server)
- [Execute a Coston2 action](#execute-a-coston2-action)
- [Use x402](#use-x402)
- [Enable ProofRails](#enable-proofrails)
- [XRPL, Smart Accounts and FAssets](#xrpl-smart-accounts-and-fassets)
- [Security model](#security-model)
- [Mainnet warnings](#mainnet-warnings)
- [Testing](#testing)
- [Limitations](#limitations)
- [Compatibility](#compatibility)

## Status

**v0.1. Tested on Coston2, the XRPL testnet and Flare mainnet. Not audited by a
third party.**

| | |
|---|---|
| Automated tests | **758** tests, of which **213** are dedicated attack tests. Green on Node 22 and 24, Linux and Windows. `npm run count:tests` reproduces both figures and `npm run verify` fails if this row drifts |
| Coston2 | Signed native transfer, `WNat.deposit()` and ERC-20 transfer, each confirmed by reading the chain. Policy denials, selector allowlisting, simulation gating and a full approval round trip |
| XRPL testnet | Signed payment confirmed on ledger, Smart Account memo intact byte for byte, cumulative limit enforced against real spend |
| Flare mainnet | 2026-11-03: a USD₮0 x402 payment settled through the ProofRails facilitator, its receipt anchored and the evidence bundle verified on all seven checks; a duplicate request refused with the payer balance unchanged. Signed native, `WNat.deposit()` and ERC-20 transfers confirmed on chain. An owner approval used once, then refused twice after a restart on the same SQLite file |
| Adversarial review | Two adversarial rounds on the signer boundary and a production-readiness review found seventeen defects, each fixed behind a failing regression test. A later battle test (concurrency, schema fuzzing, interrupts, a 6-hour soak, install rehearsal) found and fixed more. See [`docs/b3-findings.md`](docs/b3-findings.md) and [`docs/battle-test-findings.md`](docs/battle-test-findings.md) |

No security firm has reviewed this code. For a component that sits between an
agent and a signer, that matters. [`docs/pre-trust-review.md`](docs/pre-trust-review.md)
lists what has and has not been verified so you can make your own call.

### Integrations

"Prepare-only" means the runtime builds and policy-checks the exact call but
does not complete the protocol round trip.

| Integration | Status | Verified live | Not done |
|---|---|---|---|
| Flare MCP server | Complete for EVM builders | 2026-11-26 on Coston2 with the live `mcp.flare.network`: `wnat_build_wrap` and `wnat_build_unwrap` output signed and confirmed (balance read back), a built reward claim to another address and an unlisted `undelegateAll` refused unsigned, an FDC attestation request signed and confirmed, a Core Vault XRP payment signed on the XRPL testnet and proven by FDC (`tests/live/flare-mcp-coston2.test.ts`) | That mint is not yet executed: Coston2 FAssets is under an emergency pause, extended to 2026-12-01 11:41 UTC, and the runtime refuses to send XRP to the Core Vault while it lasts |
| FTSO v2 | Complete | Flare mainnet and Coston2 reads, feed age bounded | |
| Contract registry | Complete | Mainnet and Coston2 resolution plus deployed bytecode. Every registry, FTSO, FAssets and Smart Accounts function the runtime calls matches the ABIs in Flare's `@flarenetwork/flare-wagmi-periphery-package` on both networks (`tests/flare-periphery-conformance.test.ts`) | |
| EVM signing | Complete | Native, `WNat.deposit()` and ERC-20 transfers on Coston2 and Flare mainnet, confirmed on chain | |
| XRPL payments | Complete | Signed testnet payments confirmed on ledger | Mainnet execution untested; `tests/live/xrpl-mainnet-execute.test.ts` waits on a funded account |
| x402 / EIP-3009 | Complete | One real USD₮0 payment on Flare mainnet via the ProofRails facilitator; settlement faults injected over a real socket | Fault injection with real value on mainnet |
| Smart Accounts | Complete for `0xFF` | An `0xFF` user operation built by this runtime executed on Coston2 through FAssets direct minting. Memo bytes match `@flarenetwork/smart-accounts-encoder` | `0xFE` needs an executor to deliver the operation bytes; none has run against this runtime |
| FAssets | Mint complete | One lot of FXRP minted end to end on Coston2 and the XRPL testnet: reservation, XRPL payment, FXRP received | Redemption not executed; payment-window expiry not observed |
| FDC | Signs requests built by the Flare MCP server | An `XRPPayment` attestation request built by `fdc_build_attestation_request` signed and confirmed on Coston2, and its proof fetched (Flare MCP row) | No FDC builder of its own: requests and proofs come from the Flare MCP server. A normal FAssets mint does not need FDC; only self-executing a mint does |
| ProofRails | Complete for hosted x402 | Flare mainnet receipt polled to `anchored`; bundle hash, manifest, Ed25519 signature and `EvidenceAnchored` event verified | `record-tip` for payments made outside x402 |
| FCC / TEE | Paused | | Not supported. See [`docs/fcc.md`](docs/fcc.md) |

## How it works

An agent can already read a chain. The hard part is letting it act. Once a model
can reach a signer, every prompt, tool response and retrieved document becomes
part of your security perimeter.

This runtime takes the model out of that perimeter. Every operation that moves
value becomes a normalized action, and every action takes the same path:

```
normalize -> validate -> policy -> approval (if required)
          -> simulate -> signer -> broadcast -> reconcile -> audit
```

Signers are private fields with no accessor. The only way to reach one is an
`AuthorizationGrant` the wallet minted after the policy engine allowed the
action; a structurally identical object literal is rejected.

```
   MCP clients (Claude Code, Cursor, ...) or your own code
                         |
       Flare AI Skills   |   protocol knowledge
                         |
                Flare Agent Runtime
                         |
        +----------------+----------------+
        |                                 |
   Tool registry                     Agent wallet
                                  policy, approvals,
                                 simulation, signing
        |                                 |
        +----------------+----------------+
                         |
     Flare (FTSO, registry, EVM)   x402 + ProofRails
     FAssets (FXRP)                XRPL + Smart Accounts
```

It is a runtime and SDK, not an agent framework. Protocol knowledge lives in
[`flare-foundation/flare-ai-skills`](https://github.com/flare-foundation/flare-ai-skills);
this package is the action layer underneath it.

| Property | Evidence |
|---|---|
| **Hard limits**: per-transaction, daily and total caps in USD or token units; per asset, recipient, contract and function selector | Live on both chains: over-limit and off-allowlist actions denied before the signer, a non-allowlisted selector denied on an allowlisted contract, cumulative limits held against real spend |
| **Durable accounting**: atomic reservations, so five concurrent $30 requests against a $100 daily cap produce three payments | Tested against both store adapters, and across 8 OS processes sharing one SQLite file |
| **Approvals bound to actions**: `REQUIRE_APPROVAL` stops the run and the approval is bound to an action hash | Live on Coston2 and through the CLI: tampered action rejected, exact action confirmed on chain, replay rejected, including after a restart on mainnet |
| **No double payments**: the x402 authorization is persisted before it leaves the process; an unclear outcome leads to reconciliation, never a second payment | Live on Flare mainnet: a duplicate request was refused with the payer balance unchanged. Dropped connections, 409s and 5xx responses are tested with fakes only |
| **Scoped evidence**: ProofRails verification reports each check and what it does and does not prove | Live on Flare mainnet, all seven checks. See [`docs/proofrails.md`](docs/proofrails.md) |

## Quickstart

Read-only CLI commands against Coston2. None can spend and none needs a key:

```bash
npx flare-agent status
npx flare-agent ftso FLR/USD
npx flare-agent resolve AssetManagerFXRP
npx flare-agent fassets status
npx flare-agent smart-account lookup rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh
```

To work on the runtime itself:

```bash
git clone https://github.com/TheVictorMunoz/flare-agent-runtime.git
cd flare-agent-runtime
npm ci --ignore-scripts
npm run verify        # format, lint, typecheck, build, tests with coverage
npm run example:give-agent-10
```

The demo gives an agent a $10 grant, lets it work inside it, then shows it being
refused three ways: a per-transaction cap, a disallowed method on an allowed
contract, and an amount that needs a human. It uses an in-process fake server
and a throwaway key, so it cannot spend anything.

## Configure policy

`agent-policy.yaml` is the owner's authority document. It is loaded once and
nothing on the agent-facing surface can change it. The CLI and MCP server read
it from the working directory; `--policy <path>` or `FLARE_AGENT_POLICY` points
elsewhere.

```yaml
agent:
  name: demo-agent
  expiresAt: "2027-12-31T23:59:59Z"   # hard stop for every write; set your own

networks: [coston2]

spending:
  perTransactionUsd: "1"
  dailyUsd: "10"
  # Unit limits need no price oracle:
  perAsset:
    coston2:native:
      perTransactionUnits: "200000000000000000000"   # 200 C2FLR

contracts:
  default: deny
  allow:
    - registry: WNat      # resolved through FlareContractRegistry at startup
      methods:
        - deposit()       # withdraw(uint256) is not listed, so it is denied

x402:
  maxPaymentUsd: "0.25"
  allowedDomains: [app.proofrails.com]
  requireFacilitator: true

approval:
  requiredAboveUsd: "0.50"
```

USD limits resolve through a `PriceResolver`: FTSO for volatile assets, an
owner-pinned map for stablecoins. If a price cannot be resolved with
confidence, the limit fails closed. A stale FTSO feed tightens policy, it never
loosens it.

Stablecoins are pinned by contract address, not by name. A 402 challenge
carries a token name chosen by the counterparty, and trusting it would let a
server pass off a worthless token as a dollar.

To keep oracles out of the path entirely, use only `perAsset` unit limits and
leave the USD fields unset.

A contract outside the registry is listed by `address:` instead. A `registry` rule names a Flare protocol contract the way the chain does
(`WNat`, `RewardManager`, `FdcHub`, `AssetManagerFXRP`, …), so one policy works
on Coston2 and mainnet. A list resolves to the first name present, and
`MintingTagManager` resolves through the FXRP AssetManager. A name that does
not resolve stops the runtime at startup rather than leaving a rule that
silently matches nothing.

`expiresAt` is a hard stop: after it every write is denied.

```bash
npx flare-agent policy show    # what is actually in force
```

Inside a clone of this repository, `npx flare-agent …` is `npm run cli -- …`.

## Configure a signer

Reads, simulation, policy evaluation and the prepare-only XRPL path need no
signer.

For development on testnet:

```bash
export FLARE_AGENT_EVM_PRIVATE_KEY=0x…    # a throwaway key
export FLARE_AGENT_XRPL_SEED=s…           # optional
```

In PowerShell: `$env:FLARE_AGENT_EVM_PRIVATE_KEY = '0x…'`.

The development signer refuses Flare and Songbird mainnet unless
`FLARE_AGENT_ALLOW_MAINNET=true` is also set, so pointing a test key at real
funds takes a deliberate step.

For production, implement `EvmSigner` or `XrplSigner`. Neither interface has a
method that returns key material: there is no `exportKey` and no `signRaw`.

A Turnkey adapter is included as an optional dependency:

```bash
npm install @turnkey/sdk-server @turnkey/viem
```

Adding another custody provider needs no change to the policy or runtime API.

## Connect an MCP client

The server exits on start without a policy file, so create
`agent-policy.yaml` first.

`.mcp.json` in the project where you installed the package (Claude Code; Cursor
uses the same shape in `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "flare-agent-runtime": {
      "command": "node",
      "args": ["./node_modules/flare-agent-runtime/bin/flare-agent-mcp.mjs"],
      "env": {
        "FLARE_AGENT_NETWORK": "coston2",
        "FLARE_AGENT_POLICY": "./agent-policy.yaml",
        "FLARE_AGENT_STORE": ".flare-agent/runtime.db"
      }
    }
  }
}
```

Inside a clone, run `npm run build` and point at `./bin/flare-agent-mcp.mjs`.
`node` is used instead of `npx` because an `npx` command in an MCP config needs a
`cmd /c` wrapper on Windows.

The server exposes 29 tools: wallet status and balances, prepare/simulate/
evaluate/execute, signing for transactions the Flare MCP server builds, x402,
ProofRails, Smart Accounts, tools and workflows. Protocol reads and transaction
building are left to the Flare MCP server (next section). It does **not**
expose policy changes, `approval_approve` or `approval_reject`, any key or
signer handle, or a sign-arbitrary-bytes tool. Approval is an owner action,
done through the CLI, out of the agent's reach.

The package ships a companion skill in `skills/flare-agent-runtime/`. Copy it
into your client's skills directory (for Claude Code, `.claude/skills/`). It
covers the error model, reconciliation rules and boundaries, and points to
Flare AI Skills for protocol knowledge.

## Use with the Flare MCP server

The [Flare MCP server](https://mcp.flare.network) is the read side: docs
search, chain and contract reads, FTSO, FDC, FAssets, Smart Accounts,
delegation, rewards and governance, with transaction builders for each flow.
It is deliberately read-only. Every `*_build_*` tool returns an unsigned
`transaction` and a simulation, and tells the caller to sign it in their own
wallet. For an autonomous agent there is no human wallet in the loop. This
runtime is that wallet.

Run both servers side by side:

```json
{
  "mcpServers": {
    "flare": { "type": "http", "url": "https://mcp.flare.network" },
    "flare-agent-runtime": {
      "command": "node",
      "args": ["./node_modules/flare-agent-runtime/bin/flare-agent-mcp.mjs"],
      "env": {
        "FLARE_AGENT_NETWORK": "coston2",
        "FLARE_AGENT_POLICY": "./agent-policy.yaml"
      }
    }
  }
}
```

The agent plans with `flare` and signs with `flare-agent-runtime`:

```
flare.wnat_build_wrap { amount: "1", from: <wallet>, network: "coston2" }
  -> { transaction: { chainId, to, data, value }, simulation, ... }
flare-agent-runtime.flare_evaluate_transaction { transaction }
  -> target WNat, deposit(), ALLOW
flare-agent-runtime.flare_execute_transaction { transaction }
  -> signed, sent, confirmed
```

Minting FXRP is one XRP payment through the Core Vault:

```
flare.fassets_prepare_minting_payment { recipient: <wallet>, netAmount: "10" }
  -> { payment: { destination, amountDrops, memoData }, ... }
flare-agent-runtime.xrpl_execute_payment { payment }
```

Nothing in the builder's output is trusted. The runtime:

- refuses a transaction built for another chain;
- attributes the bytes to what they do: ERC-20 calldata becomes a token
  transfer or approval, an AssetManager redemption becomes an FAssets action
  with FXRP accounted and its XRPL payout address checked, and anything else
  is a contract call decoded against Flare's protocol ABIs and allowed only by
  `contracts.allow`;
- requires any receiver hidden in calldata or a minting memo (a reward claim's
  `_recipient`, `depositTo`, the FXRP recipient of a mint) to be this wallet or
  an address the owner listed, and requires a minting memo to go to the Core
  Vault address read from chain;
- simulates as this wallet, reserves limits, and signs only on ALLOW.

A policy for this pairing names protocol contracts by registry name, so it
works on Coston2 and mainnet unchanged:

```yaml
contracts:
  default: deny
  allow:
    - registry: WNat
      methods: [deposit(), withdraw(uint256), "batchDelegate(address[],uint256[])", undelegateAll()]
    - registry: RewardManager
      methods: ["claim(address,address,uint24,bool,(bytes32[],(uint24,bytes20,uint120,uint8))[])"]
    - registry: FdcHub
      methods: [requestAttestation(bytes)]
xrpl:
  allowedNetworks: [testnet]
  maxAmountXrp: "25"
```


## Execute a Coston2 action

```ts
import { createFlareAgentRuntime } from 'flare-agent-runtime';

const runtime = await createFlareAgentRuntime({
  network: 'coston2',
  policy: './agent-policy.yaml',
});

const balance = await runtime.flare.getNativeBalance(address);
const price = await runtime.flare.ftso.getFeed('FLR/USD');

const result = await runtime.execute({
  type: 'token_transfer',
  network: 'coston2',
  token: '0x…',
  recipient: '0x…',
  amount: '1000000', // base units, always an integer string
});
```

`execute` runs prepare, simulate, policy, reserve, sign, broadcast, wait,
settle and audit. Each step is also available on its own:

```ts
const action = runtime.prepare({ … });
const simulation = await runtime.simulate(action);
const evaluation = await runtime.evaluate(action, { simulation });
```

From the CLI, with the action as JSON. `from` is only needed when no signer is
configured:

```json
{
  "type": "native_transfer",
  "network": "coston2",
  "from": "0xC67DCE33D7A8efA5FfEB961899C73fe01bCe9273",
  "recipient": "0x000000000000000000000000000000000000dEaD",
  "amount": "1000000000000000000"
}
```

```bash
npx flare-agent simulate --file action.json
npx flare-agent evaluate --file action.json
npx flare-agent execute  --file action.json
```

When policy needs a human:

```bash
npx flare-agent approvals list
npx flare-agent approvals show <id>
npx flare-agent approvals approve <id>
npx flare-agent approvals reject <id>
```

`approvals list` shows action type, amount, asset, destination, contract and
function, network, x402 service, why approval was required, the action hash and
the expiry.

## Use x402

Inspect before paying:

```ts
const inspection = await runtime.x402.inspect(url, { method: 'POST', body });
// what the server demands and how policy rules on it; nothing is signed

const result = await runtime.x402.fetch(url, {
  method: 'POST',
  body,
  idempotencyKey: 'order-1842',
});
console.log(result.data, result.payment, result.evidence);
```

`fetch` checks network, chain id, token address, amount, recipient,
facilitator, validity window, endpoint host and your configured maximum before
it signs anything. The runtime never hands a signer to a fetch wrapper and lets
a library decide when to pay.

The x402 wire format is implemented here and is byte-compatible with
`@x402/fetch` / `@x402/evm` v2 (checked against 2.19.0, the version ProofRails
documents, and 2.21.0). Owning the implementation is what makes the policy gate
possible.

### When a payment outcome is unclear

A 409 `nonce_already_used`, a lost response or a 5xx raises
`X402ReconciliationRequiredError` with `recommendedNextAction: 'reconcile'`. The
authorization is already persisted with its nonce:

```bash
npx flare-agent x402 payments
```

Do not retry it as a new payment. The runtime refuses a second `fetch` with the
same idempotency key anyway.

## Enable ProofRails

Optional; the runtime works without it.

```ts
const runtime = await createFlareAgentRuntime({
  network: 'coston2',
  policy: './agent-policy.yaml',
  proofrails: { enabled: true, apiKey: process.env.PROOFRAILS_API_KEY },
});
```

When `x402.fetch` sees receipt metadata in the settlement response, it records
the transaction hash, authorization nonce, receipt id and URLs, business
reference and processing state.

A payment is not a receipt:

```
pending          keep polling
awaiting_anchor  keep polling
anchored         complete
failed           stop and escalate
```

```ts
const receipt = await runtime.proofrails.waitForReceipt(receiptId);
const verification = await runtime.verifyEvidence(receiptId);
```

`waitForReceipt` backs off exponentially within a bound. A timeout returns
`recommendedNextAction: 'wait'`: the receipt has not failed, and a slow receipt
is never a reason to pay again.

`verifyEvidence` returns a list of checks, each `pass`, `fail` or `skipped`, and
a `scope` statement:

> A passing result establishes that the served `evidence.zip` hashes to the value
> the receipt reports, that the manifest inventory matches the archive bytes, that
> the bundled key signed the manifest, and that the same hash was committed by an
> `EvidenceAnchored` event on Flare. It does not establish that any statement
> inside the bundle is true, who controls the signing key, that the payer was
> authorised, or that the record satisfies any accounting, tax or regulatory
> requirement.

## XRPL, Smart Accounts and FAssets

Prepare-only needs no XRPL signer, for flows where the agent prepares and a
human signs:

```ts
const instruction = await runtime.smartAccounts.prepareInstruction({
  xrplAccount: 'r…',
  xrplNetwork: 'testnet',
  amountDrops: '10000000',
  opcode: '0xFE',           // hash-committed; 0xFF carries the operation inline
  walletId: 0,              // originating smart-account wallet, 0 to 255
  executorFeeUBA: 0n,       // executor fee, in drops for FXRP
  userOperationHash: '0x…',
});

const prepared = await runtime.prepareXrplPayment(instruction);
// prepared.evaluation:  ALLOW, DENY or REQUIRE_APPROVAL
// prepared.transaction: the exact unsigned XRPL transaction
```

With an XRPL signer configured, the same path signs and submits.

FAssets. Minting through the Core Vault is the standard path: one XRP payment
whose memo names the Flare recipient, no collateral reservation:

```ts
const mint = await runtime.fassets.prepareDirectMintingPayment({
  account: 'r…',              // pays the XRP
  amountDrops: '10200000',    // gross; minting and executor fees come out of it
  recipient: '0x…',           // receives the FXRP; policy requires this wallet or recipients.allow
});
await runtime.execute(mint);

const redeem = await runtime.fassets.prepareRedeem({ lots: 1n, redeemerUnderlyingAddress: 'r…' });
// The legacy reservation path is still available:
const reserve = await runtime.fassets.prepareReserveCollateral({ lots: 1n });
```

To plan from a net FXRP amount, take the `payment` from the Flare MCP server's
`fassets_prepare_minting_payment`, which quotes the live fees, and pass it to
`runtime.actionFromXrplPayment()`.

Cross-chain minting runs as a persisted workflow, so a crash cannot repeat the
XRP payment:

```
step 1  XRPL payment
step 2  FDC / executor processing
step 3  FXRP mint
step 4  Smart Account user operation
step 5  resulting Flare action
```

A value-moving step interrupted mid-flight stays `running` and the workflow
moves to `needs_reconciliation`. Re-running it raises
`ReconciliationRequiredError` until a human or a `reconcile` hook resolves it.

The same rule holds for single actions. After a crash or a lost response, a
write that was signed or reserved stays open, and `flare_status` lists it under
`openActions`. The runtime refuses the same action again, under any
idempotency key, until that copy is settled; a failure before signing releases
its hold at once. `flare-agent reconcile` settles open EVM and XRPL records from
the chain: a validated XRPL payment is confirmed, and one the ledger proves
absent up to its `LastLedgerSequence` is released.

This SDK prepares and evaluates. It is not an FAssets agent or an executor. See
[`docs/xrp-smart-accounts.md`](docs/xrp-smart-accounts.md).

## Security model

Details in [`docs/security.md`](docs/security.md) and
[`docs/threat-model.md`](docs/threat-model.md); what has not been checked is in
[`docs/pre-trust-review.md`](docs/pre-trust-review.md).

| Control | How |
|---|---|
| No route from the model to a signer | Signers are private fields; signing requires a wallet-minted grant |
| Policy outside the model | Deterministic engine, no model in the decision path |
| Approvals bind to actions | Action hash covers amount, recipient, calldata, token, network, facilitator and endpoint |
| Approval is owner-only | Not on the MCP surface; CLI only |
| Limits survive restarts | Durable store, atomic `BEGIN IMMEDIATE` reservations |
| Unknown actions fail closed | Undecodable calldata is denied unless explicitly permitted |
| Unpriced actions fail closed | A USD limit with no resolvable price denies |
| No double payments | Authorizations persisted before sending; conflicts reconcile, never repay |
| Secrets stay hidden | No accessor returns key material; logs and audit records are redacted |
| External content is data | Tool and API responses cannot change policy |

Report vulnerabilities as described in [`SECURITY.md`](SECURITY.md).

## Mainnet warnings

- The default network is Coston2. Testnet coins have no value.
- Development signers are blocked on mainnet unless `FLARE_AGENT_ALLOW_MAINNET=true`.
- The hosted ProofRails x402 path is Flare mainnet, chain 14, real USD₮0. A
  successful paid request is an irreversible settlement.
- The runtime never funds a wallet.

## Testing

```bash
npm test              # unit, integration and attack tests; offline, spends nothing
npm run typecheck
npm run lint
npm run build
npm run verify        # all of the above plus format check and coverage
```

Live tests are opt-in. These are read-only:

```bash
LIVE_COSTON2_TESTS=true    npm run test:live
LIVE_XRPL_TESTS=true       npm run test:live
LIVE_PROOFRAILS_TESTS=true npm run test:live
```

These sign and submit real transactions. The first two use testnet coins (the
XRPL suite funds throwaway accounts from the faucet; the Coston2 suite needs a
funded `FLARE_AGENT_EVM_PRIVATE_KEY`). The third spends 0.001 USD₮0 on Flare
mainnet per run and needs two flags on purpose:

```bash
LIVE_XRPL_EXECUTE_TESTS=true    npm run test:live
LIVE_COSTON2_EXECUTE_TESTS=true npm run test:live
LIVE_X402_MAINNET_TESTS=true FLARE_AGENT_ALLOW_MAINNET=true npm run test:live
```

Examples, from a clone:

```bash
npm run example:basic           # live Coston2 reads, dry run
npm run example:give-agent-10   # the policy demo, fully mocked
npm run example:x402            # x402 + ProofRails, mocked; LIVE=1 for mainnet
npm run example:xrp             # live Coston2 + XRPL testnet, prepare-only
```

## Limitations

- **FCC and Protocol Managed Wallets are paused.** FCC has no Flare mainnet
  deployment, public contract source or published audit yet. The adapter lives
  at `flare-agent-runtime/experimental` with no compatibility promise and is not
  reachable over MCP. `ExternalChainSigner` remains as an extension point for
  XRPL. See [`docs/fcc.md`](docs/fcc.md).
- **The Turnkey adapter is not live-tested.** Its configuration and
  missing-package failure modes are covered by tests.
- **Only the `0xFF` Smart Account route has run end to end.** `0xFE` needs an
  executor to deliver the operation bytes.
- **No FDC proof generation.** `prepareExecuteMinting` builds the call; you
  obtain the attestation.
- **`node:sqlite` is still marked experimental in Node.** If it cannot load, the
  runtime falls back to the in-memory store with a warning, and cumulative
  limits then last only for the process.
- **No embedded-wallet or social login signer.** The signer interface supports
  one; none is implemented.
- **DeFi support is generic.** ERC-20, ERC-4626 and ABI-configured calls. No
  dApp addresses are hard-coded, because stale addresses are worse than none.

## Compatibility

| | Supported |
|---|---|
| Node | 22.13 or newer, and 24. Below 22.12 `xrpl` fails to load with `ERR_REQUIRE_ESM`; on 22.12 `node:sqlite` is behind a flag and the store falls back to memory |
| Module system | ESM only; `require()` fails by design |
| TypeScript | `moduleResolution` `node16`, `nodenext` or `bundler`. Legacy `node`/`node10` resolves the root entry but not `/mcp` or `/experimental` |
| Operating systems | Linux and Windows in CI. macOS untested |
| Flare networks | Flare 14, Coston2 114, Songbird 19, Coston 16 |
| XRPL networks | mainnet, testnet, devnet |
| Package manager | npm (lockfile v3) |

## Operating it

- [`docs/troubleshooting.md`](docs/troubleshooting.md): every error the runtime
  raises on purpose, and what it means.
- [`docs/runbook.md`](docs/runbook.md): value in flight, key compromise,
  rollback, alerting.
- [`docs/release-checklist.md`](docs/release-checklist.md): release gates and
  their evidence.
- [`CHANGELOG.md`](CHANGELOG.md): every release, with a **Security defaults**
  heading whenever an upgrade changes what an agent may do.

## Verifying what you installed

Releases are published from GitHub Actions with npm provenance, from a tagged
commit.

```bash
npm audit signatures
```

A release without provenance did not come from the release workflow.

## License

MIT. Upstream attribution is in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
and the generated dependency inventory in [`LICENSES.md`](LICENSES.md).
