# Troubleshooting

Errors this runtime raises deliberately, and what each one means. If an error
here surprises you, the policy is probably stricter than you intended, which is
the direction a wallet-policy layer is supposed to fail in.

For incidents involving value in flight, use `docs/runbook.md` instead.

## Installation and startup

**`ERR_PACKAGE_PATH_NOT_EXPORTED` on `require('flare-agent-runtime')`**

The package is ESM only. Use `import`, or `await import()` from CommonJS. This is
declared in the package metadata and is not a defect.

**`node:sqlite` warnings, or limits resetting on restart**

Node 22.13 or newer is required. On Node 22.12 `node:sqlite` is still behind
`--experimental-sqlite`, so the store falls back to memory and cumulative
spending limits last only for the process lifetime. Check `node --version`. The
warning appears once at startup and is easy to miss.

**`ERR_REQUIRE_ESM` from `@xrplf/isomorphic` on import**

Your Node is older than 22.12. A dependency of `xrpl` calls `require()` on an
ES module, which Node only allows from 22.12. npm installs the package anyway
and prints an `EBADENGINE` warning; the crash comes on the first import.
Upgrade to 22.13 or newer.

**`check:platform` fails**

The package declares a Node floor. Upgrade rather than removing the check; the
SQLite store will not work below it.

## Policy errors

**`POLICY_DENIED: no network configured` or an action on an unlisted network**

`networks` has no default. Mainnet is never implicit. List the networks you
intend, including for read paths.

**`POLICY_DENIED` on a contract call that should be allowed**

`contracts.default` is `deny`. Add the address to `contracts.allow`, with the
selectors you intend. Allowing an address does not allow every function on it.

**`Invalid policy file ... : spendng: Unrecognized key`**

The policy schema is strict, so a misspelled key is an error rather than a
silently ignored section. This is deliberate: the alternative is believing you
set a limit that was never read. Fix the spelling.

**An action is denied with no USD price available**

If `approval.requireWhenUnpriced` is true, an action the price resolver cannot
value needs a human. Either configure a price source, add a static price, or
decide that unpriced actions may proceed.

## Signing errors

**`SIGNER_UNAVAILABLE: The XRPL transaction envelope is outside the owner's policy`**

The most common cause is a transaction that was not autofilled. `Fee`, `Sequence`
and `LastLedgerSequence` are mandatory: a ceiling that applies only to fields the
caller chose to send is not a ceiling. Use `preparePayment()`, which autofills
all three, rather than hand-building the transaction.

The other causes, in order of likelihood:

| Message contains | Cause |
|---|---|
| `exceeds xrpl.maxFeeDrops` | Network fees have spiked above your cap, or the fee is wrong. Check the live fee before raising the cap |
| `unauthorised transaction fields` | Something added a field outside the allowlist. If it is a legitimate XRPL field this runtime should support, that is a bug worth reporting |
| `Flags ... is not authorised` | A payment flag was set. No flag is covered by a grant; `tfPartialPayment` in particular changes what the payment means |
| `maxLedgerValidityWindow` | The transaction would stay submittable for longer than policy allows. Usually a stale prepared transaction |

**`SIGNER_UNAVAILABLE: does not match the authorized action`**

The transaction presented is not the one policy evaluated. A grant authorises
exactly one action. Do not mutate the prepared transaction between `authorize()`
and signing.

**`SIGNER_UNAVAILABLE: already been used to sign`**

A grant authorises one signature. Call `authorize()` again. If you are seeing
this on a retry, the first attempt may have produced a signature that reached the
network: reconcile before re-authorising, per `docs/runbook.md`.

**`The transaction fee parameters are outside the owner's gas policy`**

`gas` and `maxFeePerGas` are required on every EVM signing request, and bounded
by `policy.gas`. The defaults are generous; if you are hitting them, check
whether the fee estimate is wrong before raising the ceiling.

## Network and x402 errors

**`POLICY_DENIED: Refusing to request ...: the http: scheme is not allowed`**

Outbound requests are HTTPS only by default. For a local facilitator in
development, set `http.allowedSchemes` to include `http:` **and**
`http.allowPrivateNetworks: true`. Never do this for an agent exposed to
untrusted input: it is the exact configuration the SSRF guard exists to prevent.

**`the host resolves to a non-public address`**

The hostname resolved to loopback, RFC1918, link-local or another internal
range. If that is intended, `http.allowPrivateNetworks` is the explicit opt-in.
If it is not intended, something is trying to make your agent read internal
services.

**`the host is not in the configured allowlist`**

`http.allowedHosts` is set and this host is not on it. Use `.example.com` to
allow subdomains; a bare `example.com` matches only that exact host.

**`Refusing to follow more than 3 redirects`**

Raise `http.maxRedirects` if the endpoint genuinely needs more hops. Each hop is
re-checked against policy, so a longer chain is not less safe, only slower.

**`X402_CHALLENGE_INVALID`**

The server returned 402 without a usable `PAYMENT-REQUIRED` header, or the
challenge named a network, asset or facilitator your policy does not allow. Use
`x402.inspect()` to see the challenge and the policy decision without paying.

**`INSUFFICIENT_BALANCE`**

The balance preflight refused to sign an authorization that cannot settle. This
is a feature: an unaffordable authorization that reaches a facilitator is a
failed payment you still have to reconcile.

## Evidence and ProofRails

**`ZipLimitExceededError`**

The evidence bundle is outside the configured bounds. Legitimate bundles are far
below them. Treat an unexpected one as a hostile archive rather than raising the
limit.

**`Could not download the evidence bundle: Bundle exceeded the ... byte download limit`**

Same reasoning. `maxBundleBytes` is configurable on `VerifyEvidenceOptions` if
you genuinely have larger bundles.

## Getting help

Open an issue with the error message, the relevant part of your policy file with
secrets removed, and what you expected to happen. For anything that looks like a
security defect, use private vulnerability reporting instead (see `SECURITY.md`).
