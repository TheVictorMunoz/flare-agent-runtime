/**
 * Delegated execution mechanisms.
 *
 * A user signs one authorization on chain; from then on this runtime's own
 * signer, a separate executor identity, may trigger what that authorization
 * allows. The limits live in the contract. What is here only lets the runtime
 * read them, check an execution against them before signing, and encode it.
 *
 * One mechanism exists: `loop-v1`, the LoopDelegation contract in `contracts/`.
 * The interface is what another contract-based mechanism would implement. An
 * ERC-4337 session key could supply `readGrant` and the codec, but it signs a
 * UserOperation rather than a transaction, so it would also need its own
 * grant-bound signing method on `AgentWallet`. That is not implemented.
 */

import {
  decodeFunctionData,
  encodeFunctionData,
  keccak256,
  toFunctionSelector,
  type PublicClient,
} from 'viem';
import { UnsupportedActionError } from '../core/errors.js';
import type { Address, Hex } from '../core/types.js';
import {
  LOOP_DELEGATION_ABI,
  LOOP_DELEGATION_ADDRESS,
  LOOP_DELEGATION_CODE_HASH,
} from './loop-artifact.js';

export type DelegationMechanismId = 'loop-v1';

/** One call the grant lets the executor trigger. */
export interface DelegatedOperation {
  /** Contract the delegation contract calls. */
  readonly target: Address;
  readonly selector: Hex;
  /** Canonical signature for `selector`. */
  readonly signature: string;
  /** Who receives the tokens or shares. */
  readonly beneficiary: Address;
  /** Fewest vault shares accepted per 1e18 base units of the token; '0' for a transfer. */
  readonly minSharesPerAsset: string;
}

/** On-chain state of a grant, read at one block. Amounts are base units. */
export interface DelegationState {
  readonly mechanism: DelegationMechanismId;
  readonly contract: Address;
  readonly grantId: Hex;
  /** The user whose tokens move. */
  readonly grantor: Address;
  readonly executor: Address;
  readonly token: Address;
  readonly operations: readonly DelegatedOperation[];
  readonly maxPerExecution: string;
  readonly budget: string;
  readonly spent: string;
  readonly remaining: string;
  /** Nonce the next execution must carry. */
  readonly nonce: string;
  readonly startsAt: number;
  readonly expiresAt: number;
  /** Earliest time the next execution is accepted. */
  readonly nextExecutionAt: number;
  readonly minIntervalSeconds: number;
  readonly revoked: boolean;
  readonly blockNumber: string;
  /** Timestamp of that block: grant times are judged by chain time. */
  readonly blockTimestamp: number;
}

export interface DelegatedExecutionArgs {
  readonly grantId: Hex;
  readonly operationIndex: number;
  readonly amount: string;
  readonly nonce: string;
}

/**
 * A delegation contract whose state may be believed. Both parts matter. The
 * code hash says what the contract does from now on; it says nothing about what
 * its constructor wrote, and creation code can store a forged grant and then
 * return the genuine runtime. The default address can only hold an honest
 * deployment, because CREATE2 derives it from the creation code. Any other
 * address is the owner's word that they know how it was deployed.
 */
export interface TrustedDelegationContract {
  readonly address: Address;
  readonly codeHash: Hex;
}

export interface DelegationMechanism {
  readonly id: DelegationMechanismId;
  /** Canonical signature of the function the executor calls. */
  readonly executeSignature: string;
  encodeExecution(args: DelegatedExecutionArgs): Hex;
  /** Throws unless `data` is exactly what `encodeExecution` produces. */
  decodeExecution(data: Hex): DelegatedExecutionArgs;
  /**
   * Read a grant. Throws unless `contract` is in `trusted` and the grant exists:
   * the getters of an unknown contract prove nothing about what it enforces.
   */
  readGrant(
    client: PublicClient,
    ref: { contract: Address; grantId: Hex },
    trusted: readonly TrustedDelegationContract[],
  ): Promise<DelegationState>;
}

export const TRANSFER_FROM_SIGNATURE = 'transferFrom(address,address,uint256)';
export const VAULT_DEPOSIT_SIGNATURE = 'deposit(uint256,address)';

const SIGNATURES: ReadonlyMap<string, string> = new Map(
  [TRANSFER_FROM_SIGNATURE, VAULT_DEPOSIT_SIGNATURE].map((signature) => [
    toFunctionSelector(signature).toLowerCase(),
    signature,
  ]),
);

export const LOOP_EXECUTE_SIGNATURE = 'executeLoop(bytes32,uint256,uint256,uint256)';

/** Throws unless `contract` is one of `trusted` and runs the code stated for it. */
export async function assertTrustedContract(
  client: PublicClient,
  contract: Address,
  trusted: readonly TrustedDelegationContract[],
  at: { blockNumber?: bigint } = {},
): Promise<void> {
  const entry = trusted.find(({ address }) => address.toLowerCase() === contract.toLowerCase());
  if (!entry) {
    throw new UnsupportedActionError(
      `${contract} is not a delegation contract this runtime trusts. Use the one at ${LOOP_DELEGATION_ADDRESS}, or list yours in delegation.trustedContracts`,
      { contract },
    );
  }
  const code = await client.getCode({ address: contract, ...at });
  const codeHash = code && code !== '0x' ? keccak256(code) : null;
  if (codeHash !== entry.codeHash.toLowerCase()) {
    throw new UnsupportedActionError(
      codeHash
        ? `${contract} does not run the expected delegation code (code hash ${codeHash}), so its limits cannot be trusted`
        : `${contract} has no code on this network; deploy it with delegations.prepareDeployment()`,
      { contract, codeHash },
    );
  }
}

const loopV1: DelegationMechanism = {
  id: 'loop-v1',
  executeSignature: LOOP_EXECUTE_SIGNATURE,

  encodeExecution({ grantId, operationIndex, amount, nonce }) {
    return encodeFunctionData({
      abi: LOOP_DELEGATION_ABI,
      functionName: 'executeLoop',
      args: [grantId, BigInt(operationIndex), BigInt(amount), BigInt(nonce)],
    });
  },

  decodeExecution(data) {
    let args: readonly unknown[] = [];
    try {
      const decoded = decodeFunctionData({ abi: LOOP_DELEGATION_ABI, data });
      if (decoded.functionName === 'executeLoop') args = decoded.args;
    } catch {
      // Reported below, with every other shape that is not an execution.
    }
    const [grantId, index, amount, nonce] = args as [Hex, bigint, bigint, bigint];
    if (grantId === undefined || index > 0xffn) {
      throw new UnsupportedActionError(`calldata is not a valid ${LOOP_EXECUTE_SIGNATURE} call`);
    }
    const parsed: DelegatedExecutionArgs = {
      grantId,
      operationIndex: Number(index),
      amount: amount.toString(),
      nonce: nonce.toString(),
    };
    // Decoding ignores trailing bytes. Refuse anything but the one canonical
    // encoding, so two byte strings can never stand for the same execution.
    if (this.encodeExecution(parsed).toLowerCase() !== data.toLowerCase()) {
      throw new UnsupportedActionError(
        `calldata is not a canonical ${LOOP_EXECUTE_SIGNATURE} call`,
      );
    }
    return parsed;
  },

  async readGrant(client, { contract, grantId }, trusted) {
    const block = await client.getBlock({ blockTag: 'latest' });
    const at = { blockNumber: block.number };
    await assertTrustedContract(client, contract, trusted, at);
    const [grant, operations] = await client.readContract({
      address: contract,
      abi: LOOP_DELEGATION_ABI,
      functionName: 'getGrant',
      args: [grantId],
      ...at,
    });
    if (/^0x0{40}$/.test(grant.owner)) {
      throw new UnsupportedActionError(`${contract} has no grant ${grantId}`, { grantId });
    }
    const { terms } = grant;
    const last = Number(grant.lastExecutedAt);
    return {
      mechanism: 'loop-v1',
      contract,
      grantId,
      grantor: grant.owner,
      executor: terms.executor,
      token: terms.token,
      operations: operations.map(({ target, selector, beneficiary, minSharesPerAsset }) => ({
        target,
        selector,
        beneficiary,
        minSharesPerAsset: minSharesPerAsset.toString(),
        signature: SIGNATURES.get(selector.toLowerCase()) ?? `unknown${selector}`,
      })),
      maxPerExecution: terms.maxPerExecution.toString(),
      budget: terms.budget.toString(),
      spent: grant.spent.toString(),
      remaining: (terms.budget - grant.spent).toString(),
      nonce: grant.nonce.toString(),
      startsAt: Number(terms.startsAt),
      expiresAt: Number(terms.expiresAt),
      nextExecutionAt: Math.max(
        Number(terms.startsAt),
        last === 0 ? 0 : last + Number(terms.minInterval),
      ),
      minIntervalSeconds: Number(terms.minInterval),
      revoked: grant.revoked,
      blockNumber: block.number.toString(),
      blockTimestamp: Number(block.timestamp),
    };
  },
};

export const DELEGATION_MECHANISMS: Readonly<Record<DelegationMechanismId, DelegationMechanism>> = {
  'loop-v1': loopV1,
};

/** Executor entry points, by lowercase selector. Never accepted as a raw contract call. */
export const DELEGATED_EXECUTION_SELECTORS: ReadonlyMap<string, DelegationMechanism> = new Map(
  Object.values(DELEGATION_MECHANISMS).map((mechanism) => [
    toFunctionSelector(mechanism.executeSignature).toLowerCase(),
    mechanism,
  ]),
);

export const DEFAULT_TRUSTED_CONTRACTS: readonly TrustedDelegationContract[] = [
  { address: LOOP_DELEGATION_ADDRESS, codeHash: LOOP_DELEGATION_CODE_HASH },
];
