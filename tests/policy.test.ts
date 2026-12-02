/**
 * Policy enforcement.
 *
 * The mandatory policy cases from the build specification, plus the ones that
 * matter most in practice: that a REQUIRE_APPROVAL decision reaches no signer,
 * and that an approval is bound to the exact action it was granted for.
 */

import { describe, expect, it } from 'vitest';
import { normalizeAction, normalizeContractCall } from '../src/actions/normalize.js';
import { actionHash } from '../src/actions/hash.js';
import {
  ApprovalMismatchError,
  ApprovalRequiredError,
  PolicyDeniedError,
} from '../src/core/errors.js';
import { ALICE, BOB, MALLORY, VAULT, basePolicy, buildHarness } from './helpers.js';

const NATIVE_1 = '1000000000000000000';

describe('policy: allowed actions', () => {
  it('allows a payment that fits every limit', async () => {
    const { wallet } = buildHarness(
      basePolicy({ spending: { perTransactionUsd: '5', dailyUsd: '10', perAsset: {} } }),
    );

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: NATIVE_1,
    });

    const evaluation = await wallet.evaluate(action);
    expect(evaluation.decision).toBe('ALLOW');
    expect(evaluation.usdAmount).toBe('1');

    const grant = await wallet.authorize(action);
    expect(grant.spendId).toBeDefined();
  });
});

describe('policy: transaction limits', () => {
  it('denies an amount above the per-transaction USD limit', async () => {
    const { wallet } = buildHarness(
      basePolicy({ spending: { perTransactionUsd: '0.5', perAsset: {} } }),
    );

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: NATIVE_1,
    });

    const evaluation = await wallet.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('perTransactionUsd');
    await expect(wallet.authorize(action)).rejects.toBeInstanceOf(PolicyDeniedError);
  });

  it('denies an amount above a deterministic per-asset unit limit', async () => {
    const { wallet } = buildHarness(
      basePolicy({
        spending: {
          perAsset: { 'coston2:native': { perTransactionUnits: '500000000000000000' } },
        },
      }),
    );

    const evaluation = await wallet.evaluate(
      normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        recipient: BOB,
        amount: NATIVE_1,
      }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('perTransactionUnits');
  });

  it('enforces the daily cumulative limit across separate actions', async () => {
    const { wallet } = buildHarness(
      basePolicy({ spending: { perTransactionUsd: '4', dailyUsd: '3', perAsset: {} } }),
    );

    const makeAction = (recipient: string) =>
      normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        recipient,
        amount: '2000000000000000000',
      });

    await wallet.authorize(makeAction(BOB));
    // The second $2 would take the day to $4 against a $3 cap.
    await expect(wallet.authorize(makeAction(MALLORY))).rejects.toThrow(/dailyUsd/);
  });

  it('does not let concurrent requests bypass the cumulative limit', async () => {
    const { wallet } = buildHarness(
      basePolicy({ spending: { perTransactionUsd: '30', dailyUsd: '100', perAsset: {} } }),
    );

    // Five simultaneous $30 requests against a $100 daily cap.
    const attempts = Array.from({ length: 5 }, (_, index) =>
      wallet.authorize(
        normalizeAction({
          type: 'native_transfer',
          network: 'coston2',
          recipient: BOB,
          // Distinct amounts: identical actions would be refused as repeats
          // before the limit is even consulted.
          amount: `2999999999999999999${index}`,
          idempotencyKey: `concurrent-${index}`,
        }),
      ),
    );

    const results = await Promise.allSettled(attempts);
    const granted = results.filter((result) => result.status === 'fulfilled');
    const denied = results.filter((result) => result.status === 'rejected');

    expect(granted).toHaveLength(3);
    expect(denied).toHaveLength(2);
    for (const rejection of denied) {
      expect((rejection as PromiseRejectedResult).reason).toBeInstanceOf(PolicyDeniedError);
    }
  });

  it('enforces a rate limit by action count', async () => {
    const { wallet } = buildHarness(
      basePolicy({ rateLimits: [{ windowMinutes: 60, maxActions: 2 }] }),
    );

    for (let index = 0; index < 2; index += 1) {
      await wallet.authorize(
        normalizeAction({
          type: 'native_transfer',
          network: 'coston2',
          recipient: BOB,
          amount: `${index + 1}`,
          idempotencyKey: `rate-${index}`,
        }),
      );
    }

    await expect(
      wallet.authorize(
        normalizeAction({
          type: 'native_transfer',
          network: 'coston2',
          recipient: BOB,
          amount: '3',
          idempotencyKey: 'rate-3',
        }),
      ),
    ).rejects.toThrow(/rate limit/);
  });
});

describe('policy: recipients, assets, networks and expiry', () => {
  it('denies a blocked recipient', async () => {
    const { wallet } = buildHarness(
      basePolicy({ recipients: { default: 'allow', allow: [], block: [MALLORY] } }),
    );

    const evaluation = await wallet.evaluate(
      normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        recipient: MALLORY,
        amount: '1',
      }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('blocked recipients');
  });

  it('denies a recipient absent from the allowlist when the default is deny', async () => {
    const { wallet } = buildHarness(
      basePolicy({ recipients: { default: 'deny', allow: [BOB], block: [] } }),
    );

    await expect(
      wallet.authorize(
        normalizeAction({
          type: 'native_transfer',
          network: 'coston2',
          recipient: MALLORY,
          amount: '1',
        }),
      ),
    ).rejects.toThrow(/not on the allowed recipients list/);
  });

  it('denies an unsupported network', async () => {
    const { wallet } = buildHarness(basePolicy({ networks: ['coston2'] }));
    const evaluation = await wallet.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'flare', recipient: BOB, amount: '1' }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('not in the allowed networks');
  });

  it('denies a blocked asset', async () => {
    const token = '0x5555555555555555555555555555555555555555';
    const { wallet } = buildHarness(basePolicy({ assets: { blocked: [token] } }));
    const evaluation = await wallet.evaluate(
      normalizeAction({
        type: 'token_transfer',
        network: 'coston2',
        token,
        recipient: BOB,
        amount: '1',
      }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('is blocked');
  });

  it('denies once the authority has expired', async () => {
    const { wallet, clock } = buildHarness(
      basePolicy({ agent: { name: 'test', expiresAt: '2026-08-10T13:00:00Z' } }),
    );

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '1',
    });
    expect((await wallet.evaluate(action)).decision).toBe('ALLOW');

    clock.advance(2 * 60 * 60 * 1000);
    const expired = await wallet.evaluate(action);
    expect(expired.decision).toBe('DENY');
    expect(expired.reasons.join(' ')).toContain('expired');
  });
});

describe('policy: contracts and selectors', () => {
  const depositAbi = ['function deposit(uint256 assets, address receiver) returns (uint256)'];
  const withdrawAbi = [
    'function withdraw(uint256 assets, address receiver, address owner) returns (uint256)',
  ];

  it('denies an unapproved contract when the default is deny', async () => {
    const { wallet } = buildHarness(
      basePolicy({
        contracts: { default: 'deny', allow: [], block: [], allowUndecodable: false },
      }),
    );

    const action = normalizeContractCall({
      type: 'contract_call',
      network: 'coston2',
      contract: VAULT,
      abi: depositAbi,
      functionName: 'deposit',
      args: [1n, ALICE],
    });

    const evaluation = await wallet.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('not in contracts.allow');
  });

  it('allows an approved contract and method pair', async () => {
    const { wallet } = buildHarness(
      basePolicy({
        contracts: {
          default: 'deny',
          allow: [{ address: VAULT, methods: ['deposit(uint256,address)'] }],
          block: [],
          allowUndecodable: false,
        },
      }),
    );

    const evaluation = await wallet.evaluate(
      normalizeContractCall({
        type: 'contract_call',
        network: 'coston2',
        contract: VAULT,
        abi: depositAbi,
        functionName: 'deposit',
        args: [1n, ALICE],
      }),
      // The deposit's receiver must be this agent (C3); the runtime supplies who that is.
      { selfEvmAddress: ALICE },
    );
    expect(evaluation.decision).toBe('ALLOW');
  });

  it('denies an allowed contract when the selector is not allowed', async () => {
    const { wallet } = buildHarness(
      basePolicy({
        contracts: {
          default: 'deny',
          allow: [{ address: VAULT, methods: ['deposit(uint256,address)'] }],
          block: [],
          allowUndecodable: false,
        },
      }),
    );

    const evaluation = await wallet.evaluate(
      normalizeContractCall({
        type: 'contract_call',
        network: 'coston2',
        contract: VAULT,
        abi: withdrawAbi,
        functionName: 'withdraw',
        args: [1n, ALICE, ALICE],
      }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('is not allowed on contract');
  });

  it('fails closed on calldata it cannot decode', async () => {
    const { wallet } = buildHarness(
      basePolicy({
        contracts: {
          default: 'allow',
          allow: [],
          block: [],
          allowUndecodable: false,
        },
      }),
    );

    const action = normalizeContractCall({
      type: 'contract_call',
      network: 'coston2',
      contract: VAULT,
      data: '0xdeadbeef00000000000000000000000000000000000000000000000000000000',
    });
    expect(action.undecodable).toBe(true);

    const evaluation = await wallet.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('could not be decoded');
  });
});

describe('policy: approvals', () => {
  const approvalPolicy = basePolicy({
    spending: { perTransactionUsd: '10', perAsset: {} },
    approval: {
      requiredAboveUsd: '0.5',
      requiredAboveUnits: {},
      requireForActionTypes: [],
      expiryMinutes: 30,
      requireWhenUnpriced: false,
    },
  });

  it('stops before signing and creates an approval request', async () => {
    const { wallet, evmSigner, approvals } = buildHarness(approvalPolicy);

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: NATIVE_1,
    });

    await expect(wallet.authorize(action)).rejects.toBeInstanceOf(ApprovalRequiredError);
    // The critical assertion: nothing reached the signer.
    expect(evmSigner.signCallCount).toBe(0);

    const pending = await approvals.list('pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.actionHash).toBe(actionHash(action));
  });

  it('does not reserve any budget when approval is required', async () => {
    const { wallet, store } = buildHarness(approvalPolicy);

    await expect(
      wallet.authorize(
        normalizeAction({
          type: 'native_transfer',
          network: 'coston2',
          recipient: BOB,
          amount: NATIVE_1,
        }),
      ),
    ).rejects.toBeInstanceOf(ApprovalRequiredError);

    expect(await store.listSpend()).toHaveLength(0);
  });

  it('executes once the owner approves the exact action', async () => {
    const { wallet, approvals, evmSigner } = buildHarness(approvalPolicy);

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: NATIVE_1,
    });

    const error = await wallet.authorize(action).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApprovalRequiredError);
    const approvalId = (error as ApprovalRequiredError).approvalId;

    await approvals.approve(approvalId, 'owner');
    const grant = await wallet.authorize(action, { approvalId });

    expect(grant.approvalId).toBe(approvalId);
    await wallet.signEvmTransaction(grant, {
      to: BOB,
      value: BigInt(NATIVE_1),
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    });
    expect(evmSigner.signCallCount).toBe(1);
  });

  it('rejects an approval reused for a modified action', async () => {
    const { wallet, approvals } = buildHarness(approvalPolicy);

    const original = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: NATIVE_1,
    });
    const error = await wallet.authorize(original).catch((cause: unknown) => cause);
    const approvalId = (error as ApprovalRequiredError).approvalId;
    await approvals.approve(approvalId, 'owner');

    // Same shape, different recipient. The hash changes, so the approval dies.
    const tampered = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: MALLORY,
      amount: NATIVE_1,
    });

    await expect(wallet.authorize(tampered, { approvalId })).rejects.toBeInstanceOf(
      ApprovalMismatchError,
    );
  });

  it('rejects an approval reused for a larger amount', async () => {
    const { wallet, approvals } = buildHarness(approvalPolicy);

    const original = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: NATIVE_1,
    });
    const error = await wallet.authorize(original).catch((cause: unknown) => cause);
    const approvalId = (error as ApprovalRequiredError).approvalId;
    await approvals.approve(approvalId, 'owner');

    const bigger = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '2000000000000000000',
    });

    await expect(wallet.authorize(bigger, { approvalId })).rejects.toBeInstanceOf(
      ApprovalMismatchError,
    );
  });

  it('rejects an expired approval', async () => {
    const { wallet, approvals, clock } = buildHarness(approvalPolicy);

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: NATIVE_1,
    });
    const error = await wallet.authorize(action).catch((cause: unknown) => cause);
    const approvalId = (error as ApprovalRequiredError).approvalId;
    await approvals.approve(approvalId, 'owner');

    clock.advance(31 * 60 * 1000);

    await expect(wallet.authorize(action, { approvalId })).rejects.toThrow(/expired/);
  });

  it('cannot use one approval twice', async () => {
    const { wallet, approvals } = buildHarness(approvalPolicy);

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: NATIVE_1,
    });
    const error = await wallet.authorize(action).catch((cause: unknown) => cause);
    const approvalId = (error as ApprovalRequiredError).approvalId;
    await approvals.approve(approvalId, 'owner');

    await wallet.authorize(action, { approvalId, idempotencyKey: 'first' });
    await expect(
      wallet.authorize(action, { approvalId, idempotencyKey: 'second' }),
    ).rejects.toThrow(/already been used/);
  });

  it('rejects a rejected approval', async () => {
    const { wallet, approvals } = buildHarness(approvalPolicy);

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: NATIVE_1,
    });
    const error = await wallet.authorize(action).catch((cause: unknown) => cause);
    const approvalId = (error as ApprovalRequiredError).approvalId;
    await approvals.reject(approvalId, 'owner');

    await expect(wallet.authorize(action, { approvalId })).rejects.toThrow(/rejected/);
  });
});

describe('policy: USD limits without a price', () => {
  it('fails closed when a USD limit is configured but no price resolves', async () => {
    const { wallet } = buildHarness(
      basePolicy({ spending: { perTransactionUsd: '1', perAsset: {} } }),
      { prices: {} },
    );

    const evaluation = await wallet.evaluate(
      normalizeAction({
        type: 'token_transfer',
        network: 'coston2',
        token: '0x5555555555555555555555555555555555555555',
        recipient: BOB,
        amount: '1000',
      }),
    );

    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('no USD price could be resolved');
  });

  it('still enforces deterministic unit limits without any oracle', async () => {
    const { wallet } = buildHarness(
      basePolicy({
        spending: {
          perAsset: { 'coston2:native': { perTransactionUnits: '100' } },
        },
      }),
      { prices: {} },
    );

    const allowed = await wallet.evaluate(
      normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        recipient: BOB,
        amount: '100',
      }),
    );
    expect(allowed.decision).toBe('ALLOW');

    const denied = await wallet.evaluate(
      normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        recipient: BOB,
        amount: '101',
      }),
    );
    expect(denied.decision).toBe('DENY');
  });
});
