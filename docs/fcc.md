# Flare Confidential Compute

> **PAUSED 2026-09-29.** FCC and PMW are no longer supported integrations of
> this runtime. The adapter moved to `flare-agent-runtime/experimental`, which
> carries no compatibility promise, and its three MCP tools were removed.
>
> Why: FCC is still moving upstream. It is not deployed on Flare mainnet
> (activation is the constant `FCC_FAR_FUTURE_REWARD_EPOCH`), contract source is
> not public, no audit is published, `flare-specs` is pre-audit and roughly two
> months behind the implementation, and the cosigner gate is inert on both
> testnets. A live probe on 2026-09-29 of `tee-proxy-coston2-1.flare.rocks` and
> `tee-proxy-coston2-transfers.flare.rocks` found the adapter's assumed
> `GET /info` correct and its assumed `POST /invoke` absent on both; the
> invocation route is `POST /direct`, which answers 401 without credentials.
>
> Everything below describes the paused shape. `DEFAULT_ROUTES` is deliberately
> left wrong, as evidence of what a guessed route table costs. Restarting this
> work starts with correcting it. See the I3 entry in `pre-trust-review.md`.



## What this is and is not

FCC is **not** rebuilt here. This runtime provides a generic adapter so an agent
can use FCC-backed capabilities through a safe tool interface, and so third-party
extensions can register as tools without modifying the core.

## How FCC is structured

Flare Confidential Compute extends Flare with Trusted Execution Environments,
providing secure off-chain computation, cross-chain transaction signing through
Protocol Managed Wallets, and fast data attestation.

Applications are organised as **Flare Compute Extensions**: isolated
functionalities on TEE machines. Each extension declares supported code versions
(Docker image hashes) and registered TEE machines, attested on chain through FDC.

Each deployment has two parts:

- a **TEE machine** — a confidential VM, not publicly reachable;
- a **TEE proxy** — publicly reachable, managing queues and results.

The adapter talks to the proxy. It has no opinion about attestation policy and
does not interpret attestation material; it passes it through so a caller can
apply its own rules.

## The adapter

Generalised from the pattern in
[`flare-foundation/fce-weather-insurance-x402-agent`](https://github.com/flare-foundation/fce-weather-insurance-x402-agent):
submit an invocation, get a handle, poll until a result or an error, surface both
clearly. The insurance application itself is deliberately not reproduced.

```ts
const adapter = runtime.registerFccExtension({
  extension: 'weather',
  baseUrl: 'https://tee-proxy.example.com',
  paid: false,
  toolName: 'weather_lookup',
  description: 'TEE-backed weather lookup for a coordinate',
  method: 'forecast',
  inputSchema: {
    type: 'object',
    properties: { lat: { type: 'number' }, lon: { type: 'number' } },
    required: ['lat', 'lon'],
  },
});

await adapter.getExtensionInfo();
const invocation = await adapter.invoke('forecast', { lat: 46.05, lon: 14.51 });
const result     = await adapter.waitForResult(invocation.requestId);
```

Or through the registry, which is what an agent sees:

```ts
await runtime.callTool('weather_lookup', { lat: 46.05, lon: 14.51 });
```

Default routes are `/info`, `/invoke` and `/result/{requestId}`; override them
with `routes` if your proxy differs.

## Payment goes through policy

If a proxy is x402-gated, set `paid: true` and the adapter routes the call through
`X402Client`. The payment is normalized, policy-checked, persisted and audited
exactly like any other payment.

Confidential compute is **not** an exemption. Constructing a paid adapter without
an x402 client throws, so the bypass cannot be created by accident:

```
FCC extension weather is marked paid but no x402 client was supplied.
A paid FCC call must go through runtime payment policy.
```

Tested: a paid extension whose challenge exceeds `x402.maxPaymentUsd` is refused
with zero signatures.

## Confidential payloads stay confidential

The normalized `fcc_invoke` action carries the **SHA-256 digest** of the
canonicalized request payload, never the payload:

```ts
{
  type: 'fcc_invoke',
  extension: 'weather',
  method: 'forecast',
  endpoint: 'https://tee-proxy.example.com/invoke',
  domainName: 'tee-proxy.example.com',
  payloadHash: '0xbfd22e27eecddf0f874bd156723cd64c0b8eabd178324e9c169b529d903a0d83',
  paid: false,
}
```

The audit record binds the request without disclosing it. Tested: a payload
containing `secret-12345` produces an action whose serialisation does not contain
that string.

## Result lifecycle

```
invoke   -> requestId
poll     -> pending | completed | failed
```

`waitForResult` polls with bounded exponential backoff.

- `failed` raises `FccInvocationError` with `recommendedNextAction: 'change_plan'`
  and the proxy's reason.
- A polling timeout raises `FccInvocationError` with
  `recommendedNextAction: 'wait'` and a message saying to poll again **rather than
  re-invoking** — re-invoking would submit a second request, and for a paid
  extension that means paying twice.

## Policy

```yaml
fcc:
  enabled: true
  allowedExtensions: [weather]
  allowedDomains: [tee-proxy.example.com]
```

Both lists are empty by default, meaning unrestricted. Set them when you have more
than one extension registered.

## Protocol Managed Wallets

PMW is the FCC capability for programmable assembly and signing of transactions on
external chains (XRPL, BTC) through smart-contract calls on Flare. It is the
natural future home for external-chain signing in this runtime.

**No PMW adapter is shipped, and none is faked.** At the time of this build PMW is
documented as part of FCC but is not available as a stable public integration with
addresses, ABIs and a request lifecycle an SDK could target without guessing.

What exists instead is the smallest clean interface needed so a PMW adapter can
later become another signer without redesigning anything:

```ts
export interface ExternalChainSigner {
  readonly kind: string;
  readonly chain: 'xrpl' | 'btc' | 'doge';
  getAddress(): Promise<string>;
  requestSignature(payload: { unsignedTx: Record<string, unknown> }): Promise<{ requestId: string }>;
  getSignature(requestId: string): Promise<{ status: 'pending' | 'signed' | 'failed'; txBlob?: string }>;
}
```

`src/signers/types.ts`. Nothing in the runtime depends on it being implemented.

When PMW becomes publicly integrable, the work is: implement that interface, and
register it the way `XrplSigner` is registered. The policy path, the spend ledger,
the approval flow and the workflow engine need no changes, because they operate on
normalized actions rather than on signing mechanics.

### Status

| Item | State |
|---|---|
| Generic FCC adapter | Implemented, tested against mocks |
| Extension registration as tools | Implemented, tested |
| Paid extension through x402 policy | Implemented, tested |
| Payload confidentiality in audit | Implemented, tested |
| Result polling and error surfacing | Implemented, tested |
| Live run against a real TEE proxy | **Not done** — no proxy available |
| PMW adapter | **Awaiting upstream availability** — interface only |
| TEE attestation validation | **Out of scope** — passed through, not interpreted |

## Running the example

```bash
npm run example:fcc
```

Uses an in-process fake proxy, so it needs no infrastructure. Point
`FCC_PROXY_URL` at a real extension proxy to use one.
