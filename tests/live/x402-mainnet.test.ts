/**
 * Live x402 on Flare mainnet — the real thing.
 *
 * **THIS SPENDS REAL MONEY.** A successful run transfers real USD₮0 on Flare
 * mainnet and creates an irreversible settlement transaction. It is gated behind
 * two separate opt-ins so it cannot run by accident:
 *
 *   LIVE_X402_MAINNET_TESTS=true
 *   FLARE_AGENT_ALLOW_MAINNET=true
 *
 * Cost per run: 0.001 USD₮0 for the paid call (about a tenth of a cent). The
 * hosted ProofRails path settles server-side through its X402Facilitator, so the
 * payer signs an off-chain EIP-3009 authorization and does not normally pay gas.
 *
 * This suite exists to close item B1 of `docs/pre-trust-review.md`: the claim
 * that this runtime never pays twice has, until now, only ever been checked
 * against a mock server written by the same author. The decisive assertion here
 * is not that the payment works — it is that **exactly one** on-chain transfer
 * results, even when a duplicate request is attempted.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import {
  createPublicClient,
  decodeEventLog,
  formatUnits,
  http,
  parseAbi,
  parseAbiItem,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { X402ReconciliationRequiredError } from '../../src/core/errors.js';
import { parsePolicy } from '../../src/policy/schema.js';
import { DevEvmSigner } from '../../src/signers/evm-dev.js';
import { FLARE_NETWORKS } from '../../src/flare/chains.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import type { Address } from '../../src/core/types.js';

const KEY_FILE = '.flare-agent/mainnet-key';
const privateKey = (process.env['FLARE_AGENT_EVM_PRIVATE_KEY'] ??
  (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, 'utf8').trim() : undefined)) as
  `0x${string}` | undefined;

const enabled =
  process.env['LIVE_X402_MAINNET_TESTS'] === 'true' &&
  process.env['FLARE_AGENT_ALLOW_MAINNET'] === 'true' &&
  Boolean(privateKey);

const suite = enabled ? describe : describe.skip;

/** The hosted tuple, from docs.proofrails.com/contracts.json (2026-08-10). */
const USDT0: Address = '0xe7cd86e13AC4309349F30B3435a9d337750fC82D';
const PAY_TO: Address = '0x0A617D605a1010a74B8dA756E48D75bCef110ef4';
const FACILITATOR: Address = '0xa78F15ee5a1Ff1D89F6AD782a5f9b81f7C2aA4aE';
const ENDPOINT = 'https://app.proofrails.com/v1/x402/premium/fx-lookup';
const AMOUNT = 1000n; // 0.001 USD₮0, the documented validated amount

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const TRANSFER_EVENT = parseAbiItem(
  'event Transfer(address indexed from, address indexed to, uint256 value)',
);

suite('live: x402 on Flare mainnet (SPENDS REAL VALUE)', () => {
  let runtime: FlareAgentRuntime;
  let payer: Address;
  let receiptId: string | undefined;
  let settlementTx: string | undefined;
  let startingBalance: bigint;

  const pub = createPublicClient({
    chain: FLARE_NETWORKS.flare.chain,
    transport: http(FLARE_NETWORKS.flare.defaultRpcUrl),
  });

  /**
   * How much USD₮0 has left the payer since the suite began.
   *
   * Measured as a balance delta rather than by scanning logs: the Flare mainnet
   * RPC caps `eth_getLogs` at a 30-block range, so a range scan across a
   * multi-minute test run fails outright.
   */
  async function spentSoFar(): Promise<bigint> {
    const now = (await pub.readContract({
      address: USDT0,
      abi: ERC20,
      functionName: 'balanceOf',
      args: [payer],
    })) as bigint;
    return startingBalance - now;
  }

  /** Confirm one specific settlement moved exactly `AMOUNT` from the payer. */
  async function transferInTx(hash: `0x${string}`): Promise<{ count: number; total: bigint }> {
    const receipt = await pub.getTransactionReceipt({ hash });
    const transfers = receipt.logs
      .filter((log) => log.address.toLowerCase() === USDT0.toLowerCase())
      .map((log) => {
        try {
          return decodeEventLog({ abi: [TRANSFER_EVENT], data: log.data, topics: log.topics });
        } catch {
          return undefined;
        }
      })
      .filter((event) => {
        const args = event?.args as { from?: string } | undefined;
        return args?.from?.toLowerCase() === payer.toLowerCase();
      });
    return {
      count: transfers.length,
      total: transfers.reduce(
        (sum, event) => sum + ((event?.args as { value?: bigint }).value ?? 0n),
        0n,
      ),
    };
  }

  beforeAll(async () => {
    payer = privateKeyToAccount(privateKey as `0x${string}`).address;

    const balance = (await pub.readContract({
      address: USDT0,
      abi: ERC20,
      functionName: 'balanceOf',
      args: [payer],
    })) as bigint;
    startingBalance = balance;

    if (balance < AMOUNT) {
      throw new Error(
        `Payer ${payer} holds ${formatUnits(balance, 6)} USD₮0; the suite needs at least ${formatUnits(AMOUNT, 6)}.`,
      );
    }

    runtime = await createFlareAgentRuntime({
      network: 'flare',
      logLevel: 'silent',
      store: { kind: 'memory' },
      proofrails: { enabled: true },
      evmSigner: new DevEvmSigner({ privateKey: privateKey as string, allowMainnet: true }),
      policy: parsePolicy({
        agent: { name: 'live-x402-mainnet' },
        networks: ['flare'],
        // Deliberately tight: this grant permits the documented call and nothing else.
        spending: { perTransactionUsd: '0.01', dailyUsd: '0.05', perAsset: {} },
        contracts: { default: 'deny', allow: [], block: [], allowUndecodable: false },
        x402: {
          enabled: true,
          maxPaymentUsd: '0.01',
          maxPaymentUnits: { [USDT0.toLowerCase()]: '2000' },
          allowedDomains: ['app.proofrails.com'],
          allowedRecipients: [PAY_TO],
          allowedFacilitators: [FACILITATOR],
          allowedTokens: [USDT0],
          allowedNetworks: ['eip155:14'],
          requireFacilitator: true,
          maxValiditySeconds: 3600,
        },
        approval: { requiredAboveUnits: {}, requireForActionTypes: [], expiryMinutes: 30 },
        simulation: { requireForEvmWrites: false, allowFailureOverride: false },
      }),
    });
  }, 120_000);

  afterAll(async () => {
    await runtime?.close();
  });

  it('inspects the 402 challenge without paying', async () => {
    const inspection = await runtime.x402.inspect(ENDPOINT, {
      method: 'POST',
      body: { base_ccy: 'USD', quote_ccy: 'FLR' },
    });

    expect(inspection.status).toBe(402);
    expect(inspection.action?.caip2).toBe('eip155:14');
    expect(inspection.action?.token.toLowerCase()).toBe(USDT0.toLowerCase());
    expect(inspection.action?.payTo.toLowerCase()).toBe(PAY_TO.toLowerCase());
    expect(inspection.action?.facilitator?.toLowerCase()).toBe(FACILITATOR.toLowerCase());
    expect(inspection.action?.amount).toBe(AMOUNT.toString());
    expect(inspection.evaluation?.decision).toBe('ALLOW');

    // Inspecting must not have moved anything.
    expect(await spentSoFar()).toBe(0n);
  }, 120_000);

  it('pays once and returns the resource', async () => {
    const result = await runtime.x402.fetch(ENDPOINT, {
      method: 'POST',
      body: { base_ccy: 'USD', quote_ccy: 'FLR' },
      reference: `far-live-${Date.now()}`,
      idempotencyKey: 'far-live-x402-1',
    });

    expect(result.response.status).toBe(200);
    expect(result.payment?.transactionHash).toMatch(/^0x[0-9a-fA-F]{64}$/);
    expect(result.payment?.amount).toBe(AMOUNT.toString());

    settlementTx = result.payment?.transactionHash;
    receiptId = result.payment?.receiptId;

    if (!receiptId) {
      // Observed on 2026-08-10: the deployed service returns only success,
      // transaction, network and payer in PAYMENT-RESPONSE. The documentation
      // states a receipt reference is included. Recorded rather than asserted,
      // because the runtime treats receiptId as optional and this is a
      // service-side discrepancy, not a client defect.
      console.log('  note: PAYMENT-RESPONSE carried no receiptId; receipt tests will skip');
      for (const [key, value] of result.response.headers.entries()) {
        if (/receipt|payment|location/i.test(key)) {
          console.log(`        header ${key}: ${value.slice(0, 80)}`);
        }
      }
    }
  }, 180_000);

  it('settled as exactly one on-chain transfer of the exact amount', async () => {
    const receipt = await pub.getTransactionReceipt({
      hash: settlementTx as `0x${string}`,
    });
    expect(receipt.status).toBe('success');

    const observed = await transferInTx(settlementTx as `0x${string}`);
    expect(observed.count).toBe(1);
    expect(observed.total).toBe(AMOUNT);

    // And exactly that much has left the payer overall.
    expect(await spentSoFar()).toBe(AMOUNT);
  }, 120_000);

  it('refuses a duplicate request and does not pay a second time', async () => {
    await expect(
      runtime.x402.fetch(ENDPOINT, {
        method: 'POST',
        body: { base_ccy: 'USD', quote_ccy: 'FLR' },
        idempotencyKey: 'far-live-x402-1',
      }),
    ).rejects.toBeInstanceOf(X402ReconciliationRequiredError);

    // The decisive assertion of this whole suite: still exactly one payment.
    expect(await spentSoFar()).toBe(AMOUNT);
  }, 120_000);

  it('polls the ProofRails receipt to a terminal state', async (context) => {
    if (!receiptId) {
      context.skip('the deployed endpoint returned no receiptId in PAYMENT-RESPONSE');
      return;
    }
    const receipt = await runtime.proofrails!.waitForReceipt(receiptId, {
      timeoutMs: 420_000,
      onPoll: (state, attempt) => {
        if (attempt === 1 || state.status === 'anchored') {
          console.log(`  receipt ${receiptId}: ${state.status}`);
        }
      },
    });
    expect(receipt.status).toBe('anchored');
    expect(receipt.bundle_hash).toMatch(/^0x[0-9a-fA-F]{64}$/);
    expect(receipt.flare_txid).toMatch(/^0x[0-9a-fA-F]{64}$/);
  }, 480_000);

  it('verifies the evidence bundle against the on-chain anchor', async (context) => {
    if (!receiptId) {
      context.skip('no receiptId was returned, so there is no bundle to verify');
      return;
    }
    const verification = await runtime.verifyEvidence(receiptId);

    for (const check of verification.checks) {
      console.log(`  [${check.result}] ${check.name}`);
    }

    const byName = new Map(verification.checks.map((c) => [c.name, c.result]));
    expect(byName.get('receipt_anchored')).toBe('pass');
    expect(byName.get('bundle_hash_matches_receipt')).toBe('pass');
    expect(byName.get('manifest_inventory')).toBe('pass');
    expect(byName.get('onchain_anchor')).toBe('pass');
    expect(verification.verified).toBe(true);
  }, 240_000);

  it('leaves exactly one payment on the ledger at the end', async () => {
    expect(await spentSoFar()).toBe(AMOUNT);

    const payments = await runtime.x402.listPayments();
    expect(payments).toHaveLength(1);
    expect(payments[0]?.status).toBe('settled');
    expect(payments[0]?.transactionHash).toBe(settlementTx);
    // Recorded whether or not the service supplied one.
    expect(payments[0]?.receiptId).toBe(receiptId);
  }, 120_000);
});
