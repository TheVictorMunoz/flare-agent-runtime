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
decide that unpriced actions may proceed.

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

## Getting help

Open an issue with the error message, the relevant part of the policy file
(without secrets) and the expected behaviour. Report security issues privately
as described in [`SECURITY.md`](../SECURITY.md).
