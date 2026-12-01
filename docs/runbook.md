# Operations runbook

Procedures for operators running the runtime with real funds. The general rule:
a transaction that may have been signed is checked against the chain before
anything is retried.

## Before using real funds

1. Read [`verification.md`](verification.md) for what has and has not been
   tested.
2. Use a remote signer (for example the Turnkey adapter) with its own policy.
   A key in an environment variable is readable by any process running as the
   same user.
3. Set fee ceilings to match the agent's workload:
   `gas.maxTransactionFeeWei` and `xrpl.maxFeeDrops`. The defaults only bound
   extreme values.
4. Set `http.allowedHosts` to the endpoints the agent needs. When it is empty,
   any public host is allowed.
5. Set per-asset limits and a daily limit. These bound total loss; a
   per-transaction limit does not.
6. Confirm the store is durable. If `node:sqlite` cannot be loaded, the runtime
   logs a warning at startup and uses an in-memory store, and daily limits reset
   on every restart.

## `reconcile`

```bash
npx flare-agent reconcile
```

`reconcile` checks every open record against the chain and prints one outcome
per record:

| Record | Check | Outcome |
|---|---|---|
| EVM, never signed | No signed transaction stored and signing never started | `released` |
| EVM, signing started but no signed transaction stored | None possible | `unknown` |
| EVM, signed | Receipt found | `confirmed` (success) or `released` (reverted) |
| EVM, signed | No receipt; account nonce already used | `unknown`: check another RPC node |
| EVM, signed | No receipt; nonce not used | The stored signed bytes are broadcast again (`rebroadcast`) |
| XRPL, no transaction hash | Never submitted | `released` |
| XRPL, submitted | `tx` lookup over the recorded ledger range | `confirmed` if validated as successful; `released` if validated as failed, or if the ledger reports it absent and the validated ledger is past its `LastLedgerSequence`; otherwise left open |
| x402 | EIP-3009 `authorizationState` for the nonce | `settled` if the nonce is used; `expired_unused` if unused and past `validBefore`; otherwise left open |

Records with outcome `unknown` stay open and continue to block the same action.
Resolve them by checking a block explorer or a second RPC node.

`flare_status` (MCP) lists open records under `openActions`, with the
idempotency key, action type, state, transaction hash and creation time.

## `RECONCILIATION_REQUIRED`

Raised in these cases:

- **The idempotency key is already in use.** A record with this key is not
  released or failed. `details.match` is `idempotency_key`.
- **The same action is still open.** A previous attempt of this action (same
  action hash and type) is `reserved` or `submitted` under another key.
  `details.match` is `same_action` and `details.existingIdempotencyKey` names
  the earlier record. Run `reconcile`. If the earlier attempt confirmed, the
  action has already happened.
- **Too many signed actions are unsettled.** The wallet refuses new signatures
  while more than `maxOutstandingSignedGrants` (512 by default) signed grants
  are unsettled. Run
  `reconcile`. If this recurs, application code is probably not calling
  `settle()` or `release()` on an error path.
- **A workflow step was interrupted.** See [Workflows](#workflows).

Do not delete the store to clear this error. The store is the only record of
what may have been signed.

## `X402_RECONCILIATION_REQUIRED`

The payment authorization was signed and may have reached the facilitator.

1. List payments:
   ```bash
   npx flare-agent x402 payments
   ```
2. Run `npx flare-agent reconcile`. An EIP-3009 nonce can be used once, so the
   payment either settled or did not.
3. A payment reported `expired_unused` can no longer settle. Only then is it
   safe to make a new payment for the same resource.

Do not retry the original request.

## Workflows

```bash
npx flare-agent workflows list --status needs_reconciliation
npx flare-agent workflows show <id>
```

Find the step that is `running`, check its outcome on the relevant chain, and
resolve it:

```ts
await runtime.workflows.resolveStep(workflowId, stepIndex, {
  status: 'completed',
  result: { hash: '…', reconciledBy: 'owner' },
});
```

Use `status: 'failed'` only after confirming that the step did not take effect.

## Key compromise

1. Stop the runtime.
2. Move the remaining balance to a safe address with a tool other than this
   runtime.
3. Replace the signer. For a development signer, generate a new key. For a
   custody provider, revoke the session and issue new credentials.
4. Review the audit log for the exposure period:
   ```bash
   npx flare-agent audit --limit 500
   ```
   Audit records are redacted and contain no key material.
5. If the compromise was caused by this software, report it as described in
   [`SECURITY.md`](../SECURITY.md).

## Rollback

The runtime is a library. To roll back, install the previous version:

```bash
npm install flare-agent-runtime@<version>
```

The SQLite schema is additive within 0.1.x, so an older version can read a store
written by a newer one. A release that changes the schema will say so in
`CHANGELOG.md`.

A rollback can restore a less strict default. `CHANGELOG.md` lists every change
to a default under **Security defaults**. Before rolling back across such a
change, set the value explicitly in the policy file.

## Verifying an installed release

```bash
npm view flare-agent-runtime@<version> dist.integrity
npm audit signatures
```

Releases are published from a tagged commit by GitHub Actions with npm
provenance. A version without provenance was not published by the release
workflow.

## Monitoring

The runtime does not send alerts. Signals to monitor in logs and the store:

| Signal | Meaning |
|---|---|
| `RECONCILIATION_REQUIRED` | Signed actions are not being settled |
| Growing `openActions` | The same problem, before the limit is reached |
| Records in `submitted` past their expiry | Broadcasts are not confirming |
| `node:sqlite` fallback warning at startup | Limits are not persisted |
| Sudden rise in `POLICY_DENIED` | The agent's behaviour or the policy changed |
| `SIGNER_UNAVAILABLE` mentioning an envelope or fee | Transactions are being presented outside the policy |

## Operator responsibilities

The runtime does not monitor the chain, retry failed broadcasts on its own,
move balances, rotate keys or send alerts. It refuses actions outside the policy
and records what it did.
