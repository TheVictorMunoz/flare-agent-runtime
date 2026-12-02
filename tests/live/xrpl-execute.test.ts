/**
 * Live XRPL execution: the full path, for real.
 *
 * Opt in with `LIVE_XRPL_EXECUTE_TESTS=true`. This is the only test in the
 * repository that actually moves value: it funds two throwaway accounts from the
 * XRPL testnet faucet and sends real (worthless) testnet XRP between them.
 *
 * It is separate from `LIVE_XRPL_TESTS`, which is read-only, precisely so that
 * "run the live tests" cannot accidentally mean "sign and submit".
 *
 * This exists because every other guarantee in this runtime is verified against
 * mocks the author also wrote. This one is checked against an independent
 * observer: the XRP Ledger itself.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, type Wallet } from 'xrpl';
import { PolicyDeniedError, ReconciliationRequiredError } from '../../src/core/errors.js';
import { parsePolicy } from '../../src/policy/schema.js';
import { DevXrplSigner } from '../../src/signers/xrpl-dev.js';
import { toMemoHex } from '../../src/xrpl/client.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import type { XrplPaymentAction } from '../../src/actions/types.js';

const enabled = process.env['LIVE_XRPL_EXECUTE_TESTS'] === 'true';
const suite = enabled ? describe : describe.skip;

const TESTNET = 'wss://s.altnet.rippletest.net:51233';
const OFF_ALLOWLIST = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';

suite('live: XRPL signed execution', () => {
  let sender: Wallet;
  let receiver: Wallet;
  let runtime: FlareAgentRuntime;
  let confirmedHash: string;

  // A plain memo: this suite covers ordinary XRPL execution. Smart Account
  // instruction memos are denied unless the owner enables them, and have their
  // own live test (smart-account-memo.test.ts).
  const memo = { memoData: toMemoHex('flare-agent-runtime live test') };

  function payment(amountDrops: string, destination?: string): XrplPaymentAction {
    return {
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: 'testnet',
      account: sender.address,
      destination: destination ?? receiver.address,
      amountDrops,
      memos: [{ data: memo.memoData }],
    };
  }

  beforeAll(async () => {
    const faucet = new Client(TESTNET);
    await faucet.connect();
    sender = (await faucet.fundWallet()).wallet;
    receiver = (await faucet.fundWallet()).wallet;
    await faucet.disconnect();

    runtime = await createFlareAgentRuntime({
      network: 'coston2',
      logLevel: 'silent',
      store: { kind: 'memory' },
      xrpl: { network: 'testnet' },
      xrplSigner: new DevXrplSigner({ seed: sender.seed as string }),
      policy: parsePolicy({
        agent: { name: 'live-xrpl-execute' },
        networks: ['coston2'],
        spending: {
          perAsset: { 'xrpl:XRP': { perTransactionUnits: '5000000', dailyUnits: '8000000' } },
        },
        contracts: { default: 'deny', allow: [], block: [], allowUndecodable: false },
        xrpl: {
          enabled: true,
          maxAmountXrp: '5',
          allowedDestinations: [receiver.address],
          blockedDestinations: [],
          requireSmartAccountDestination: false,
          allowedNetworks: ['testnet'],
        },
        approval: { requiredAboveUnits: {}, requireForActionTypes: [], expiryMinutes: 30 },
        simulation: { requireForEvmWrites: false, allowFailureOverride: false },
      }),
    });
  }, 120_000);

  afterAll(async () => {
    await runtime?.close();
  });

  it('denies an over-limit amount before reaching the signer', async () => {
    await expect(
      runtime.execute(payment('9000000'), { idempotencyKey: 'live-over' }),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
  });

  it('denies a destination outside the allowlist', async () => {
    await expect(
      runtime.execute(payment('1000000', OFF_ALLOWLIST), { idempotencyKey: 'live-dest' }),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
  });

  it('signs, submits and confirms an allowed payment', async () => {
    const result = await runtime.execute(payment('2000000'), { idempotencyKey: 'live-ok-1' });
    expect(result.status).toBe('confirmed');
    expect(result.transactionHash).toMatch(/^[0-9A-F]{64}$/);
    confirmedHash = result.transactionHash as string;
  }, 120_000);

  it('is verifiable on the ledger by an independent read', async () => {
    const client = new Client(TESTNET);
    await client.connect();
    try {
      const tx = await client.request({ command: 'tx', transaction: confirmedHash });
      expect(tx.result.validated).toBe(true);

      const meta = tx.result.meta as { TransactionResult?: string; delivered_amount?: string };
      expect(meta.TransactionResult).toBe('tesSUCCESS');
      expect(meta.delivered_amount).toBe('2000000');

      // The memo survived the round trip byte for byte.
      const json = (tx.result.tx_json ?? tx.result) as Record<string, unknown>;
      const memos = json['Memos'] as { Memo: { MemoData: string } }[] | undefined;
      expect(memos?.[0]?.Memo.MemoData).toBe(memo.memoData);

      const info = await client.request({
        command: 'account_info',
        account: receiver.address,
        ledger_index: 'validated',
      });
      // Faucet funds 100 XRP; the payment adds 2.
      expect(BigInt(String(info.result.account_data.Balance))).toBe(102_000_000n);
    } finally {
      await client.disconnect();
    }
  }, 120_000);

  it('enforces the cumulative daily limit against real spend', async () => {
    // 2 XRP already sent; the cap is 8. This one fits.
    await runtime.execute(payment('5000000'), { idempotencyKey: 'live-ok-2' });
    // This one would take the day to 12 XRP.
    await expect(
      runtime.execute(payment('5000000'), { idempotencyKey: 'live-ok-3' }),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
  }, 180_000);

  it('refuses to re-send under an already-used idempotency key', async () => {
    await expect(
      runtime.execute(payment('2000000'), { idempotencyKey: 'live-ok-1' }),
    ).rejects.toBeInstanceOf(ReconciliationRequiredError);
  });
});
