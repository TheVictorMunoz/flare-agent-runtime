/**
 * Regression tests for FLARE-RT-001.
 *
 * The audited code compared the payment identity fields of an XRPL transaction
 * (TransactionType, Account, Destination, Amount, DestinationTag, Memos) and
 * signed whatever else the caller put in the object. Every one of those extra
 * fields is covered by the signature. The recorded proof of concept held a
 * legitimate 1 XRP payment grant and reached the signer with `Fee:
 * 1000000000`, a thousand XRP in fee against a one XRP payment.
 *
 * The assertion that matters in each case is `signCallCount === 0`: the defect
 * is not that a bad transaction is submitted, it is that a bad transaction is
 * signed at all.
 */

import { describe, expect, it } from 'vitest';
import { basePolicy, buildHarness } from '../helpers.js';

const XRPL_ACCOUNT = 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC';
const XRPL_DESTINATION = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';

const xrplPolicy = (overrides: Record<string, unknown> = {}) =>
  basePolicy({
    xrpl: {
      enabled: true,
      maxAmountXrp: '100',
      allowedDestinations: [XRPL_DESTINATION],
      blockedDestinations: [],
      requireSmartAccountDestination: false,
      allowedNetworks: ['testnet'],
      ...overrides,
    },
  });

const action = {
  type: 'xrpl_payment' as const,
  domain: 'xrpl' as const,
  xrplNetwork: 'testnet' as const,
  account: XRPL_ACCOUNT,
  destination: XRPL_DESTINATION,
  amountDrops: '1000000',
  memos: [{ data: `FE00${'00'.repeat(8)}${'11'.repeat(32)}` }],
};

/** The transaction an honest autofill produces for `action`. */
function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const tx: Record<string, unknown> = {
    TransactionType: 'Payment',
    Account: XRPL_ACCOUNT,
    Destination: XRPL_DESTINATION,
    Amount: '1000000',
    Memos: [{ Memo: { MemoData: `FE00${'00'.repeat(8)}${'11'.repeat(32)}` } }],
    Fee: '12',
    Sequence: 42,
    LastLedgerSequence: 5_000_020,
    ...overrides,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete tx[key];
  }
  return tx;
}

describe('FLARE-RT-001: the XRPL transaction envelope is bounded, not just the payment', () => {
  it('signs an autofilled payment whose envelope is within policy', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy());
    const grant = await wallet.authorize(action);

    await wallet.signXrplTransaction(grant, { transaction: envelope() });
    expect(xrplSigner.signCallCount).toBe(1);
  });

  // The recorded proof of concept.
  it('refuses the recorded PoC fee of 1000 XRP against a 1 XRP payment', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy());
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, {
        transaction: envelope({ Fee: '1000000000', Sequence: 777 }),
      }),
    ).rejects.toThrow(/exceeds xrpl.maxFeeDrops/);
    expect(xrplSigner.signCallCount).toBe(0);
  });

  it('refuses a fee one drop above the configured ceiling', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy({ maxFeeDrops: '100' }));
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, { transaction: envelope({ Fee: '101' }) }),
    ).rejects.toThrow(/exceeds xrpl.maxFeeDrops/);
    expect(xrplSigner.signCallCount).toBe(0);
    // As the runtime does after a refusal before signing: release the hold.
    await wallet.closeAfterFailure(grant, new Error('envelope refused'));

    const second = await wallet.authorize(action);
    await wallet.signXrplTransaction(second, { transaction: envelope({ Fee: '100' }) });
    expect(xrplSigner.signCallCount).toBe(1);
  });

  // A ceiling that only applies to fields the caller chose to send is not a
  // ceiling. Omitting `Fee` must not skip the check.
  it.each(['Fee', 'Sequence', 'LastLedgerSequence'])(
    'refuses a transaction with no %s rather than skipping the bound',
    async (field) => {
      const { wallet, xrplSigner } = buildHarness(xrplPolicy());
      const grant = await wallet.authorize(action);

      await expect(
        wallet.signXrplTransaction(grant, { transaction: envelope({ [field]: undefined }) }),
      ).rejects.toThrow(new RegExp(`${field} is required`));
      expect(xrplSigner.signCallCount).toBe(0);
    },
  );

  it.each([
    ['a negative fee', { Fee: '-1' }],
    ['a decimal fee', { Fee: '12.5' }],
    ['a non-numeric fee', { Fee: 'free' }],
    ['an object in a numeric field', { Sequence: { $gt: 0 } }],
  ])('refuses %s', async (_label, override) => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy());
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, { transaction: envelope(override) }),
    ).rejects.toThrow(/outside the owner's policy/);
    expect(xrplSigner.signCallCount).toBe(0);
  });

  // tfPartialPayment (0x00020000) turns Amount from an exact delivery into a
  // maximum, which changes what the authorized payment means while leaving
  // every compared field identical.
  it('refuses tfPartialPayment on an authorized payment', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy());
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, { transaction: envelope({ Flags: 0x00020000 }) }),
    ).rejects.toThrow(/Flags .* is not authorised/);
    expect(xrplSigner.signCallCount).toBe(0);
  });

  it('accepts explicit zero flags', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy());
    const grant = await wallet.authorize(action);

    await wallet.signXrplTransaction(grant, { transaction: envelope({ Flags: 0 }) });
    expect(xrplSigner.signCallCount).toBe(1);
  });

  it('refuses a caller-supplied SigningPubKey', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy());
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, {
        transaction: envelope({ SigningPubKey: `ED${'00'.repeat(32)}` }),
      }),
    ).rejects.toThrow(/SigningPubKey is set by the signer/);
    expect(xrplSigner.signCallCount).toBe(0);
  });

  // Unknown fields are rejected rather than ignored, so a field introduced by a
  // future amendment cannot ride along inside the signature.
  it.each([
    ['AccountTxnID', { AccountTxnID: `${'AB'.repeat(32)}` }],
    ['TicketSequence', { TicketSequence: 9 }],
    ['SendMax', { SendMax: '999999999' }],
    ['DeliverMin', { DeliverMin: '1' }],
    ['Signers', { Signers: [] }],
  ])('refuses the unauthorised field %s', async (field, override) => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy());
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, { transaction: envelope(override) }),
    ).rejects.toThrow(new RegExp(`unauthorised transaction fields: ${field}`));
    expect(xrplSigner.signCallCount).toBe(0);
  });

  it('bounds the replay window when the reference ledger is supplied', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy({ maxLedgerValidityWindow: 20 }));
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, {
        transaction: envelope({ LastLedgerSequence: 5_000_500 }),
        ledgerIndexAtPrepare: 5_000_000,
      }),
    ).rejects.toThrow(/maxLedgerValidityWindow/);
    expect(xrplSigner.signCallCount).toBe(0);
    // As the runtime does after a refusal before signing: release the hold.
    await wallet.closeAfterFailure(grant, new Error('envelope refused'));

    const second = await wallet.authorize(action);
    await wallet.signXrplTransaction(second, {
      transaction: envelope({ LastLedgerSequence: 5_000_020 }),
      ledgerIndexAtPrepare: 5_000_000,
    });
    expect(xrplSigner.signCallCount).toBe(1);
  });

  // The B3-04 memo binding must survive the new envelope checks.
  it('still requires the exact Smart Account memo', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy());
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, {
        transaction: envelope({ Memos: [{ Memo: { MemoData: `FF${'22'.repeat(32)}` } }] }),
      }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(xrplSigner.signCallCount).toBe(0);
  });
});
