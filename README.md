# Flare Agent Runtime

Give an AI agent a wallet, give it a policy, register its tools, and let it
operate across Flare, XRP and paid internet services.

The policy is enforced by deterministic code outside the model. **The LLM is not
the security boundary**: signers live behind a wallet gate that requires an
authorization grant the wallet minted itself, after policy evaluation, approval
and an atomic spend reservation. There is no supported route to a signer that
skips it.

## Install

```bash
npm install flare-agent-runtime
```

Node 22.13 or newer, or 24. ESM only, so use `import`. See [Compatibility](#compatibility).

Your first call needs no key, no config file and spends nothing:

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

The first two lines go to stderr: the runtime's startup log (pass
`logLevel: 'warn'` to drop it) and, on Node 22 only, Node's own notice that
`node:sqlite` is experimental. Only the price goes to stdout.

That is a live FTSO v2 read from Coston2. No signer is configured, so nothing in
this snippet can move value even if you asked it to.

On first use the runtime creates `.flare-agent/runtime.db` in the working
directory for the spend ledger. Add `.flare-agent/` to your `.gitignore`. Point
it elsewhere with `store: { kind: 'sqlite', path: 'data/agent.db' }`, or use
`store: { kind: 'memory' }` if you do not want it on disk, accepting that
cumulative spending limits then last only for the process.

Next: [give it a policy](#configure-policy), then [a signer](#configure-a-signer).

---

## Status

**v0.1 — verified on both testnets and on Flare mainnet. Not third-party audited.**

| | |
|---|---|
| Automated tests | **637** unit and integration, plus **197** dedicated attack tests, green on Node 22/24 × Linux/Windows in CI. `npm run count:tests` reproduces both figures and `npm run verify` fails if this row drifts from the suite |
| Coston2 | Signed native transfer, `WNat.deposit()` and ERC-20 transfer, each confirmed by reading the chain. Policy denials, selector allowlisting, simulation gating and a full approval round trip. |
| XRPL testnet | Signed payment confirmed on ledger, Smart Account memo intact byte-for-byte, cumulative limit enforced against real spend |
| Flare mainnet | 2026-11-03: a USD₮0 x402 payment settled through the ProofRails facilitator, its receipt anchored and the evidence bundle verified on all seven checks; a duplicate request refused with the payer balance unchanged. Signed native, `WNat.deposit()` and ERC-20 transfers confirmed on chain, and an owner approval used once, then refused twice after a restart over the same SQLite file |
| Adversarial review | **Two adversarial rounds plus an independent production-readiness audit**, seventeen defects found and fixed, each with a regression test. The audit found five the earlier rounds missed, including one *introduced* by an earlier fix, and an adversarial pass over those remediations found three more; see [`docs/b3-findings.md`](docs/b3-findings.md) |

**What "not audited" means here, precisely.** No third-party security firm has
reviewed this. Two rounds of independent adversarial review and one
production-readiness audit were commissioned and every finding was fixed, but
that is not the same thing as an audit by a firm carrying professional
responsibility for the result, and for a component that stands between an agent
and a signer the distinction matters.
[`docs/pre-trust-review.md`](docs/pre-trust-review.md) lists exactly what has and
has not been verified, so you can make your own call rather than take mine.

## Integration status

How far each integration actually goes. "Prepare-only" means the runtime builds
and policy-checks the exact call and does not complete the protocol round trip:
useful, and not the same as the feature working end to end.

| Integration | Status | Live-verified | What it does not do |
|---|---|---|---|
| **FTSO v2** | Complete | Flare mainnet and Coston2 reads, feeds age-bounded | — |
| **Contract registry** | Complete | Mainnet and Coston2 resolution plus deployed bytecode | — |
| **EVM signing** | Complete | Signed native, `WNat.deposit()` and ERC-20 transfers on Coston2 and on Flare mainnet (2026-11-03, `tests/live/flare-mainnet-execute.test.ts`), confirmed on chain | — |
| **XRPL payments** | Complete | Signed testnet payments submitted and confirmed on ledger | Mainnet execution is untested; `tests/live/xrpl-mainnet-execute.test.ts` is written and waits on a funded mainnet account |
| **x402 / EIP-3009** | Complete | One real USD₮0 payment on Flare mainnet through the ProofRails facilitator. Settlement faults injected over a real socket (battle test T4) | Fault injection with real value on mainnet has not been run |
| **Smart Accounts** | Complete for `0xFF` | An `0xFF` user operation built by this runtime executed on Coston2 through FAssets direct minting, 2026-10-05 (`tests/live/smart-account-memo.test.ts`). Memo bytes match `@flarenetwork/smart-accounts-encoder` | The `0xFE` variant needs an executor to deliver the operation bytes, and none has been run against this runtime |
| **FAssets** | Mint complete | One lot of FXRP minted end to end on Coston2 and the XRPL testnet through the runtime, 2026-10-04 (`tests/live/fassets-mint.test.ts`): reservation, XRPL payment, FXRP received | Redemption has not been executed. Payment-window expiry has not been observed. The agent took 30 minutes to execute the mint |
| **FDC** | Registry-aware only | `FdcHub`, `FdcVerification`, `FdcRequestFeeConfigurations`, `Relay` and the four Fdc2 contracts all resolve on Coston2, 2026-09-29 | No attestation request, proof generation or verification. Note the ordinary FAssets mint does **not** need this: the agent's executor submits the proof. FDC is only needed to self-execute a mint via `prepareExecuteMinting` |
| **FCC / TEE** | **Paused 2026-09-29** | `GET /info` confirmed against two live Coston2 proxies; `POST /invoke` confirmed absent | Moved out of the supported surface to `flare-agent-runtime/experimental`, and its three MCP tools were removed. Not a supported integration |
| **Protocol Managed Wallets** | **Paused 2026-09-29** | Nothing | Rides on FCC. `ExternalChainSigner` remains as an extension point, narrowed to `'xrpl'`. No adapter ships and none is faked |
| **ProofRails** | Complete for hosted x402 | Flare mainnet 2026-11-03: receipt from a real x402 payment polled to `anchored`, bundle hash, manifest inventory, Ed25519 manifest signature and the `EvidenceAnchored` event all verified (`tests/live/x402-mainnet.test.ts`) | `record-tip` for payments made outside x402 has not been exercised live |

## Compatibility

| | Supported |
|---|---|
| Node | 22.13 or newer, and 24. Below 22.12 a dependency (`xrpl`) fails to load with `ERR_REQUIRE_ESM`; on 22.12 `node:sqlite` is still behind a flag, so the store falls back to memory with a one-line warning |
| Module system | ESM only. `require()` fails by design |
| TypeScript | `moduleResolution` `node16`, `nodenext` or `bundler`. The legacy `node`/`node10` mode resolves the root entry but not `/mcp` or `/experimental` |
| Operating systems | Linux and Windows, both in CI. macOS untested in CI |
| Flare networks | Flare 14, Coston2 114, Songbird 19, Coston 16. Flare mainnet reads and EVM writes verified; XRPL mainnet writes untested |
| XRPL networks | mainnet, testnet, devnet. Testnet verified end to end |
| Package manager | npm. The lockfile is npm v3 format |

Testnet use is well covered. Before putting material value behind it on mainnet,
read that document.

```
Claude / Codex / Cursor / other agents
                    |
             Flare AI Skills            (knowledge: what to do)
                    |
          FLARE AGENT RUNTIME           (action: how to do it safely)
                    |
   +----------------+----------------+
   |                                 |
Tool Registry                   Agent Wallet
   |                                 |
   |                      Policy + Permissions
   |                      Simulation
   |                      Approvals
   |                      Secure signing
   |                                 |
   +----------------+----------------+
                    |
             Execution Layer
                    |
  +---------+-------+-----------+
  |         |       |           |
Flare     x402   FAssets   Smart Accounts
  |         |       |           |
FTSO/FDC ProofRails FXRP       XRPL
  |
 DeFi

Solid legs are FTSO, x402, EVM and XRPL signing, FXRP minting and `0xFF`
Smart Account instructions. FDC is registry-aware only. FCC and PMW were
paused on 2026-09-29 and are no longer part of this picture.
See "Integration status".
```

This is a runtime and SDK, not an example agent, and not another LLM framework.
Domain knowledge about Flare protocols lives in
[`flare-foundation/flare-ai-skills`](https://github.com/flare-foundation/flare-ai-skills);
this project provides the missing **action layer**.

---

## Contents

1. [Install](#install)
2. [What it is](#what-it-is)
3. [Five-minute quickstart](#five-minute-quickstart)
4. [Configure policy](#configure-policy)
5. [Configure a signer](#configure-a-signer)
6. [Connect Claude Code or Cursor over MCP](#connect-claude-code-or-cursor-over-mcp)
7. [Execute a Coston2 action](#execute-a-coston2-action)
8. [Use x402](#use-x402)
9. [Enable ProofRails](#enable-proofrails)
10. [Prepare an XRP / Smart Account action](#prepare-an-xrp--smart-account-action)
11. [Use an FCC capability (paused)](#use-an-fcc-capability-paused)
12. [Security model](#security-model)
13. [Live and mainnet warnings](#live-and-mainnet-warnings)
14. [Testing](#testing)
15. [Current limitations](#current-limitations)

---

## What it is

An agent can already read a chain. What it cannot safely do is *act*. The moment
a model can reach a signer, every prompt, every tool response and every retrieved
document becomes part of your security perimeter.

This runtime removes the model from that perimeter. Every economically meaningful
operation becomes a **normalized action**, and every normalized action goes
through a fixed path:

```
normalize -> validate -> policy -> approval (if required)
          -> simulate -> signer -> broadcast -> reconcile -> audit
```

The design intent is that there is no route around it. Signers live in private
fields with no accessor, and the only way to reach one is an `AuthorizationGrant`
that the wallet minted itself after the policy engine said yes; a structurally
identical object literal is rejected.

Whether that holds against a determined attempt is exactly what has *not* been
independently checked. One bypass of this kind — a grant being usable to sign a
*different* transaction than it authorised — was found and fixed on 2026-08-10,
which is reason to assume there are others. It is the first item in
[`docs/pre-trust-review.md`](docs/pre-trust-review.md), and the most useful thing
a reviewer could try to break.

What it is designed to give you, with the evidence behind each claim stated
plainly:

| Intended property | How far it has been verified |
|---|---|
| **Hard limits** — per-transaction, daily and total caps in USD or deterministic token units; per-asset, per-recipient, per-contract, per-*selector* | **Live** on both chains: over-limit and off-allowlist actions denied before the signer, a non-allowlisted selector denied on an allowlisted contract, cumulative limits bound against real spend. |
| **Real accounting** — atomic, durable reservations, so five concurrent $30 requests against a $100 daily cap yield three payments | **Tested** in-process against both store adapters, and across 8 OS processes on one SQLite file (battle test T1). |
| **Approvals that bind** — `REQUIRE_APPROVAL` stops the run; the approval is bound to an action hash | **Live** on Coston2 and through the CLI: propose, approve, tampered action rejected, exact action confirmed on chain, replay rejected. |
| **No double payments** — the x402 authorization is persisted before it leaves the process; ambiguity yields reconciliation, never a repeat | **Live on Flare mainnet.** A real USD₮0 payment settled; a duplicate request was refused with the payer's on-chain balance unchanged. Induced failures (dropped connection, server 409, 5xx) are still mocks only. |
| **Honest evidence** — ProofRails verification reports each check and its scope | **Live on Flare mainnet.** A real receipt verified on all seven checks, 2026-11-03. See [`docs/proofrails.md`](docs/proofrails.md). |

The gap between column one and column two is the point of
[`docs/pre-trust-review.md`](docs/pre-trust-review.md).

---

## Five-minute quickstart

You have already done the consumer half in [Install](#install). This is the rest
of it, still local and still spending nothing.

Read live Coston2 state from the CLI, which ships with the package:

```bash
npx flare-agent status
npx flare-agent ftso FLR/USD
npx flare-agent resolve AssetManagerFXRP
npx flare-agent fassets status
npx flare-agent smart-account lookup rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh
```

All read-only. None of them can spend, and none needs a key.

### Working on the runtime itself

Only needed if you intend to change it:

```bash
git clone https://github.com/TheVictorMunoz/flare-agent-runtime.git
cd flare-agent-runtime
npm ci --ignore-scripts
npm run verify        # format, lint, typecheck, tests with coverage, build
```

Then run the canonical demo:

```bash
npm run example:give-claude-10
```

It shows an owner grant, an agent working inside it, and the agent being refused
three different ways: a per-transaction cap, a disallowed method on an allowed
contract, and an amount that needs a human. It uses an in-process fake server and
a throwaway key, so it cannot spend anything.

---

## Configure policy

`agent-policy.yaml` is the owner's authority document. It is loaded once, and
nothing on the agent-facing surface can modify it. The CLI and the MCP server
look for it in the directory you run them from; `--policy <path>` or
`FLARE_AGENT_POLICY` points elsewhere. This one loads as written:

```yaml
agent:
  name: claude
  expiresAt: "2026-12-31T23:59:59Z"

networks: [coston2]

spending:
  perTransactionUsd: "1"
  dailyUsd: "10"
  # Deterministic limits that need no oracle at all:
  perAsset:
    coston2:native:
      perTransactionUnits: "200000000000000000000"   # 200 C2FLR

contracts:
  default: deny
  allow:
    - address: "0xC67DCE33D7A8efA5FfEB961899C73fe01bCe9273"  # WNat on Coston2
      methods:
        - deposit()                         # wrapping C2FLR is allowed…
        # …withdraw(uint256) is not, because it is not listed.

x402:
  maxPaymentUsd: "0.25"
  allowedDomains: [app.proofrails.com]
  requireFacilitator: true

approval:
  requiredAboveUsd: "0.50"
```

Two things worth understanding:

**USD limits are not fake.** They resolve through a `PriceResolver` — FTSO for
volatile assets, an owner-pinned map for stablecoins. If a price cannot be
resolved confidently, the limit **fails closed** rather than guessing. A stale
FTSO feed tightens policy; it does not loosen it.

**Stablecoins are pinned by contract address, never by name.** A 402 challenge
carries a token name chosen by the counterparty. Trusting it would let a server
pass off a worthless token as a dollar.

If you would rather not have an oracle in the path at all, use `perAsset` unit
limits exclusively and leave the USD fields unset.

`expiresAt` is a hard stop: after it every write is denied, so move it forward
when you reuse this file.

Inspect what is actually in force:

```bash
npx flare-agent policy show
```

Every `npx flare-agent …` command in this README is `npm run cli -- …` inside a
clone of this repository.

---

## Configure a signer

No signer is needed for reads, simulation, policy evaluation or the prepare-only
XRP path.

**Development** (testnet):

```bash
export FLARE_AGENT_EVM_PRIVATE_KEY=0x…    # a throwaway key
export FLARE_AGENT_XRPL_SEED=s…           # optional
```

In PowerShell, `$env:FLARE_AGENT_EVM_PRIVATE_KEY = '0x…'`. The same applies to
the `NAME=value command` lines under [Testing](#testing), which are bash syntax.

The development signer **refuses to sign for Flare or Songbird mainnet** unless
you also set `FLARE_AGENT_ALLOW_MAINNET=true`. That is deliberate: pointing a
development key at real funds should be an act, not an accident.

**Production** — implement `EvmSigner` or `XrplSigner`. Neither interface has a
method that returns key material; there is no `exportKey` and no `signRaw`.

A Turnkey adapter is included, targeting the current `@turnkey/sdk-server` +
`@turnkey/viem` mechanism. Turnkey is an **optional** dependency and is not
required to use the SDK:

```bash
npm install @turnkey/sdk-server @turnkey/viem
```

Adding a custody provider requires no change to the policy or runtime API.

---

## Connect Claude Code or Cursor over MCP

The server needs a policy file and exits on start without one, so create
`agent-policy.yaml` first ([Configure policy](#configure-policy)).

Claude Code — `.mcp.json`, in the project where you ran `npm install`:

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

Cursor uses the same shape in `.cursor/mcp.json`. Inside a clone of this
repository, run `npm run build` and use `./bin/flare-agent-mcp.mjs` instead.
`node` rather than `npx` keeps the same file working on Windows, where an
`npx` command in an MCP config needs a `cmd /c` wrapper.

The MCP surface exposes reads, prepare/simulate/evaluate/execute, x402,
ProofRails, Smart Accounts, FAssets, tools and workflows: 32 tools in all. The
three FCC tools were removed when FCC was paused.

**It deliberately does not expose**: any policy mutation, `approval_approve` or
`approval_reject`, any key or signer handle, or a "sign arbitrary bytes" tool.
Approving is an owner action performed through the CLI, out of band from the
agent.

Install the companion skill so the agent knows how to use the runtime — copy
`node_modules/flare-agent-runtime/skills/flare-agent-runtime/` (it ships in the
package) into your skills directory, such as `.claude/skills/` for Claude Code.
It teaches the error model, the reconciliation rules and the boundaries, and it
points at the existing Flare AI Skills for protocol knowledge.

---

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
  amount: '1000000',          // base units, always an integer string
});
```

`execute` runs prepare → simulate → policy → reserve → sign → broadcast → wait →
settle → audit. The individual steps are available too:

```ts
const action     = runtime.prepare({ … });
const simulation = await runtime.simulate(action);
const evaluation = await runtime.evaluate(action, { simulation });
```

From the CLI, with the action as JSON. `from` is only needed while no signer is
configured; with one, the signer's address is used:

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

`approvals list` prints the action type, amount, asset, destination, contract and
function, network, x402 service, the reason approval was required, the action
hash and the expiry.

---

## Use x402

Always inspect before paying:

```ts
const inspection = await runtime.x402.inspect(url, { method: 'POST', body });
// -> what the server demands, and how policy rules on it. Nothing is signed.

const result = await runtime.x402.fetch(url, {
  method: 'POST',
  body,
  idempotencyKey: 'order-1842',
});
console.log(result.data, result.payment, result.evidence);
```

`fetch` validates network, chain id, token address, amount, recipient,
facilitator, validity window, endpoint host and your configured maximum **before**
producing a signature. The runtime never wraps `fetch` with a signer and lets a
library decide when to pay.

The x402 wire format is implemented natively and is byte-compatible with the
official `@x402/fetch` / `@x402/evm` v2 packages (checked against 2.19.0, the
version ProofRails documents as exercised, and 2.21.0). Owning the implementation
is what makes the policy gate possible.

### If a payment's outcome is unclear

A 409 `nonce_already_used`, a lost response or a 5xx produces
`X402ReconciliationRequiredError` with `recommendedNextAction: 'reconcile'`. The
authorization is already persisted with its nonce. Look it up:

```bash
npx flare-agent x402 payments
```

**Never retry as a new payment.** The runtime will refuse anyway — a second
`fetch` with the same idempotency key is rejected.

---

## Enable ProofRails

Optional. The runtime works fully without it.

```ts
const runtime = await createFlareAgentRuntime({
  network: 'coston2',
  policy: './agent-policy.yaml',
  proofrails: { enabled: true, apiKey: process.env.PROOFRAILS_API_KEY },
});
```

When `x402.fetch` sees receipt metadata in the settlement response, it captures
the transaction hash, authorization nonce, receipt id, receipt URL, verifier URL,
business reference and processing state automatically.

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

`waitForReceipt` uses bounded exponential backoff. A polling timeout returns
`recommendedNextAction: 'wait'` — the receipt is not failed, and a slow receipt is
never a reason to pay again.

`verifyEvidence` returns a **list of checks**, each `pass`, `fail` or `skipped`,
plus a `scope` statement:

> A passing result establishes that the served `evidence.zip` hashes to the value
> the receipt reports, that the manifest inventory matches the archive bytes, that
> the bundled key signed the manifest, and that the same hash was committed by an
> `EvidenceAnchored` event on Flare. It does not establish that any statement
> inside the bundle is true, who controls the signing key, that the payer was
> authorised, or that the record satisfies any accounting, tax or regulatory
> requirement.

---

## Prepare an XRP / Smart Account action

Two modes, both policed.

**Prepare-only** — no XRPL signer needed. For "agent prepares, human signs":

```ts
const instruction = await runtime.smartAccounts.prepareInstruction({
  xrplAccount: 'r…',
  xrplNetwork: 'testnet',
  amountDrops: '10000000',
  opcode: '0xFE',                    // hash-committed; 0xFF carries it inline
  walletId: 0,                       // originating smart-account wallet, 0 to 255
  executorFeeUBA: 0n,                // executor's fee, in drops for FXRP
  userOperationHash: '0x…',
});

const prepared = await runtime.prepareXrplPayment(instruction);
// prepared.evaluation -> ALLOW / DENY / REQUIRE_APPROVAL
// prepared.transaction -> the exact unsigned XRPL transaction
```

**Signed** — same path, then submit, when an XRPL signer is configured.

FAssets:

```ts
const settings = await runtime.fassets.getSettings();
const reserve  = await runtime.fassets.prepareReserveCollateral({ lots: 1n });
const redeem   = await runtime.fassets.prepareRedeem({ lots: 1n, redeemerUnderlyingAddress: 'r…' });
```

Cross-chain minting is modelled as a workflow with individually inspectable
steps, persisted so a crash cannot repeat the XRP payment:

```
step 1  XRPL payment
step 2  FDC / executor processing
step 3  FXRP mint
step 4  Smart Account user operation
step 5  resulting Flare action
```

A value-moving step interrupted mid-flight stays `running`, not `failed`, and the
workflow moves to `needs_reconciliation`. Re-running it does not repeat the step;
it raises `ReconciliationRequiredError` until a human or a `reconcile` hook
resolves it.

The executor and operator are separate infrastructure roles. This SDK prepares
and evaluates; it does not act as an FAssets agent or an executor, and does not
claim to. See [`docs/xrp-smart-accounts.md`](docs/xrp-smart-accounts.md).

---

## Use an FCC capability (paused)

**FCC was paused on 2026-09-29 and is not a supported integration.** It is
upstream-unstable: not deployed on Flare mainnet, contract source not public, no
audit published, and its specification roughly two months behind the
implementation. A live probe of two Flare-run Coston2 proxies also showed the
adapter's assumed invoke route does not exist, so its route table is known wrong.

The adapter still compiles and is still tested against a fake. It moved to a
subpath that carries no compatibility promise, and its three MCP tools were
removed, so an agent can no longer reach it:

```ts
import { FccAdapter, createFccTool } from 'flare-agent-runtime/experimental';
```

`runtime.registerFccExtension` and `runtime.fcc()` still exist for that path.
Everything below describes the paused shape and is kept for whoever restarts it.

```ts
runtime.registerFccExtension({
  extension: 'weather',
  baseUrl: 'https://tee-proxy.example.com',
  paid: false,                       // true routes payment through policy
  toolName: 'weather_lookup',
  description: 'TEE-backed weather lookup',
  method: 'forecast',
  inputSchema: { type: 'object', properties: { lat: { type: 'number' } } },
});

const result = await runtime.callTool('weather_lookup', { lat: 46.05, lon: 14.51 });
```

A confidential request body never enters an audit record — only its SHA-256
digest does. A payment-gated extension goes through the same policy path as any
other payment; confidential compute is not an exemption.

---

## Security model

The full treatment is in [`docs/security.md`](docs/security.md) and
[`docs/threat-model.md`](docs/threat-model.md), and what has *not* been checked is
in [`docs/pre-trust-review.md`](docs/pre-trust-review.md).

Those documents use "designed to prevent" rather than "prevented" throughout, and
that wording is deliberate: none of this has been independently reviewed, and the
tests behind it were written by the same author as the code.

The controls below are design intent, not proven properties:

| Control | How |
|---|---|
| No LLM→signer route | Signers are private fields; signing requires a wallet-minted grant |
| Policy outside the model | Deterministic engine, no model in the decision path |
| Approvals bind to actions | Action hash covers amount, recipient, calldata, token, network, facilitator, endpoint |
| Approval is owner-only | Absent from the MCP surface; CLI only |
| Limits survive restarts | Durable store, atomic `BEGIN IMMEDIATE` reservations |
| Unknown actions fail closed | Undecodable calldata is denied unless explicitly permitted |
| Unpriced actions fail closed | A USD limit with no resolvable price denies |
| No double payments | Authorizations persisted pre-flight; conflicts reconcile, never repay |
| Secrets never surface | No accessor returns key material; logs and audit records are redacted |
| External content is data | Tool and API responses cannot alter policy |

---

## Live and mainnet warnings

- The default network is **Coston2**. Testnet coins have no value.
- Development signers are **blocked on mainnet** unless `FLARE_AGENT_ALLOW_MAINNET=true`.
- The hosted ProofRails x402 path is **Flare mainnet, chain 14, real USD₮0**. A
  successful paid request is an irreversible settlement.
- `npm test` never touches the network and never spends. Live tests are opt-in
  behind `LIVE_COSTON2_TESTS`, `LIVE_PROOFRAILS_TESTS` and `LIVE_XRPL_TESTS`, and
  the ones included are read-only.
- The runtime never funds a wallet.

---

## Testing

```bash
npm test              # unit and integration tests, offline, safe
npm run typecheck
npm run lint
npm run build
npm run verify        # format check + lint + typecheck + test + build

# Read-only. Spends nothing.
LIVE_COSTON2_TESTS=true    npm run test:live
LIVE_XRPL_TESTS=true       npm run test:live
LIVE_PROOFRAILS_TESTS=true npm run test:live

# The only test that moves value: funds throwaway accounts from the XRPL
# testnet faucet and sends real testnet XRP, then verifies the result on the
# ledger. Worthless coins, but genuinely signed and submitted.
LIVE_XRPL_EXECUTE_TESTS=true    npm run test:live
LIVE_COSTON2_EXECUTE_TESTS=true npm run test:live

# SPENDS REAL MONEY: 0.001 USD₮0 on Flare mainnet per run. Two gates on purpose.
LIVE_X402_MAINNET_TESTS=true FLARE_AGENT_ALLOW_MAINNET=true npm run test:live
```

Those last two are the strongest evidence in this repository, because they are
checked by something other than a mock the author wrote: the XRP Ledger and the
Coston2 chain state.

The Coston2 suite needs a funded account. Set `FLARE_AGENT_EVM_PRIVATE_KEY`, or
fund one from the public Hardhat developer accounts, which hold C2FLR on Coston2.

Examples, from a clone of this repository:

```bash
npm run example:basic             # live Coston2 reads, dry run
npm run example:give-claude-10    # the canonical demo, fully mocked
npm run example:x402              # x402 + ProofRails, mocked; LIVE=1 for mainnet
npm run example:xrp               # live Coston2 + XRPL testnet, prepare-only
npm run example:fcc               # FCC tool registration, mocked proxy (paused integration)
```

---

## Current limitations

Real ones only.

- **FCC and PMW are paused, not supported.** Paused 2026-09-29 because FCC is
  still moving upstream: no Flare mainnet deployment, contract source not
  public, no published audit, specification behind the implementation. A live
  probe of two Flare-run Coston2 proxies also found the adapter's assumed
  invoke route absent, so its route table is known wrong. The adapter moved to
  `flare-agent-runtime/experimental`, which carries no compatibility promise,
  and its three MCP tools were removed. PMW rides on FCC; `ExternalChainSigner`
  remains as an extension point, narrowed from `'xrpl' | 'btc' | 'doge'` to
  `'xrpl'` because the PMW contract reports only `XRP` and `EVM` key types.
  See [`docs/fcc.md`](docs/fcc.md).
- **The Turnkey adapter is not live-tested.** No Turnkey credentials were
  available. It targets the current supported SDK mechanism, and its
  configuration and missing-package failure modes are covered by tests.
- **Only the `0xFF` Smart Account route has run end to end.** It executed on
  Coston2 through FAssets direct minting. The `0xFE` route needs an executor
  to deliver the operation bytes off-chain, and none has been run against this
  runtime.
- **FDC proof generation is not performed.** `prepareExecuteMinting` builds the
  call; obtaining the attestation is an FDC round trip this runtime does not do
  for you.
- **`node:sqlite` is a Node built-in still marked experimental.** Node ≥ 22.13 is
  required. If it cannot be loaded the runtime falls back to the in-memory store
  with a warning, and cumulative limits then last only for the process lifetime.
- **No social login.** The signer architecture is compatible with embedded
  wallets, passkeys and OAuth-backed providers, and the extension point is
  documented — but nothing of the sort is implemented, so nothing claims to be.
- **DeFi integrations are generic.** ERC-20 and ERC-4626 shapes plus
  ABI-configurable calls. No specific Flare dApp addresses are baked in, because
  stale addresses are worse than none.

## Operating it

- [`docs/troubleshooting.md`](docs/troubleshooting.md) — every error this runtime
  raises deliberately, and what it means.
- [`docs/runbook.md`](docs/runbook.md) — incident procedures for value in
  flight, key compromise, rollback, and what to alert on.
- [`SECURITY.md`](SECURITY.md) — disclosure process, response times, and the
  API-stability promise about security defaults.
- [`CHANGELOG.md`](CHANGELOG.md) — every release, with a **Security defaults**
  heading whenever an upgrade changes what an agent may do.
- [`docs/release-checklist.md`](docs/release-checklist.md) — every release gate
  with its current status and where the evidence is, including the ones that are
  still NO.

## Verifying what you installed

Releases are published from GitHub Actions with npm provenance, built from a
tagged commit. Nothing is published from a laptop.

```bash
npm audit signatures
```

A release without provenance did not come from the release workflow.

## License

MIT. See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for upstream
attribution and [`LICENSES.md`](LICENSES.md) for the generated inventory of every
production dependency.
