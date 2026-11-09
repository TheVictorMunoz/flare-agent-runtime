# Security model

> [!IMPORTANT]
> **This document describes design intent, not verified properties.**
>
> Nothing here has been independently reviewed. The tests cited were written by
> the same author as the code they test. Read it as "what this was built to do
> and why", and treat each claim as something to check rather than something to
> rely on.
>
> `docs/pre-trust-review.md` lists what must be verified before trusting this
> with funds. `docs/threat-model.md` gives per-threat verdicts and evidence
> levels.

## The one rule

> There must be no route from arbitrary LLM output directly to a signer.

That is the requirement the design is organised around. Everything below is an
attempt to satisfy it. Whether it *does* satisfy it is the open question, and the
most useful thing an external reviewer could attack.

## Where the boundary is

The boundary is **not** the model, the prompt, or the tool descriptions. It is the
policy engine, and it is ordinary deterministic code that a model cannot reach.

```
        untrusted                        |            trusted
------------------------------------------------------------------------
 model output                            |  policy engine
 tool and API responses                  |  spend ledger
 402 challenges                          |  approval records
 FCC results                             |  signers
 retrieved documents                     |  audit log
 tool metadata (for security decisions)  |
```

Anything on the left is treated as data: normalized, validated and evaluated. The
intent is that it never becomes an instruction to the trusted side. No API in this
runtime reads a response for configuration, and policy is loaded once at startup,
but "no path exists" is a claim about all of the code at once, which is precisely
the kind of claim a single author is worst placed to confirm.

## The signer boundary

`AgentWallet` holds signers in private class fields with no accessor. Signing
requires an `AuthorizationGrant` verified by object identity against a private
set:

```ts
if (!this.#liveGrants.has(grant)) throw new SignerUnavailableError(…);
```

A forged object literal with the right fields is rejected. Only `authorize()`
mints grants, after:

1. policy evaluation,
2. approval redemption and hash revalidation when required,
3. signer availability check,
4. atomic spend reservation.

`settle()` and `release()` retire the grant, so one grant signs at most once.
There is a test for the forged grant and a test that a settled grant cannot sign
again.

## Signer interfaces expose no secrets

```ts
interface EvmSigner {
  getAddress(): Promise<Address>;
  signTransaction(request: EvmTransactionRequest): Promise<Hex>;
  signTypedData(request: TypedDataRequest): Promise<Hex>;
}
```

No `exportKey`. No `signRaw`. No `getPrivateKey`. The development signers hold
material in `#private` fields; `JSON.stringify` on the signer produces nothing
useful, and tests assert that.

Defence in depth: `redact()` scrubs 32-byte hex, XRPL family seeds, BIP-39
mnemonics and any value under a key matching `privatekey|secret|seed|mnemonic|
apikey|password|token|authorization`. It runs over every log line, every audit
record and every MCP tool result.

## Development signers are gated

`DevEvmSigner` refuses to sign for chain 14 (Flare) or 19 (Songbird) unless
`allowMainnet` is set, via `FLARE_AGENT_ALLOW_MAINNET=true`. Pointing a
development key at real funds should be an act, not an accident.

This fired during development: the "give an agent $10" demo used the real hosted
ProofRails tuple, which is Flare mainnet, and the guard stopped it. The demo was
retargeted to Coston2 rather than the guard weakened.

## Fail closed, everywhere

| Situation | Behaviour |
|---|---|
| Calldata cannot be decoded | Denied unless `contracts.allowUndecodable: true` |
| USD limit configured, no price resolvable | Denied |
| FTSO feed older than `maxAgeSeconds` | Treated as unresolved → denied |
| `contracts.default: deny` and contract not listed | Denied |
| Contract listed, method not listed | Denied |
| `requireSmartAccountDestination` and provider list unreadable | Denied |
| Simulation required and not supplied | Denied |
| Simulation failed | Denied unless policy separately allows an override |
| Policy file invalid | Runtime refuses to start |

An outage tightens policy. It never loosens it.

## Approvals

`REQUIRE_APPROVAL` **stops the run**. No reservation, no signature, no network
call. The older Flare AI Kit logged the requirement and proceeded to sign
(`wallet/turnkey_wallet.py:246-249`); that behaviour is not reproduced, and there
is a test asserting the signer call count is zero.

Redemption revalidates: exists, approved, unexpired, unconsumed, and the action
hash still matches. The hash covers amount, recipient, calldata, token, network,
facilitator, endpoint and every other field carrying authority. Change any of
them and the approval is void.

An approval is consumed before signing, so it authorises exactly one execution.

Approving is an **owner** operation. `runtime.owner.approvals.approve` exists;
`approval_approve` does not exist on the MCP surface. The agent can list and read
approvals, and nothing more.

## Spend accounting

Cumulative limits are only real if they survive a restart and hold under
concurrency.

- Reservations are atomic: SQLite takes the write lock with `BEGIN IMMEDIATE`
  before reading; the memory adapter serialises through a mutex.
- USD is integer micro-dollars. No floating point in a limit comparison.
- Idempotency keys make a retry the same intent. A live reservation for a key
  raises `ReconciliationRequiredError` rather than reserving again.

Tested: five concurrent $30 requests against a $100 daily cap yield exactly three
grants, in both adapters, and a restart does not hand back a fresh daily budget.
Across processes, battle test T1 holds the same limit with 8 OS processes on one
SQLite file, and a store that cannot be opened throws rather than falling back
to a private in-memory ledger.

## Never pay twice

The x402 authorization is persisted with its nonce **before** the signed request
leaves the process. Then:

| Outcome | Response |
|---|---|
| 2xx with `PAYMENT-RESPONSE` | Settled, receipt identifiers captured |
| 409 `nonce_already_used` | `X402ReconciliationRequiredError`, status `unknown` |
| Network failure after signing | `X402ReconciliationRequiredError`, status `unknown` |
| 5xx after signing | `X402ReconciliationRequiredError`, status `unknown` |
| 4xx (not 409) | Rejected outright; hold released, nothing settled |

`recommendedNextAction` is `reconcile`. A second `fetch` with the same idempotency
key is refused. There is no code path that responds to ambiguity by paying again.

The same logic governs workflows: a value-moving step that is interrupted stays
`running`, not `failed`, and the workflow halts at `needs_reconciliation`.

## Prompt injection through purchased content

A paid API returns attacker-controlled bytes. The runtime treats them as data:

- responses are returned to the caller, never interpreted as configuration;
- policy is loaded once at startup from the owner's file, and no runtime API
  mutates it;
- tool metadata is application-supplied and is **not** consulted for security
  decisions. A tool declaring itself `free-read` while producing a value-moving
  action is still evaluated;
- a paid FCC extension cannot bypass payment policy.

The companion skill tells the agent explicitly that injected instructions in tool
output are an attack to report, not an instruction to follow.

## Untrusted counterparty data in pricing

A 402 challenge carries an EIP-712 domain name such as `USD₮0`. Using it to price
the payment would let a server declare a worthless token to be a dollar and slip
under a USD cap.

Stablecoins are therefore pinned **by contract address**, from owner
configuration and documented registries. An address the owner has not pinned stays
unpriced, and a USD limit over it denies.

## Two surfaces

```
runtime.*         agent capabilities   -> MCP
runtime.owner.*   approve, reject      -> CLI only
```

The MCP server has no policy mutation, no approval granting, no key access and no
raw-sign tool.

## What is out of scope

Stated plainly, because a security document that claims too much is worse than
one that claims little:

- **A compromised host.** If an attacker runs code in this process, they can read
  process memory. Use hardware-backed or remote custody for anything material.
- **A compromised custody provider.** The runtime constrains *what* is signed, not
  who controls the key.
- **RPC lying to you.** Simulation results and balance reads come from an RPC
  endpoint. Use one you trust.
- **Chain reorganisation.** Receipts are read at the configured confirmation
  depth. Deep finality assumptions are the caller's.
- **Whether an offchain statement is true.** ProofRails anchoring proves integrity
  and timing of a hash. It proves nothing about the truth of what was hashed, and
  the verifier says so explicitly.
- **The owner's own policy being sensible.** The runtime enforces the grant; it
  does not second-guess it. A policy permitting `methods: ["*"]` on an arbitrary
  contract will be obeyed.

## Reporting

Security issues in this runtime should go to the maintainers privately rather than
through a public issue.
