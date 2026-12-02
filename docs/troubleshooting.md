# Troubleshooting

Errors raised by the runtime and their usual causes. For payments or
transactions whose outcome is unclear, see [`runbook.md`](runbook.md).

## Installation and startup

**`ERR_PACKAGE_PATH_NOT_EXPORTED` on `require('flare-agent-runtime')`**

The package is ESM only. Use `import`, or `await import()` from CommonJS.

**`node:sqlite` warnings, or limits resetting on restart**

Node 22.13 or newer is required. On Node 22.12 `node:sqlite` is still behind
`--experimental-sqlite`, so the store falls back to memory and cumulative
spending limits last only for the life of the process. Check `node --version`.
The warning is logged once at startup.

**`ERR_REQUIRE_ESM` from `@xrplf/isomorphic` on import**

Your Node is older than 22.12. A dependency of `xrpl` calls `require()` on an
ES module, which Node only allows from 22.12. npm installs the package anyway
and prints an `EBADENGINE` warning; the crash comes on the first import.
Upgrade to 22.13 or newer.

**`check:platform` fails**

The installed Node version is below the supported minimum. Upgrade Node; the
SQLite store does not work on older versions.

## Policy errors

**`POLICY_DENIED: no network configured` or an action on an unlisted network**

`networks` has no default. List every network the agent uses, including for
reads.

**`POLICY_DENIED` on a contract call that should be allowed**

`contracts.default` is `deny`. Add the address to `contracts.allow`, with the
selectors you intend. Allowing an address does not allow every function on it.

**`Invalid policy file ... : spendng: Unrecognized key`**

The policy schema rejects unknown keys, so a misspelled key is an error rather
than an ignored setting. Fix the spelling.

**An action is denied with no USD price available**

If `approval.requireWhenUnpriced` is true, an action the price resolver cannot
value needs a human. Either configure a price source, add a static price, or
decide that unpriced actions may proceed. ERC-4626 `mint` and `redeem` amounts
are shares and are always unpriced, as is any raw ERC-4626 call on a vault not
listed in `contracts.allow`; use a `perAsset` unit limit or approval.

**`smartAccounts.allowInstructions is false`**

The XRPL payment carries an `0xFE` or `0xFF` Smart Account memo. Instructions
are off by default. The owner enables them with
`smartAccounts.allowInstructions: true`; every instruction then still needs
approval.

**`a bare hash is refused, supply the full userOperation`** or
**`A bare userOperationHash is refused`**

Pass `userOperation`, the full `PackedUserOperation`, to `prepareInstruction`,
to the MCP Smart Account tools, or as a JSON file to
`flare-agent smart-account prepare --user-op <file.json>`. Policy decodes its
calls; a hash alone does not show them.

**`payment to the Core Vault ... carries destination tag`** or **`A payment to the Core Vault must not carry a destination tag`**

Remove the destination tag. FAssets reads the tag before the memo and would mint
to the tag's registered recipient.

**`the FAssets Core Vault address could not be read, so this tagged payment cannot be ruled out`**

The Flare RPC failed while a tagged XRPL payment was evaluated. Retry when the
RPC is reachable. While the live read fails, payments to the known Core Vault
address (the last one read, or the one pinned for the network) are also
refused, and so is any payment that carries a direct-minting memo.

**`a payment to the Core Vault must carry exactly one memo`**

A Core Vault payment needs one direct-minting reference or one Smart Account
instruction memo. Use the `payment` from `fassets_prepare_minting_payment` or
`prepareDirectMintingPayment()` unchanged.

**`whether FAssets minting is open could not be established`**

The runtime could not read whether FAssets is paused. Retry when the Flare RPC
is reachable.

**`must be a non-negative integer in base units with no leading zeros`** or **`is not a canonical base-unit integer`**

Amounts are base-unit integer strings with no sign, decimal point or leading
zeros: `6`, not `06`.

**`the call spends the vault shares of ...`**

An ERC-4626 `withdraw` or `redeem` names an owner other than this wallet. Only
the agent's own shares can be spent.

**`redemption payout address ... is not a valid classic XRPL address`**

The payout string in the redemption calldata is not exactly a checksummed
classic address. Invisible characters such as a byte-order mark count.

## Signing errors

**`SIGNER_UNAVAILABLE: The XRPL transaction envelope is outside the owner's policy`**

The most common cause is a transaction that was not autofilled. `Fee`,
`Sequence` and `LastLedgerSequence` are required. Use `preparePayment()`, which
fills in all three, rather than building the transaction by hand.

Other causes:

| Message contains | Cause |
|---|---|
| `exceeds xrpl.maxFeeDrops` | Network fees have spiked above your cap, or the fee is wrong. Check the live fee before raising the cap |
| `unauthorised transaction fields` | The transaction contains a field outside the allowlist. If it is a standard XRPL field the runtime should support, please open an issue |
| `Flags ... is not authorised` | A payment flag was set. Grants do not cover any flag; `tfPartialPayment` changes the amount delivered |
| `maxLedgerValidityWindow` | The transaction would stay submittable for longer than policy allows. Usually a stale prepared transaction |

**`SIGNER_UNAVAILABLE: does not match the authorized action`**

The transaction presented for signing differs from the one policy evaluated. A
grant authorizes one action. Do not modify the prepared transaction between
`authorize()` and signing.

**`The development XRPL signer is blocked on XRPL mainnet`** (or `on XRPL an unstated network`)

The development XRPL signer refuses mainnet, and a request without a network,
unless `FLARE_AGENT_ALLOW_MAINNET=true`. Use a production signer for real funds.

**`RECONCILIATION_REQUIRED: Spend reservation ... not open, so ... was refused`**

The reservation was closed elsewhere, usually by `reconcile` in another process,
before this execution signed. Nothing was signed or sent. Authorize the action
again if it is still wanted.

**`SIGNER_UNAVAILABLE: already been used to sign`**

A grant authorizes one signature. Call `authorize()` again. If this happens on
a retry, the first attempt may have reached the network: run `reconcile` first
(see [`runbook.md`](runbook.md)).

**`RECONCILIATION_REQUIRED: The same action is already submitted under idempotency key ...`**

An earlier attempt of the same action may still be pending or may have
completed. Check the transaction hash in the message, then run
`npx flare-agent reconcile`. See [`runbook.md`](runbook.md#reconciliation_required).

**`The transaction fee parameters are outside the owner's gas policy`**

`gas` and `maxFeePerGas` are required on every EVM signing request and are
bounded by `policy.gas`. Check the fee estimate before raising the limit.

## Network and x402 errors

**`POLICY_DENIED: Refusing to request ...: the http: scheme is not allowed`**

Outbound requests use HTTPS only by default. For a local facilitator in
development, add `http:` to `http.allowedSchemes` and set
`http.allowPrivateNetworks: true`. Do not use this configuration for an agent
that processes untrusted input.

**`the host resolves to a non-public address`**

The hostname resolved to a loopback, private (RFC 1918), link-local or other
internal address. To allow this, set `http.allowPrivateNetworks: true`. If it
was not expected, a URL supplied to the agent points at an internal service.

**`the host is not in the configured allowlist`**

`http.allowedHosts` is set and this host is not on it. Use `.example.com` to
allow subdomains; a bare `example.com` matches only that exact host.

**`Refusing to follow more than 3 redirects`**

Raise `http.maxRedirects` (maximum 10) if the endpoint needs more redirects.
Each redirect is checked against the policy.

**`Refusing to replay a POST request across origins on a 307 redirect`**

A 307 or 308 redirect to another origin is refused for a request with a body,
so the body and caller headers are not sent to that origin. Call the final URL
directly.

**`The response body exceeded the ... byte limit (http.maxResponseBytes)`**

The response is larger than `http.maxResponseBytes` (default 4 MiB). Raise it,
up to 64 MiB, if the endpoint legitimately returns more. If this happens on a
paid request, the payment ends `unknown` and needs `reconcile`.

**`X402_RECONCILIATION_REQUIRED` after a redirect, 4xx or unreadable `PAYMENT-RESPONSE`**

Every answer after signing other than a 2xx with a readable `PAYMENT-RESPONSE`
leaves the payment `unknown`. Run `reconcile`; do not repeat the request. See
[`runbook.md`](runbook.md#x402_reconciliation_required).

**`X402_CHALLENGE_INVALID`**

The server returned 402 without a usable `PAYMENT-REQUIRED` header, or the
challenge named a network, asset or facilitator your policy does not allow. Use
`x402.inspect()` to see the challenge and the policy decision without paying.

**`INSUFFICIENT_BALANCE`**

The balance check found that the wallet cannot cover the payment, so no
authorization was signed.

## Evidence and ProofRails

**`ZipLimitExceededError`**

The evidence bundle exceeds the configured size or entry limits. Normal bundles
are well below them. Investigate the receipt before raising a limit.

**`Could not download the evidence bundle: Bundle exceeded the ... byte download limit`**

The bundle is larger than `maxBundleBytes`, which can be set in
`VerifyEvidenceOptions`.

**`manifest_signature` fails with a missing signature or key**

The bundle has no `manifest.sig` or `public_key.pem`. An unsigned bundle is
never `verified`.

**`onchain_anchor` fails with `registry lists ... not the pinned ...`**

The ProofRails contract registry names a different `EvidenceAnchor` for chain
14 than the address pinned in the runtime. Contact ProofRails before trusting
the receipt; the runtime does not follow the registry.

**`onchain_anchor` fails because the RPC is not on chain 14**

The anchor RPC (`anchorRpcUrl`) must be a Flare mainnet RPC.

**`receipt_matches_payment` fails**

The `tip_tx_hash` in the bundle differs from `expectedTransactionHash`, or the
bundle records none. The receipt does not record that payment.

**ProofRails request fails on a redirect**

`ProofRailsClient` refuses redirects so that `X-API-Key` is not sent to another
origin. Check the configured base URL.

## Getting help

Open an issue with the error message, the relevant part of the policy file
(without secrets) and the expected behaviour. Report security issues privately
as described in [`SECURITY.md`](../SECURITY.md).
