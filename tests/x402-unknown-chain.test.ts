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
