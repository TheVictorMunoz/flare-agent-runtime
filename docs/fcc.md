# Flare Confidential Compute

Flare Confidential Compute (FCC) is not a supported integration in this
release.

## Status

| Item | State |
|---|---|
| FCC adapter | Experimental, exported from `flare-agent-runtime/experimental`. No compatibility guarantee; may change or be removed in a minor release |
| MCP tools | None |
| `fcc` policy section | `enabled: false` by default |
| Protocol Managed Wallets (PMW) | No adapter. The `ExternalChainSigner` interface in `src/signers/types.ts` is the extension point |
| Live testing | None. The adapter has been tested only against an in-process fake proxy |

## Reasons

Support was paused on 2026-09-29. At that time:

- FCC was not deployed on Flare mainnet.
- Contract source and an audit were not published.
- The adapter's default invocation route did not match the deployed Coston2
  proxies: `GET /info` was correct, but invocation uses `POST /direct`
  (authenticated) rather than the assumed `POST /invoke`. `DEFAULT_ROUTES` in
  `src/fcc/adapter.ts` has not been corrected.

Support will be reconsidered when FCC is deployed on mainnet with a documented
proxy API.

## Experimental adapter

The adapter submits an invocation to a TEE proxy, polls for the result, and
registers the extension as a tool:

```ts
import { FccAdapter, createFccTool } from 'flare-agent-runtime/experimental';
```

Properties of the current implementation:

- A paid extension (`paid: true`) must be given an x402 client, and its
  payments go through the same policy as any x402 payment. Creating a paid
  adapter without one throws.
- The `fcc_invoke` action records the SHA-256 digest of the canonical request
  payload, not the payload.
- A polling timeout raises `FccInvocationError` with
  `recommendedNextAction: 'wait'`; a failed result raises it with
  `'change_plan'`.
- Attestation data returned by the proxy is passed through and not validated.

Policy, when enabled:

```yaml
fcc:
  enabled: true
  allowedExtensions: [weather]
  allowedDomains: [tee-proxy.example.com]
```

## Example

```bash
npm run example:fcc
```

Runs against an in-process fake proxy.
