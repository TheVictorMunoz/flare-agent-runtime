# ProofRails

ProofRails produces receipts and signed evidence bundles for payments, and
anchors the bundle hash on Flare. The integration is optional.

When enabled, the runtime records ProofRails receipt metadata returned with an
x402 settlement, polls receipts, and verifies evidence bundles.

## Configuration

```bash
export PROOFRAILS_API_KEY=…    # required only for write routes
```

```ts
const runtime = await createFlareAgentRuntime({
  network: 'coston2',
  policy: './agent-policy.yaml',
  proofrails: { enabled: true },
});
```

```bash
npx flare-agent proofrails receipt <id>
npx flare-agent proofrails wait <id>
npx flare-agent proofrails verify <id>
```

Keep API keys on a server or in a secret manager, not in browser code or a
prompt.

## Routes

| Route | Auth | Purpose |
|---|---|---|
| `GET /v1/health` | none | Service health |
| `POST /v1/iso/record-tip` | `X-API-Key` | Record a payment made outside x402 |
| `GET /v1/iso/receipts/{rid}` | none | Receipt state |
| `GET /v1/iso/messages/{rid}` | none | Generated artifacts |
| `GET /v1/iso/events/{rid}` | none | Receipt event history |
| `GET /v1/anchors/{rid}` | none | Anchor records |
| `POST /v1/iso/verify` | none | Hosted verification |

Receipt lookup, artifact download and verification do not need a key.

`ProofRailsClient` refuses HTTP redirects, so `X-API-Key` is never sent to
another origin, and reads JSON responses up to `maxResponseBytes` (default
1 MiB).

## Receipt states

```
pending          keep polling
awaiting_anchor  keep polling
anchored         complete
failed           stop and escalate
```

A receipt is complete only when it is `anchored` and its `bundle_hash` matches
the `EvidenceAnchored` event in `flare_txid`. Anchoring can take several minutes.

```ts
const receipt = await runtime.proofrails.waitForReceipt(receiptId, {
  timeoutMs: 300_000,
  onPoll: (state, attempt) => console.log(attempt, state.status),
});
```

Polling uses bounded exponential backoff. A timeout raises
`ProofRailsTimeoutError` with `recommendedNextAction: 'wait'`; the receipt may
still complete.

## Link from x402

When the `PAYMENT-RESPONSE` header of an x402 settlement includes a receipt
reference, `runtime.x402.fetch()` stores:

- the payment transaction hash;
- the EIP-3009 authorization nonce;
- the receipt ID, receipt URL and verifier URL;
- the business reference;
- the processing state.

ProofRails deduplicates on `(chain, tip_tx_hash)` and on `reference`. A retry
with the same values returns the original receipt.

## Evidence verification

```ts
const verification = await runtime.verifyEvidence(receiptId);

// Bind the receipt to a known payment:
const bound = await runtime.verifyEvidence(receiptId, {
  expectedTransactionHash: '0x…', // the settlement transaction
});
```

The runtime performs each check itself:

| Check | Establishes |
|---|---|
| `receipt_retrieved` | The receipt exists and its state was read |
| `receipt_anchored` | The status is `anchored` |
| `bundle_downloaded` | The `evidence.zip` was downloaded |
| `bundle_hash_matches_receipt` | The SHA-256 of the ZIP equals the receipt's `bundle_hash` |
| `manifest_inventory` | Every manifest entry has a matching SHA-256 and size, and every archive file other than `manifest.json`, `manifest.sig` and `public_key.pem` is listed |
| `manifest_signature` | `manifest.sig` verifies against `public_key.pem` (Ed25519). A missing signature or key fails |
| `bundle_receipt_id` | `manifest.json` and `receipt.json` name the requested receipt |
| `receipt_matches_payment` | `tip_tx_hash` in the signed bundle equals `expectedTransactionHash`. `skipped` when no hash is given |
| `onchain_anchor` | An `EvidenceAnchored` event from the pinned contract in `flare_txid`, on chain 14, committed the same hash |

Each check is `pass`, `fail` or `skipped`. `verified` is true only if no check
fails and `receipt_anchored`, `bundle_hash_matches_receipt`,
`manifest_inventory`, `manifest_signature` and `onchain_anchor` pass, plus
`receipt_matches_payment` when `expectedTransactionHash` is given. A skipped
check does not count as a pass, so an unsigned bundle is never `verified`.

The result includes a `scope` statement:

> A passing result establishes that the served evidence.zip hashes to the value
> the receipt reports, that every archive file is listed in the manifest with a
> matching SHA-256 and size, that the bundled key signed the manifest, and that
> the same hash was committed by an EvidenceAnchored event from the pinned
> EvidenceAnchor contract 0x235f83a74fc9D759D648eC533d2c06712F3Ca5EA on Flare
> mainnet. It does not establish that any statement inside the bundle is true,
> who controls the signing key, that the payer was authorised, which payment the
> receipt records, or that the record satisfies any accounting, tax or
> regulatory requirement.

With `expectedTransactionHash`, the statement adds that the bundle records the
expected payment transaction and drops "which payment the receipt records".
Include this qualification when reporting a result to users.

The MCP tool `proofrails_verify` takes only `receiptId`, so it does not bind a
receipt to a payment. The key that signs the bundle is carried in the bundle and
is not pinned.

The bundle is downloaded only if `bundle_url` is on the ProofRails API origin
(scheme, host and port), and redirects are not followed; otherwise
`bundle_downloaded` fails. The ZIP reader is implemented in
`src/proofrails/zip.ts`, with limits on size and entry count. Archives that
exceed them raise `ZipLimitExceededError`. It refuses duplicate entry names, a
local header name that differs from the central directory name, empty names,
NUL bytes, absolute paths, drive letters and `..` segments; an archive refused
this way fails `manifest_inventory`.

## Contracts

The `EvidenceAnchor` address and chain 14 are pinned in the source
(`EVIDENCE_ANCHOR_ADDRESS`, `EVIDENCE_ANCHOR_CHAIN_ID`). The anchor RPC is
`VerifyEvidenceOptions.anchorRpcUrl` or, without it, the public Flare RPC. The
runtime passes its Flare mainnet RPC as `anchorRpcUrl`. The RPC must report
`eth_chainId` 14 before any receipt is read, and a reverted anchor transaction
fails.

`https://docs.proofrails.com/contracts.json` is read only as a cross-check,
without following redirects, with a 64 KiB cap and a 15 s timeout. If it lists a
different chain-14 address, `onchain_anchor` fails and the RPC is not called. If
it cannot be read, the pinned address is used and the check detail says so. The
registry's `rpc_url` is not used.

Flare mainnet (chain 14), as published:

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

## Hosted x402 endpoints

| Property | Value |
|---|---|
| Network | Flare mainnet, `eip155:14` |
| Asset | USD₮0, 6 decimals |
| Amount | `1000` base units (0.001 USD₮0) |
| Scheme | `exact`, EIP-3009 `TransferWithAuthorization` |
| Settlement | Submitted by the server through `X402Facilitator` |

A successful request is a settled payment and cannot be reversed. The
development signer refuses chain 14 unless `FLARE_AGENT_ALLOW_MAINNET=true`.

## Wire format details

Observed on Flare mainnet and handled by the runtime:

| Item | Behaviour | Handling |
|---|---|---|
| Authorization signature | The facilitator reverts with `ECRecover: invalid signature 'v' value` if only the packed `signature` is sent | `v`, `r` and `s` are also sent inside the authorization object. Set `signatureComponents: 'omit'` on `X402Client` to send the reference shape only |
| Receipt reference in `PAYMENT-RESPONSE` | Sent as `receipt_id`, `receipt_url`, `verify_url` (snake_case) | Read alongside camelCase names and `extra` |
| `flare_txid` | 64 hex characters without `0x` | Normalized; a value that is not a hash fails without a chain call |
| `public_key.pem` | A bare 32-byte key, base64, under `BEGIN ED25519 PUBLIC KEY` | Wrapped as SPKI; a key that is not Ed25519 is refused |
| Artifact URLs | Returned as paths (`/files/{rid}/evidence.zip`) | Resolved against the API base URL by `resolveArtifactUrl` |

Example authorization sent by the runtime:

```jsonc
{
  "x402Version": 2,
  "resource": { "url": "/premium_fx_lookup" },
  "accepted": { /* the selected challenge option */ },
  "payload": {
    "authorization": {
      "from": "0x…", "to": "0x…", "value": "1000",
      "validAfter": "0", "validBefore": "…", "nonce": "0x…",
      "v": 28, "r": "0x…", "s": "0x…"
    },
    "signature": "0x…"
  }
}
```

## Service scope

As stated by ProofRails:

- The facilitator settles payments for ProofRails' own APIs. It is not a
  general-purpose facilitator for other merchants.
- Artifacts are ISO 20022-style, without a certification claim.
- Anchoring proves the integrity and time of a hash, not the truth or legal
  sufficiency of its content.
- Base USDC and native FLR adapters are experimental.
- Automatic retry after signing or after an uncertain settlement is not
  supported.

## Testing

`tests/live/x402-mainnet.test.ts` pays 0.001 USD₮0 per run and covers the
complete cycle: payment, receipt polling to `anchored`, and evidence
verification. `tests/live/proofrails.test.ts` covers health, contract
resolution and verification of an existing receipt (`PROOFRAILS_RECEIPT_ID`)
without paying.

For development without hosted credentials, ProofRails documents a local Docker
stack: <https://docs.proofrails.com/guides/local-development>.
