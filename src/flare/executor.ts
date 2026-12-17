/**
 * EVM execution.
 *
 * The pipeline is prepare -> simulate -> evaluate -> sign -> broadcast -> wait.
 * Simulation happens before policy evaluation so the engine can enforce gas and
 * fee limits against real numbers, and so a transaction that would revert is
 * rejected before anything is reserved or signed.
 *
 * Simulation is not a substitute for policy and policy is not a substitute for
 * simulation. Both run.
 */

import {
  BaseError,
  keccak256,
  ContractFunctionRevertedError,
  type Hex as ViemHex,
  type TransactionReceipt,
} from 'viem';
import { encodeEvmAction } from '../actions/encode.js';
import type { EvmAction } from '../actions/types.js';

export { encodeEvmAction };
import { RpcError, SimulationFailedError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { Address, Hex, JsonObject } from '../core/types.js';
import type { SimulationSummary } from '../policy/engine.js';
import type { EvmTransactionRequest } from '../signers/types.js';
import type { AgentWallet, AuthorizationGrant } from '../wallet/agent-wallet.js';
import type { FlareClient } from './client.js';

export interface PreparedEvmTransaction {
  to: Address;
  data: Hex;
  value: bigint;
  chainId: number;
  from: Address;
}

export interface EvmExecutionResult {
  transactionHash: Hex;
  receipt?: JsonObject;
  status: 'submitted' | 'confirmed' | 'failed';
  explorerUrl: string;
  simulation: SimulationSummary;
}

/** Pull a useful revert reason out of a viem error chain. */
export function describeRevert(error: unknown): { revertReason?: string; error: string } {
  if (error instanceof BaseError) {
    const reverted = error.walk((candidate) => candidate instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      const name = reverted.data?.errorName;
      const args = reverted.data?.args;
      const detail = name
        ? `${name}(${(args ?? []).map((value) => String(value)).join(', ')})`
        : reverted.reason;
      return {
        ...(detail ? { revertReason: detail } : {}),
        error: error.shortMessage,
      };
    }
    return {
      ...(error.details ? { revertReason: error.details } : {}),
      error: error.shortMessage,
    };
  }
  return { error: error instanceof Error ? error.message : String(error) };
}

export class FlareExecutor {
  constructor(
    private readonly client: FlareClient,
    private readonly wallet: AgentWallet,
    private readonly logger: Logger,
  ) {}

  /** Build the transaction that would be sent, without sending it. */
  async prepare(action: EvmAction, from: Address): Promise<PreparedEvmTransaction> {
    const { to, data, value } = encodeEvmAction(action);
    return { to, data, value, chainId: action.chainId, from: action.from ?? from };
  }

  /**
   * Static-call the transaction and estimate gas.
   *
   * Never throws for a reverting transaction: it returns `ok: false` with the
   * decoded reason so the policy engine can make the decision.
   */
  async simulate(action: EvmAction, from: Address): Promise<SimulationSummary> {
    const prepared = await this.prepare(action, from);

    try {
      await this.client.publicClient.call({
        account: prepared.from,
        to: prepared.to,
        data: prepared.data === '0x' ? undefined : (prepared.data as ViemHex),
        value: prepared.value,
      });
    } catch (error) {
      const described = describeRevert(error);
      this.logger.debug('simulation reverted', { action: action.type, ...described });
      return { ok: false, ...described };
    }

    // Never throws; see FlareClient.waitPastOwnWrite for why this comes first.
    await this.client.waitPastOwnWrite(prepared.from);
    let gasEstimate: bigint;
    try {
      gasEstimate = await this.client.publicClient.estimateGas({
        account: prepared.from,
        to: prepared.to,
        data: prepared.data === '0x' ? undefined : (prepared.data as ViemHex),
        value: prepared.value,
      });
    } catch (error) {
      const described = describeRevert(error);
      return { ok: false, ...described };
    }

    let effectiveFeeWei: string | undefined;
    try {
      const fees = await this.client.publicClient.estimateFeesPerGas();
      if (fees.maxFeePerGas) {
        effectiveFeeWei = (gasEstimate * fees.maxFeePerGas).toString();
      }
    } catch {
      // Fee estimation is advisory; its absence must not block a simulation.
    }

    return {
      ok: true,
      gasEstimate: gasEstimate.toString(),
      ...(effectiveFeeWei ? { effectiveFeeWei } : {}),
    };
  }

  /**
   * Sign and broadcast an already-authorized action.
   *
   * Requires a grant, so this cannot be called on an action that did not pass
   * the policy gate.
   */
  async execute(
    grant: AuthorizationGrant,
    action: EvmAction,
    from: Address,
    simulation: SimulationSummary,
    options: { waitForReceipt?: boolean; timeoutMs?: number } = {},
  ): Promise<EvmExecutionResult> {
    const prepared = await this.prepare(action, from);

    const [nonce, fees] = await Promise.all([
      this.client.publicClient.getTransactionCount({ address: prepared.from, blockTag: 'pending' }),
      this.client.publicClient.estimateFeesPerGas(),
    ]);

    const gas = simulation.gasEstimate
      ? // 20% headroom over the estimate, which is standard practice for
        // transactions whose state may shift between estimate and inclusion.
        (BigInt(simulation.gasEstimate) * 120n) / 100n
      : 500_000n;

    const request: EvmTransactionRequest = {
      to: prepared.to,
      chainId: prepared.chainId,
      value: prepared.value,
      gas,
      nonce,
      ...(prepared.data !== '0x' ? { data: prepared.data } : {}),
      ...(fees.maxFeePerGas ? { maxFeePerGas: fees.maxFeePerGas } : {}),
      ...(fees.maxPriorityFeePerGas ? { maxPriorityFeePerGas: fees.maxPriorityFeePerGas } : {}),
    };

    await this.wallet.markSigning(grant);
    const signed = await this.wallet.signEvmTransaction(grant, request);
    // The hash of a signed transaction is fixed by its bytes, so it can be
    // recorded before broadcast. A crash from here on leaves a findable hash.
    await this.wallet.markSigned(grant, {
      hash: keccak256(signed as ViemHex),
      raw: signed,
      nonce,
      from: prepared.from,
      chainId: prepared.chainId,
    });

    let transactionHash: Hex;
    try {
      transactionHash = (await this.client.publicClient.sendRawTransaction({
        serializedTransaction: signed as ViemHex,
      })) as Hex;
    } catch (error) {
      // The transaction was signed. Whether the node accepted it is unknown for
      // some failures, so the caller settles this as needing reconciliation
      // rather than releasing the reservation.
      throw new RpcError(
        `Broadcast failed after signing: ${broadcastErrorText(error)}. Check whether the transaction reached the network before retrying.`,
        { action: action.type },
      );
    }

    await this.wallet.markSubmitted(grant, transactionHash);

    if (options.waitForReceipt === false) {
      return {
        transactionHash,
        status: 'submitted',
        explorerUrl: this.client.explorerTxUrl(transactionHash),
        simulation,
      };
    }

    const receipt = await this.client.waitForReceipt(transactionHash, {
      timeoutMs: options.timeoutMs ?? 120_000,
    });

    return {
      transactionHash,
      status: receipt.status === 'success' ? 'confirmed' : 'failed',
      receipt: summarizeReceipt(receipt),
      explorerUrl: this.client.explorerTxUrl(transactionHash),
      simulation,
    };
  }

  /** Convenience for callers that want the simulation to be fatal. */
  async simulateOrThrow(action: EvmAction, from: Address): Promise<SimulationSummary> {
    const result = await this.simulate(action, from);
    if (!result.ok) {
      throw new SimulationFailedError(
        `Simulation failed for ${action.type}: ${result.revertReason ?? result.error ?? 'unknown reason'}`,
        { actionType: action.type, revertReason: result.revertReason ?? null },
      );
    }
    return result;
  }
}

/**
 * The node's reason, without the request. viem's full message quotes the raw
 * signed transaction, which anyone who reads the error could broadcast.
 */
function broadcastErrorText(error: unknown): string {
  if (error instanceof BaseError) {
    return [error.shortMessage, error.details].filter(Boolean).join(' ');
  }
  return error instanceof Error ? error.message : String(error);
}

export function summarizeReceipt(receipt: TransactionReceipt): JsonObject {
  return {
    transactionHash: receipt.transactionHash,
    status: receipt.status,
    blockNumber: receipt.blockNumber.toString(),
    gasUsed: receipt.gasUsed.toString(),
    effectiveGasPrice: receipt.effectiveGasPrice?.toString() ?? null,
    from: receipt.from,
    to: receipt.to,
    logsCount: receipt.logs.length,
  };
}
