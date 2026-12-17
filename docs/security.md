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
`privatekey|secret|seed|mnemonic|apikey|password|token|authorization`. Values of
URL query parameters such as `apikey`, `dkey`, `access_key`, `app_key` and
`private_key` are also removed. It is applied to log lines, audit records, CLI
output and MCP tool results.

The configured Flare RPC and XRPL endpoints are reduced to their origin (scheme,
host and port) wherever they appear in redacted text, including the `URL:` line
of viem errors. `flare_status`, `networkInfo().rpcUrl` and `RpcError` report the
RPC origin only, so a provider key in the path or query is not returned.

## Development signers

`DevEvmSigner` refuses to sign for chain 14 (Flare) or 19 (Songbird) unless
`FLARE_AGENT_ALLOW_MAINNET=true` is set. `DevXrplSigner` refuses XRPL mainnet,
and any request that does not state its network, under the same condition.
`AgentWallet` passes the action's XRPL network to the signer, and itself refuses
an XRPL mainnet signature from a development signer that does not allow
mainnet. Only the exact value `true` is accepted.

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
| XRPL payment carries a Smart Account `0xFE`/`0xFF` memo | Denied unless `smartAccounts.allowInstructions: true` |
| Smart Account instruction without the full user operation | Denied; a bare hash is refused |
| XRPL payment to the Core Vault with a destination tag | Denied |
| XRPL payment to the Core Vault without exactly one direct-minting or instruction memo | Denied |
| XRPL payment to the Core Vault while minting is paused or its state cannot be read | Denied |
| Tagged XRPL payment while the Core Vault address cannot be read | Denied |
| ERC-4626 receiver not this wallet or in `recipients.allow`, or owner not this wallet | Denied |
| ERC-4626 `mint` or `redeem` under a USD limit | Share amounts are unpriced, so denied |
| Base-unit amount that is not a canonical integer (sign, decimal point, leading zeros) | Rejected |
| Redemption payout string that is not a valid classic XRPL address | Denied |
| Policy file invalid or contains an unknown key | The runtime does not start |
| Registry name in the policy does not resolve | The runtime does not start |
| Delegated execution whose grant cannot be read, or whose contract is not trusted | Denied |
| Delegation contract not in `contracts.allow`, even under `contracts.default: allow` | Denied |
| Delegated execution carried by any other action type | Denied |
| `smart_account_execute` or `fasset_*` action whose calldata is not a MasterAccountController or AssetManager call | Denied |
| A precondition returns `false`, cannot be read, or returns anything but one `bool` | Every value-moving action is denied |
| A precondition names a network other than the runtime's | The runtime does not start |

## Smart Account instructions

An XRPL payment with a `0xFE` or `0xFF` memo makes the payer's personal account
on Flare run arbitrary calls. Every such memo is denied unless the policy sets
`smartAccounts.allowInstructions: true`. When it is set:

- the full `PackedUserOperation` is required. For `0xFE`, its `keccak256` must
  equal the hash in the memo. A bare hash is refused;
- the operation's `callData` must decode as `executeUserOp(Call[])`, and its
  `sender` must be the payer's personal account;
- each call is checked as a contract call from the personal account:
  `contracts.allow` and `contracts.block` by contract and method, and every
  receiver against `recipients.allow`. Undecodable calls and FAssets calls
  inside an instruction are refused;
- the owner must approve every instruction. The approval reasons list each
  decoded call with its target, function, arguments and value.

The calls inside an instruction are not counted against spending limits; only
the XRP amount of the payment is. The owner's approval stands in for those
limits.

## Delegated execution

A `delegated_execute` action moves a user's tokens, not the agent's, under a
grant that user made on chain. Two independent layers apply. The contract
enforces the grant and holds even when this process is compromised; the policy
here only decides what this process signs. [`delegation.md`](delegation.md)
compares them and lists what still has to be trusted.

- The grant id, operation, amount and nonce must match the calldata being signed.
- The token, recipient, target and grantor must match the grant, which `runtime`
  and the MCP server read from chain again for every evaluation, replacing
  anything the caller supplied. `runtime.wallet.authorize()` takes its context
  from the caller, so never give `runtime.wallet` to agent code.
- The contract must be the shipped build at its fixed address, or one the owner
  trusted explicitly, and be listed in
  `contracts.allow`, even under `contracts.default: allow`.
- The executor named in the grant must be this wallet.

## Calldata decoding

- Receivers and owners in calldata are found by selector with the built-in ABI
  (ERC-20, ERC-4626, Flare protocol contracts). A caller-supplied ABI is used
  only for selectors the runtime does not know, so a colliding fragment cannot
  rename a call or hide its receiver.
- ERC-4626 `deposit`, `mint`, `withdraw` and `redeem`: the receiver must be this
  wallet or in `recipients.allow`, and the owner whose shares are spent must be
  this wallet. This applies to raw calls and to `vault_*` actions. `deposit` and
  `withdraw` are priced with the asset's decimals read from chain. `mint` and
  `redeem` amounts are shares and are unpriced, so a USD limit denies them.
- Amounts must be canonical base-unit integers: digits only, no leading zeros.
  The action hash lowercases all `0x` hex, so letter case cannot produce two
  hashes for the same bytes.
- The FAssets redemption payout address is read from the raw calldata bytes as
  strict UTF-8 (a byte-order mark is kept) and must be a valid classic XRPL
  address.

## Approvals

`REQUIRE_APPROVAL` stops execution before any reservation, signature or network
call.

When an approval is redeemed, the runtime checks that it exists, is approved,
has not expired, has not been used, and that its action hash matches the action
being executed. The hash covers every field that affects what is signed, so a
changed amount, recipient, calldata, token, network, facilitator or endpoint
invalidates the approval. The x402 endpoint in an approval request is stored in
its normalized WHATWG form.

An approval is marked consumed before signing and authorizes one execution.

Approving and rejecting are available only through `runtime.owner` and the CLI.
The MCP server lets the agent list and read approval requests.

The CLI escapes C0 and C1 control characters, DEL, and Unicode bidi and other
invisible formatting characters as `\uXXXX` in everything it prints. Each
approval field is escaped on its own, so no field can start a new line. Log
lines escape C1 and bidi characters in the same way. MCP text and URL inputs
(x402 URL, method, headers, reference, idempotency keys, ids, task ids, ABI
text) that contain control or invisible formatting characters are refused.

## Authority files

The policy file sets the limits, and the store holds approvals and the spend
ledger. An agent that can write either can widen its own grant. Keep both in a
directory the agent cannot write. `flare-agent mcp` takes `--policy <path>` and
`--store <path>`, and prints a warning on stderr when either is inside its
working directory. The `flare-agent-mcp` entry point reads `FLARE_AGENT_POLICY`
and `FLARE_AGENT_STORE` and does not print this warning.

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
- A spend record does not leave `confirmed`, `failed` or `released`, except
  `failed` or `released` to `confirmed` when the chain proves the action landed
  (recorded as `meta.correctedFrom`). A `submitted` record never returns to
  `reserved`. Each transition is checked and written in one atomic step.
- An execution whose reservation was closed elsewhere, for example by
  `reconcile` in another process, stops with `RECONCILIATION_REQUIRED` before
  signing (EVM) or before submission (XRPL).

## Duplicate payments

The x402 authorization and its nonce are stored before the signed request is
sent.

| Outcome | Result |
|---|---|
| 2xx with a readable `PAYMENT-RESPONSE` | Settled; receipt identifiers recorded |
| 409 `nonce_already_used` | `X402ReconciliationRequiredError`, status `unknown` |
| Network failure after signing | `X402ReconciliationRequiredError`, status `unknown` |
| 5xx after signing | `X402ReconciliationRequiredError`, status `unknown` |
| Other 4xx after signing | `X402ReconciliationRequiredError`, status `unknown` |
| 3xx after signing | Not followed; `X402ReconciliationRequiredError`, status `unknown` |
| 2xx with an unreadable `PAYMENT-RESPONSE` | `X402ReconciliationRequiredError`, status `unknown` |
| Paid response body over `http.maxResponseBytes` | Body discarded; `X402ReconciliationRequiredError`, status `unknown` |
| Any other error while handling the paid response | `X402ReconciliationRequiredError`, status `unknown` |

A signed authorization stays valid until `validBefore`, so no outcome after
signing releases the reservation. `reconcile` releases it only when the chain
shows the nonce unused and the timestamp of the block it was read at is more
than 120 seconds past `validBefore`. Without chain time nothing is released. A
payment released this way is read once more on a later `reconcile`; if the
nonce was used after all, the payment is marked `settled`, the spend is
confirmed again and an error is logged. Reconciliation reads the chain for the
address that signed the authorization and updates the spend by the id stored on
the payment record.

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
  (at most `http.maxRedirects`);
- on a cross-origin redirect every caller header (including `Authorization` and
  payment headers) and the body are dropped for the rest of the chain. A 301,
  302 or 303 continues as a `GET` without a body. A cross-origin 307 or 308 of a
  request with a body is refused;
- response bodies are read up to `http.maxResponseBytes` (default 4 MiB, at
  most 64 MiB). The stream is cancelled at the limit.

`x402.allowedDomains`, the stored endpoint and the action hash use the URL that
returned the 402, after any redirects. The paid request goes to that URL
directly, with redirects refused.

The host is resolved for the check and again by the connection, so a DNS
rebinding attack within a single request is not prevented. Setting
`http.allowedHosts` reduces this exposure.

The ProofRails client calls only its configured base URL, refuses redirects (so
`X-API-Key` is never sent to another origin) and caps JSON responses at
`maxResponseBytes` (default 1 MiB). The experimental FCC adapter refuses
redirects on its unpaid requests. Evidence verification downloads the bundle only
from the same origin as the API URL and does not follow redirects.

## Evidence verification

- The `EvidenceAnchor` address (`0x235f83a74fc9D759D648eC533d2c06712F3Ca5EA`)
  and chain 14 are pinned in code. The anchor RPC is the caller's
  `anchorRpcUrl` (the runtime passes its Flare mainnet RPC) or the public Flare
  RPC, and must report `eth_chainId` 14. The ProofRails contract registry is read
  only as a cross-check; if it lists a different chain-14 address, the anchor
  check fails.
- `verified` requires a valid manifest signature. Every manifest entry needs a
  matching SHA-256 and size, and every archive file other than `manifest.json`,
  `manifest.sig` and `public_key.pem` must be listed.
- The ZIP reader refuses duplicate entry names, a local header name that differs
  from the central directory name, absolute paths, drive letters and `..`
  segments.
- `expectedTransactionHash` binds a receipt to a payment through the
  `receipt_matches_payment` check. `bundle_receipt_id` checks that the bundle
  names the requested receipt.

Remaining limits: the key that signs the bundle is carried in the bundle and is
not pinned, and a receipt is bound to a payment only when the caller passes
`expectedTransactionHash` (library option or MCP `proofrails_verify` argument).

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
- **A malicious RPC endpoint.** Simulations, balance reads and precondition
  readings come from the configured endpoint.
- **Value moved by Smart Account instructions.** Calls in an allowed instruction
  are checked against allowlists and approved by the owner, but their value is
  not counted against spending limits.
- **Chain reorganisations** deeper than the configured confirmation depth.
- **The truth of off-chain statements.** ProofRails anchoring proves the
  integrity and time of a hash, not the content behind it.
- **The owner's policy.** The runtime enforces the policy as written. A policy
  that allows `methods: ["*"]` on an arbitrary contract is enforced as written.

## Reporting

See [`SECURITY.md`](../SECURITY.md).
