/**
 * Regressions for the battle-test T2 findings (policy schema fuzzing).
 *
 * Each block reproduces one counterexample the fuzzer in
 * `tests/policy-fuzz.test.ts` or the hand review of `src/policy/schema.ts`
 * produced: a policy document whose plain reading forbids an action that the
 * wallet nonetheless granted. Write-ups are in `docs/battle/T2.md`.
 */

import { describe, expect, it } from 'vitest';
import { normalizeAction, normalizeContractCall } from '../../src/actions/normalize.js';
import { PolicyDeniedError } from '../../src/core/errors.js';
import { BOB, USDT0, basePolicy, buildHarness } from '../helpers.js';

describe('T2-01: ERC-20 calldata sent as a raw contract_call', () => {
  const policy = basePolicy({
    spending: { perTransactionUsd: '1', perAsset: {} },
    recipients: { default: 'deny', allow: [], block: [] },
  });

  it('cannot move USD₮0 past the spending limit and the recipient rule', async () => {
    const { wallet, evmSigner } = buildHarness(policy);
    // 1,000,000 USD₮0 to a recipient the policy does not allow.
    const call = normalizeContractCall({
      type: 'contract_call',
      network: 'coston2',
      contract: USDT0,
      abi: ['function transfer(address to, uint256 amount) returns (bool)'],
      functionName: 'transfer',
      args: [BOB, 1_000_000_000_000n],
    });

    const evaluation = await wallet.evaluate(call);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('token_transfer');
    await expect(wallet.authorize(call)).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('denies approve, transferFrom and increaseAllowance by selector, whatever ABI names them', async () => {
    const { wallet } = buildHarness(basePolicy());
    const calls = [
      { abi: 'function approve(address spender, uint256 amount)', fn: 'approve', args: [BOB, 1n] },
      {
        abi: 'function transferFrom(address from, address to, uint256 amount)',
        fn: 'transferFrom',
        args: [BOB, BOB, 1n],
      },
      {
        abi: 'function increaseAllowance(address spender, uint256 added)',
        fn: 'increaseAllowance',
        args: [BOB, 1n],
      },
    ];
    for (const { abi, fn, args } of calls) {
      const action = normalizeContractCall({
        type: 'contract_call',
        network: 'coston2',
        contract: USDT0,
        abi: [abi],
        functionName: fn,
        args,
      });
      const evaluation = await wallet.evaluate(action);
      expect(evaluation.decision, fn).toBe('DENY');
    }
  });

  it('still allows the same movement as a token_transfer inside the limits', async () => {
    const { wallet } = buildHarness(
      basePolicy({
        spending: { perTransactionUsd: '1', perAsset: {} },
        recipients: { default: 'deny', allow: [BOB], block: [] },
      }),
    );
    const evaluation = await wallet.evaluate(
      normalizeAction({
        type: 'token_transfer',
        network: 'coston2',
        token: USDT0,
        recipient: BOB,
        amount: '500000',
        decimals: 6,
      }),
    );
    expect(evaluation.decision).toBe('ALLOW');
  });
});
