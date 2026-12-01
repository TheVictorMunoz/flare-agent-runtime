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
```

Each action carries the fields policy needs. `contract_call` carries the decoded
`signature` and `selector` with the raw `data`, so policy can allow specific
methods on a contract rather than the whole contract.

Raw calldata is decoded where possible. Calldata that cannot be decoded is
marked `undecodable` and denied unless `contracts.allowUndecodable: true`.

## Action hash

`actions/hash.ts` computes the hash that binds an approval to an action:

- canonical JSON with recursively sorted keys;
- EVM addresses lowercased;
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
request -> 402 -> decode PAYMENT-REQUIRED -> select option -> structural validation
        -> normalize to x402_payment -> policy -> balance check
        -> build EIP-3009 authorization -> store -> sign -> retry request
        -> decode PAYMENT-RESPONSE -> store settlement -> audit
```

The authorization is stored before the signed request is sent, so a lost
response can be reconciled by nonce.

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
