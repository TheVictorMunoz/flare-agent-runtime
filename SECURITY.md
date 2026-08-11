# Security policy

## This software has not been audited

`flare-agent-runtime` is an unaudited prototype. It was written in a single
development pass and has had no independent security review.

It is a wallet-policy layer. Its entire purpose is to stand between an AI agent
and a signer, which means a defect in it is a defect in something load-bearing.
Please treat it accordingly.

**Do not use it with real funds** until the blocking items in
`docs/pre-trust-review.md` have been closed. Coston2 and XRPL testnet use is what
it has been built and exercised for.

## What has and has not been verified

`docs/pre-trust-review.md` is the authoritative list. In short:

- **Verified live:** contract registry resolution, FTSO reads, FAssets and Smart
  Account state reads, and a complete signed XRPL testnet payment under policy
  control with an on-ledger result.
- **Tested against self-authored mocks only:** the x402 payment flow, including
  the double-payment guarantee, and ProofRails receipt handling and evidence
  verification.
- **Never executed:** any EVM broadcast, any real x402 payment, any real
  ProofRails receipt, any FXRP mint, any contact with a real TEE proxy or Turnkey
  organisation.

The security documentation uses "designed to prevent" rather than "prevented"
throughout, deliberately. Nothing on those pages is a proven property.

## Reporting a vulnerability

Report privately rather than through a public issue.

Please include what you were able to do, how to reproduce it, and which claim in
`docs/security.md` or `docs/threat-model.md` it falsifies.

## The finding that matters most

The central claim is that **there is no route from arbitrary caller input to a
signer that bypasses `AgentWallet.authorize()`**.

It rests on private class fields and grants validated by object identity. If you
can reach `#evmSigner` or `#xrplSigner` — by prototype manipulation, serialisation
round-trips, `structuredClone`, the MCP surface, tool registration, or any
exported API — then the premise of this project is wrong.

That report would be more valuable than any other.

## Scope

**In scope:** any bypass of the policy gate; any path that signs without a valid
grant; any way to mutate policy at runtime; any leak of key material through logs,
audit records or tool output; any way to make the runtime pay twice or repeat a
value-moving action; any way to make an approval authorise an action it was not
granted for.

**Out of scope:** compromise of the host process; compromise of a custody
provider; a malicious RPC endpoint; chain reorganisations deeper than the
configured confirmation depth; whether an owner's own policy is sensible. These
are documented as out of scope in `docs/threat-model.md` and are not defects.

## Supported versions

Pre-1.0. Only the current `main` receives fixes. There is no backport policy and
no stability guarantee on any API.
