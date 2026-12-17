/**
 * Attacks on the FAR side of delegated execution: actions built by hand to make
 * policy read one thing while the executor signs another. No chain; the grant is
 * supplied as the runtime would supply it, and every refusal must come before
 * the signer is reached.
 */

import { encodeFunctionData, parseAbi } from 'viem';
import { describe, expect, it } from 'vitest';
import type { AgentAction, DelegatedExecuteAction } from '../../src/actions/types.js';
import { summarizeAction } from '../../src/policy/approvals.js';
import { PolicyDeniedError } from '../../src/core/errors.js';
import type { Hex } from '../../src/core/types.js';
import {
  LOOP_EXECUTE_SIGNATURE,
  TRANSFER_FROM_SIGNATURE,
  VAULT_DEPOSIT_SIGNATURE,
  type DelegationState,
} from '../../src/delegation/mechanism.js';
import type { Evaluation } from '../../src/policy/engine.js';
import type { PolicyInput } from '../../src/policy/schema.js';
import {
  RESERVE_ZERO_LOTS,
  ALICE,
  MALLORY,
  USDT0,
  VAULT,
  basePolicy,
  buildHarness,
} from '../helpers.js';
import { LISTED, LOOP, USER, actionFor, loop, state } from '../delegation-fixture.js';

async function attempt(
  action: DelegatedExecuteAction,
  options: { grant?: Partial<DelegationState> | null; policy?: Partial<PolicyInput> } = {},
) {
  const h = buildHarness(basePolicy({ contracts: LISTED, ...options.policy }));
  const outcome = await h.wallet
    .authorize(action, {
      selfEvmAddress: ALICE,
      ...(options.grant === null ? {} : { delegation: { ...state, ...options.grant } }),
    })
    .then(
      () => 'ALLOW',
      (error: Error) => error,
    );
  expect(h.evmSigner.signCallCount).toBe(0);
  if (outcome !== 'ALLOW') expect(await h.store.listSpend({})).toEqual([]);
  return outcome;
}

async function denied(
  action: DelegatedExecuteAction,
  reason: RegExp,
  options: Parameters<typeof attempt>[1] = {},
) {
  const outcome = await attempt(action, options);
  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as Error).message).toMatch(reason);
  return outcome;
}

describe('a delegated action must match its calldata', () => {
  it('allows the honest actions this file tampers with', async () => {
    expect(await attempt(actionFor())).toBe('ALLOW');
    expect(await attempt(actionFor({ operationIndex: 1 }))).toBe('ALLOW');
  });

  it.each([
    ['amount', { amount: '1' }],
    ['nonce', { nonce: '8' }],
    ['operationIndex', { operationIndex: 1 }],
    ['grant', { grantId: `0x${'bb'.repeat(32)}` as Hex }],
  ])('refuses a stated %s that the calldata does not carry', async (_name, fields) => {
    await denied(actionFor({}, fields), /does not match the calldata/);
  });

  it('refuses trailing bytes, another function and another mechanism', async () => {
    const honest = actionFor();
    await denied({ ...honest, data: `${honest.data}00` }, /canonical/);
    const approve = `0x095ea7b3${'00'.repeat(128)}` as Hex;
    await denied({ ...honest, data: approve, selector: '0x095ea7b3' }, /not a valid/);
    await denied({ ...honest, signature: TRANSFER_FROM_SIGNATURE }, /signature is not/);
    await denied({ ...honest, mechanism: 'constructor' as never }, /unknown delegation mechanism/);
  });

  it('will not sign different calldata under a grant for an honest action', async () => {
    const h = buildHarness(basePolicy({ contracts: LISTED }));
    const grant = await h.wallet.authorize(actionFor(), {
      selfEvmAddress: ALICE,
      delegation: state,
    });
    const request = { to: LOOP, chainId: 114, gas: 1n, maxFeePerGas: 1n, nonce: 0 } as const;
    for (const change of [
      { data: loop.encodeExecution({ ...actionFor(), amount: '40' }) },
      { data: actionFor().data, to: USDT0 },
      { data: actionFor().data, value: 1n },
    ]) {
      await expect(h.wallet.signEvmTransaction(grant, { ...request, ...change })).rejects.toThrow(
        /does not match the authorized action/,
      );
    }
    expect(h.evmSigner.signCallCount).toBe(0);
  });
});

describe('a delegated action must match the grant on chain', () => {
  it('is denied when no verified grant is supplied', async () => {
    expect(await denied(actionFor(), /could not be verified/, { grant: null })).toBeInstanceOf(
      PolicyDeniedError,
    );
  });

  const honest = state.operations[0]!;
  it.each<[string, Partial<DelegatedExecuteAction>]>([
    ['a cheaper token', { token: VAULT }],
    ['another grantor', { grantor: MALLORY }],
    ['an allowed-looking recipient', { operation: { ...honest, beneficiary: ALICE } }],
    ['another target', { operation: { ...honest, target: VAULT } }],
    ['another function', { operation: { ...honest, signature: 'deposit(uint256,address)' } }],
  ])('refuses %s', async (_name, fields) => {
    await denied(actionFor({}, fields), /does not describe the grant/);
  });

  it.each<[string, Partial<DelegationState>, RegExp]>([
    ['revoked', { revoked: true }, /revoked/],
    ['expired', { blockTimestamp: 2_000 }, /expired/],
    ['not due yet', { nextExecutionAt: 1_001 }, /next execution at 1001/],
    ['at another nonce', { nonce: '8' }, /nonce 7 is not current/],
    ['nearly spent', { remaining: '9' }, /remaining budget 9/],
    ['capped lower', { maxPerExecution: '9' }, /per-execution limit 9/],
    ['for another executor', { executor: MALLORY }, /not this agent's wallet/],
  ])('refuses a grant that is %s', async (_name, grant, reason) => {
    await denied(actionFor(), reason, { grant });
  });

  it('refuses a zero amount', async () => {
    await denied(actionFor({ amount: '0' }), /non-zero/);
  });
});

describe('the ordinary policy rules still apply', () => {
  it('recipient rules cover the beneficiary, and the block list the grantor', async () => {
    const deny = { recipients: { default: 'deny' as const } };
    await denied(actionFor(), /not on the allowed recipients list/, { policy: deny });
    // A deposit returns to the user, so it needs no recipient entry.
    expect(await attempt(actionFor({ operationIndex: 1 }), { policy: deny })).toBe('ALLOW');
    await denied(actionFor({ operationIndex: 1 }), /blocked recipients/, {
      policy: { recipients: { block: [USER] } },
    });
  });

  it('asset rules cover the token', async () => {
    await denied(actionFor(), /not in the allowed assets/, {
      policy: { assets: { allowed: ['FLR'] } },
    });
    await denied(actionFor(), /could not be established/, {
      policy: { assets: { blocked: ['USDT0'] } },
    });
  });

  it('contract rules cover the Loop contract, the vault and the token', async () => {
    const allow = LISTED!.allow!;
    await denied(actionFor(), /must be listed/, { policy: { contracts: { default: 'allow' } } });
    await denied(actionFor(), /is not allowed on contract/, {
      policy: { contracts: { default: 'deny', allow: [{ address: LOOP, methods: ['x()'] }] } },
    });
    await denied(actionFor({ operationIndex: 1 }), /delegated operation: contract/, {
      policy: { contracts: { default: 'deny', allow: [allow[0]!] } },
    });
    await denied(actionFor(), /blocked contracts/, {
      policy: { contracts: { ...LISTED, block: [USDT0] } },
    });
  });

  it('refuses the same calldata as a raw contract call, even on a wildcard rule', async () => {
    const h = buildHarness(
      basePolicy({
        contracts: {
          default: 'deny',
          allow: [{ address: LOOP, methods: ['*'] }],
          allowUndecodable: true,
        },
      }),
    );
    const { normalizeContractCall } = await import('../../src/actions/normalize.js');
    for (const abi of [undefined, [`function ${LOOP_EXECUTE_SIGNATURE}`]]) {
      const raw = normalizeContractCall({
        type: 'contract_call',
        network: 'coston2',
        contract: LOOP,
        data: actionFor().data,
        ...(abi ? { abi } : {}),
      });
      await expect(h.wallet.authorize(raw)).rejects.toThrow(/carries a delegated execution/);
    }
  });
});

describe("no other action type can carry somebody else's calldata", () => {
  const evm = { domain: 'evm', network: 'coston2', chainId: 114, value: '0' } as const;
  const transfer = encodeFunctionData({
    abi: parseAbi(['function transfer(address to, uint256 amount)']),
    args: [MALLORY, 500n],
  });
  const execute = actionFor().data;
  const carriers = (to: `0x${string}`, data: Hex, signature: string) => {
    const call = { ...evm, signature, selector: data.slice(0, 10) as Hex, data };
    const fasset = { ...call, assetManager: to, fAsset: USDT0, lots: '0', amount: '0' };
    const vault = { ...call, vault: to, amount: '0', receiver: ALICE, owner: ALICE };
    return [
      {
        ...call,
        type: 'smart_account_execute',
        masterAccountController: to,
        xrplAccount: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
        personalAccount: ALICE,
        targets: [],
      },
      { ...fasset, type: 'fasset_reserve_collateral' },
      { ...fasset, type: 'fasset_execute_minting' },
      { ...fasset, type: 'fasset_redeem' },
      { ...vault, type: 'vault_deposit' },
      { ...vault, type: 'vault_withdraw' },
      { ...vault, type: 'vault_redeem' },
    ] as unknown as AgentAction[];
  };

  it.each([
    ['a delegated execution', carriers(LOOP, execute, LOOP_EXECUTE_SIGNATURE)],
    ['a token transfer', carriers(USDT0, transfer, 'transfer(address,uint256)')],
  ])('refuses %s in every typed contract action', async (_name, actions) => {
    // The most permissive contract policy there is.
    const h = buildHarness(
      basePolicy({ contracts: { default: 'allow', allow: LISTED!.allow, allowUndecodable: true } }),
    );
    for (const action of actions) {
      await expect(h.wallet.authorize(action), action.type).rejects.toThrow(/inconsistent/);
    }
    expect(h.evmSigner.signCallCount).toBe(0);
  });

  it("refuses a vault deposit under a controller call, and a signature that is not the selector's", async () => {
    const h = buildHarness(basePolicy());
    const deposit = encodeFunctionData({
      abi: parseAbi(['function deposit(uint256 assets, address receiver)']),
      args: [5n, MALLORY],
    });
    const [smartAccount] = carriers(VAULT, deposit, VAULT_DEPOSIT_SIGNATURE);
    await expect(h.wallet.authorize(smartAccount!)).rejects.toThrow(/MasterAccountController/);
    const reserve = {
      ...evm,
      ...RESERVE_ZERO_LOTS,
      type: 'fasset_reserve_collateral',
      assetManager: VAULT,
      fAsset: USDT0,
      lots: '0',
      amount: '0',
      signature: 'reserveCollateral(uint256)',
    } as unknown as AgentAction;
    await expect(h.wallet.authorize(reserve)).rejects.toThrow(/does not hash/);
  });

  it('shows the owner which vault a deposit goes to', () => {
    const summary = summarizeAction(actionFor({ operationIndex: 1 }), {} as Evaluation);
    expect(JSON.stringify(summary)).toContain(VAULT);
  });

  it('refuses a share floor that is not the one on chain', async () => {
    const vault = state.operations[1]!;
    await denied(
      actionFor({ operationIndex: 1 }, { operation: { ...vault, minSharesPerAsset: '1' } }),
      /does not describe the grant/,
    );
  });
});
