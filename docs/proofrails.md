# ProofRails

Optional. The runtime works fully without it. When enabled, it connects x402
payments to receipts and evidence automatically.

Everything here was checked against the live machine-readable documentation on
**2026-08-10**: `llms.txt`, `llms-full.txt`, `.well-known/proofrails.json`,
`contracts.json` and `capabilities.json`. `app.proofrails.com/openapi.json` was
returning HTTP 502 at the time, so route names come from the documented API
reference rather than from the deployed spec. The docs are explicit that an agent
should fetch the OpenAPI and require the intended operation to exist before
relying on it — do that in production.

## What it produces

A payment plus a delivered resource become a receipt, an ISO 20022-style artifact
set, a signed evidence bundle, and an on-chain hash commitment.

## Routes used

| Route | Auth | Purpose |
|---|---|---|
| `GET /v1/health` | none | Service health |
| `POST /v1/iso/record-tip` | `X-API-Key` | Record a payment that already occurred |
| `GET /v1/iso/receipts/{rid}` | none | Receipt state |
| `GET /v1/iso/messages/{rid}` | none | Generated artifacts |
| `GET /v1/iso/events/{rid}` | none | Receipt event history |
| `GET /v1/anchors/{rid}` | none | Anchor records |
| `POST /v1/iso/verify` | none | Hosted verification |

Write and project-scoped routes need a project key. Receipt lookup, artifact
download and verification are public, so a receipt can be checked without handing
over a project credential.

Keep API keys on a server or in a secret manager. Not in browser JavaScript, and
not in a prompt.

## The state machine

```
pending          continue polling
awaiting_anchor  continue polling
anchored         complete
failed           stop and escalate
```

A hosted receipt is complete **only** at `anchored`, when its current
`bundle_hash` matches the `EvidenceAnchored` event in `flare_txid`.

```ts
const receipt = await runtime.proofrails.waitForReceipt(receiptId, {
  timeoutMs: 300_000,
  onPoll: (state, attempt) => console.log(attempt, state.status),
});
```

Bounded exponential backoff. There is no `/status` route and the runtime does not
invent one.

**A polling timeout is not a failure.** It returns `ProofRailsTimeoutError` with
`recommendedNextAction: 'wait'`. The receipt is still processing. Nothing about a
slow receipt justifies another payment, and the error message says so.

## Automatic connection from x402

When `runtime.x402.fetch()` sees receipt metadata in the `PAYMENT-RESPONSE`
header, it persists:

- payment transaction hash
- EIP-3009 authorization nonce
- receipt id
- receipt URL
- verifier URL
- business reference
- processing state

The nonce is the replay-protection key, and it is written **before** the signed
request leaves the process — which is what makes a lost response reconcilable.

## Deduplication and retries

ProofRails deduplicates on `(chain, tip_tx_hash)` and on `reference`. A retry
that reuses the original values returns the original receipt rather than creating
a second one. Choose references that are unique within your workflow, and reuse
them on retry.

## Verification

```ts
const verification = await runtime.verifyEvidence(receiptId);
```

The runtime performs each check itself rather than trusting a single boolean:

| Check | What it establishes |
|---|---|
| `receipt_retrieved` | The receipt exists and its state was read |
| `receipt_anchored` | Status is `anchored`; anything else is incomplete |
| `bundle_downloaded` | The served `evidence.zip` was fetched |
| `bundle_hash_matches_receipt` | SHA-256 of the served ZIP equals the reported `bundle_hash` |
| `manifest_inventory` | Every file in `manifest.json` matches the archive by hash and byte size |
| `manifest_signature` | `manifest.sig` verifies against `public_key.pem` under Ed25519 |
| `onchain_anchor` | An `EvidenceAnchored` event in `flare_txid` committed that same hash |

Each is `pass`, `fail` or **`skipped`**. A skipped check never counts toward a
pass, and all four substantive checks must actually pass for `verified: true`.

The result carries an explicit `scope`:

> A passing result establishes that the served `evidence.zip` hashes to the value
> the receipt reports, that the manifest inventory matches the archive bytes, that
> the bundled key signed the manifest, and that the same hash was committed by an
> `EvidenceAnchored` event on Flare. It does not establish that any statement
> inside the bundle is true, who controls the signing key, that the payer was
> authorised, or that the record satisfies any accounting, tax or regulatory
> requirement.

Report that qualification to users. "Verified" on its own overstates it.

The ZIP is read in-tree (`src/proofrails/zip.ts`) rather than through an archive
dependency — a security-sensitive package should not grow its attack surface to
open a file.

## Contracts

Resolved at runtime from `https://docs.proofrails.com/contracts.json`. The
constant in the source is only a fallback and the verifier reports which source
was used.

As published on 2026-08-10, Flare mainnet (chain 14):

| | |
|---|---|
| `EvidenceAnchor` | `0x235f83a74fc9D759D648eC533d2c06712F3Ca5EA` |
| `X402Facilitator` | `0xa78F15ee5a1Ff1D89F6AD782a5f9b81f7C2aA4aE` |
| USD₮0 | `0xe7cd86e13AC4309349F30B3435a9d337750fC82D` (6 decimals) |
| Hosted x402 recipient | `0x0A617D605a1010a74B8dA756E48D75bCef110ef4` |

```solidity
function anchorEvidence(bytes32 bundleHash) external;
event EvidenceAnchored(bytes32 bundleHash, address indexed sender, uint256 ts);
```

## The hosted x402 path spends real money

| Property | Value |
|---|---|
| Network | Flare mainnet, `eip155:14` |
| Asset | USD₮0, 6 decimals |
| Validated amount | `1000` base units = 0.001 USD₮0 |
| Scheme | `exact`, EIP-3009 `TransferWithAuthorization` |
| Settlement | Server-submitted through `X402Facilitator` |

A successful hosted request is an irreversible settlement of real value.

This runtime validates every field before signing, and the development signer
refuses chain 14 unless `FLARE_AGENT_ALLOW_MAINNET=true`. Both guards exist so
that spending real money is a deliberate act.

## What the hosted service actually sends

Verified against Flare mainnet on 2026-11-03 (`tests/live/x402-mainnet.test.ts`,
7/7, receipt `cd7361e1-843c-47fa-8ad9-0c5761fe0bb8`). Three wire details differ
from what the documentation suggests, and the runtime accepts each:

| Field | Sent as | Handling |
|---|---|---|
| Receipt reference in `PAYMENT-RESPONSE` | `receipt_id`, `receipt_url`, `verify_url` (snake_case) | Read alongside camelCase and `extra`; non-strings ignored |
| `flare_txid` on the receipt | 64 hex characters, no `0x` | Normalized; anything that is not a hash fails without a chain call |
| `public_key.pem` in the bundle | Bare 32-byte key, base64, under `BEGIN ED25519 PUBLIC KEY` | Wrapped as SPKI; a key that is not Ed25519 is refused |

Before 2026-10-22 the service sent no receipt reference at all, which is why the
2026-08-10 mainnet run verified the payment but no evidence.

## Boundaries ProofRails states about itself

Reproduced because integrations should not overstate them:

- ProofRails runs a facilitator for **its own** payment-gated APIs. It is **not** a
  generic public facilitator for unrelated merchant APIs.
- The artifacts are ISO 20022-**style**. There is no certification or institutional
  conformance claim.
- Anchoring proves integrity and timing of a committed hash. It does **not** prove
  offchain truth or legal sufficiency.
- Base USDC and native FLR adapters are experimental and not equivalent to the
  validated hosted Flare path.
- Automatic payment retry after signing or after an uncertain settlement outcome
  is explicitly warned against.

That last one is a design constraint this runtime implements rather than merely
documents. See `docs/threat-model.md` §7.

## Configuration

```bash
export PROOFRAILS_API_KEY=…    # only needed for write routes
```

```ts
const runtime = await createFlareAgentRuntime({
  network: 'coston2',
  policy: './agent-policy.yaml',
  proofrails: { enabled: true },
});
```

```bash
npm run cli -- proofrails receipt <id>
npm run cli -- proofrails wait <id>
npm run cli -- proofrails verify <id>
```

## Local development

ProofRails documents a local Docker stack (API, database, Redis, worker) with a
mock boundary, for development without hosted credentials or real value. See
`https://docs.proofrails.com/guides/local-development`.

## Interoperability findings from a live mainnet run

Both of these were found on 2026-08-10 by paying for real. Neither could have been
found against a mock.

### The facilitator needs split signature components

The x402 v2 reference client sends a packed 65-byte `signature` and nothing else.
Sending that alone makes the ProofRails facilitator revert:

```
settlement_failed:contract_revert:
  ("execution reverted: ECRecover: invalid signature 'v' value", ...)
```

The signature itself is correct. Verified against the chain: the EIP-712 domain
separator computed from the challenge's advertised domain (`USD₮0`, version `1`,
chain 14, verifyingContract = the token) equals the on-chain
`USDT0.DOMAIN_SEPARATOR()` exactly, and the signature recovers to the payer with
`v = 28`.

Settlement succeeds once `v`, `r` and `s` are included **inside the authorization
object**, alongside the packed signature:

```jsonc
{
  "x402Version": 2,
  "resource": { "url": "/premium_fx_lookup" },
  "accepted": { /* the challenge option */ },
  "payload": {
    "authorization": {
      "from": "0x…", "to": "0x…", "value": "1000",
      "validAfter": "0", "validBefore": "…", "nonce": "0x…",
      "v": 28, "r": "0x…", "s": "0x…"      // required by ProofRails
    },
    "signature": "0x…"                      // the standard packed field
  }
}
```

This runtime sends both by default. The components are derived from the
signature, so they add no information a recipient could not compute. Set
`signatureComponents: 'omit'` on `X402Client` to send the strict reference shape.

### Artifact URLs come back relative, not absolute

The documentation shows `bundle_url` as
`https://app.proofrails.com/files/{receipt_id}/evidence.zip`. The deployed API
returns `/files/{receipt_id}/evidence.zip` — a path. Passing that to `fetch`
throws, so any verifier that assumes the documented shape fails on every real
receipt. `resolveArtifactUrl` resolves either form against the API base.

### Receipts may stay pending for a long time

A receipt created on 2026-08-10 for a confirmed mainnet settlement was still
`pending` after 20 minutes, with no bundle hash, no anchor transaction and an
empty anchor list. `/v1/iso/events/{rid}` timed out. Treat `anchored` as
eventual, not prompt, and do not interpret a long `pending` as failure — the
runtime's polling deliberately reports a timeout as `wait`.

### The deployed endpoint returns no receipt reference

Documentation states the `PAYMENT-RESPONSE` header carries a receipt reference,
and the client example reads `payment.receiptId`. The deployed service returned:

```json
{ "success": true, "transaction": "0x…", "network": "eip155:14", "payer": "0x…" }
```

No `receiptId`, `receiptUrl` or `verifierUrl`. The runtime treats all three as
optional and records the payment regardless, but the automatic
payment-to-evidence linkage cannot happen without one. To attach evidence today,
register the payment explicitly with `POST /v1/iso/record-tip`, which needs a
project API key.

## Not live-tested here

The opt-in suite (`LIVE_PROOFRAILS_TESTS=true`) covers health and contract-registry
resolution, and verifies a receipt when `PROOFRAILS_RECEIPT_ID` names one. It does
**not** make a payment, because the hosted path spends real USD₮0. The full
payment-to-anchor cycle was exercised only against mocks in this build.
