# XRP, Smart Accounts and FAssets

## What is verified and what is not

Everything in this document that describes contract behaviour was read from the
**deployed, verified contracts on Coston2 on 2026-08-10**, through
`FlareContractRegistry` and the block explorer's verified ABIs. Addresses are
resolved at runtime and are not hardcoded.

Exercised end to end on Coston2 and the XRPL testnet:

- **FXRP mint, 2026-10-04.** One lot reserved, paid on XRPL and received as
  FXRP (`tests/live/fassets-mint.test.ts`).
- **`0xFF` Smart Account instruction, 2026-10-05.** Executed through FAssets
  direct minting (`tests/live/smart-account-memo.test.ts`). The memo layout and
  hash preimage were confirmed by the Flare contract authors on 2026-10-02 and
  again from the deployed `MemoInstructionsFacet` source. The encoders are
  checked byte for byte against `@flarenetwork/smart-accounts-encoder`.

Not exercised: the `0xFE` variant, which needs an executor to deliver the
operation bytes, and FXRP redemption.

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

`prepareInstruction` defaults to the direct-minting address for that reason.
Provider wallets (`getXrplProviderWallets`) carry the fixed 32-byte
payment-reference instructions, executed by `executeInstruction`, where an
`0xFE`/`0xFF` memo does nothing.

## Smart Accounts

An XRPL address controls a Flare account without holding FLR. The
`MasterAccountController` resolves — or CREATE2-deploys — a `PersonalAccount` for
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
| `isSmartAccount(address)` | Reader | `(bool, string xrplOwner)` — reverse lookup |
| `getNonce(address personalAccount)` | MemoInstructions | Instruction nonce |
| `getExecutor(address personalAccount)` | MemoInstructions | Configured executor |
| `isTransactionIdUsed(bytes32)` | MemoInstructions | Replay protection |
| `getXrplProviderWallets()` | XrplProviderWallets | XRPL addresses users pay to |

```bash
npm run cli -- smart-account lookup rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh
```

On Coston2 the registered provider wallet is currently
`rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq`. Set
`xrpl.requireSmartAccountDestination: true` and policy will refuse any XRPL
destination that is not on the on-chain list. If the list cannot be read, the rule
**fails closed**.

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
tuple, `signature` included. It is not the ERC-4337 `userOpHash`. The Flare
contract authors confirmed this on 2026-10-02 and reproduced the test vector in
`tests/smart-accounts.test.ts`.

### Roles this SDK does not perform

- **Operator** — watches a designated XRPL address, requests FDC `Payment`
  attestations and submits proofs to `executeInstruction`, `reserveCollateral` or
  `executeDepositAfterMinting`.
- **Executor** — for direct minting, observes and calls
  `AssetManager.executeDirectMinting`, taking a fee from the minted FXRP.

These are separate infrastructure. The runtime prepares and evaluates; it does not
pretend to run them, and `getExecutor` is surfaced so a caller can see which
executor is configured.

## FAssets / FXRP

Registry name `AssetManagerFXRP`, also an EIP-2535 diamond. Verified live on
Coston2 on 2026-08-10:

| | Coston2 |
|---|---|
| `lotSize()` | `10000000` (10 XRP at 6 decimals) |
| `assetMintingDecimals()` | `6` |
| `fAsset()` | `0x0b6A3645c240605887a5532109323A3E12273dc7` |
| `collateralReservationFee(1)` | ≈ `1.7 FLR` (varies with price) |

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
`(workflowId, index, name)` — identical across restarts.

**The property that matters:** a value-moving step that fails or is interrupted
stays `running`, not `failed`, and the workflow moves to `needs_reconciliation`.
The runtime does not know whether the XRP left the account, and only a
reconciliation may conclude that it did not.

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

Returning `undefined` from `reconcile` means "still unknown", which halts the
workflow rather than guessing.

## Prepare-only mode

The whole XRP path works with **no XRPL signer at all**:

```ts
const prepared = await runtime.prepareXrplPayment(instruction);
// prepared.evaluation  -> ALLOW / DENY / REQUIRE_APPROVAL, with reasons
// prepared.transaction -> the exact unsigned XRPL transaction
// prepared.autofilled  -> false when the account is unfunded
```

That covers the common case of "agent prepares, human or external wallet signs".
An unfunded account cannot be autofilled with `Sequence`, `Fee` and
`LastLedgerSequence`; the transaction is still returned so the caller can inspect
exactly what would be signed, with `autofilled: false`, and `signAndSubmit`
refuses it.

With a signer configured, the same action goes through `runtime.execute`, which
runs policy **first**.

An XRPL seed is never exposed to a model, returned from a tool, or logged.

## Policy for XRP

```yaml
xrpl:
  enabled: true
  maxAmountXrp: "100"
  dailyAmountXrp: "250"
  requireSmartAccountDestination: true    # only registered provider wallets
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

An action spanning XRPL and Flare gets **no** exemption from wallet policy.

## Running the example

```bash
npm run example:xrp
```

Live Coston2 and XRPL testnet reads, prepare-only, nothing signed. With
`FLARE_AGENT_XRPL_SEED` set and `--submit`, it signs and submits — after policy.

## Known gaps

- **FDC proof generation is not performed.** `prepareExecuteMinting` builds the
  call; obtaining the attestation is a round trip this runtime does not do for you.
- **Executor and operator roles are not implemented**, by design.
- **Redemption preparation is implemented; the redemption *lifecycle* is not
  tracked**, because completion depends on agent behaviour on the XRPL side.
- **No live executor has accepted a memo from this runtime yet.** The layout and
  preimage are confirmed by the contract authors and match Flare's encoder.
