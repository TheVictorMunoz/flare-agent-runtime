/**
 * Regression tests for FLARE-RT-002.
 *
 * `consumeGrantForSigning` bounded its set of consumed grants by dropping the
 * oldest entry once it held more than 512. Those entries are not cache: they
 * are how `settle`, `markSubmitted` and `release` recognise a grant that has
 * already produced a signature. Evicting one revoked the ability to reconcile
 * a transaction that may already have been broadcast, and the trigger was
 * unrelated traffic: the audit PoC signed 513 grants and the settlement of
 * the first was rejected.
 *
 * The property under test: nothing removes a grant from the consumed set
 * except reaching a terminal state.
 */

import { describe, expect, it } from 'vitest';
import { normalizeAction } from '../../src/actions/normalize.js';
import { ReconciliationRequiredError } from '../../src/core/errors.js';
import { BOB, basePolicy, buildHarness } from '../helpers.js';

const XRPL_ACCOUNT = 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC';
const XRPL_DESTINATION = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';

const policy = (overrides: Record<string, unknown> = {}) =>
  basePolicy({
    xrpl: {
      enabled: true,
      maxAmountXrp: '100000',
      allowedDestinations: [XRPL_DESTINATION],
      blockedDestinations: [],
      requireSmartAccountDestination: false,
      allowedNetworks: ['testnet'],
    },
    ...overrides,
  });

const action = {
  type: 'xrpl_payment' as const,
  domain: 'xrpl' as const,
  xrplNetwork: 'testnet' as const,
  account: XRPL_ACCOUNT,
  destination: XRPL_DESTINATION,
  amountDrops: '1000',
};

const envelope = {
  TransactionType: 'Payment',
  Account: XRPL_ACCOUNT,
  Destination: XRPL_DESTINATION,
  Amount: '1000',
  Fee: '12',
  Sequence: 42,
  LastLedgerSequence: 5_000_020,
};

// Each grant is a distinct payment (amount 1000 + n drops): the runtime refuses
// an identical action while an earlier copy is unsettled, and these tests are
// about the grant ceiling, not about repeats.
let paymentCounter = 0;
function nextAction(): typeof action {
  paymentCounter += 1;
  return { ...action, amountDrops: String(1000 + paymentCounter) };
}
function envelopeFor(grant: { action: unknown }): typeof envelope {
  return { ...envelope, Amount: (grant.action as typeof action).amountDrops };
}

describe('FLARE-RT-002: a signed grant stays reconcilable until it is settled', () => {
  // The recorded proof of concept, at the exact boundary that used to fail.
  it('settles the first of 513 signed grants', async () => {
    const { wallet, store, xrplSigner } = buildHarness(policy(), {
      // Above the 513 the PoC uses, so the fail-closed ceiling added alongside
      // this fix does not mask the eviction being tested.
      maxOutstandingSignedGrants: 1000,
    });

    const first = await wallet.authorize(nextAction());
    await wallet.signXrplTransaction(first, { transaction: envelopeFor(first) });

    for (let i = 0; i < 512; i += 1) {
      const grant = await wallet.authorize(nextAction());
      await wallet.signXrplTransaction(grant, { transaction: envelopeFor(grant) });
    }
    expect(xrplSigner.signCallCount).toBe(513);
    expect(wallet.outstandingSignedGrantCount()).toBe(513);

    // The whole finding: this call used to throw.
    await wallet.settle(first, { status: 'confirmed', transactionHash: '0xdeadbeef' });

    expect(await store.getSpend(first.spendId!)).toMatchObject({ state: 'confirmed' });
    expect(wallet.outstandingSignedGrantCount()).toBe(512);
  });

  it('marks a submitted transaction on a grant signed long before', async () => {
    const { wallet, store } = buildHarness(policy(), { maxOutstandingSignedGrants: 1000 });

    const first = await wallet.authorize(nextAction());
    await wallet.signXrplTransaction(first, { transaction: envelopeFor(first) });
    for (let i = 0; i < 600; i += 1) {
      const grant = await wallet.authorize(nextAction());
      await wallet.signXrplTransaction(grant, { transaction: envelopeFor(grant) });
    }

    await wallet.markSubmitted(first, 'ABCDEF');
    expect(await store.getSpend(first.spendId!)).toMatchObject({
      state: 'submitted',
      txHash: 'ABCDEF',
    });
  });

  it('releases the first of many signed grants', async () => {
    const { wallet, store } = buildHarness(policy(), { maxOutstandingSignedGrants: 1000 });

    const first = await wallet.authorize(nextAction());
    await wallet.signXrplTransaction(first, { transaction: envelopeFor(first) });
    for (let i = 0; i < 520; i += 1) {
      const grant = await wallet.authorize(nextAction());
      await wallet.signXrplTransaction(grant, { transaction: envelopeFor(grant) });
    }

    // FLARE-RT-002: release() on a grant signed long before must still work.
    await wallet.release(first, 'abandoned by the caller');
    expect(wallet.outstandingSignedGrantCount()).toBe(520);
    // T8-5: this grant signed, so release() records needs_reconciliation and
    // keeps the hold. It used to assert `released`, which refunded the budget
    // for a signature that may already be on chain.
    expect(await store.getSpend(first.spendId!)).toMatchObject({ state: 'submitted' });
  });

  it('frees an outstanding slot only on settle or release', async () => {
    const { wallet } = buildHarness(policy(), { maxOutstandingSignedGrants: 1000 });

    const grant = await wallet.authorize(nextAction());
    await wallet.signXrplTransaction(grant, { transaction: envelopeFor(grant) });
    expect(wallet.outstandingSignedGrantCount()).toBe(1);

    // Bookkeeping short of terminal must not retire the grant.
    await wallet.markSubmitted(grant, 'ABCDEF');
    expect(wallet.outstandingSignedGrantCount()).toBe(1);

    await wallet.settle(grant, { status: 'confirmed', transactionHash: 'ABCDEF' });
    expect(wallet.outstandingSignedGrantCount()).toBe(0);
  });

  // The set is unbounded by design now, so neglecting settlement has to stop
  // signing rather than silently drop the record of a signature.
  it('stops signing instead of evicting when settlement is neglected', async () => {
    const { wallet, xrplSigner } = buildHarness(policy(), { maxOutstandingSignedGrants: 3 });

    const grants = [];
    for (let i = 0; i < 3; i += 1) {
      const grant = await wallet.authorize(nextAction());
      await wallet.signXrplTransaction(grant, { transaction: envelopeFor(grant) });
      grants.push(grant);
    }
    expect(xrplSigner.signCallCount).toBe(3);

    const overflow = await wallet.authorize(nextAction());
    await expect(
      wallet.signXrplTransaction(overflow, { transaction: envelopeFor(overflow) }),
    ).rejects.toBeInstanceOf(ReconciliationRequiredError);
    expect(xrplSigner.signCallCount).toBe(3);

    // Every earlier grant is still reconcilable; none was sacrificed.
    for (const grant of grants) {
      await wallet.settle(grant, { status: 'confirmed', transactionHash: 'ABCDEF' });
    }

    // And signing resumes once the backlog is cleared.
    await wallet.signXrplTransaction(overflow, { transaction: envelopeFor(overflow) });
    expect(xrplSigner.signCallCount).toBe(4);
  });

  it('names the outstanding work in the reconciliation error', async () => {
    const { wallet } = buildHarness(policy(), { maxOutstandingSignedGrants: 1 });

    const first = await wallet.authorize(nextAction());
    await wallet.signXrplTransaction(first, { transaction: envelopeFor(first) });

    const overflow = await wallet.authorize(nextAction());
    await expect(
      wallet.signXrplTransaction(overflow, { transaction: envelopeFor(overflow) }),
    ).rejects.toThrow(/outstandingSignedActions/);
  });

  // Grant objects do not survive a restart. The durable record of the same
  // work is the spend ledger, which is what reconciliation reads.
  it('exposes unsettled signed work durably, for recovery after a restart', async () => {
    const { wallet } = buildHarness(policy(), { maxOutstandingSignedGrants: 1000 });

    const settled = await wallet.authorize(nextAction());
    await wallet.signXrplTransaction(settled, { transaction: envelopeFor(settled) });
    await wallet.settle(settled, { status: 'confirmed', transactionHash: 'ABCDEF' });

    const broadcast = await wallet.authorize(nextAction());
    await wallet.signXrplTransaction(broadcast, { transaction: envelopeFor(broadcast) });
    await wallet.markSubmitted(broadcast, 'FEDCBA');

    const outstanding = await wallet.outstandingSignedActions();
    const ids = outstanding.map((record) => record.id);
    expect(ids).toContain(broadcast.spendId);
    expect(ids).not.toContain(settled.spendId);
  });

  it('still refuses a second signature from one grant', async () => {
    const { wallet, xrplSigner } = buildHarness(policy());
    const grant = await wallet.authorize(nextAction());

    await wallet.signXrplTransaction(grant, { transaction: envelopeFor(grant) });
    await expect(
      wallet.signXrplTransaction(grant, { transaction: envelopeFor(grant) }),
    ).rejects.toThrow(/already been used to sign/);
    expect(xrplSigner.signCallCount).toBe(1);
  });

  it('bounds outstanding EVM signatures on the same ceiling', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy({ networks: ['coston2'] }), {
      maxOutstandingSignedGrants: 1,
    });

    const evmAction = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '1',
    });
    const request = {
      to: BOB,
      data: '0x' as const,
      value: 1n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 25_000_000_000n,
    };

    const first = await wallet.authorize(evmAction);
    await wallet.signEvmTransaction(first, request);

    const overflow = await wallet.authorize({ ...evmAction, amount: '2' } as typeof evmAction);
    await expect(
      wallet.signEvmTransaction(overflow, { ...request, value: 2n }),
    ).rejects.toBeInstanceOf(ReconciliationRequiredError);
    expect(evmSigner.signCallCount).toBe(1);
  });
});
