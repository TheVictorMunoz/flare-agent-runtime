/**
 * An x402 challenge on an EVM chain outside the Flare family must not slip past
 * the `networks` allowlist under the default (empty) `x402.allowedNetworks`.
 * T7 flagged this as open; T8-3 changed the engine. This pins the outcome.
 */

import { describe, expect, it } from 'vitest';
import { normalizeChallenge } from '../src/x402/challenge.js';
import type { X402PaymentRequirements } from '../src/x402/types.js';
import { PROOFRAILS_PAYTO, USDT0, basePolicy, buildHarness } from './helpers.js';

const ENDPOINT = 'https://app.proofrails.com/v1/x402/premium';

function base(network: `${string}:${string}`): X402PaymentRequirements {
  return {
    scheme: 'exact',
    network,
    asset: USDT0,
    amount: '1000',
    payTo: PROOFRAILS_PAYTO,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD₮0', version: '1' },
  };
}

describe('x402: chains outside the policy', () => {
  it('denies a Base (eip155:8453) payment under the default x402 network list', async () => {
    const { wallet, clock } = buildHarness(
      basePolicy({ networks: ['flare'], x402: { enabled: true } as never }),
    );
    const action = normalizeChallenge(
      { x402Version: 2, resource: { url: ENDPOINT }, accepts: [base('eip155:8453')] },
      base('eip155:8453'),
      { endpoint: ENDPOINT, now: clock.nowSeconds() },
    );
    const evaluation = await wallet.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
  });

  it('allows it only when x402.allowedNetworks names it', async () => {
    const { wallet, clock } = buildHarness(
      basePolicy({
        networks: ['flare'],
        x402: { enabled: true, allowedNetworks: ['eip155:8453'] } as never,
      }),
    );
    const action = normalizeChallenge(
      { x402Version: 2, resource: { url: ENDPOINT }, accepts: [base('eip155:8453')] },
      base('eip155:8453'),
      { endpoint: ENDPOINT, now: clock.nowSeconds() },
    );
    const evaluation = await wallet.evaluate(action);
    expect(evaluation.reasons.join(' ')).not.toMatch(/network/i);
  });
});

describe('x402: a token whose decimals are unknown is unpriced (T2-12)', () => {
  const TWO_DECIMAL_TOKEN = '0x00000000000000000000000000000000000000d2';

  it('is not allowed under a USD cap, where an assumed 6 decimals let it through', async () => {
    const { wallet, clock } = buildHarness(
      basePolicy({
        networks: ['flare'],
        x402: { enabled: true, maxPaymentUsd: '1' } as never,
      }),
      { prices: { [TWO_DECIMAL_TOKEN]: '1' } },
    );
    const option = {
      ...base('eip155:14'),
      asset: TWO_DECIMAL_TOKEN as typeof USDT0,
      // 500.00 units of a 2-decimal token: $500, read as $0.05 at 6 decimals.
      amount: '50000',
    };
    const action = normalizeChallenge(
      { x402Version: 2, resource: { url: ENDPOINT }, accepts: [option] },
      option,
      { endpoint: ENDPOINT, now: clock.nowSeconds() },
    );
    expect(action.decimals).toBeUndefined();
    const evaluation = await wallet.evaluate(action);
    expect(evaluation.decision).not.toBe('ALLOW');
  });
});
