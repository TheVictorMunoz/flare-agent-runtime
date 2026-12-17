/**
 * Delegated execution: the SDK surface.
 *
 * Two audiences, kept apart on purpose:
 *
 * - The user. `prepareAuthorization` and `prepareRevocation` return unsigned
 *   transactions for the user's own wallet. This runtime never signs them and
 *   never sees that wallet's key.
 * - The agent. `prepareExecution` returns a normalized `delegated_execute`
 *   action. Pass it to `runtime.execute()`: it takes the same path as every
 *   other action (simulate, policy, approval, spend reservation, sign,
 *   broadcast, audit). Nothing in this file signs or sends.
 */

import { randomBytes } from 'node:crypto';
import {
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbi,
  toFunctionSelector,
} from 'viem';
import type { PublicClient } from 'viem';
import { ERC20_ABI, requireDecimalString } from '../actions/normalize.js';
import type { DelegatedExecuteAction } from '../actions/types.js';
import { ConfigurationError, UnsupportedActionError } from '../core/errors.js';
import type { Address, Hex } from '../core/types.js';
import { chainIdFor, type FlareNetworkName } from '../flare/chains.js';
import {
  LOOP_DELEGATION_ABI,
  LOOP_DELEGATION_DEPLOYER,
  LOOP_DELEGATION_DEPLOY_DATA,
} from './loop-artifact.js';
import {
  DEFAULT_TRUSTED_CONTRACTS,
  DELEGATION_MECHANISMS,
  TRANSFER_FROM_SIGNATURE,
  VAULT_DEPOSIT_SIGNATURE,
  assertTrustedContract,
  type DelegatedExecutionArgs,
  type DelegationMechanism,
  type DelegationState,
  type TrustedDelegationContract,
} from './mechanism.js';

const VAULT_RATE_ABI = parseAbi([
  'function convertToShares(uint256 assets) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function decimals() view returns (uint8)',
]);
/** The rate `minSharesPerAsset` is stated in. */
const ASSET_UNIT = 10n ** 18n;
/** Default floor: 95% of the shares the vault gives when the user authorizes. */
const DEFAULT_MIN_SHARES_PERCENT = 95n;
/** Below this many share units per whole token, a vault's rate is too coarse to trust. */
const MIN_SHARES_PER_WHOLE_TOKEN = 1_000n;

/** A transaction for the user's wallet to sign. Attaches no native value. */
export interface UserTransaction {
  readonly description: string;
  readonly chainId: number;
  readonly to: Address;
  readonly data: Hex;
}

export type DelegatedOperationInput =
  | {
      kind: 'transfer';
      recipient: Address;
      /**
       * Required when the recipient has code. Anyone can collect a plain transfer
       * into many pools, vaults and routers, the executor included. A smart
       * wallet is fine.
       */
      allowContractRecipient?: boolean;
    }
  | {
      /** Shares always go to the user. */
      kind: 'vault_deposit';
      vault: Address;
      /**
       * Fewest shares (base units) to accept per 1e18 base units of the token.
       * Defaults to 95% of the vault's rate right now, which somebody may be
       * manipulating: compare it with a rate you know. Required for an empty
       * vault. Deposits stop once the share price has risen past it.
       */
      minSharesPerAsset?: string | bigint;
    };

export interface AuthorizationInput {
  /** Normally `LOOP_DELEGATION_ADDRESS`. Refused when it is not trusted. */
  contract: Address;
  /** The user's wallet, which will sign. */
  user: Address;
  /** The agent's address: `runtime.wallet.evmAddress()`. */
  executor: Address;
  token: Address;
  /** Total the grant can ever move, base units. */
  budget: string | bigint;
  maxPerExecution: string | bigint;
  /** Unix seconds. At most 366 days ahead. */
  expiresAt: number;
  /** Unix seconds. Defaults to 0, meaning immediately. */
  startsAt?: number;
  /** Minimum seconds between executions. 0 allows the whole budget at once. */
  minIntervalSeconds: number;
  operations: readonly DelegatedOperationInput[];
  /**
   * ERC-20 allowance to set. Defaults to `budget`. `approve` replaces the
   * current allowance, so when one already exists (another live grant on the
   * same token) this is required: normally the sum of the live budgets.
   */
  allowance?: string | bigint;
  /** 32 bytes. Random by default. */
  salt?: Hex;
}

export interface PreparedAuthorization {
  readonly grantId: Hex;
  /** Sign in order: the capped approval, then the grant. */
  readonly transactions: readonly [UserTransaction, UserTransaction];
}

export interface ExecutionInput {
  contract: Address;
  grantId: Hex;
  operationIndex: number;
  amount: string | bigint;
  taskId?: string;
  idempotencyKey?: string;
}

interface LoopOperation {
  readonly target: Address;
  readonly selector: Hex;
  readonly beneficiary: Address;
  readonly minSharesPerAsset: bigint;
}

/** Every term the user signs, in the order they matter. */
function describeGrant(
  input: AuthorizationInput,
  budget: string,
  maxPerExecution: string,
  operations: readonly LoopOperation[],
): string {
  const day = (seconds: number) => new Date(seconds * 1000).toISOString();
  return [
    `Authorize ${input.executor} to move at most ${budget} base units of ${input.token}`,
    `at most ${maxPerExecution} per execution`,
    input.minIntervalSeconds > 0
      ? `at least ${input.minIntervalSeconds} seconds apart`
      : 'with no minimum time between executions',
    ...(input.startsAt ? [`from ${day(input.startsAt)}`] : []),
    `until ${day(input.expiresAt)}`,
    `only to: ${operations
      .map((operation) =>
        operation.minSharesPerAsset === 0n
          ? `transfer to ${operation.beneficiary}`
          : `deposit into vault ${operation.target} for ${operation.beneficiary}, for at least ${operation.minSharesPerAsset} shares per 1e18 base units`,
      )
      .join('; ')}`,
  ].join(', ');
}

export class Delegations {
  private readonly mechanism: DelegationMechanism = DELEGATION_MECHANISMS['loop-v1'];

  constructor(
    private readonly client: PublicClient,
    private readonly network: FlareNetworkName,
    private readonly trusted: readonly TrustedDelegationContract[] = DEFAULT_TRUSTED_CONTRACTS,
  ) {}

  /** Read a grant from chain. Throws when it cannot be verified. Never cached. */
  async readGrant(contract: Address, grantId: Hex): Promise<DelegationState> {
    return this.mechanism.readGrant(this.client, { contract, grantId }, this.trusted);
  }

  /**
   * Deploy LoopDelegation at `LOOP_DELEGATION_ADDRESS`, as an unsigned
   * transaction anyone may send, once per network. Fails if it is already there.
   */
  prepareDeployment(): UserTransaction {
    return {
      description: 'Deploy LoopDelegation at its fixed address',
      chainId: chainIdFor(this.network),
      to: LOOP_DELEGATION_DEPLOYER,
      data: LOOP_DELEGATION_DEPLOY_DATA,
    };
  }

  /** The one-time authorization, as unsigned transactions for the user's wallet. */
  async prepareAuthorization(input: AuthorizationInput): Promise<PreparedAuthorization> {
    const budget = requireDecimalString(input.budget, 'budget');
    const maxPerExecution = requireDecimalString(input.maxPerExecution, 'maxPerExecution');
    // The user is about to give this address an allowance.
    await assertTrustedContract(this.client, input.contract, this.trusted);
    if (input.allowance === undefined) {
      const current = await this.client.readContract({
        address: input.token,
        abi: ERC20_ABI,
        functionName: 'allowance',
        args: [input.user, input.contract],
      });
      if (current !== 0n) {
        throw new ConfigurationError(
          `${input.user} already allows ${input.contract} to move ${current} base units of ${input.token}. Approving replaces that, which could break another live grant. Pass \`allowance\` with the total to allow.`,
          { currentAllowance: current.toString() },
        );
      }
    }
    const allowance = requireDecimalString(input.allowance ?? budget, 'allowance');
    const salt = input.salt ?? (`0x${randomBytes(32).toString('hex')}` as Hex);
    const chainId = chainIdFor(this.network);
    const grantId = keccak256(
      encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'bytes32' }],
        [BigInt(chainId), input.contract, input.user, salt],
      ),
    );
    const operations = await Promise.all(
      input.operations.map((operation) => this.operationFor(input, operation)),
    );
    return {
      grantId,
      transactions: [
        this.approval(input.token, input.contract, allowance),
        {
          description: describeGrant(input, budget, maxPerExecution, operations),
          chainId,
          to: input.contract,
          data: encodeFunctionData({
            abi: LOOP_DELEGATION_ABI,
            functionName: 'authorize',
            args: [
              salt,
              {
                executor: input.executor,
                token: input.token,
                maxPerExecution: BigInt(maxPerExecution),
                budget: BigInt(budget),
                startsAt: BigInt(input.startsAt ?? 0),
                expiresAt: BigInt(input.expiresAt),
                minInterval: BigInt(input.minIntervalSeconds),
              },
              operations,
            ],
          }),
        },
      ],
    };
  }

  /**
   * End a grant, as an unsigned transaction for the user's wallet.
   *
   * Pass `clearAllowanceOf` to also set that token's allowance to zero. It stops
   * every grant of this user on that token, even if the contract were faulty.
   */
  prepareRevocation(input: {
    contract: Address;
    grantId: Hex;
    clearAllowanceOf?: Address;
  }): UserTransaction[] {
    return [
      {
        description: `Revoke grant ${input.grantId}`,
        chainId: chainIdFor(this.network),
        to: input.contract,
        data: encodeFunctionData({
          abi: LOOP_DELEGATION_ABI,
          functionName: 'revoke',
          args: [input.grantId],
        }),
      },
      ...(input.clearAllowanceOf
        ? [this.approval(input.clearAllowanceOf, input.contract, '0')]
        : []),
    ];
  }

  /** Build the action for one execution, using the grant's current nonce. */
  async prepareExecution(input: ExecutionInput): Promise<DelegatedExecuteAction> {
    const state = await this.readGrant(input.contract, input.grantId);
    return this.actionFrom(
      state,
      {
        grantId: input.grantId,
        operationIndex: input.operationIndex,
        amount: requireDecimalString(input.amount, 'amount'),
        nonce: state.nonce,
      },
      input,
    );
  }

  /** The same action from calldata somebody else encoded, keeping its nonce. */
  async actionFromCalldata(
    contract: Address,
    data: Hex,
    labels: { taskId?: string; idempotencyKey?: string } = {},
  ): Promise<DelegatedExecuteAction> {
    const args = this.mechanism.decodeExecution(data);
    return this.actionFrom(await this.readGrant(contract, args.grantId), args, labels);
  }

  private async operationFor(
    input: AuthorizationInput,
    operation: DelegatedOperationInput,
  ): Promise<LoopOperation> {
    if (operation.kind === 'transfer') {
      if (operation.allowContractRecipient !== true) {
        const code = await this.client.getCode({ address: operation.recipient });
        if (code && code !== '0x') {
          throw new ConfigurationError(
            `recipient ${operation.recipient} is a contract. Tokens sent to a pool, vault or router can often be collected by anyone, including a stolen executor key. If it is a wallet, pass allowContractRecipient: true.`,
          );
        }
      }
      return {
        target: input.token,
        selector: toFunctionSelector(TRANSFER_FROM_SIGNATURE),
        beneficiary: operation.recipient,
        minSharesPerAsset: 0n,
      };
    }
    let floor: bigint;
    if (operation.minSharesPerAsset === undefined) {
      floor = await this.defaultShareFloor(operation.vault, input.token);
    } else {
      floor = BigInt(requireDecimalString(operation.minSharesPerAsset, 'minSharesPerAsset'));
    }
    if (floor === 0n) {
      throw new ConfigurationError(
        `vault ${operation.vault} needs a minSharesPerAsset above zero; without one the executor could deposit at a manipulated price`,
      );
    }
    return {
      target: operation.vault,
      selector: toFunctionSelector(VAULT_DEPOSIT_SIGNATURE),
      beneficiary: input.user,
      minSharesPerAsset: floor,
    };
  }

  private async defaultShareFloor(vault: Address, token: Address): Promise<bigint> {
    const read = { address: vault, abi: VAULT_RATE_ABI } as const;
    const [supply, rate, wholeToken] = await Promise.all([
      this.client.readContract({ ...read, functionName: 'totalSupply' }),
      this.client.readContract({ ...read, functionName: 'convertToShares', args: [ASSET_UNIT] }),
      this.client
        .readContract({ address: token, abi: VAULT_RATE_ABI, functionName: 'decimals' })
        .then((decimals) => 10n ** BigInt(decimals)),
    ]);
    if (supply === 0n || (rate * wholeToken) / ASSET_UNIT < MIN_SHARES_PER_WHOLE_TOKEN) {
      throw new ConfigurationError(
        `vault ${vault} is empty or its shares are too coarse to take a fair rate from. Pass minSharesPerAsset, and think twice: the first depositors of such a vault can set its price.`,
      );
    }
    return (rate * DEFAULT_MIN_SHARES_PERCENT) / 100n;
  }

  private actionFrom(
    state: DelegationState,
    args: DelegatedExecutionArgs,
    labels: { taskId?: string; idempotencyKey?: string },
  ): DelegatedExecuteAction {
    const operation = state.operations[args.operationIndex];
    if (!operation) {
      throw new UnsupportedActionError(
        `grant ${args.grantId} has no operation ${args.operationIndex}; it has ${state.operations.length}`,
        { operationIndex: args.operationIndex },
      );
    }
    const data = this.mechanism.encodeExecution(args);
    return {
      type: 'delegated_execute',
      domain: 'evm',
      network: this.network,
      chainId: chainIdFor(this.network),
      mechanism: state.mechanism,
      contract: state.contract,
      grantId: args.grantId,
      grantor: state.grantor,
      token: state.token,
      amount: args.amount,
      operationIndex: args.operationIndex,
      operation: { ...operation },
      nonce: args.nonce,
      signature: this.mechanism.executeSignature,
      selector: data.slice(0, 10) as Hex,
      data,
      ...(labels.taskId ? { taskId: labels.taskId } : {}),
      ...(labels.idempotencyKey ? { idempotencyKey: labels.idempotencyKey } : {}),
    };
  }

  private approval(token: Address, spender: Address, amount: string): UserTransaction {
    return {
      description: `Allow ${spender} to move at most ${amount} base units of ${token}`,
      chainId: chainIdFor(this.network),
      to: token,
      data: encodeFunctionData({
        abi: ERC20_ABI,
        functionName: 'approve',
        args: [spender, BigInt(amount)],
      }),
    };
  }
}
