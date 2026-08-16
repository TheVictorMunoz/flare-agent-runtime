# Operations runbook

For someone running this runtime with real value behind it. It covers the
situations where the correct action is not obvious and the wrong one loses money
or double-spends.

The single rule underneath all of it: **a signature that may have reached a
network is never assumed lost.** Every procedure here reconciles against the
chain before it retries anything.

## Before you put value behind it

1. Read `docs/pre-trust-review.md`. It lists what has been verified live, what
   is tested against mocks the author also wrote, and what has never been
   executed.
2. Tighten the fee ceilings. The defaults bound the catastrophic case, not the
   sensible one. An agent that only ever sends small payments should have
   `gas.maxTransactionFeeWei` and `xrpl.maxFeeDrops` set to match.
3. Set `http.allowedHosts`. Left empty, any public host is reachable. If your
   agent pays three known endpoints, name them.
4. Set spending limits per asset and a daily cumulative limit. These are the
   only controls that bound total loss rather than per-transaction loss.
5. Confirm persistence is durable. If `node:sqlite` cannot load, the runtime
   warns and falls back to memory, and cumulative limits then reset on restart.
   Check for that warning in your logs before trusting a daily cap.

## Incident: the runtime refuses to sign with `RECONCILIATION_REQUIRED`

**Meaning.** Too many grants have signed without being settled or released. This
is a deliberate stop, not a crash. The runtime will not add another outstanding
liability while existing ones are unaccounted for.

**Do not** restart the process to clear it. Restarting discards the in-memory
grant records and makes reconciliation harder, not easier.

1. List what is outstanding:
   ```
   npx flare-agent spend list --state reserved,submitted
   ```
   Or in process: `await wallet.outstandingSignedActions()`.
2. For each record with a `txHash`, look it up on chain. If it confirmed, settle
   it. If it is absent after the expiry window has passed, release it.
3. If a record has no `txHash`, the signature never reached broadcast. Release
   it.
4. Signing resumes as soon as the backlog is below the limit.

**Root cause is almost always caller code that stops calling `settle()` or
`release()` on an error path.** The limit surfaced the bug; it did not cause it.

## Incident: an x402 payment may or may not have gone through

**Meaning.** `X402_RECONCILIATION_REQUIRED`. The authorization was signed and may
have reached the facilitator.

**Never retry the request.** The client is built so this case does not pay twice,
and a manual retry defeats that.

1. Find the record by nonce or idempotency key:
   ```
   npx flare-agent x402 list --limit 20
   ```
2. Check the facilitator or the chain for a settlement carrying that nonce. An
   EIP-3009 nonce is single-use, so it either settled or it did not.
3. If it settled, mark the record confirmed. If it did not, and the
   authorization's `validBefore` has passed, it can never settle: release it.
4. Only if `validBefore` has passed and nothing settled is it safe to make a new
   payment for the same resource.

## Incident: a key is suspected compromised

1. Stop the runtime. Do not attempt a graceful drain.
2. Move remaining balance to a safe address using a tool that is not this
   runtime. Do not use a possibly compromised policy path to fix a compromise.
3. Rotate the signer. For a dev signer, generate a new key. For Turnkey or
   another custody provider, revoke the session and issue new credentials.
4. Read the audit log for the exposure window:
   ```
   npx flare-agent audit list --since <iso8601>
   ```
   Audit records are redacted, so they show what was done and not the secret.
5. If the compromise was through this software, report it as a vulnerability
   (see `SECURITY.md`).

## Rollback

The runtime is a library. Rolling back means pinning the previous version; there
is no server to redeploy and no migration to reverse.

```
npm install flare-agent-runtime@<previous>
```

**What is safe.** Code rollback is always safe. Nothing in a release rewrites
persisted state.

**What to check first.** The SQLite store is additive across 0.1.x, so an older
version reads a newer database. If a future release changes the schema, its
changelog entry will say so explicitly and this section will name the version.

**Rolling back across a security-defaults change is the case that needs
thought.** An older version may have a *weaker* default, which means rolling
back can silently widen what your agent may do. `CHANGELOG.md` lists every such
change under a "Security defaults" heading. If you are rolling back across one,
set the value explicitly in your policy file so the downgrade does not loosen it.

## Verifying a release you installed

```
npm view flare-agent-runtime@<version> dist.integrity
npm audit signatures
```

Published releases carry npm provenance, built from a tagged commit in GitHub
Actions. `npm audit signatures` checks it. A release without provenance did not
come from the release workflow and should not be trusted.

## Health checks worth alerting on

| Signal | Why it matters |
|---|---|
| Any `RECONCILIATION_REQUIRED` | Settlement has stopped happening; unbounded liability follows |
| `outstandingSignedActions()` count trending up | The same problem, before it trips the limit |
| Spend records stuck in `submitted` past the expiry window | Broadcasts are not confirming |
| The `node:sqlite` fallback warning at startup | Cumulative limits are not durable |
| `POLICY_DENIED` rate rising sharply | Either an agent is misbehaving or a policy change broke a legitimate path |
| Any `SIGNER_UNAVAILABLE` mentioning an envelope or fee | Something is presenting transactions the policy will not sign |

## What this runtime does not do for you

It does not monitor the chain, retry failed broadcasts, sweep balances, rotate
keys on a schedule, or alert anyone. It refuses unsafe actions and records what
it did. Everything above is an operator responsibility.
