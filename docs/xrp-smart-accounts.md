# XRP, Smart Accounts and FAssets

Contract behaviour described here was read from the verified contracts deployed
on Coston2, through `FlareContractRegistry` and the explorer's verified ABIs.
Addresses are resolved at runtime.

Tested end to end on Coston2 and the XRPL testnet (see
[`verification.md`](verification.md)):

- FXRP minting through the Core Vault, with transactions built by the Flare MCP
  server.
- FXRP minting through collateral reservation.
- An `0xFF` Smart Account instruction executed through FAssets direct minting.
  The memo encoder matches `@flarenetwork/smart-accounts-encoder` byte for byte.

Not tested live: `0xFE` instructions (they require an executor to deliver the
operation bytes) and FXRP redemption.

### How a memo instruction reaches the account

Read from the deployed, verified Coston2 sources (`DirectMintingFacet`,
`MemoInstructionsFacet`, `MemoInstructions`):

1. The user pays XRP to the AssetManager's **direct-minting address**
   (`fassets.directMintingPaymentAddress()`), with no destination tag. The
   first memo is the instruction. A 32-byte or 48-byte direct-minting
   reference would mint to a plain address instead.
2. An executor proves the payment with an FDC `XRPPayment` attestation and
   calls `executeDirectMinting` (or `executeDirectMintingWithData`, which
   carries the operation bytes for `0xFE`).
3. FXRP is minted into the sender's personal account, less the minting fee and
   the executor fee from the memo header.
4. `MemoInstructionsFacet.handleMintedFAssets` decodes the memo. For `0xFF` it
   decodes the operation after the 10-byte header. For `0xFE` it requires 42
   bytes and `keccak256(data)` equal to the memo hash. It then checks `sender`
   and the per-account `nonce`, and calls the personal account with `callData`,
   typically `executeUserOp(Call[])`.

`prepareInstruction` defaults to the direct-minting address for that reason,
and refuses a destination tag on a payment to it. Direct minting is the only
instruction route Flare supports: the older 32-byte payment-reference
instructions paid to "provider wallets" are no longer supported, and Flare
removed `getXrplProviderWallets` from the Coston2 MasterAccountController on
2026-12-03. The runtime never pays a provider wallet.

### Policy for memo instructions

An instruction makes the personal account run arbitrary calls on Flare, paid for
by a small XRP payment. Policy treats it accordingly:

- **Off by default.** Every payment carrying an `0xFE` or `0xFF` memo is denied
  unless the policy sets `smartAccounts.allowInstructions: true`.
- **Full operation required.** `prepareInstruction` takes `userOperation`, the
  full `PackedUserOperation`. A `userOperationHash` on its own is refused; when
  both are given, the hash must match. The MCP tools
  `smart_account_prepare_instruction` and `smart_account_execute_instruction`
  take `userOperation` with integers as decimal strings.
- **Every call checked.** `callData` must be a canonical `executeUserOp(Call[])`
  batch, and `sender` must be the payer's personal account. Each call is checked
  as a contract call from the personal account against `contracts.allow`,
  `contracts.block` and `recipients`. Undecodable calls, FAssets calls and an
  operation with `initCode` are refused.
- **Owner approval, always.** An instruction that passes every check still
  returns `REQUIRE_APPROVAL`. The approval request lists each decoded call:
  target, function, arguments and value.

```yaml
smartAccounts:
  allowInstructions: true
```

The calls inside an instruction are not counted against spending limits; only
the XRP amount of the payment is. The owner's approval stands in for those
limits.

`xrpl_execute_payment` and `actionFromXrplPayment()` accept only a
direct-minting memo for the Core Vault. Instructions go through the Smart
Account tools.

## Smart Accounts

An XRPL address controls a Flare account without holding FLR. The
`MasterAccountController` resolves (or CREATE2-deploys) a `PersonalAccount` for
each XRPL address, and dispatches instructions carried in XRPL `Payment` memos.

`MasterAccountController` is an EIP-2535 diamond. Registry name:
`MasterAccountController`. On both Flare and Coston2 it currently resolves to
`0x434936d47503353f06750Db1A444DBDC5F0AD37c`, but the runtime looks it up rather
than assuming that.

### Reads, verified live

| Function | Facet | Returns |
|---|---|---|
| `getPersonalAccount(string xrplOwner)` | PersonalAccounts | Deterministic Flare address |
| `getBalances(string xrplOwner)` | Reader | native, wNat, fXrp, vault positions |
| `isSmartAccount(address)` | Reader | `(bool, string xrplOwner)`, reverse lookup |
| `getNonce(address personalAccount)` | MemoInstructions | Instruction nonce |
| `getExecutor(address personalAccount)` | MemoInstructions | Configured executor |
| `isTransactionIdUsed(bytes32)` | MemoInstructions | Replay protection |
| `getXrplProviderWallets()` | XrplProviderWallets | Legacy; removed on Coston2 2026-12-03. `lookup` reports `[]` where it is gone |

```bash
npm run cli -- smart-account lookup rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh
```

`lookup` returns `directMintingAddress`, the XRPL address instructions are paid
to (on Coston2, `rDhpmiPq4BVBDWMVdSrmkgt8thKyRzGV1p` as of 2026-12-08). Set
`xrpl.requireSmartAccountDestination: true` and policy will refuse any XRPL
destination other than that address, read from chain at evaluation. If it cannot
be read, the payment is denied.

### Memo opcodes

| Opcode | Meaning |
|---|---|
| `0x00` | Legacy collateral reservation |
| `0xFE` | Custom instruction, header then `keccak256(abi.encode(PackedUserOperation))`, 42 bytes; the operation bytes are delivered off-chain by an executor |
| `0xFF` | Custom instruction, header then the full ABI-encoded `PackedUserOperation` inline |

Both custom opcodes start with the same 10-byte header:

| Bytes | Field |
|---|---|
| 1 | opcode, `FE` or `FF` |
| 1 | `walletId`, the originating smart-account wallet, 0 to 255 |
| 8 | `executorFeeUBA`, the executor's fee in UBA (drops for FXRP), big endian |

`PackedUserOperation` is the ERC-4337 v0.7 struct: `sender`, `nonce`, `initCode`,
`callData`, `accountGasLimits`, `preVerificationGas`, `gasFees`,
`paymasterAndData`, `signature`.

```ts
import { encodeInstructionMemo, userOperationHash, MEMO_OPCODE } from 'flare-agent-runtime';

// Encoding only. Policy still needs the full operation: pass `userOperation`
// to prepareInstruction, not this hash.

const hash = userOperationHash(operation);          // keccak256(abi.encode(op))
const memo = encodeInstructionMemo({
  opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,      // 0xFE
  walletId: 0,
  executorFeeUBA: 0n,
  userOperationHash: hash,
});
// memo.memoData -> 84 hex chars (42 bytes), uppercase, ready for XRPL MemoData
```

The hash is `keccak256` over `abi.encode(op)` with the struct encoded as one
tuple, `signature` included. It is not the ERC-4337 `userOpHash`. The test
vector in `tests/smart-accounts.test.ts` was confirmed with the Flare contract
authors.

### Roles this SDK does not perform

- **Operator**: watches a designated XRPL address, requests FDC `Payment`
  attestations and submits proofs to `executeInstruction`, `reserveCollateral` or
  `executeDepositAfterMinting`.
- **Executor**: for direct minting, observes and calls
  `AssetManager.executeDirectMinting`, taking a fee from the minted FXRP.

These are separate services. The runtime prepares and evaluates operations;
`getExecutor` returns the executor configured for an account.

## FAssets / FXRP

Registry name `AssetManagerFXRP`, also an EIP-2535 diamond. Values read on
Coston2 (subject to governance changes):

| | Coston2 |
|---|---|
| `lotSize()` | `10000000` (10 XRP at 6 decimals) |
| `assetMintingDecimals()` | `6` |
| `fAsset()` | `0x0b6A3645c240605887a5532109323A3E12273dc7` |
| `collateralReservationFee(1)` | ≈ `1.7 FLR` (varies with price) |

### Core Vault minting

Minting through the Core Vault is a single XRP payment to the Core Vault address
with a memo that names the Flare recipient; no collateral reservation is
needed. An executor completes the mint on Flare.

```ts
const mint = await runtime.fassets.prepareDirectMintingPayment({
  account: 'r…',
  amountDrops: '10200000',    // gross; minting and executor fees are deducted
  recipient: '0x…',           // must be this wallet or in recipients.allow
});
await runtime.execute(mint);
```

The runtime decodes the memo, checks the recipient against policy, and checks
that the destination is the Core Vault address read from the chain. The Flare
MCP server's `fassets_prepare_minting_payment` returns an equivalent `payment`
with current fees, which `xrpl_execute_payment` accepts.

Every XRPL payment to the Core Vault is refused when:

- it carries a destination tag. `DirectMintingFacet` reads the tag before the
  memo: a tag with a registered recipient mints to that recipient, and a
  donation tag leaves the XRP with the Core Vault;
- it does not carry exactly one memo that is a direct-minting reference or a
  Smart Account instruction;
- FAssets is under an emergency pause, or whether minting is open cannot be
  read.

If the Core Vault address itself cannot be read, every XRPL payment with a
destination tag is refused, because it cannot be ruled out as a Core Vault
payment.

A redemption's payout address is read from the raw calldata bytes as strict
UTF-8 (a leading byte-order mark is kept, not stripped) and must be a valid
classic XRPL address, as well as this wallet's XRPL account or an address in
`xrpl.allowedDestinations`.

### API used, from verified facet ABIs

```solidity
// CollateralReservationsFacet
function collateralReservationFee(uint256 lots) view returns (uint256);
function reserveCollateral(address agentVault, uint256 lots, uint256 maxMintingFeeBIPS, address executor) payable returns (uint256);

// MintingFacet
function executeMinting(tuple payment, uint256 crtId);

// RedemptionRequestsFacet
function redeem(uint256 lots, string redeemerUnderlyingAddressString, address executor) payable returns (uint256);

// SystemInfoFacet
function collateralReservationInfo(uint256 id) view returns (…, string paymentAddress, bytes32 paymentReference, …);

// DirectMintingFacet
function directMintingPaymentAddress() view returns (string);
```

```bash
npm run cli -- fassets status
npm run cli -- fassets prepare-mint --lots 1
npm run cli -- fassets prepare-redeem --lots 1 --to r…
```

```ts
const settings = await runtime.fassets.getSettings();
const agent    = await runtime.fassets.selectAgent(1n);      // cheapest with free lots
const reserve  = await runtime.fassets.prepareReserveCollateral({ lots: 1n });
const info     = await runtime.fassets.collateralReservationInfo(reservationId);
// info.paymentAddress   -> the XRPL address to pay
// info.paymentReference -> must appear in the XRPL memo
```

## The cross-chain workflow

```
Workflow
  step 1: XRPL payment                     (moves value)
  step 2: FDC / executor processing
  step 3: FXRP mint                        (moves value)
  step 4: Smart Account user operation
  step 5: resulting Flare action
```

Each value-moving step gets a stable idempotency key from
`(workflowId, index, name)`, identical across restarts.

A value-moving step that fails or is interrupted stays `running`, not
`failed`, and the workflow moves to `needs_reconciliation`, because the runtime
cannot tell whether the XRP payment was made.

```ts
await engine.run(definition, workflowId);   // throws ReconciliationRequiredError
await engine.run(definition, workflowId);   // throws again; step 1 is NOT re-run
```

Resolve it either with a `reconcile` hook that checks the ledger:

```ts
{
  name: 'xrpl_payment',
  movesValue: true,
  run: async ({ idempotencyKey }) => submitPayment(idempotencyKey),
  reconcile: async () => {
    const found = await xrpl.getTransaction(expectedHash);
    return found ? { hash: expectedHash, foundOnLedger: true } : undefined;
  },
}
```

…or by a human:

```bash
npm run cli -- workflows list --status needs_reconciliation
npm run cli -- workflows show <id>
```

```ts
await runtime.workflows.resolveStep(workflowId, 0, {
  status: 'completed',
  result: { hash: '…', reconciledBy: 'owner' },
});
```

Returning `undefined` from `reconcile` means the outcome is still unknown, and
the workflow stays halted.

## Prepare-only mode

The XRPL path works without an XRPL signer:

```ts
const prepared = await runtime.prepareXrplPayment(instruction);
// prepared.evaluation  -> ALLOW / DENY / REQUIRE_APPROVAL, with reasons
// prepared.transaction -> the exact unsigned XRPL transaction
// prepared.autofilled  -> false when the account is unfunded
```

This supports flows where the agent prepares a payment and a person or an
external wallet signs it. For an unfunded account, `Sequence`, `Fee` and
`LastLedgerSequence` cannot be filled in; the transaction is returned with
`autofilled: false` for inspection, and `signAndSubmit` refuses it.

With a signer configured, the same action goes through `runtime.execute`, which
evaluates policy before signing.

The XRPL seed is not returned by any tool or written to logs.

## Policy for XRP

```yaml
xrpl:
  enabled: true
  maxAmountXrp: "100"
  dailyAmountXrp: "250"
  requireSmartAccountDestination: true    # only the FAssets direct-minting address
  allowedNetworks: [testnet]

spending:
  perAsset:
    xrpl:XRP:
      perTransactionUnits: "100000000"    # drops
      dailyUnits: "250000000"

approval:
  requiredAboveUnits:
    xrpl:XRP: "50000000"                  # above 50 XRP, ask a human
```

Contract allowlisting applies to the Flare side of the flow, so an owner can
permit exactly the two minting entry points and nothing else:

```yaml
contracts:
  default: deny
  allow:
    - address: "0xc1Ca88b937d0b528842F95d5731ffB586f4fbDFA"   # Coston2 AssetManagerFXRP
      methods:
        - "reserveCollateral(address,uint256,uint256,address)"
        - "executeMinting((bytes32,bytes,bytes),uint256)"
```

Actions that span XRPL and Flare are subject to the same policy as any other
action.

## Running the example

```bash
npm run example:xrp
```

Live Coston2 and XRPL testnet reads, prepare-only, nothing signed. With
`FLARE_AGENT_XRPL_SEED` set and `--submit`, it signs and submits, after policy.

## Limitations

- **No FDC proof generation.** `prepareExecuteMinting` builds the call; the
  attestation proof must come from the Flare MCP server or the caller. A Core
  Vault mint does not need one unless the minter executes it.
- **Executor and operator roles are not implemented.**
- **Redemption is prepared but its lifecycle is not tracked**, because
  completion depends on the FAssets agent's XRPL payment.
- **`0xFE` instructions have not been executed by a live executor.**
- **Instruction calls are not counted against spending limits.** Each
  instruction needs owner approval instead.
