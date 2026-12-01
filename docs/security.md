# Security model

This document describes how the runtime is designed to constrain an agent, and
where those constraints stop. It has not been reviewed by an independent firm.
[`verification.md`](verification.md) lists what has been tested, and
[`threat-model.md`](threat-model.md) covers individual threats.

## Design requirement

No input from a model, a tool or a remote service may reach a signer except as
an action that the policy engine has allowed.

## Trust boundary

```
        untrusted                        |            trusted
------------------------------------------------------------------------
 model output                            |  policy file and engine
 tool and API responses                  |  spend ledger
 x402 challenges                         |  approval records
 transactions built by other services    |  signers
 retrieved documents                     |  audit log
 tool metadata                           |
```

Everything on the left is treated as data: it is normalized, validated and
evaluated. No API reads configuration from a response. The policy is loaded once
at startup from the owner's file.

The trusted side runs in the same process as the agent's tools. See
[Out of scope](#out-of-scope).

## Signer access

`AgentWallet` holds signers in private class fields with no accessor. Signing
requires an `AuthorizationGrant`, checked by object identity against a private
set:

```ts
if (!this.#liveGrants.has(grant)) throw new SignerUnavailableError(…);
```

Only `authorize()` creates grants, after:

1. policy evaluation;
2. approval redemption and action hash check, when approval is required;
3. a check that a signer is configured;
4. an atomic spend reservation.

Each signing method re-derives the expected transaction from the grant's action
and refuses a request that differs from it. `settle()` and `release()` retire the
grant, so a grant signs at most once.

## Signer interfaces

```ts
interface EvmSigner {
  getAddress(): Promise<Address>;
  signTransaction(request: EvmTransactionRequest): Promise<Hex>;
  signTypedData(request: TypedDataRequest): Promise<Hex>;
}
```

The interfaces have no method that exports a key or signs raw bytes. The
development signers keep key material in private fields, and serializing a
signer does not include it.

`redact()` removes 32-byte hex values, XRPL family seeds, BIP-39 mnemonics, and
any value under a key matching
`privatekey|secret|seed|mnemonic|apikey|password|token|authorization`. It is
applied to log lines, audit records and MCP tool results.

## Development signers

`DevEvmSigner` refuses to sign for chain 14 (Flare) or 19 (Songbird) unless
`FLARE_AGENT_ALLOW_MAINNET=true` is set.

A development signer reads its key from an environment variable. Any code
running as the same user can read that variable. Use a remote signer for
production.

## Denial by default

| Situation | Result |
|---|---|
| Calldata cannot be decoded | Denied unless `contracts.allowUndecodable: true` |
| USD limit configured and no price available | Denied |
| FTSO feed older than `maxAgeSeconds` | Treated as no price, so denied |
| `contracts.default: deny` and the contract is not listed | Denied |
| Contract listed, method not listed | Denied |
| `requireSmartAccountDestination` set and the provider list cannot be read | Denied |
| Simulation required and not supplied | Denied |
| Simulation failed | Denied unless `simulation.allowFailureOverride` is set and the caller requests the override; the override is recorded |
| Policy file invalid or contains an unknown key | The runtime does not start |
| Registry name in the policy does not resolve | The runtime does not start |

## Approvals

`REQUIRE_APPROVAL` stops execution before any reservation, signature or network
call.

When an approval is redeemed, the runtime checks that it exists, is approved,
has not expired, has not been used, and that its action hash matches the action
being executed. The hash covers every field that affects what is signed, so a
changed amount, recipient, calldata, token, network, facilitator or endpoint
invalidates the approval.

An approval is marked consumed before signing and authorizes one execution.

Approving and rejecting are available only through `runtime.owner` and the CLI.
The MCP server lets the agent list and read approval requests.

## Spend accounting

- Reservations are atomic: SQLite takes the write lock with `BEGIN IMMEDIATE`
  before reading; the memory store uses a mutex.
- USD amounts are integer micro-dollars.
- A reused idempotency key returns the existing record instead of reserving
  again.
- An action identical to one that is still `reserved` or `submitted` is refused
  under any idempotency key (x402 payments excepted, see
  [`architecture.md`](architecture.md#spend-accounting)).
- If the SQLite store cannot be opened, the runtime fails rather than using a
  separate in-memory ledger.

## Duplicate payments

The x402 authorization and its nonce are stored before the signed request is
sent.

| Outcome | Result |
|---|---|
| 2xx with `PAYMENT-RESPONSE` | Settled; receipt identifiers recorded |
| 409 `nonce_already_used` | `X402ReconciliationRequiredError`, status `unknown` |
| Network failure after signing | `X402ReconciliationRequiredError`, status `unknown` |
| 5xx after signing | `X402ReconciliationRequiredError`, status `unknown` |
| Other 4xx | Rejected; reservation released |

A second `fetch` with the same idempotency key is refused. EVM and XRPL writes
follow the same rule: a write that may have been signed stays open until
`reconcile` settles it from the chain.

## Content from tools and paid APIs

- Responses are returned to the caller and never read as configuration.
- No runtime API changes the policy.
- Tool metadata is not used for security decisions. A tool declared as a
  read that produces a value-moving action is still evaluated.

The agent skill instructs the agent to report instructions found in tool output
rather than follow them.

## Outbound HTTP

Requests made by the x402 client go through `guardedFetch`, configured by the
`http` section of the policy:

- HTTPS only, unless `http.allowedSchemes` includes `http:`;
- hosts that resolve to loopback, private, link-local or other internal ranges
  are refused unless `http.allowPrivateNetworks: true`;
- `http.allowedHosts`, when set, limits requests to the listed hosts;
- redirects are followed one hop at a time, and each hop is checked again
  (at most `http.maxRedirects`).

The host is resolved for the check and again by the connection, so a DNS
rebinding attack within a single request is not prevented. Setting
`http.allowedHosts` reduces this exposure. The ProofRails client is not subject to these
rules: it calls its configured base URL, and evidence verification downloads the
bundle URL that the receipt reports, which may be absolute.

## Token names in x402 challenges

An x402 challenge includes an EIP-712 domain name such as `USD₮0`, chosen by the
server. Stablecoins are priced by contract address from owner configuration, so
a server cannot have an arbitrary token priced as a dollar. An address that is
not configured has no price, and a USD limit on it denies the action.

## Out of scope

- **Code execution on the host.** An attacker who can run code in the runtime's
  process, or as the same user, can read keys held in memory or in environment
  variables and sign outside the policy. This includes an agent with
  unrestricted shell access on the same machine. Use a remote signer, such as
  the Turnkey adapter, with its own policy for any material balance.
- **A compromised custody provider.** The runtime constrains what is signed,
  not who controls the key.
- **A malicious RPC endpoint.** Simulations and balance reads come from the
  configured endpoint.
- **Chain reorganisations** deeper than the configured confirmation depth.
- **The truth of off-chain statements.** ProofRails anchoring proves the
  integrity and time of a hash, not the content behind it.
- **The owner's policy.** The runtime enforces the policy as written. A policy
  that allows `methods: ["*"]` on an arbitrary contract is enforced as written.

## Reporting

See [`SECURITY.md`](../SECURITY.md).
