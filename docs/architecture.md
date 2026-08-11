# Architecture

## The shape of the problem

An agent that can read a chain is harmless. An agent that can reach a signer has
turned every prompt, every tool response and every retrieved document into part of
the security perimeter.

The design goal is therefore narrow: **make it structurally difficult to reach a
signer without passing the gate**, rather than merely discouraging it in
documentation.

## The pipeline

Every economically meaningful operation follows the same path. It is not
reorderable by a caller.

```
        caller intent (from an agent, a script, or the CLI)
                          |
                    [ normalize ]      actions/normalize.ts
                          |            structured action + binding hash
                    [ validate  ]      shape, ranges, decodability
                          |
                    [ simulate  ]      flare/executor.ts (EVM writes)
                          |            static call + gas estimate
                    [  POLICY   ]      policy/engine.ts
                          |            ALLOW | DENY | REQUIRE_APPROVAL
              +-----------+-----------+
              |           |           |
            DENY   REQUIRE_APPROVAL  ALLOW
              |           |           |
            stop        stop          |     <- no reservation, no signature
                     (approval        |
                      recorded)       |
                          |           |
                   owner approves     |
                          |           |
                   revalidate hash    |
                          +-----------+
                                      |
                              [ reserve limits ]   persistence, atomic
                                      |
                              [    signer     ]    wallet/agent-wallet.ts
                                      |            requires a minted grant
                              [  broadcast    ]
                                      |
                              [  reconcile    ]
                                      |
                              [    audit      ]
```

## Modules

```
src/
  core/            errors, types, canonical JSON, redaction, logging, clock, audit
  actions/         the AgentAction union, normalization, action hashing
  policy/          schema, loader, engine, approvals, price resolvers
  persistence/     store interface, accounting arithmetic, memory + SQLite adapters
  wallet/          AgentWallet — the only route to a signer
  signers/         EvmSigner / XrplSigner interfaces, dev signers, Turnkey, PMW hook
  flare/           chains, contract registry, client, FTSO, executor
  x402/            wire types, header codecs, challenge normalization, client
  proofrails/      API client, evidence verification, ZIP reader
  xrpl/            client, payment preparation
  smart-accounts/  MasterAccountController reads, memo instruction encoding
  fassets/         AssetManager discovery, minting and redemption preparation
  fcc/             generic TEE proxy adapter, createFccTool
  tools/           pluggable tool registry with risk classification
  workflow/        crash-safe cross-chain workflow engine
  mcp/             MCP server (agent surface)
  cli/             owner console
  runtime.ts       assembly
```

Dependencies point inward. `policy/` knows nothing about RPC. `flare/` knows
nothing about approvals. `core/` depends on nothing but Node.

## Why the choke point holds

`AgentWallet` holds signers in private class fields (`#evmSigner`, `#xrplSigner`).
There is no getter, so no caller can obtain a signer reference.

The signing methods take an `AuthorizationGrant`. Grants are tracked in a private
`Set` and checked by **object identity**:

```ts
private assertGrant(grant: AuthorizationGrant): void {
  if (!this.#liveGrants.has(grant)) {
    throw new SignerUnavailableError(
      'Signing was attempted without a valid authorization grant from this wallet.',
    );
  }
}
```

A structurally identical object literal fails. Only `authorize()` mints grants,
and `authorize()` is where the policy engine, the approval check and the spend
reservation live. `settle()` and `release()` retire the grant, so one grant signs
at most once.

Bypassing this means editing the wallet source. That is the intended difficulty
level.

## Normalized actions

The union in `actions/types.ts`:

```
native_transfer  token_transfer  token_approve  contract_call
vault_deposit    vault_withdraw  vault_redeem
x402_payment     xrpl_payment
fasset_reserve_collateral  fasset_execute_minting  fasset_redeem
smart_account_execute      fcc_invoke
```

Each carries the structured fields policy needs. `contract_call` carries the
decoded `signature` and `selector` alongside the raw `data`, which is what makes
`contract + selector` allowlisting possible:

> The agent may deposit into this vault but may not call arbitrary methods on it.

The advanced raw-calldata path exists, but it is decoded as far as it can be. When
decoding fails, the action is marked `undecodable` and the engine denies it unless
the owner explicitly set `contracts.allowUndecodable: true`. **Unknown actions fail
closed.**

## Action hashing

`actions/hash.ts` produces the binding between an approval and what gets signed:

- canonical JSON with recursively sorted keys, so literal ordering is irrelevant;
- EVM addresses lowercased, so checksum casing cannot yield two hashes;
- bigints as decimal strings;
- `taskId` and `idempotencyKey` **excluded**, because they are bookkeeping and
  including them would let a caller invalidate an approval by relabelling.

Anything that carries authority is in the hash. Change the amount, recipient,
calldata, token, network, facilitator or endpoint and the approval no longer
applies.

## Spend accounting

The requirement: five simultaneous $30 requests against a $100 daily cap must
produce three payments.

The arithmetic is pure and shared (`persistence/accounting.ts`); the atomicity is
the adapter's job:

- **SQLite** wraps read-check-insert in `BEGIN IMMEDIATE`, taking the write lock
  *before* reading, so concurrent processes serialise.
- **Memory** serialises through a promise-chain mutex.

Both adapters run the same behavioural test suite. USD is handled in
micro-dollars as `bigint`; no floating point touches a limit comparison.

States: `proposed → reserved → submitted → confirmed`, with `failed`/`released`
returning budget. Only `reserved`, `submitted` and `confirmed` consume it.

## Price resolution

USD-denominated policy is only meaningful if the price is real.

```
ChainedPriceResolver
  ├── StaticPriceResolver   stablecoins pinned by contract address
  ├── FtsoPriceResolver     FTSOv2, with a staleness bound
  └── NullPriceResolver     returns null
```

Two properties matter:

1. **Stale is not trusted.** A feed older than `maxAgeSeconds` resolves to `null`,
   and a USD window with no price **denies**. An oracle outage tightens policy.
2. **Names are never trusted.** Stablecoins are keyed by contract address. A 402
   challenge carries a token name the counterparty chose; pricing on that would
   let a server pass off a worthless token as a dollar.

Deterministic `perAsset` unit limits need no oracle at all.

## x402

The wire format is implemented natively rather than delegated. That is the point:
`wrapFetchWithPaymentFromConfig` hands the pay/don't-pay decision to a library,
which is exactly the decision that must sit behind policy.

```
request -> 402 -> decode PAYMENT-REQUIRED -> select option -> structural validation
        -> normalize to X402PaymentAction -> POLICY -> balance preflight
        -> build EIP-3009 authorization -> PERSIST -> sign -> retry
        -> decode PAYMENT-RESPONSE -> persist settlement -> audit
```

The persist step happens **before** the signed request leaves the process. That is
what makes a lost response reconcilable rather than ambiguous.

Compatibility is byte-level with `@x402/core` v2: base64 of UTF-8 JSON, the same
`PaymentPayload` shape (`x402Version`, `accepted`, `payload`, `resource`,
`extensions`), the same EIP-712 `TransferWithAuthorization` types and the same
32-byte hex nonce.

## Cross-chain workflows

A cross-chain action is a parent workflow of individually inspectable steps.
Each value-moving step gets a stable idempotency key derived from
`(workflowId, index, name)` — identical across restarts.

The important behaviour is what happens when a value-moving step is interrupted:
it stays `running`, **not** `failed`. The runtime does not know whether the money
moved, and only a reconciliation may conclude that it did not. Re-running raises
`ReconciliationRequiredError` until a `reconcile` hook or a human resolves it.

An agent saying "try again" is not interpreted as "send the money again".

## Two surfaces

```
runtime.*          agent capabilities   -> exposed over MCP
runtime.owner.*    approve, reject      -> CLI only
```

The MCP server has no policy-mutation tool, no `approval_approve`, no key access
and no raw-sign tool. The separation is structural, not a naming convention.

## Observability

One audit record per action attempt: `actionId`, `taskId`, `actionType`,
`actionHash`, `createdAt`, `normalizedAction`, `policyDecision`, `policyReasons`,
`approvalId`, `simulation`, `signerAddress` (public address only), `spendId`,
`idempotencyKey`, `transactionHash`, `receipt`, `x402`, `proofrails`, `workflowId`,
`status`, `error`.

Everything passes through `redact` before it is written. Losing an audit line
never turns a settled payment into an exception.
