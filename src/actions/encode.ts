/**
 * Action encoding.
 *
 * Lives with the actions rather than with the executor because two places need
 * it: the executor, to build the transaction, and the wallet, to check that the
 * transaction it is being asked to sign is the one policy actually evaluated.
 */

import { encodeFunctionData } from 'viem';
import { ERC20_ABI } from './normalize.js';
import type { Address, Hex } from '../core/types.js';
import type {
  ContractCallAction,
  EvmAction,
  NativeTransferAction,
  TokenApproveAction,
  TokenTransferAction,
} from './types.js';

/** Turn a normalized EVM action into concrete calldata. */
export function encodeEvmAction(action: EvmAction): { to: Address; data: Hex; value: bigint } {
  switch (action.type) {
    case 'native_transfer': {
      const typed = action as NativeTransferAction;
      return { to: typed.recipient, data: '0x' as Hex, value: BigInt(typed.amount) };
    }
    case 'token_transfer': {
      const typed = action as TokenTransferAction;
      return {
        to: typed.token,
        data: encodeFunctionData({
          abi: ERC20_ABI,
          functionName: 'transfer',
          args: [typed.recipient, BigInt(typed.amount)],
        }) as Hex,
        value: 0n,
      };
    }
    case 'token_approve': {
      const typed = action as TokenApproveAction;
      return {
        to: typed.token,
        data: encodeFunctionData({
          abi: ERC20_ABI,
          functionName: 'approve',
          args: [typed.spender, BigInt(typed.amount)],
        }) as Hex,
        value: 0n,
      };
    }
    case 'contract_call': {
      const typed = action as ContractCallAction;
      return { to: typed.contract, data: typed.data, value: BigInt(typed.value) };
    }
    case 'vault_deposit':
    case 'vault_withdraw':
    case 'vault_redeem':
      return { to: action.vault, data: action.data, value: 0n };
    case 'fasset_reserve_collateral':
    case 'fasset_execute_minting':
    case 'fasset_redeem':
      return { to: action.assetManager, data: action.data, value: BigInt(action.value) };
    case 'smart_account_execute':
      return {
        to: action.masterAccountController,
        data: action.data,
        value: BigInt(action.value),
      };
    case 'delegated_execute':
      return { to: action.contract, data: action.data, value: 0n };
    default: {
      const exhaustive: never = action;
      throw new Error(`Unhandled EVM action: ${JSON.stringify(exhaustive)}`);
    }
  }
}
