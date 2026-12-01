# Security policy

## Audit status

This software has not been audited by an independent security firm.

The signer boundary was reviewed internally in two adversarial rounds and one
production-readiness review. Seventeen defects were found and fixed, each with a
regression test in `tests/attack/`. A test campaign in October 2026 added
cross-process concurrency tests, policy fuzzing, x402 fault injection,
interrupted broadcasts and live runs. Records are in
[`docs/reviews/`](docs/reviews).

[`docs/verification.md`](docs/verification.md) lists what has been tested on
live networks and what has not.

## Reporting a vulnerability

Use GitHub private vulnerability reporting: open a draft advisory from the
[Security tab](https://github.com/TheVictorMunoz/flare-agent-runtime/security/advisories/new).
Do not open a public issue for a security defect.

Include what you were able to do, how to reproduce it, and which statement in
[`docs/security.md`](docs/security.md) or
[`docs/threat-model.md`](docs/threat-model.md) it contradicts. A failing test is
the most useful form.

Response targets: acknowledgement within 3 working days and an assessment
within 10. For a valid report we will agree a disclosure date with you, credit
you unless you prefer otherwise, and publish an advisory with the fix. The
project has one maintainer and no on-call rotation.

## Scope

In scope:

- signing without a valid grant, or any bypass of `AgentWallet.authorize()`;
- reaching a signer through prototype manipulation, serialization,
  `structuredClone`, the MCP server, tool registration or any exported API;
- changing the policy at runtime;
- key material in logs, audit records or tool output;
- a duplicate payment, or a repeated value-moving action;
- an approval that authorizes an action other than the one approved;
- a bypass of the outbound URL policy.

Out of scope (see [`docs/threat-model.md`](docs/threat-model.md)):

- code execution on the host, including reading keys from the process
  environment;
- compromise of a custody provider;
- a malicious RPC endpoint;
- chain reorganisations deeper than the configured confirmation depth;
- the content of the owner's policy.

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x | Yes |

Only the latest release receives fixes. There are no backports.

Before 1.0, a minor version may change exported APIs. Security defaults (fee
ceilings, URL policy, `allowPrivateNetworks`, contract deny-by-default and the
approval gate) are not loosened without a minor version bump and an entry under
**Security defaults** in [`CHANGELOG.md`](CHANGELOG.md).
