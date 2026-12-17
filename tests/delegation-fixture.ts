/** One honest delegated execution, its on-chain grant, and a policy that allows it. */

import type { DelegatedExecuteAction } from '../src/actions/types.js';
import type { Hex } from '../src/core/types.js';
import {
  DELEGATION_MECHANISMS,
  LOOP_EXECUTE_SIGNATURE,
  TRANSFER_FROM_SIGNATURE,
  VAULT_DEPOSIT_SIGNATURE,
  type DelegatedExecutionArgs,
  type DelegationState,
} from '../src/delegation/mechanism.js';
import type { PolicyInput } from '../src/policy/schema.js';
import { ALICE, BOB, USDT0, VAULT } from './helpers.js';

export const LOOP = '0x5555555555555555555555555555555555555555';
export const USER = '0x6666666666666666666666666666666666666666';
export const GRANT = `0x${'aa'.repeat(32)}` as Hex;
export const loop = DELEGATION_MECHANISMS['loop-v1'];

export const state: DelegationState = {
  mechanism: 'loop-v1',
  contract: LOOP,
  grantId: GRANT,
  grantor: USER,
  executor: ALICE, // the harness signer
  token: USDT0,
  operations: [
    {
      target: USDT0,
      selector: '0x23b872dd',
      signature: TRANSFER_FROM_SIGNATURE,
      beneficiary: BOB,
      minSharesPerAsset: '0',
    },
    {
      target: VAULT,
      selector: '0x6e553f65',
      signature: VAULT_DEPOSIT_SIGNATURE,
      beneficiary: USER,
      minSharesPerAsset: '950000000000000000',
    },
  ],
  maxPerExecution: '40',
  budget: '100',
  spent: '0',
  remaining: '100',
  nonce: '7',
  startsAt: 0,
  expiresAt: 2_000,
  nextExecutionAt: 0,
  minIntervalSeconds: 0,
  revoked: false,
  blockNumber: '1',
  blockTimestamp: 1_000,
};

export function actionFor(
  args: Partial<DelegatedExecutionArgs> = {},
  fields: Partial<DelegatedExecuteAction> = {},
): DelegatedExecuteAction {
  const full = { grantId: GRANT, operationIndex: 0, amount: '10', nonce: '7', ...args };
  const data = loop.encodeExecution(full);
  return {
    type: 'delegated_execute',
    domain: 'evm',
    network: 'coston2',
    chainId: 114,
    mechanism: 'loop-v1',
    contract: LOOP,
    grantor: USER,
    token: USDT0,
    operation: state.operations[full.operationIndex]!,
    signature: LOOP_EXECUTE_SIGNATURE,
    selector: data.slice(0, 10) as Hex,
    data,
    ...full,
    ...fields,
  };
}

export const LISTED: PolicyInput['contracts'] = {
  default: 'deny',
  allow: [
    { address: LOOP, methods: [LOOP_EXECUTE_SIGNATURE] },
    { address: VAULT, methods: [VAULT_DEPOSIT_SIGNATURE] },
  ],
};
