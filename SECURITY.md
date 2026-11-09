# Security policy

## Audit status

**This software has not been audited by a third-party security firm.**

It has been through **two rounds of adversarial review and one
production-readiness audit**, in each of which the reviewer's job was to break
the signer boundary rather than to confirm it. Seventeen defects were found
across those rounds and all seventeen are fixed, each with a regression test in
`tests/attack/`. Findings and remediation are recorded in `docs/b3-findings.md`.
A nine-task battle test followed in October 2026 (cross-process concurrency,
fuzzing, x402 fault injection, interrupted broadcasts, live testnet and mainnet
runs); its findings and fixes are in `docs/battle-test-findings.md`.

Two of them matter before you trust the count. The audit found a
High severity defect in the same XRPL signing method an earlier round had
already repaired, and one Medium defect that an earlier *fix* had introduced. A
subsequent pass over the audit's own remediations found three more. Each round
found real defects the previous round missed, which is the honest argument for
why a third-party audit would still be worth doing.

That is meaningful assurance and it is not an audit. Adversarial review finds
what a reviewer thought to try; an audit is a systematic examination by a firm
that carries professional responsibility for the result. This is a wallet-policy
layer (it stands between an AI agent and a signer), so the difference is worth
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
- **Tested against self-authored mocks only:** the x402 induced-failure paths: a
  connection dropped mid-settlement, a server-issued 409, a 5xx during settlement.
- **Never executed:** an FXRP mint end to end, contact with a real TEE proxy, a
  Turnkey session, and ProofRails evidence verification against a genuine bundle
  (the deployed endpoint returned no receipt reference; see `docs/proofrails.md`).

`docs/threat-model.md` uses "designed to prevent" rather than "prevented"
throughout, with a per-threat evidence level of Live, Test or Design. That
wording is deliberate: it lets you see which claims rest on a chain read, which
on a test, and which only on an argument about the code.

## Reporting a vulnerability

Use **GitHub private vulnerability reporting**: go to the
[Security tab](https://github.com/TheVictorMunoz/flare-agent-runtime/security/advisories/new)
and open a draft advisory. It is private to the maintainers, it does not require
an email address from you, and it gives us a place to work on a fix and a CVE
together before anything is public.

Do not open a public issue for a security defect.

Please include what you were able to do, how to reproduce it, and which claim in
`docs/security.md` or `docs/threat-model.md` it falsifies. A failing test against
this repository is the most useful form.

**What to expect.** Acknowledgement within 3 working days and an assessment
within 10. If a report is valid we will agree a disclosure date with you, credit
you unless you prefer otherwise, and publish the advisory alongside the fix. This
is a pre-1.0 project maintained by one person, so those are commitments about
attention and honesty, not a funded 24/7 response.

## The finding that matters most

The central claim is that **there is no route from arbitrary caller input to a
signer that bypasses `AgentWallet.authorize()`**.

It rests on private class fields and grants validated by object identity. If you
can reach `#evmSigner` or `#xrplSigner` by prototype manipulation, serialisation
round-trips, `structuredClone`, the MCP surface, tool registration, or any
exported API, then the premise of this project is wrong.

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

Pre-1.0. Only the latest published minor receives fixes, and only the current
`main` is developed. There is no backport policy.

| Version | Supported |
|---|---|
| 0.1.x | Yes |
| < 0.1 | No, never published |

**API stability.** Pre-1.0 means a minor version may change any exported
signature. What will not change silently is a *security default*: the fee
ceilings, the URL policy, `allowPrivateNetworks`, the contract deny-by-default
and the approval gate. Loosening any of those requires a minor bump and an entry
in `CHANGELOG.md` under a "Security defaults" heading, so an upgrade cannot
quietly widen what your agent may do.
