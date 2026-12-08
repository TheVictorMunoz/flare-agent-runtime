/**
 * Flare Smart Accounts.
 *
 * A Smart Account lets an XRPL address act on Flare without holding FLR. The
 * XRPL user sends a `Payment` carrying a memo; the MasterAccountController
 * resolves (or CREATE2-deploys) that address's `PersonalAccount` and dispatches
 * the instruction.
 *
 * Two memo opcodes exist for the direct-minting flow. Both start with the same
 * 10-byte header, `opcode | walletId (1 byte) | executorFeeUBA (8 bytes, big
 * endian)`:
 *   0xFE: header, then `keccak256(abi.encode(PackedUserOperation))`, 42 bytes
 *          in all; the operation bytes are delivered off-chain by an executor;
 *   0xFF: header, then the full ABI-encoded `PackedUserOperation` inline.
 *
 * The executor and the operator are separate infrastructure roles. This SDK does
 * not perform them and does not pretend to: it prepares the XRPL transaction and
 * reports what still has to happen off-chain. See `docs/xrp-smart-accounts.md`.
 *
 * Reads here are verified live against Coston2. The memo layout and the hash
 * preimage were confirmed by the Flare contract authors on 2026-10-02, and the
 * encoders are cross-checked byte for byte against
 * `@flarenetwork/smart-accounts-encoder` in `tests/smart-accounts-conformance`.
 * An end-to-end direct-minting run still needs a funded XRPL account and a live
 * executor.
 */

import {
  BaseError,
  ContractFunctionRevertedError,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbi,
  parseAbiParameters,
  type PublicClient,
} from 'viem';
import { tryDecodeCalldata } from '../actions/normalize.js';
import type {
  SmartAccountInstructionSummary,
  UserOperationCallSummary,
  XrplPaymentAction,
} from '../actions/types.js';
import { NotFoundError, UnsupportedActionError } from '../core/errors.js';
import type { Address, Hex } from '../core/types.js';
import type { ContractRegistry } from '../flare/registry.js';
import type { XrplNetwork } from '../xrpl/client.js';
import { MASTER_ACCOUNT_CONTROLLER_ABI } from './abi.js';

export { MASTER_ACCOUNT_CONTROLLER_ABI };

/** Memo opcodes understood by MasterAccountController. */
export const MEMO_OPCODE = {
  /** Legacy collateral reservation. */
  COLLATERAL_RESERVATION: '0x00',
  /** Custom instruction, hash-committed; bytes delivered by an executor. */
  CUSTOM_INSTRUCTION_HASH: '0xFE',
  /** Custom instruction, full operation inline in the memo. */
  CUSTOM_INSTRUCTION_INLINE: '0xFF',
} as const;

export type MemoOpcode = (typeof MEMO_OPCODE)[keyof typeof MEMO_OPCODE];

/** ERC-4337 v0.7 packed user operation. */
export interface PackedUserOperation {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  accountGasLimits: Hex;
  preVerificationGas: bigint;
  gasFees: Hex;
  paymasterAndData: Hex;
  signature: Hex;
}

const PACKED_USER_OPERATION_PARAMS = parseAbiParameters(
  '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)',
);

/**
 * The PersonalAccount entry point a user operation's `callData` invokes: an
 * ERC-7579 style batch, `executeUserOp(Call[])`, per
 * `@flarenetwork/smart-accounts-encoder` and the live Coston2 memo test.
 */
export const PERSONAL_ACCOUNT_ABI = parseAbi([
  'struct Call { address target; uint256 value; bytes data; }',
  'function executeUserOp(Call[] calls) payable',
]);

/** One call a user operation makes from the personal account. */
export interface UserOperationCall {
  target: Address;
  value: bigint;
  data: Hex;
}

/**
 * Decode an ABI-encoded PackedUserOperation. Strict: the input must be exactly
 * the canonical encoding of what it decodes to, so no trailing or aliased
 * bytes can carry something policy did not read.
 */
export function decodePackedUserOperation(encoded: Hex): PackedUserOperation {
  let operation: PackedUserOperation;
  try {
    const [decoded] = decodeAbiParameters(PACKED_USER_OPERATION_PARAMS, encoded);
    operation = { ...decoded } as PackedUserOperation;
  } catch {
    throw new UnsupportedActionError('user operation is not an ABI-encoded PackedUserOperation');
  }
  if (encodePackedUserOperation(operation).toLowerCase() !== encoded.toLowerCase()) {
    throw new UnsupportedActionError('user operation is not canonically encoded');
  }
  return operation;
}

/**
 * The calls a user operation's `callData` makes. Throws when the callData is
 * not a canonical `executeUserOp(Call[])` call, since policy cannot then say
 * what the operation does.
 */
export function decodeUserOperationCalls(callData: Hex): UserOperationCall[] {
  let calls: readonly { target: Address; value: bigint; data: Hex }[];
  try {
    const decoded = decodeFunctionData({ abi: PERSONAL_ACCOUNT_ABI, data: callData });
    if (decoded.functionName !== 'executeUserOp') throw new Error('not executeUserOp');
    calls = decoded.args[0];
  } catch {
    throw new UnsupportedActionError(
      'user operation callData is not an executeUserOp(Call[]) batch, so policy cannot read what it calls',
    );
  }
  const result = calls.map((call) => ({
    target: call.target,
    value: call.value,
    data: call.data.toLowerCase() as Hex,
  }));
  const reencoded = encodeFunctionData({
    abi: PERSONAL_ACCOUNT_ABI,
    functionName: 'executeUserOp',
    args: [result],
  });
  if (reencoded.toLowerCase() !== callData.toLowerCase()) {
    throw new UnsupportedActionError('user operation callData is not canonically encoded');
  }
  return result;
}

/** Owner-facing description of each call: target, function, arguments, value. */
export function describeUserOperationCalls(
  calls: readonly UserOperationCall[],
): UserOperationCallSummary[] {
  return calls.map((call) => {
    if (call.data === '0x') {
      return {
        target: call.target,
        value: call.value.toString(),
        function: 'native transfer',
        args: [],
      };
    }
    const decoded = call.data.length >= 10 ? tryDecodeCalldata(call.data) : null;
    return {
      target: call.target,
      value: call.value.toString(),
      function: decoded?.signature ?? `unknown${call.data.slice(0, 10)}`,
      args: decoded?.args ?? [],
    };
  });
}

export interface TokenBalance {
  token: Address;
  balance: string;
}

export interface VaultBalance {
  vaultId: string;
  vaultAddress: Address;
  vaultType: number;
  shares: string;
  assets: string;
}

export interface SmartAccountState {
  xrplAccount: string;
  personalAccount: Address;
  /** True when the personal account has actually been deployed on Flare. */
  deployed: boolean;
  masterAccountController: Address;
  nativeBalance: string;
  wNat: TokenBalance;
  fXrp: TokenBalance;
  vaults: VaultBalance[];
  nonce: string;
  executor: Address;
  /**
   * The XRPL address Smart Account instructions are paid to: the FAssets
   * direct-minting address. `null` when this network has none.
   */
  directMintingAddress: string | null;
  /**
   * Legacy payment-reference provider wallets. Flare removed them (Coston2 on
   * 2026-12-03): only direct-minting instructions are supported, so this is
   * empty wherever `getXrplProviderWallets` no longer exists. Do not pay to
   * these addresses.
   */
  providerWallets: string[];
}

export interface EncodeInstructionMemoOptions {
  opcode: MemoOpcode;
  /** Identifier of the originating smart-account wallet, 0 to 255. */
  walletId: number;
  /** Fee the executor takes, in UBA (drops for FXRP). Fits in 8 bytes. */
  executorFeeUBA: bigint;
  userOperation?: PackedUserOperation;
  /** Supply directly when the hash was computed elsewhere. */
  userOperationHash?: Hex;
}

/** ABI-encode a packed user operation. */
export function encodePackedUserOperation(operation: PackedUserOperation): Hex {
  return encodeAbiParameters(PACKED_USER_OPERATION_PARAMS, [
    {
      sender: operation.sender,
      nonce: operation.nonce,
      initCode: operation.initCode,
      callData: operation.callData,
      accountGasLimits: operation.accountGasLimits,
      preVerificationGas: operation.preVerificationGas,
      gasFees: operation.gasFees,
      paymasterAndData: operation.paymasterAndData,
      signature: operation.signature,
    },
  ]) as Hex;
}

/** `keccak256` over the ABI-encoded operation, as carried by a 0xFE memo. */
export function userOperationHash(operation: PackedUserOperation): Hex {
  return keccak256(encodePackedUserOperation(operation));
}

const MAX_EXECUTOR_FEE_UBA = 2n ** 64n - 1n;

/**
 * The 10-byte header both custom-instruction opcodes start with, as uppercase
 * hex: opcode, walletId (1 byte), executorFeeUBA (8 bytes, big endian).
 */
function instructionHeader(options: EncodeInstructionMemoOptions): string {
  const { walletId, executorFeeUBA } = options;
  if (!Number.isInteger(walletId) || walletId < 0 || walletId > 0xff) {
    throw new UnsupportedActionError(`walletId must be an integer from 0 to 255, got ${walletId}`);
  }
  if (
    typeof executorFeeUBA !== 'bigint' ||
    executorFeeUBA < 0n ||
    executorFeeUBA > MAX_EXECUTOR_FEE_UBA
  ) {
    throw new UnsupportedActionError(
      `executorFeeUBA must be a bigint from 0 to 2^64 - 1, got ${String(executorFeeUBA)}`,
    );
  }
  return [
    options.opcode.slice(2),
    walletId.toString(16).padStart(2, '0'),
    executorFeeUBA.toString(16).padStart(16, '0'),
  ]
    .join('')
    .toUpperCase();
}

/**
 * Build the memo payload for a Smart Account instruction.
 *
 * The returned value is uppercase hex without a `0x` prefix, which is the form
 * an XRPL `MemoData` field takes. A 0xFE memo is exactly 42 bytes.
 */
export function encodeInstructionMemo(options: EncodeInstructionMemoOptions): {
  memoData: string;
  opcode: MemoOpcode;
  walletId: number;
  executorFeeUBA: bigint;
  userOperationHash?: Hex;
} {
  if (
    options.opcode !== MEMO_OPCODE.CUSTOM_INSTRUCTION_INLINE &&
    options.opcode !== MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH
  ) {
    throw new NotFoundError(`Unsupported memo opcode ${options.opcode}`);
  }
  const header = instructionHeader(options);
  const { walletId, executorFeeUBA } = options;

  if (options.opcode === MEMO_OPCODE.CUSTOM_INSTRUCTION_INLINE) {
    if (!options.userOperation) {
      throw new NotFoundError('An inline (0xFF) instruction needs a userOperation');
    }
    const encoded = encodePackedUserOperation(options.userOperation).slice(2).toUpperCase();
    return {
      memoData: `${header}${encoded}`,
      opcode: options.opcode,
      walletId,
      executorFeeUBA,
      userOperationHash: userOperationHash(options.userOperation),
    };
  }

  if (options.opcode === MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH) {
    const hash =
      options.userOperationHash ??
      (options.userOperation ? userOperationHash(options.userOperation) : undefined);
    if (!hash) {
      throw new NotFoundError(
        'A hash-committed (0xFE) instruction needs either a userOperation or a userOperationHash',
      );
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      throw new UnsupportedActionError('userOperationHash must be 32 bytes of 0x-prefixed hex');
    }
    return {
      memoData: `${header}${hash.slice(2).toUpperCase()}`,
      opcode: options.opcode,
      walletId,
      executorFeeUBA,
      userOperationHash: hash,
    };
  }

  throw new NotFoundError(`Unsupported memo opcode ${options.opcode}`);
}

export class SmartAccounts {
  private address: Address | undefined;

  constructor(
    private readonly client: PublicClient,
    private readonly registry: ContractRegistry,
    /**
     * The FAssets direct-minting XRPL address. `0xFE`/`0xFF` memos only reach
     * `MemoInstructionsFacet` through a direct-minting payment, so this is
     * where those instructions go by default.
     */
    private readonly directMintingAddress?: () => Promise<string | undefined>,
  ) {}

  /** MasterAccountController address, resolved from the registry. */
  async controllerAddress(): Promise<Address> {
    this.address ??= await this.registry.address('MasterAccountController');
    return this.address;
  }

  /** Deterministic Flare personal account for an XRPL address. */
  async getPersonalAccount(xrplAccount: string): Promise<Address> {
    const address = await this.controllerAddress();
    return (await this.client.readContract({
      address,
      abi: MASTER_ACCOUNT_CONTROLLER_ABI,
      functionName: 'getPersonalAccount',
      args: [xrplAccount],
    })) as Address;
  }

  /**
   * Legacy payment-reference provider wallets. Flare supports only
   * direct-minting instructions now and removed `getXrplProviderWallets`
   * (Coston2 on 2026-12-03); where it is gone this returns `[]`. Any other
   * failure is thrown.
   */
  async getProviderWallets(): Promise<string[]> {
    const address = await this.controllerAddress();
    try {
      const wallets = (await this.client.readContract({
        address,
        abi: MASTER_ACCOUNT_CONTROLLER_ABI,
        functionName: 'getXrplProviderWallets',
      })) as readonly string[];
      return [...wallets];
    } catch (error) {
      if (isFunctionNotFound(error)) return [];
      throw error;
    }
  }

  /** Reverse lookup: which XRPL address owns this Flare account. */
  async isSmartAccount(account: Address): Promise<{ isSmartAccount: boolean; xrplOwner: string }> {
    const address = await this.controllerAddress();
    const [isSmartAccount, xrplOwner] = (await this.client.readContract({
      address,
      abi: MASTER_ACCOUNT_CONTROLLER_ABI,
      functionName: 'isSmartAccount',
      args: [account],
    })) as readonly [boolean, string];
    return { isSmartAccount, xrplOwner };
  }

  /** Full state an agent needs before proposing a Smart Account action. */
  async lookup(xrplAccount: string): Promise<SmartAccountState> {
    const controller = await this.controllerAddress();
    const personalAccount = await this.getPersonalAccount(xrplAccount);

    const [balances, code, nonce, executor, providerWallets, directMintingAddress] =
      await Promise.all([
        this.client.readContract({
          address: controller,
          abi: MASTER_ACCOUNT_CONTROLLER_ABI,
          functionName: 'getBalances',
          args: [xrplAccount],
        }) as Promise<{
          natBalance: bigint;
          wNat: { token: Address; balance: bigint };
          fXrp: { token: Address; balance: bigint };
          vaults: readonly {
            vaultId: bigint;
            vaultAddress: Address;
            vaultType: number;
            shares: bigint;
            assets: bigint;
          }[];
        }>,
        this.client.getCode({ address: personalAccount }),
        this.client.readContract({
          address: controller,
          abi: MASTER_ACCOUNT_CONTROLLER_ABI,
          functionName: 'getNonce',
          args: [personalAccount],
        }) as Promise<bigint>,
        this.client.readContract({
          address: controller,
          abi: MASTER_ACCOUNT_CONTROLLER_ABI,
          functionName: 'getExecutor',
          args: [personalAccount],
        }) as Promise<Address>,
        this.getProviderWallets(),
        this.directMintingAddress ? this.directMintingAddress() : Promise.resolve(undefined),
      ]);

    return {
      xrplAccount,
      personalAccount,
      deployed: Boolean(code && code !== '0x'),
      masterAccountController: controller,
      nativeBalance: balances.natBalance.toString(),
      wNat: { token: balances.wNat.token, balance: balances.wNat.balance.toString() },
      fXrp: { token: balances.fXrp.token, balance: balances.fXrp.balance.toString() },
      vaults: balances.vaults.map((vault) => ({
        vaultId: vault.vaultId.toString(),
        vaultAddress: vault.vaultAddress,
        vaultType: Number(vault.vaultType),
        shares: vault.shares.toString(),
        assets: vault.assets.toString(),
      })),
      nonce: nonce.toString(),
      executor,
      directMintingAddress: directMintingAddress ?? null,
      providerWallets,
    };
  }

  /** Has this XRPL transaction id already been dispatched? Replay protection. */
  async isTransactionIdUsed(transactionId: Hex): Promise<boolean> {
    const address = await this.controllerAddress();
    return (await this.client.readContract({
      address,
      abi: MASTER_ACCOUNT_CONTROLLER_ABI,
      functionName: 'isTransactionIdUsed',
      args: [transactionId],
    })) as boolean;
  }

  /**
   * Build the XRPL payment that carries a Smart Account instruction.
   *
   * Returns a normalized action, so the XRP movement is evaluated by the same
   * policy engine as everything else. The fact that an action spans XRPL and
   * Flare does not exempt it.
   *
   * The full `userOperation` is required. A bare `userOperationHash` is
   * refused: the hash commits the personal account to calls policy could never
   * see (C2). The encoded operation and its decoded calls ride on the action,
   * where policy re-derives them from the memo bytes, checks every call, and
   * requires owner approval. Policy denies every instruction unless the owner
   * set `smartAccounts.allowInstructions`.
   */
  async prepareInstruction(options: {
    xrplAccount: string;
    xrplNetwork: XrplNetwork;
    /** Destination provider wallet. Defaults to the first registered one. */
    destination?: string;
    amountDrops: string;
    opcode: MemoOpcode;
    /** Identifier of the originating smart-account wallet, 0 to 255. */
    walletId: number;
    /** Fee the executor takes, in UBA (drops for FXRP). */
    executorFeeUBA: bigint;
    /** The full operation. Required: policy decodes and checks its calls. */
    userOperation?: PackedUserOperation;
    /**
     * Refused on its own. When given with `userOperation` it must equal that
     * operation's hash.
     */
    userOperationHash?: Hex;
    destinationTag?: number;
    taskId?: string;
    idempotencyKey?: string;
  }): Promise<XrplPaymentAction> {
    const operation = options.userOperation;
    if (!operation) {
      throw new UnsupportedActionError(
        options.userOperationHash
          ? 'A bare userOperationHash is refused: pass the full userOperation, so policy can decode and check what it calls'
          : 'A Smart Account instruction needs the full userOperation',
      );
    }
    const encodedOperation = encodePackedUserOperation(operation);
    if (
      options.userOperationHash !== undefined &&
      options.userOperationHash.toLowerCase() !== keccak256(encodedOperation).toLowerCase()
    ) {
      throw new UnsupportedActionError('userOperationHash is not the hash of userOperation');
    }
    const controller = await this.controllerAddress();
    const personalAccount = await this.getPersonalAccount(options.xrplAccount);

    let destination = options.destination;
    if (!destination) {
      // Read from the deployed contracts: an XRPL payment to the AssetManager's
      // direct-minting address with no destination tag and a first memo that
      // is not a 32- or 48-byte minting reference mints FXRP into the sender's
      // personal account, and MemoInstructionsFacet.handleMintedFAssets then
      // executes the 0xFE/0xFF instruction. It is the only instruction route
      // Flare supports; a legacy provider wallet would not run these memos.
      destination = this.directMintingAddress ? await this.directMintingAddress() : undefined;
      if (!destination) {
        throw new NotFoundError(
          'This network has no FAssets direct-minting address, which 0xFE/0xFF memo instructions need',
        );
      }
    }

    if (
      options.destinationTag !== undefined &&
      this.directMintingAddress &&
      destination === (await this.directMintingAddress())
    ) {
      // DirectMintingFacet reads a destination tag before the memo: a tag with
      // a registered recipient mints there and the instruction never runs (C1).
      throw new UnsupportedActionError(
        'A payment to the FAssets direct-minting address must not carry a destination tag',
      );
    }

    const memo = encodeInstructionMemo({
      opcode: options.opcode,
      walletId: options.walletId,
      executorFeeUBA: options.executorFeeUBA,
      userOperation: operation,
    });

    // Best effort for display; policy decodes again from the bytes and denies
    // what it cannot read.
    let calls: UserOperationCallSummary[] | undefined;
    try {
      calls = describeUserOperationCalls(decodeUserOperationCalls(operation.callData));
    } catch {
      calls = undefined;
    }

    const summary: SmartAccountInstructionSummary = {
      opcode: memo.opcode,
      walletId: memo.walletId,
      executorFeeUBA: memo.executorFeeUBA.toString(),
      masterAccountController: controller,
      personalAccount,
      ...(memo.userOperationHash ? { userOperationHash: memo.userOperationHash } : {}),
      userOperation: encodedOperation,
      ...(calls ? { calls, targets: calls.map((call) => call.target) } : {}),
    };

    return {
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: options.xrplNetwork,
      account: options.xrplAccount,
      destination,
      amountDrops: options.amountDrops,
      memos: [{ data: memo.memoData }],
      smartAccountInstruction: summary,
      ...(options.destinationTag !== undefined ? { destinationTag: options.destinationTag } : {}),
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };
  }
}

/** `FunctionNotFound(bytes4)`, the diamond's revert for a selector no facet has. */
const FUNCTION_NOT_FOUND_SELECTOR = '0x5416eb98';

/** True when a read reverted because the diamond no longer has the function. */
function isFunctionNotFound(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  const reverted = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
  if (!(reverted instanceof ContractFunctionRevertedError)) return false;
  const selector = reverted.signature ?? reverted.raw?.slice(0, 10);
  return selector?.toLowerCase() === FUNCTION_NOT_FOUND_SELECTOR;
}
