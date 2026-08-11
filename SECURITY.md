# Security policy

## Audit status

**This software has not been audited by a third-party security firm.**

It has been through **two rounds of independent adversarial review**, in which a
reviewer was asked to break the signer boundary rather than to confirm it. Nine
defects were found across those rounds and all nine are fixed, each with a
regression test in `tests/attack/`. Findings and remediation are recorded in
`docs/b3-findings.md`.

That is meaningful assurance and it is not an audit. Adversarial review finds
what a reviewer thought to try; an audit is a systematic examination by a firm
that carries professional responsibility for the result. This is a wallet-policy
layer — it stands between an AI agent and a signer — so the difference is worth
stating plainly rather than blurring.

Use on Coston2 and XRPL testnet is well covered. Before putting material value
behind it on mainnet, read `docs/pre-trust-review.md`, which lists exactly what
has and has not been verified.

## What has and has not been verified

`docs/pre-trust-review.md` is the authoritative list. In short:

- **Verified live:** contract registry resolution and FTSO reads; signed EVM
  execution on Coston2 (native transfer, `WNat.deposit()`, ERC-20 transfer), each
  confirmed by reading the chain; a signed XRPL testnet payment confirmed on
  ledger; and one real USD₮0 x402 payment on Flare mainnet, with a duplicate
  request refused and the payer balance unchanged.
- **Tested against self-authored mocks only:** the x402 induced-failure paths — a
  connection dropped mid-settlement, a server-issued 409, a 5xx during settlement.
- **Never executed:** an FXRP mint end to end, contact with a real TEE proxy, a
  Turnkey session, and ProofRails evidence verification against a genuine bundle
  (the deployed endpoint returned no receipt reference; see `docs/proofrails.md`).

`docs/threat-model.md` uses "designed to prevent" rather than "prevented"
throughout, with a per-threat evidence level of Live, Test or Design. That
wording is deliberate: it lets you see which claims rest on a chain read, which
on a test, and which only on an argument about the code.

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
