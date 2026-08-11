/**
 * Flare Smart Accounts.
 *
 * A Smart Account lets an XRPL address act on Flare without holding FLR. The
 * XRPL user sends a `Payment` carrying a memo; the MasterAccountController
 * resolves (or CREATE2-deploys) that address's `PersonalAccount` and dispatches
 * the instruction.
 *
 * Two memo opcodes exist for the direct-minting flow:
 *   0xFE — the memo carries `keccak256(PackedUserOperation)`; the operation
 *          bytes are delivered off-chain by an executor;
 *   0xFF — the memo carries the full ABI-encoded `PackedUserOperation` inline.
 *
 * The executor and the operator are separate infrastructure roles. This SDK does
 * not perform them and does not pretend to: it prepares the XRPL transaction and
 * reports what still has to happen off-chain. See `docs/xrp-smart-accounts.md`.
 *
 * Reads here are verified live against Coston2. The memo encoders are derived
 * from the documented opcode semantics and are covered by fixture tests; an
 * end-to-end direct-minting run needs a funded XRPL account and a live executor,
 * which were not available in this build.
 */

import { encodeAbiParameters, keccak256, parseAbiParameters, type PublicClient } from 'viem';
import type { SmartAccountInstructionSummary, XrplPaymentAction } from '../actions/types.js';
import { NotFoundError } from '../core/errors.js';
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
  /** XRPL addresses users pay to in order to reach the Smart Account system. */
  providerWallets: string[];
}

export interface EncodeInstructionMemoOptions {
  opcode: MemoOpcode;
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

/**
 * Build the memo payload for a Smart Account instruction.
 *
 * The returned value is uppercase hex without a `0x` prefix, which is the form
 * an XRPL `MemoData` field takes.
 */
export function encodeInstructionMemo(options: EncodeInstructionMemoOptions): {
  memoData: string;
  opcode: MemoOpcode;
  userOperationHash?: Hex;
} {
  const opcodeByte = options.opcode.slice(2).toUpperCase();

  if (options.opcode === MEMO_OPCODE.CUSTOM_INSTRUCTION_INLINE) {
    if (!options.userOperation) {
      throw new NotFoundError('An inline (0xFF) instruction needs a userOperation');
    }
    const encoded = encodePackedUserOperation(options.userOperation).slice(2).toUpperCase();
    return {
      memoData: `${opcodeByte}${encoded}`,
      opcode: options.opcode,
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
    return {
      memoData: `${opcodeByte}${hash.slice(2).toUpperCase()}`,
      opcode: options.opcode,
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

  /** XRPL addresses that route into the Smart Account system. */
  async getProviderWallets(): Promise<string[]> {
    const address = await this.controllerAddress();
    const wallets = (await this.client.readContract({
      address,
      abi: MASTER_ACCOUNT_CONTROLLER_ABI,
      functionName: 'getXrplProviderWallets',
    })) as readonly string[];
    return [...wallets];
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

    const [balances, code, nonce, executor, providerWallets] = await Promise.all([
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
   * policy engine as everything else — the fact that an action spans XRPL and
   * Flare does not exempt it.
   */
  async prepareInstruction(options: {
    xrplAccount: string;
    xrplNetwork: XrplNetwork;
    /** Destination provider wallet. Defaults to the first registered one. */
    destination?: string;
    amountDrops: string;
    opcode: MemoOpcode;
    userOperation?: PackedUserOperation;
    userOperationHash?: Hex;
    /** Flare contracts the operation will call. Policy allowlists apply. */
    targets?: readonly Address[];
    destinationTag?: number;
    taskId?: string;
    idempotencyKey?: string;
  }): Promise<XrplPaymentAction> {
    const controller = await this.controllerAddress();
    const personalAccount = await this.getPersonalAccount(options.xrplAccount);

    let destination = options.destination;
    if (!destination) {
      const wallets = await this.getProviderWallets();
      destination = wallets[0];
      if (!destination) {
        throw new NotFoundError(
          'MasterAccountController has no registered XRPL provider wallets on this network',
        );
      }
    }

    const memo = encodeInstructionMemo({
      opcode: options.opcode,
      ...(options.userOperation ? { userOperation: options.userOperation } : {}),
      ...(options.userOperationHash ? { userOperationHash: options.userOperationHash } : {}),
    });

    const summary: SmartAccountInstructionSummary = {
      opcode: memo.opcode,
      masterAccountController: controller,
      personalAccount,
      ...(memo.userOperationHash ? { userOperationHash: memo.userOperationHash } : {}),
      ...(options.targets ? { targets: options.targets } : {}),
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
