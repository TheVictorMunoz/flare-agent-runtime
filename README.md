# Flare Agent Runtime

A TypeScript wallet and policy layer for AI agents on Flare, the XRP Ledger and
x402 paid APIs.

The agent proposes actions. The runtime decodes each action, checks it against
an owner-defined policy (spending limits, allowlists, approval thresholds),
simulates it, and signs it only if the policy allows it. Policy evaluation is
deterministic code; the model has no API to change the policy, approve its own
actions or read key material.

The runtime is designed to be used alongside the
[Flare MCP server](https://mcp.flare.network), which reads Flare and builds
unsigned transactions. The agent plans with the Flare MCP server and passes each
unsigned transaction to this runtime for evaluation and signing. See
[Use with the Flare MCP server](#use-with-the-flare-mcp-server).

## Contents

- [Status](#status)
- [Install](#install)
- [Quickstart](#quickstart)
- [How it works](#how-it-works)
- [Configure policy](#configure-policy)
- [Configure a signer](#configure-a-signer)
- [Connect an MCP client](#connect-an-mcp-client)
- [Use with the Flare MCP server](#use-with-the-flare-mcp-server)
- [Execute a Coston2 action](#execute-a-coston2-action)
- [Use x402](#use-x402)
- [Enable ProofRails](#enable-proofrails)
- [XRPL, Smart Accounts and FAssets](#xrpl-smart-accounts-and-fassets)
- [Delegated execution](#delegated-execution)
- [Recovery after a crash](#recovery-after-a-crash)
- [Security model](#security-model)
- [Testing](#testing)
- [Limitations](#limitations)
- [Compatibility](#compatibility)
- [Documentation](#documentation)
- [Contributors](#contributors)

## Status

Version 0.2. Not audited by a third party.

| | |
|---|---|
| Automated tests | **1078** tests, of which **439** are attack tests. Run on Node 22 and 24, on Linux and Windows. `npm run count:tests` reproduces both figures |
| Flare mainnet | Native transfer, `WNat.deposit()` and ERC-20 transfer signed and confirmed. Owner approval used once and refused after a restart. x402 payment in USD₮0 through the ProofRails facilitator, with the receipt anchored and the evidence bundle verified; duplicate request refused |
| XRPL mainnet | Payment signed and confirmed on ledger. Over-limit amount, unlisted destination and reused idempotency key refused; cumulative limit enforced against real spend |
| Coston2 | The same EVM paths as mainnet, plus transactions built by the live Flare MCP server: wrap, unwrap, FDC attestation request, and a Core Vault FXRP mint |
| XRPL testnet | The same payment paths as XRPL mainnet, and an `0xFF` Smart Account instruction executed through FAssets direct minting |

What each live test covers, and what has not been tested, is listed in
[`docs/verification.md`](docs/verification.md).

### Integrations

| Integration | Status | Not supported or not tested |
|---|---|---|
| Flare MCP server | Signs EVM transactions and XRPL payments built by its `*_build_*` and `fassets_prepare_minting_payment` tools | |
| FTSO v2 | Feed reads with a staleness bound | |
| Contract registry | Name resolution; ABIs checked against `@flarenetwork/flare-wagmi-periphery-package` on Flare and Coston2 | Songbird and Coston not tested live |
| EVM signing | Native, ERC-20, ERC-4626 and allowlisted contract calls | |
| XRPL payments | Signed or prepare-only | |
| Delegated execution | A user authorizes a capped ERC-20 budget once through the `LoopDelegation` contract; the agent spends from it with its own key. Run on Flare mainnet and Coston2. See [`docs/delegation.md`](docs/delegation.md) | Contract not audited. No ERC-4337 or ERC-7579 session keys |
| x402 (EIP-3009) | Client compatible with `@x402/fetch` / `@x402/evm` v2 | Induced settlement failures tested against local servers only |
| FAssets | Core Vault minting, legacy collateral reservation, redemption preparation. A Core Vault payment needs exactly one direct-minting or instruction memo, no destination tag, and minting known to be open | Redemption not executed live |
| Smart Accounts | `0xFF` and `0xFE` memo instructions, off by default (`smartAccounts.allowInstructions`). Built from the full user operation; every call checked against policy and approved by the owner | `0xFE` requires an executor; not tested live. Instruction calls do not count against spending limits |
| FDC | Signs attestation requests built by the Flare MCP server | No proof generation of its own |
| ProofRails | Receipt polling and evidence verification for x402 payments | `record-tip` for payments made outside x402 |
| Flare Confidential Compute | Not supported. See [`docs/fcc.md`](docs/fcc.md) | |

## Install

```bash
npm install flare-agent-runtime
```

Requires Node 22.13 or newer, or Node 24. The package is ESM only. See
[Compatibility](#compatibility).

## Quickstart

A read needs no key and no configuration file:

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

The first two lines are written to stderr: the startup log (hidden with
`logLevel: 'warn'`) and, on Node 22, Node's notice that `node:sqlite` is
experimental. No signer is configured, so this code cannot move funds.

The runtime stores its spend ledger in `.flare-agent/runtime.db` in the working
directory. Add `.flare-agent/` to `.gitignore`. To change the location, pass
`store: { kind: 'sqlite', path: 'data/agent.db' }`. With
`store: { kind: 'memory' }` nothing is written to disk, and cumulative limits
reset when the process exits.

Run `npx flare-agent` for a summary of the folder and the first commands to
try, and `npx flare-agent init` to write a starter `agent-policy.yaml`.

Read-only CLI commands (Coston2 by default, no key required):

```bash
npx flare-agent status
npx flare-agent ftso FLR/USD
npx flare-agent resolve AssetManagerFXRP
npx flare-agent fassets status
npx flare-agent smart-account lookup rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh
```

To build and test from source:

```bash
git clone https://github.com/TheVictorMunoz/flare-agent-runtime.git
cd flare-agent-runtime
npm ci --ignore-scripts
npm run verify        # format, lint, typecheck, build, tests with coverage
npm run example:give-agent-10
```

The example gives an agent a $10 budget and shows the refusals: a
per-transaction cap, a disallowed method on an allowed contract, a deposit the
runtime cannot price, and an amount that requires owner approval. It uses a
mocked x402 endpoint and a throwaway key, and needs no network: its one chain
read, the vault's `asset()`, fails closed offline with the same result.

## How it works

Every operation that moves value is converted to a normalized action and passes
through the same pipeline:

```
normalize -> validate -> simulate -> policy -> approval (if required)
          -> reserve -> sign -> broadcast -> reconcile -> audit
```

Signers are held in private class fields of `AgentWallet`. Signing requires an
`AuthorizationGrant` that the wallet issues only after policy evaluation, any
required approval and an atomic spend reservation. Grants are checked by object
identity, so a structurally identical object is rejected, and each grant signs
at most once.

```
   MCP clients (Claude Code, Cursor, ...) or application code
                         |
                Flare Agent Runtime
                         |
        +----------------+----------------+
        |                                 |
   Tool registry                     AgentWallet
                                  policy, approvals,
                                 simulation, signing
        |                                 |
        +----------------+----------------+
                         |
     Flare (FTSO, registry, EVM)   x402 + ProofRails
     FAssets (FXRP)                XRPL + Smart Accounts
```

This package is a runtime and SDK, not an agent framework. Protocol knowledge
for agents is maintained in
[`flare-foundation/flare-ai-skills`](https://github.com/flare-foundation/flare-ai-skills).

Main properties:

- **Limits.** Per-transaction, daily and total caps in USD or token units, per
  asset, recipient, contract and function selector.
- **Atomic accounting.** Reservations are serialized, so five concurrent $30
  requests against a $100 daily cap produce three payments. This holds across
  processes sharing one SQLite file.
- **Approvals bound to actions.** An approval covers one action hash and is
  consumed on use.
- **No duplicate payments.** x402 authorizations are stored before they are
  sent. An unclear outcome requires reconciliation and is never retried as a new
  payment.
- **Scoped evidence.** ProofRails verification reports each check separately
  and states what a pass does not prove.

[`docs/architecture.md`](docs/architecture.md) describes the modules and the
pipeline in detail.

## Configure policy

`agent-policy.yaml` is the owner's policy. It is loaded once at startup. The CLI,
including `flare-agent mcp`, reads it from the working directory unless
`--policy <path>` is given. The `flare-agent-mcp` entry point reads
`FLARE_AGENT_POLICY`.

```yaml
agent:
  name: demo-agent
  expiresAt: "2027-12-31T23:59:59Z"   # every write is denied after this time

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

USD limits are evaluated with a `PriceResolver`: FTSO for volatile assets and an
owner-configured map for stablecoins. If a price cannot be resolved, or the FTSO
feed is older than its staleness bound, an action subject to a USD limit is
denied.

Stablecoins are identified by contract address, not by token name. The token
name in an x402 challenge is supplied by the server and is not used for
pricing.

To avoid price oracles entirely, set only `perAsset` unit limits and leave the
USD fields unset.

A `registry` rule names a Flare protocol contract as the on-chain registry does
(`WNat`, `RewardManager`, `FdcHub`, `AssetManagerFXRP`, ...), so the same policy
works on Coston2 and mainnet. A list of names resolves to the first one present.
`MintingTagManager` resolves through the FXRP AssetManager. A name that does not
resolve stops the runtime at startup. Contracts outside the registry are listed
with `address:`.

### Preconditions

A precondition makes the whole grant depend on contract state. The owner names a
view function that returns a `bool`. While it returns anything but `true`, or
cannot be read, policy denies every action that moves value: transfers,
approvals, contract calls, vault and FAssets operations, Smart Account calls,
XRPL payments, x402 payments and paid FCC calls. Free reads, unpaid FCC calls
and tools registered without a value-moving risk class are not gated.

```yaml
preconditions:
  - description: unit KP-0001 verified
    network: coston2              # must be the runtime's network
    contract: "0x…"
    method: isVerified(string)    # canonical signature, returns bool
    args: ["KP-0001"]
```

The engine reads every precondition itself, with a plain `eth_call` at the
latest block of the configured RPC endpoint, on every evaluation. Nothing is
cached, so an approval granted while a condition held is refused once it has
lapsed. The arguments are fixed in the policy; the agent supplies none. A
precondition for a network other than the runtime's stops the runtime at
startup. The reading is only as reliable as the endpoint, like every other read.

Preconditions are not scoped to a recipient or an asset, because a scope that
missed a transfer nested in calldata or in a Smart Account instruction would be
a way around it. An agent that has to pay before the condition can hold, for
example for the check itself, needs its own policy. The agent must not be able
to change the state a precondition reads, so keep that contract off
`contracts.allow`.

To print the policy in force:

```bash
npx flare-agent policy show
```

In a clone of this repository, use `npm run cli -- <command>` in place of
`npx flare-agent <command>`.

## Configure a signer

Reads, simulation, policy evaluation and the prepare-only XRPL path need no
signer.

For development on a testnet:

```bash
export FLARE_AGENT_EVM_PRIVATE_KEY=0x…    # use a throwaway key
export FLARE_AGENT_XRPL_SEED=s…           # optional
```

In PowerShell: `$env:FLARE_AGENT_EVM_PRIVATE_KEY = '0x…'`.

The development signers refuse Flare, Songbird and XRPL mainnet unless
`FLARE_AGENT_ALLOW_MAINNET=true` is also set. The XRPL development signer treats
a request with no stated network as mainnet.

For production, implement `EvmSigner` or `XrplSigner`. Neither interface has a
method that returns key material. A Turnkey adapter is included and requires two
optional dependencies:

```bash
npm install @turnkey/sdk-server @turnkey/viem
```

A key held in an environment variable is readable by anything that runs in the
same process or user account. If the agent can run shell commands on the same
machine, use a remote signer such as Turnkey. See
[`docs/security.md`](docs/security.md).

## Connect an MCP client

The MCP server exits at startup if no policy file is found, so create
`agent-policy.yaml` first.

Add the server to `.mcp.json` in the project where the package is installed
(Claude Code; Cursor uses the same format in `.cursor/mcp.json`):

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

In a clone, run `npm run build` and use `./bin/flare-agent-mcp.mjs`. The config
uses `node` rather than `npx` because `npx` in an MCP config requires a
`cmd /c` wrapper on Windows.

### Keep authority files outside the agent's workspace

The policy file sets the agent's limits, and the store holds approvals and the
spend ledger. An agent that can write files in its project can edit either and
widen its own grant. Put both in a directory the agent cannot write, and point
the server at them: `flare-agent mcp --policy <path> --store <path>`, or
`FLARE_AGENT_POLICY` and `FLARE_AGENT_STORE` for `flare-agent-mcp.mjs`.
`flare-agent mcp` prints a warning on stderr when either file is inside its
working directory. The relative paths in the examples above are for local
testing.

The server exposes 31 tools: wallet status and balances, prepare, simulate,
evaluate and execute, signing of transactions built by the Flare MCP server,
x402, ProofRails, Smart Accounts, delegated execution, tools and workflows. It
does not expose policy
changes, approval or rejection of approval requests, key or signer access, or
signing of arbitrary bytes. Approvals are granted through the CLI.

The package includes an agent skill in `skills/flare-agent-runtime/`. Copy it
into the client's skills directory (for Claude Code, `.claude/skills/`). It
documents the error codes, reconciliation rules and what the agent cannot do.

## Use with the Flare MCP server

The [Flare MCP server](https://mcp.flare.network) provides documentation search,
chain and contract reads, and transaction builders for FTSO, FDC, FAssets,
Smart Accounts, delegation, rewards and governance. Its `*_build_*` tools return
an unsigned `transaction` and a simulation; they do not sign. This runtime signs
those transactions on behalf of an agent, subject to policy.

Run both servers:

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

The agent builds with `flare` and signs with `flare-agent-runtime`:

```
flare.wnat_build_wrap { amount: "1", from: <wallet>, network: "coston2" }
  -> { transaction: { chainId, to, data, value }, simulation, ... }
flare-agent-runtime.flare_evaluate_transaction { transaction }
  -> target WNat, deposit(), ALLOW
flare-agent-runtime.flare_execute_transaction { transaction }
  -> signed, sent, confirmed
```

Minting FXRP through the Core Vault is a single XRP payment:

```
flare.fassets_prepare_minting_payment { recipient: <wallet>, netAmount: "10" }
  -> { payment: { destination, amountDrops, memoData }, ... }
flare-agent-runtime.xrpl_execute_payment { payment }
```

The runtime does not rely on the builder's description of a transaction. It:

- refuses a transaction built for a different chain;
- decodes the calldata: ERC-20 calls become token transfers or approvals, an
  AssetManager redemption becomes an FAssets action with its XRPL payout
  address checked, and any other call is decoded against Flare's protocol ABIs
  and must be listed in `contracts.allow`;
- requires any recipient encoded in calldata or a minting memo (a reward
  claim's `_recipient`, `depositTo`, the FXRP recipient of a mint, an ERC-4626
  receiver) to be this wallet or an address in `recipients.allow`, and requires
  a minting payment to go to the Core Vault address read from the chain;
- refuses a payment to the Core Vault that carries a destination tag, that does
  not carry exactly one direct-minting or instruction memo, or that is made
  while minting is paused or its state cannot be read;
- simulates as this wallet, reserves limits, and signs only if the decision is
  ALLOW.

A policy for this setup can name protocol contracts by registry name, so it
works unchanged on Coston2 and mainnet:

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
  amount: '1000000', // base units, as an integer string
});
```

`execute` runs prepare, simulate, policy, reserve, sign, broadcast, wait,
settle and audit. Each step is also available separately:

```ts
const action = runtime.prepare({ … });
const simulation = await runtime.simulate(action);
const evaluation = await runtime.evaluate(action, { simulation });
```

From the CLI, an action is passed as a JSON file. `from` is required only when
no signer is configured:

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

When the policy requires approval, the owner reviews and decides from the CLI:

```bash
npx flare-agent approvals list
npx flare-agent approvals show <id>
npx flare-agent approvals approve <id>
npx flare-agent approvals reject <id>
```

`approvals list` shows the action type, amount, asset, destination, contract and
function, network, x402 service, the reason approval is required, the action
hash and the expiry.

## Use x402

Inspect a payment requirement without paying, then pay:

```ts
const inspection = await runtime.x402.inspect(url, { method: 'POST', body });
// the payment the server requests and the policy decision; nothing is signed

const result = await runtime.x402.fetch(url, {
  method: 'POST',
  body,
  idempotencyKey: 'order-1842',
});
console.log(result.data, result.payment, result.evidence);
```

Before signing, `fetch` checks the network, chain ID, token address, amount,
recipient, facilitator, validity window, endpoint host and the configured
maximum. The endpoint is the URL that returned the 402, after any redirects. The
paid request goes to that URL and does not follow redirects. Response bodies are
capped by `http.maxResponseBytes` (default 4 MiB).

The x402 client is implemented in this package and produces the same wire format
as `@x402/fetch` / `@x402/evm` v2 (checked against 2.19.0 and 2.21.0). It does
not pass a signer to a third-party fetch wrapper, so every payment is evaluated
by policy first.

If the outcome of a payment is unclear (any non-2xx answer after signing,
including a 409 `nonce_already_used` and a 3xx, a lost response, an unreadable
`PAYMENT-RESPONSE` header, or a paid response over `http.maxResponseBytes`),
`fetch` marks the payment `unknown` and raises `X402ReconciliationRequiredError`
with `recommendedNextAction: 'reconcile'`. The authorization and its nonce are
already stored:

```bash
npx flare-agent x402 payments
```

Do not retry the request as a new payment. A second `fetch` with the same
idempotency key is refused.

## Enable ProofRails

ProofRails integration is optional.

```ts
const runtime = await createFlareAgentRuntime({
  network: 'coston2',
  policy: './agent-policy.yaml',
  proofrails: { enabled: true, apiKey: process.env.PROOFRAILS_API_KEY },
});
```

When an x402 settlement response includes ProofRails receipt metadata, the
runtime records the transaction hash, authorization nonce, receipt ID and URLs,
business reference and processing state.

Receipt states:

```
pending          keep polling
awaiting_anchor  keep polling
anchored         complete
failed           stop and escalate
```

```ts
const receipt = await runtime.proofrails.waitForReceipt(receiptId);
const verification = await runtime.verifyEvidence(receiptId, {
  expectedTransactionHash: '0x…', // optional: the settlement transaction this receipt must record
});
```

`waitForReceipt` polls with bounded exponential backoff. A timeout returns
`recommendedNextAction: 'wait'`; it does not mean the receipt failed.

`verifyEvidence` returns each check as `pass`, `fail` or `skipped`, and a
`scope` statement:

> A passing result establishes that the served evidence.zip hashes to the value
> the receipt reports, that every archive file is listed in the manifest with a
> matching SHA-256 and size, that the bundled key signed the manifest, and that
> the same hash was committed by an EvidenceAnchored event from the pinned
> EvidenceAnchor contract 0x235f83a74fc9D759D648eC533d2c06712F3Ca5EA on Flare
> mainnet. It does not establish that any statement inside the bundle is true,
> who controls the signing key, that the payer was authorised, which payment the
> receipt records, or that the record satisfies any accounting, tax or
> regulatory requirement.

With `expectedTransactionHash`, the statement also covers the payment and drops
"which payment the receipt records". An unsigned bundle is not `verified`.

See [`docs/proofrails.md`](docs/proofrails.md).

## XRPL, Smart Accounts and FAssets

Without an XRPL signer, the runtime prepares and evaluates XRPL payments for
signing elsewhere:

```ts
const instruction = await runtime.smartAccounts.prepareInstruction({
  xrplAccount: 'r…',
  xrplNetwork: 'testnet',
  amountDrops: '10000000',
  opcode: '0xFE',           // hash-committed; 0xFF carries the operation inline
  walletId: 0,              // originating smart-account wallet, 0 to 255
  executorFeeUBA: 0n,       // executor fee, in drops for FXRP
  userOperation,            // the full PackedUserOperation; a bare hash is refused
});

const prepared = await runtime.prepareXrplPayment(instruction);
// prepared.evaluation:  ALLOW, DENY or REQUIRE_APPROVAL
// prepared.transaction: the unsigned XRPL transaction
```

With an XRPL signer configured, the same call path signs and submits.

Smart Account instructions are denied unless the policy sets
`smartAccounts.allowInstructions: true`. The operation's `callData` must be an
`executeUserOp(Call[])` batch. Each call is checked against `contracts` and
`recipients`, and every instruction needs the owner's approval, with the decoded
calls listed in the approval request.

FAssets minting through the Core Vault is one XRP payment whose memo names the
Flare recipient:

```ts
const mint = await runtime.fassets.prepareDirectMintingPayment({
  account: 'r…',              // pays the XRP
  amountDrops: '10200000',    // gross; minting and executor fees are deducted
  recipient: '0x…',           // receives the FXRP; must be this wallet or in recipients.allow
});
await runtime.execute(mint);

const redeem = await runtime.fassets.prepareRedeem({ lots: 1n, redeemerUnderlyingAddress: 'r…' });
// Legacy collateral reservation:
const reserve = await runtime.fassets.prepareReserveCollateral({ lots: 1n });
```

To mint a net FXRP amount, take the `payment` returned by the Flare MCP server's
`fassets_prepare_minting_payment`, which includes current fees, and pass it to
`runtime.actionFromXrplPayment()`.

The runtime prepares and evaluates FAssets and Smart Account operations. It does
not act as an FAssets agent or executor. See
[`docs/xrp-smart-accounts.md`](docs/xrp-smart-accounts.md).

## Delegated execution

For an app whose users should sign once and then let an agent act for them. The
user authorizes a capped budget in the `LoopDelegation` contract. The agent runs
the listed operations with its own executor key and never has the user's.

```ts
// The user's wallet signs these two transactions, once.
const { grantId, transactions } = await runtime.delegations.prepareAuthorization({
  contract, user, executor, token,
  budget: '50000000', maxPerExecution: '10000000',
  expiresAt, minIntervalSeconds: 86_400,
  operations: [{ kind: 'vault_deposit', vault }],
});

// The agent, each time. Same policy, limits, approvals and audit as any action.
await runtime.execute(
  await runtime.delegations.prepareExecution({
    contract, grantId, operationIndex: 0, amount: '10000000',
  }),
);
```

The contract enforces the budget, per-execution cap, interval, expiry,
recipients and revocation itself, so they hold even if this runtime is bypassed
or its key is stolen. It is a reference implementation, reviewed by the project
but not audited by an independent firm.
[`docs/delegation.md`](docs/delegation.md) explains what each layer protects and
what still has to be trusted.

## Recovery after a crash

A write that was signed, or reserved and possibly signed, is not assumed to have
failed. After a crash or a lost response:

- the record stays open, and `flare_status` lists it under `openActions`;
- the same action is refused under any idempotency key until the open record is
  settled;
- `npx flare-agent reconcile` settles open EVM, XRPL and x402 records from the
  chain. An XRPL payment is released only when the ledger shows it absent up to
  its `LastLedgerSequence`. A reservation that never reached the signer is kept
  as `in_progress` for 10 minutes (`inFlightLeaseMs`), because another process
  may still be signing it.

A failure before signing releases the reservation immediately.

Cross-chain operations run as persisted workflows. A value-moving step that is
interrupted moves the workflow to `needs_reconciliation`, and re-running it
raises `ReconciliationRequiredError` until a `reconcile` hook or the owner
resolves the step.

[`docs/runbook.md`](docs/runbook.md) describes the procedures.

## Security model

| Control | Implementation |
|---|---|
| No direct route from the model to a signer | Signers are private fields; signing requires a grant issued by the wallet |
| Policy outside the model | Deterministic rules over the action, prices and preconditions; no model in the decision path |
| Approvals bound to actions | The action hash covers amount, recipient, calldata, token, network, facilitator and endpoint |
| Approval is owner-only | Not exposed over MCP; CLI only |
| Limits persist across restarts | SQLite store, reservations under `BEGIN IMMEDIATE` |
| Unknown calldata is denied | Undecodable calldata is denied unless explicitly allowed |
| Unpriced actions are denied | A USD limit with no resolvable price denies |
| No duplicate payments | Authorizations stored before sending; unclear outcomes require reconciliation |
| Secrets are not exposed | No API returns key material; logs and audit records are redacted; RPC URLs are reported as their origin |
| Owner output is escaped | The CLI escapes control and bidi characters; MCP text inputs refuse them |
| External content is data | Tool and API responses cannot change policy |

The policy is enforced in the same process as the agent's tools. It does not
protect against an attacker who can run code in that process or read the key
from its environment. [`docs/security.md`](docs/security.md) and
[`docs/threat-model.md`](docs/threat-model.md) describe the model and its
limits.

Report vulnerabilities as described in [`SECURITY.md`](SECURITY.md).

### Mainnet

- The default network is Coston2.
- Development signers refuse Flare, Songbird and XRPL mainnet unless
  `FLARE_AGENT_ALLOW_MAINNET=true`.
- The hosted ProofRails x402 endpoints are on Flare mainnet (chain 14) and
  settle in USD₮0. A successful paid request cannot be reversed.
- The runtime never funds a wallet.

## Testing

```bash
npm test              # unit, integration and attack tests; offline
npm run typecheck
npm run lint
npm run build
npm run verify        # all of the above, plus format check and coverage
```

Live tests are opt-in. Read-only suites:

```bash
LIVE_COSTON2_TESTS=true    npm run test:live
LIVE_XRPL_TESTS=true       npm run test:live
LIVE_PROOFRAILS_TESTS=true npm run test:live
```

Suites that sign and submit transactions. The first two use testnet funds (the
XRPL suite funds accounts from the faucet; the Coston2 suite needs a funded
`FLARE_AGENT_EVM_PRIVATE_KEY`). The third pays 0.001 USD₮0 on Flare mainnet per
run and requires two variables:

```bash
LIVE_XRPL_EXECUTE_TESTS=true    npm run test:live
LIVE_COSTON2_EXECUTE_TESTS=true npm run test:live
LIVE_COSTON2_DELEGATION_TESTS=true npm run test:live   # Coston2, same funded key
LIVE_X402_MAINNET_TESTS=true FLARE_AGENT_ALLOW_MAINNET=true npm run test:live
```

Examples, from a clone:

```bash
npm run example:basic           # Coston2 reads, dry run
npm run example:give-agent-10   # policy example, offline
npm run example:x402            # x402 and ProofRails against fakes; LIVE=1 for mainnet
npm run example:xrp             # Coston2 and XRPL testnet, prepare-only
npm run example:delegated-loop  # Coston2, signs; needs USER_PRIVATE_KEY
```

## Limitations

- **Flare Confidential Compute is not supported.** An experimental adapter is
  available at `flare-agent-runtime/experimental` with no compatibility
  guarantee. See [`docs/fcc.md`](docs/fcc.md).
- **The `LoopDelegation` contract has not been audited.** A stolen executor key
  can spend what remains of each grant on the operations the user listed. See
  [`docs/delegation.md`](docs/delegation.md#what-still-has-to-be-trusted).
- **The Turnkey adapter has not been tested against a live Turnkey account.**
  Its configuration and error handling are covered by unit tests.
- **`0xFE` Smart Account instructions** require an executor to deliver the
  operation bytes and have not been tested live.
- **Calls inside a Smart Account instruction are not counted against spending
  limits.** Only the XRP amount of the payment is. Each instruction needs the
  owner's approval instead.
- **ERC-4626 share amounts are unpriced.** `mint` and `redeem` are denied under a
  USD limit; use `perAsset` unit limits or approval.
- **ProofRails payment binding is opt-in.** A receipt is checked against a
  payment only when `expectedTransactionHash` is passed (library option, or the
  same argument on the MCP `proofrails_verify` tool). The key that signs an
  evidence bundle is not pinned.
- **MCP text inputs refuse control and invisible formatting characters**,
  including emoji variation selectors (U+FE00 to U+FE0F), because they can hide
  text from the owner's terminal. Use plain text in references and task ids.
- **A precondition is read when an action is evaluated, not when it settles.**
  A condition that lapses after the read is not caught for an action already
  authorized: an EVM transaction waiting for inclusion, a signed x402
  authorization the facilitator can settle until `validBefore`, or a signed
  transaction that `reconcile` broadcasts again.
- **No FDC proof generation.** Attestation requests and proofs come from the
  Flare MCP server or the caller.
- **`node:sqlite` is marked experimental in Node.** If it cannot be loaded, the
  runtime logs a warning and uses the in-memory store, and cumulative limits
  last only for the life of the process.
- **No embedded-wallet or social-login signer.** The signer interface supports
  one; none is included.
- **DeFi support is generic**: ERC-20, ERC-4626 and ABI-configured calls. No
  protocol addresses are built in.
- **macOS is not tested in CI.** An outside tester ran the full suite on macOS
  15 (Apple M3, Node 24) for 0.1.1 and 0.1.2, and it passed (#7).

## Compatibility

| | Supported |
|---|---|
| Node | 22.13 or newer, and 24. Below 22.12, `xrpl` fails to load with `ERR_REQUIRE_ESM`. On 22.12, `node:sqlite` requires a flag and the store falls back to memory |
| Module system | ESM only |
| TypeScript | `moduleResolution` `node16`, `nodenext` or `bundler`. `node`/`node10` resolves the root entry point only |
| Operating systems | Linux and Windows (tested in CI). macOS: not in CI; the full suite passed in an outside test report (#7) |
| Flare networks | Flare (14), Coston2 (114), Songbird (19), Coston (16) |
| XRPL networks | mainnet, testnet, devnet |
| Package manager | npm (lockfile v3) |

## Documentation

| Document | Contents |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | Modules, pipeline, action hashing, accounting |
| [`docs/security.md`](docs/security.md) | Security model and its limits |
| [`docs/threat-model.md`](docs/threat-model.md) | Threats, mitigations and supporting evidence |
| [`docs/verification.md`](docs/verification.md) | What has been tested live, and what has not |
| [`docs/runbook.md`](docs/runbook.md) | Procedures for unclear payments, key compromise and rollback |
| [`docs/troubleshooting.md`](docs/troubleshooting.md) | Errors and their causes |
| [`docs/xrp-smart-accounts.md`](docs/xrp-smart-accounts.md) | XRPL, Smart Accounts and FAssets |
| [`docs/delegation.md`](docs/delegation.md) | Delegated execution: setup, what the contract enforces, trust assumptions |
| [`docs/proofrails.md`](docs/proofrails.md) | ProofRails receipts and evidence verification |
| [`docs/fcc.md`](docs/fcc.md) | Status of Flare Confidential Compute support |
| [`docs/release-checklist.md`](docs/release-checklist.md) | Release process |
| [`docs/reviews/`](docs/reviews) | Records of the internal reviews |
| [`CHANGELOG.md`](CHANGELOG.md) | Release history. Changes to security defaults are listed under **Security defaults** |

## Contributors

Thank you to everyone outside the core team who has improved this project:

- [@TonyMaccaroni79](https://github.com/TonyMaccaroni79): on-chain policy
  preconditions, the project's first outside pull request (#6, shipped in
  0.1.2).
- [@AnubisCrypto666](https://github.com/AnubisCrypto666): the first macOS test
  reports for 0.1.1 and 0.1.2, which found a unit test that needed the network
  and an example that contradicted its own heading (#7).

Bug reports, test reports and pull requests are all welcome; see
[`CONTRIBUTING.md`](CONTRIBUTING.md).

## Verifying a release

Releases are published from GitHub Actions with npm provenance, from a tagged
commit:

```bash
npm audit signatures
```

## License

MIT. Upstream attribution is in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
and the dependency license inventory in [`LICENSES.md`](LICENSES.md).
