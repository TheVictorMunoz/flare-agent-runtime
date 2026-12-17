# Architecture

## Pipeline

Every operation that moves value follows the same sequence. A caller cannot
reorder or skip steps.

```
        caller intent (agent, script or CLI)
                          |
                    [ normalize ]      actions/normalize.ts
                          |            structured action + action hash
                    [ validate  ]      shape, ranges, decodability
                          |
                    [ simulate  ]      flare/executor.ts (EVM writes)
                          |            static call + gas estimate
                    [  policy   ]      policy/engine.ts
                          |            ALLOW | DENY | REQUIRE_APPROVAL
              +-----------+-----------+
              |           |           |
            DENY   REQUIRE_APPROVAL  ALLOW
              |           |           |
            stop        stop          |     no reservation, no signature
                     (approval        |
                      recorded)       |
                          |           |
                   owner approves     |
                          |           |
                   recheck hash       |
                          +-----------+
                                      |
                              [ reserve limits ]   persistence, atomic
                                      |
                              [     sign      ]    wallet/agent-wallet.ts
                                      |            requires a grant
                              [   broadcast   ]
                                      |
                              [   reconcile   ]
                                      |
                              [     audit     ]
```

## Modules

```
src/
  core/            errors, types, canonical JSON, redaction, logging, clock, audit
  actions/         the AgentAction union, normalization, action hashing
  policy/          schema, loader, engine, approvals, price resolvers
  persistence/     store interface, accounting arithmetic, memory and SQLite adapters
  wallet/          AgentWallet, the only route to a signer
  signers/         EvmSigner and XrplSigner interfaces, development signers, Turnkey
  flare/           chains, contract registry, client, FTSO, executor
  x402/            wire types, header codecs, challenge normalization, client
  proofrails/      API client, evidence verification, ZIP reader
  xrpl/            client, payment preparation, final-outcome lookup
  smart-accounts/  MasterAccountController reads, memo instruction encoding
  fassets/         AssetManager discovery, minting and redemption preparation
  fcc/             experimental TEE proxy adapter (not supported)
  delegation/      delegated execution: grant reads, codec, unsigned user transactions
  tools/           tool registry with risk classification
  workflow/        persisted cross-chain workflow engine
  mcp/             MCP server (agent interface)
  cli/             owner CLI
  runtime.ts       assembly
```

Dependencies point inward. `policy/` has no RPC code, `flare/` has no approval
code, and `core/` depends only on Node.

## Signer access

`AgentWallet` holds signers in private class fields (`#evmSigner`,
`#xrplSigner`) with no accessor.

The signing methods take an `AuthorizationGrant`. Grants are kept in a private
`Set` and checked by object identity:

```ts
private assertGrant(grant: AuthorizationGrant): void {
  if (!this.#liveGrants.has(grant)) {
    throw new SignerUnavailableError(
      'Signing was attempted without a valid authorization grant from this wallet.',
    );
  }
}
```

An object literal with the same fields is rejected. Only `authorize()` creates
grants, and `authorize()` runs the policy engine, the approval check and the
spend reservation. Each signing method also re-derives the expected transaction
from `grant.action` and refuses a request that does not match it. `settle()` and
`release()` retire the grant, so a grant signs at most once.

## Actions

The action union in `actions/types.ts`:

```
native_transfer  token_transfer  token_approve  contract_call
vault_deposit    vault_withdraw  vault_redeem
x402_payment     xrpl_payment
fasset_reserve_collateral  fasset_execute_minting  fasset_redeem
smart_account_execute      fcc_invoke
delegated_execute
```

Each action carries the fields policy needs. `contract_call` carries the decoded
`signature` and `selector` with the raw `data`, so policy can allow specific
methods on a contract rather than the whole contract.

Raw calldata is decoded where possible. A selector defined by the built-in ABI
(ERC-20, ERC-4626, Flare protocol contracts) is decoded only with the built-in
fragment; a caller ABI is used only for other selectors. Receivers
(`beneficiaries`) and the owners whose holdings a call spends (`owners`) are
derived from the calldata by selector. Calldata that cannot be decoded is
marked `undecodable` and denied unless `contracts.allowUndecodable: true`.

Raw ERC-4626 calldata on a vault listed in `contracts.allow` becomes a typed
vault action, priced with the asset and decimals read from chain. `mint` stays
a `contract_call`, because its amount is in shares.

`delegated_execute` is one execution under a user's on-chain grant (see
[`delegation.md`](delegation.md)). `runtime.delegations` builds it; it has no
execution path of its own. `assertActionConsistent` binds it to its calldata, the
runtime reads the grant into the evaluation context, and the engine applies the
asset, recipient, contract and spending rules to the token that moves.

## Action hash

`actions/hash.ts` computes the hash that binds an approval to an action:

- canonical JSON with recursively sorted keys;
- every `0x` hex string lowercased (addresses, calldata, selectors, hashes);
- amounts with leading zeros or other non-canonical spellings rejected before
  hashing;
- bigints as decimal strings;
- `taskId` and `idempotencyKey` excluded, so relabelling an action does not
  change its hash.

Every field that affects what is signed is included: amount, recipient,
calldata, token, network, facilitator and endpoint.

## Spend accounting

Limit arithmetic is in `persistence/accounting.ts` and shared by both store
adapters. Atomicity is provided by the adapter:

- **SQLite** runs read, check and insert in a `BEGIN IMMEDIATE` transaction, so
  the write lock is taken before reading and concurrent processes serialize.
- **Memory** serializes through a promise-chain mutex.

Both adapters run the same test suite. USD amounts are integer micro-dollars
(`bigint`); no floating point is used in limit comparisons.

Spend record states: `proposed → reserved → submitted → confirmed`, plus
`failed` and `released`. `reserved`, `submitted` and `confirmed` count against
limits.

`Store.updateSpendState` returns `false` and writes nothing when a transition is
not allowed or a guard does not hold. `confirmed`, `failed` and `released` are
final, except `failed` or `released` to `confirmed` when the chain proves the
action landed (recorded as `meta.correctedFrom`). `submitted` never returns to
`reserved`. The wallet marks signing and submission with guarded updates, so an
execution whose reservation was released elsewhere stops with
`ReconciliationRequiredError` before it signs or submits.

A reservation is refused when another record with the same action hash and type
is `reserved` or `submitted`, whatever its idempotency key. x402 payments are
excluded from this rule because repeated identical payments to the same endpoint
are normal; they are protected by their nonce and idempotency key instead.

## Price resolution

```
ChainedPriceResolver
  ├── StaticPriceResolver   stablecoins, keyed by contract address
  ├── FtsoPriceResolver     FTSO v2, with a staleness bound
  └── NullPriceResolver     returns null
```

- A feed older than `maxAgeSeconds` resolves to `null`, and a USD limit with no
  price denies the action.
- Stablecoins are keyed by contract address. The token name in an x402
  challenge is not used for pricing.

`perAsset` unit limits need no price.

## x402

The x402 client is implemented in `x402/` so that the decision to pay is made by
policy, not by a fetch wrapper.

```
request -> (redirects, each checked) -> 402 from URL U
        -> decode PAYMENT-REQUIRED -> select option -> structural validation
        -> normalize to x402_payment for U -> policy -> balance check
        -> build EIP-3009 authorization -> store -> sign
        -> paid request to U, redirects refused
        -> decode PAYMENT-RESPONSE -> read body (bounded) -> store settlement -> audit
```

The authorization, the signing address and the spend id are stored before the
signed request is sent, so a lost response can be reconciled by nonce. Policy,
the stored endpoint and the action hash use U, the URL that returned the 402.
Any outcome after signing other than a 2xx with a readable `PAYMENT-RESPONSE`
and a body within `http.maxResponseBytes` sets the payment to `unknown` and
raises `X402ReconciliationRequiredError`.

The wire format matches `@x402/core` v2: base64 of UTF-8 JSON, the same
`PaymentPayload` shape (`x402Version`, `accepted`, `payload`, `resource`,
`extensions`), the same EIP-712 `TransferWithAuthorization` types and a 32-byte
hex nonce. By default the authorization also includes `v`, `r` and `s`, which
the ProofRails facilitator requires; set `signatureComponents: 'omit'` to send
the reference shape only.

## Reconciliation

A write that may have been signed is never marked failed without evidence.

- A failure before signing releases the reservation.
- A failure after signing keeps the reservation (`submitted`) and records the
  execution as `needs_reconciliation`.
- A reservation that never reached the signer is released by `reconcile` only
  once it is older than `inFlightLeaseMs` (10 minutes by default). Before that
  it is reported as `in_progress`.
- x402 authorizations are released only when the timestamp of the block the
  authorization state was read at is more than 120 seconds past `validBefore`.
- `runtime.reconcile()` (CLI: `flare-agent reconcile`) checks open records
  against the chain. EVM records are settled from their receipt. XRPL records
  are looked up with the `tx` method over the ledger range recorded at
  submission; a payment is released only when the ledger reports it absent and
  the validated ledger is past its `LastLedgerSequence`.
- `flare_status` lists open records under `openActions`.

## Workflows

A cross-chain operation is a persisted workflow of steps. Each value-moving step
has an idempotency key derived from `(workflowId, index, name)`, which is the
same across restarts.

A value-moving step that is interrupted stays `running` and the workflow moves
to `needs_reconciliation`. Running the workflow again raises
`ReconciliationRequiredError` until a `reconcile` hook or the owner resolves the
step.

## Interfaces

```
runtime.*          agent operations     exposed over MCP
runtime.owner.*    approve, reject      CLI only
```

The MCP server has no tool that changes policy, grants approvals, returns keys
or signs arbitrary bytes.

## Audit records

One record per action attempt: `actionId`, `taskId`, `actionType`,
`actionHash`, `createdAt`, `normalizedAction`, `policyDecision`,
`policyReasons`, `approvalId`, `simulation`, `signerAddress` (public address
only), `spendId`, `idempotencyKey`, `transactionHash`, `receipt`, `x402`,
`proofrails`, `workflowId`, `status`, `error`.

Records pass through `redact` before they are written. A failure to write an
audit record does not turn a settled payment into an error.
