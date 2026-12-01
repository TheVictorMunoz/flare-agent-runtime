/**
 * Live XRPL MAINNET payment. SPENDS REAL XRP.
 *
 * Opt in with `LIVE_XRPL_MAINNET_EXECUTE_TESTS=true` and
 * `FLARE_AGENT_ALLOW_MAINNET=true`. Needs:
 *
 *   XRPL_SEED                    seed of a funded mainnet account (SecretVault
 *                                `far-xrpl-mainnet`)
 *   XRPL_MAINNET_DESTINATION     an existing, activated account to pay; use the
 *                                account that funded the sender so the value
 *                                goes back
 *   XRPL_MAINNET_DESTINATION_TAG optional, for an exchange deposit address
 *
 * One run sends 0.2 XRP plus fees. The sender needs the base reserve (read
 * from the ledger, 1 XRP today) plus 0.25 XRP, so 1.25 XRP at current rates.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, Wallet } from 'xrpl';
import { PolicyDeniedError, ReconciliationRequiredError } from '../../src/core/errors.js';
import { parsePolicy } from '../../src/policy/schema.js';
import { DevXrplSigner } from '../../src/signers/xrpl-dev.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import type { XrplPaymentAction } from '../../src/actions/types.js';

const seed = process.env['XRPL_SEED'];
const destination = process.env['XRPL_MAINNET_DESTINATION'];
const tagText = process.env['XRPL_MAINNET_DESTINATION_TAG'];
const destinationTag = tagText ? Number(tagText) : undefined;
const enabled =
  process.env['LIVE_XRPL_MAINNET_EXECUTE_TESTS'] === 'true' &&
  process.env['FLARE_AGENT_ALLOW_MAINNET'] === 'true' &&
  Boolean(seed && destination);
const suite = enabled ? describe : describe.skip;

const MAINNET = 'wss://xrplcluster.com';
const OFF_ALLOWLIST = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
/** "flare-agent-runtime live test", hex. Plain bytes, not an instruction. */
const MEMO_DATA = Buffer.from('flare-agent-runtime live test', 'utf8')
  .toString('hex')
  .toUpperCase();
const PAY = '100000'; // 0.1 XRP

suite('live: XRPL mainnet signed execution (SPENDS REAL XRP)', () => {
  let sender: Wallet;
  let runtime: FlareAgentRuntime;
  let confirmedHash: string;
  const ledger = new Client(MAINNET);

  function payment(amountDrops: string, to = destination as string): XrplPaymentAction {
    return {
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: 'mainnet',
      account: sender.address,
      destination: to,
      amountDrops,
      ...(destinationTag !== undefined ? { destinationTag } : {}),
      memos: [{ data: MEMO_DATA }],
    };
  }

  async function balance(account: string): Promise<bigint> {
    const info = await ledger.request({
      command: 'account_info',
      account,
      ledger_index: 'validated',
    });
    return BigInt(String(info.result.account_data.Balance));
  }

  beforeAll(async () => {
    sender = Wallet.fromSeed(seed as string);
    await ledger.connect();
    const held = await balance(sender.address);
    console.log(`  sender ${sender.address} holds ${Number(held) / 1e6} XRP`);
    const info = await ledger.request({ command: 'server_info' });
    const reserveXrp = info.result.info.validated_ledger?.reserve_base_xrp;
    if (reserveXrp === undefined) throw new Error('Ledger did not report its base reserve');
    // Two 0.1 XRP payments plus fees, with room to spare, above the reserve.
    const needed = BigInt(Math.round(reserveXrp * 1e6)) + 250_000n;
    if (held < needed) throw new Error(`Sender needs at least ${needed} drops; holds ${held}`);
    // Paying an unactivated account needs the full reserve; refuse up front.
    await balance(destination as string);

    runtime = await createFlareAgentRuntime({
      network: 'flare',
      logLevel: 'silent',
      store: { kind: 'memory' },
      xrpl: { network: 'mainnet' },
      xrplSigner: new DevXrplSigner({ seed: seed as string, allowMainnet: true }),
      policy: parsePolicy({
        agent: { name: 'live-xrpl-mainnet' },
        networks: ['flare'],
        spending: {
          perAsset: { 'xrpl:XRP': { perTransactionUnits: '150000', dailyUnits: '250000' } },
        },
        contracts: { default: 'deny', allow: [], block: [], allowUndecodable: false },
        xrpl: {
          enabled: true,
          maxAmountXrp: '0.15',
          allowedDestinations: [destination as string],
          blockedDestinations: [],
          requireSmartAccountDestination: false,
          allowedNetworks: ['mainnet'],
        },
        approval: { requiredAboveUnits: {}, requireForActionTypes: [], expiryMinutes: 30 },
        simulation: { requireForEvmWrites: false, allowFailureOverride: false },
      }),
    });
  }, 120_000);

  afterAll(async () => {
    await runtime?.close();
    await ledger.disconnect();
  });

  it('denies an over-limit amount before reaching the signer', async () => {
    await expect(
      runtime.execute(payment('200000'), { idempotencyKey: 'xm-over' }),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
  });

  it('denies a destination outside the allowlist', async () => {
    await expect(
      runtime.execute(payment(PAY, OFF_ALLOWLIST), { idempotencyKey: 'xm-dest' }),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
  });

  it('signs, submits and confirms an allowed payment', async () => {
    const result = await runtime.execute(payment(PAY), { idempotencyKey: 'xm-ok-1' });
    console.log(`  payment ${String(result.transactionHash)}`);
    expect(result.status).toBe('confirmed');
    expect(result.transactionHash).toMatch(/^[0-9A-F]{64}$/);
    confirmedHash = result.transactionHash as string;
  }, 120_000);

  it('is verifiable on the ledger by an independent read', async () => {
    const tx = await ledger.request({ command: 'tx', transaction: confirmedHash });
    expect(tx.result.validated).toBe(true);
    const meta = tx.result.meta as { TransactionResult?: string; delivered_amount?: string };
    expect(meta.TransactionResult).toBe('tesSUCCESS');
    expect(meta.delivered_amount).toBe(PAY);
    const json = (tx.result.tx_json ?? tx.result) as Record<string, unknown>;
    expect(json['Destination']).toBe(destination);
    if (destinationTag !== undefined) expect(json['DestinationTag']).toBe(destinationTag);
    const memos = json['Memos'] as { Memo: { MemoData: string } }[] | undefined;
    expect(memos?.[0]?.Memo.MemoData).toBe(MEMO_DATA);
  }, 120_000);

  it('enforces the cumulative daily limit against real spend', async () => {
    // 0.1 sent of a 0.25 cap: one more fits, a third does not.
    await runtime.execute(payment(PAY), { idempotencyKey: 'xm-ok-2' });
    await expect(
      runtime.execute(payment(PAY), { idempotencyKey: 'xm-ok-3' }),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
  }, 180_000);

  it('refuses to re-send under an already-used idempotency key', async () => {
    await expect(
      runtime.execute(payment(PAY), { idempotencyKey: 'xm-ok-1' }),
    ).rejects.toBeInstanceOf(ReconciliationRequiredError);
  });
});
