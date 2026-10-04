/**
 * Live XRPL.
 *
 * Opt-in with `LIVE_XRPL_TESTS=true`. Read-only and prepare-only: it connects to
 * XRPL testnet, reads account state, and autofills a Payment without signing or
 * submitting anything.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/core/logger.js';
import { XrplClient } from '../../src/xrpl/client.js';
import { basePolicy, buildHarness } from '../helpers.js';

const enabled = process.env['LIVE_XRPL_TESTS'] === 'true';
const suite = enabled ? describe : describe.skip;

/** A well-known XRPL testnet address used only as a read target. */
const READ_TARGET = process.env['LIVE_XRPL_ACCOUNT'] ?? 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';

suite('live: XRPL testnet', () => {
  const client = new XrplClient({ network: 'testnet', logger: silentLogger });

  afterAll(async () => {
    await client.disconnect();
  });

  it('reads account state', async () => {
    const info = await client.getAccountInfo(READ_TARGET);
    expect(info.address).toBe(READ_TARGET);
    expect(typeof info.exists).toBe('boolean');
  });

  it('autofills a payment without signing it', async () => {
    const info = await client.getAccountInfo(READ_TARGET);
    if (!info.exists) {
      // Nothing to prepare from an unfunded account; the read above still ran.
      expect(info.balance).toBe('0');
      return;
    }

    const prepared = await client.preparePayment({
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: 'testnet',
      account: READ_TARGET,
      destination: 'rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq',
      amountDrops: '1000',
      memos: [{ data: 'FE00' + '00'.repeat(8) + '00'.repeat(32) }],
    });

    expect(prepared.transaction.TransactionType).toBe('Payment');
    expect(prepared.transaction.Account).toBe(READ_TARGET);
    expect(BigInt(prepared.fee)).toBeGreaterThan(0n);
    // Prepare-only: nothing was signed and nothing was submitted.
    expect(prepared.transaction).not.toHaveProperty('TxnSignature');
  });

  /**
   * The check that the FLARE-RT-001 envelope binding did not break real
   * traffic.
   *
   * `assertXrplEnvelopeWithinPolicy` rejects any field outside a fixed
   * allowlist and requires Fee, Sequence and LastLedgerSequence. That is only
   * safe if a genuine autofill produces exactly those fields and nothing else —
   * if xrpl.js ever adds one, every payment starts failing at the signer, and a
   * unit test with a hand-written envelope would never notice.
   *
   * Observed 2026-08-16 on testnet: Account, Amount, Destination, Fee, Flags,
   * LastLedgerSequence, Memos, NetworkID, Sequence, TransactionType, with
   * Fee 12 drops, Flags 0 and a 20-ledger validity window.
   */
  it('produces an envelope the signing policy accepts', async () => {
    const info = await client.getAccountInfo(READ_TARGET);
    if (!info.exists) return;

    const prepared = await client.preparePayment({
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: 'testnet',
      account: READ_TARGET,
      destination: 'rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq',
      amountDrops: '1000',
      memos: [{ data: 'FE00' + '00'.repeat(8) + '00'.repeat(32) }],
    });

    const { wallet, xrplSigner } = buildHarness(
      basePolicy({
        xrpl: {
          enabled: true,
          maxAmountXrp: '100',
          allowedDestinations: ['rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq'],
          blockedDestinations: [],
          requireSmartAccountDestination: false,
          allowedNetworks: ['testnet'],
        },
      }),
    );
    const grant = await wallet.authorize({
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: 'testnet',
      account: READ_TARGET,
      destination: 'rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq',
      amountDrops: '1000',
      memos: [{ data: 'FE00' + '00'.repeat(8) + '00'.repeat(32) }],
    });

    // The signer here is the in-memory recorder, so this reaches a signature
    // without a key and without touching the ledger.
    await wallet.signXrplTransaction(grant, {
      transaction: prepared.transaction as unknown as Record<string, unknown>,
      ...(prepared.ledgerIndexAtPrepare !== undefined
        ? { ledgerIndexAtPrepare: prepared.ledgerIndexAtPrepare }
        : {}),
    });
    expect(xrplSigner.signCallCount).toBe(1);
  });
});
