/**
 * Regression tests for the T7 battle-test findings (docs/battle/T7.md).
 *
 * Each case drove the real client path (402 -> decode -> normalize -> policy ->
 * sign) with a recording signer before the fix, and is pinned here so it cannot
 * come back.
 */

import { describe, expect, it } from 'vitest';
import { X402ChallengeInvalidError } from '../src/core/errors.js';
import { silentLogger } from '../src/core/logger.js';
import type { X402PaymentAction } from '../src/actions/types.js';
import { normalizeChallenge, validateRequirements } from '../src/x402/challenge.js';
import { X402Client } from '../src/x402/client.js';
import { EIP3009_TYPES, type X402PaymentRequirements } from '../src/x402/types.js';
import {
  ALICE,
  PROOFRAILS_PAYTO,
  USDT0,
  basePolicy,
  buildHarness,
  publicTestDns,
} from './helpers.js';

const ENDPOINT = 'https://pay.example/v1/resource';

function option(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheme: 'exact',
    network: 'eip155:114',
    asset: USDT0,
    amount: '1000',
    payTo: PROOFRAILS_PAYTO,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD₮0', version: '1' },
    ...overrides,
  };
}

/** Run one raw PAYMENT-REQUIRED body through `X402Client.fetch`. */
async function pay(rawJson: string, networks: string[] = ['coston2']) {
  const harness = buildHarness(
    basePolicy({ networks: networks as never, x402: { enabled: true } as never }),
  );
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response('payment required', {
        status: 402,
        headers: { 'PAYMENT-REQUIRED': Buffer.from(rawJson, 'utf8').toString('base64') },
      });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const client = new X402Client({
    wallet: harness.wallet,
    store: harness.store,
    clock: harness.clock,
    logger: silentLogger,
    fetchImpl,
    resolveDns: publicTestDns,
  });
  let error: unknown;
  try {
    await client.fetch(ENDPOINT);
  } catch (caught) {
    error = caught;
  }
  const records = await harness.store.listX402Payments(10);
  return { error, signer: harness.evmSigner, records, calls };
}

const body = (accepts: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ x402Version: 2, accepts, ...extra });

describe('T7-F1: the signed chain is the chain policy evaluated', () => {
  it('refuses a non-eip155 namespace instead of signing for the chain id it carries', async () => {
    // Coston2 is not allowed. Before the fix `solana:114` evaluated as an
    // unknown network, skipped the allowlist, and was signed for chain 114.
    const result = await pay(body([option({ network: 'solana:114' })]), ['coston']);
    expect(result.error).toBeInstanceOf(X402ChallengeInvalidError);
    expect(result.signer.signCallCount).toBe(0);
    expect(result.records).toHaveLength(0);
  });

  it.each([
    'solana:14',
    'bip122:114',
    'xrpl:0',
    'eip155:0114',
    'eip155:114abc',
    'eip155:-114',
    'eip155:0x72',
    'eip155:1e3',
    'eip155:0',
    'eip155:9007199254740993',
    'EIP155:114',
    'eip155:114 ',
  ])('rejects the non-canonical network %s before policy', async (network) => {
    const result = await pay(body([option({ network })]), ['coston2', 'flare', 'coston']);
    expect(result.error).toBeInstanceOf(X402ChallengeInvalidError);
    expect(result.signer.signCallCount).toBe(0);
  });

  it('still pays the canonical form when policy allows it', async () => {
    const result = await pay(body([option()]), ['coston2']);
    expect(result.error).toBeUndefined();
    expect(result.signer.typedDataCalls[0]?.domain.chainId).toBe(114);
  });

  it('the wallet refuses an action whose caip2 and chainId name different chains', async () => {
    const harness = buildHarness(
      basePolicy({ networks: ['coston'] as never, x402: { enabled: true } as never }),
    );
    // Built by hand rather than through normalizeChallenge, as an embedding
    // application might, with the mismatch F1 used to produce.
    const action = {
      ...normalizeChallenge(
        { x402Version: 2, resource: { url: ENDPOINT }, accepts: [] },
        option() as unknown as X402PaymentRequirements,
        { endpoint: ENDPOINT, now: harness.clock.nowSeconds() },
      ),
      caip2: 'solana:114',
      network: 'unknown',
    } as X402PaymentAction;
    const grant = await harness.wallet.authorize(action);
    await expect(
      harness.wallet.signTypedData(grant, {
        domain: { name: 'USD₮0', version: '1', chainId: 114, verifyingContract: USDT0 },
        types: EIP3009_TYPES as unknown as Record<string, { name: string; type: string }[]>,
        primaryType: 'TransferWithAuthorization',
        message: {
          from: ALICE,
          to: PROOFRAILS_PAYTO,
          value: 1000n,
          validAfter: 0n,
          validBefore: BigInt(action.validUntil),
          nonce: `0x${'11'.repeat(32)}`,
        },
      }),
    ).rejects.toThrow(/caip2/);
    expect(harness.evmSigner.signCallCount).toBe(0);
  });

  it('validateRequirements names the canonical form in its error', () => {
    expect(() =>
      validateRequirements(option({ network: 'solana:114' }) as unknown as X402PaymentRequirements),
    ).toThrow(/eip155/);
  });
});

describe('T7-F2: hostile challenge shapes are refused as challenge errors, never crashes', () => {
  const deep = (depth: number) => `${'['.repeat(depth)}1${']'.repeat(depth)}`;
  const valid = JSON.stringify(option());

  it.each([
    ['a null body', 'null'],
    ['an array body', '[]'],
    ['a null option', body([null])],
    ['a scalar option', body([1])],
    ['an array network', body([option({ network: ['eip155:114'] })])],
    ['a non-string resource url', body([option()], { resource: { url: { a: 1 } } })],
    ['a scalar resource', body([option()], { resource: 'x' })],
    ['an array extensions', body([option()], { extensions: [] })],
    ['an object whose toString is a string', body([option({ scheme: { toString: 'x' } })])],
    ['an asset whose toString is a string', body([option({ asset: { toString: 'x' } })])],
  ])('%s', async (_name, raw) => {
    const result = await pay(raw);
    expect(result.error).toBeInstanceOf(X402ChallengeInvalidError);
    expect(result.signer.signCallCount).toBe(0);
    expect(result.records).toHaveLength(0);
  });

  it('refuses deeply nested extensions before signing, not after', async () => {
    const result = await pay(
      `{"x402Version":2,"accepts":[${valid}],"extensions":{"d":${deep(20_000)}}}`,
    );
    expect(result.error).toBeInstanceOf(X402ChallengeInvalidError);
    expect(result.signer.signCallCount).toBe(0);
    expect(result.records).toHaveLength(0);
  });

  it('refuses a deeply nested resource before signing', async () => {
    const result = await pay(
      `{"x402Version":2,"accepts":[${valid}],"resource":{"url":"${ENDPOINT}","tags":${deep(5_000)}}}`,
    );
    expect(result.error).toBeInstanceOf(X402ChallengeInvalidError);
    expect(result.signer.signCallCount).toBe(0);
  });

  it.each([
    ['a fractional maxTimeoutSeconds', { maxTimeoutSeconds: 0.5 }],
    ['a string maxTimeoutSeconds', { maxTimeoutSeconds: '300' }],
    ['a numeric amount', { amount: 1000 }],
    ['an array amount', { amount: ['1000'] }],
    ['a leading-zero amount', { amount: '00001000' }],
    ['an amount past uint256', { amount: String(2n ** 256n) }],
    ['a 400-digit amount', { amount: '9'.repeat(400) }],
    ['a null extra', { extra: null }],
    ['a maxTimeoutSeconds whose toString is a string', { maxTimeoutSeconds: { toString: 'x' } }],
  ])('refuses %s before policy, leaving no payment row', async (_name, overrides) => {
    const result = await pay(body([option(overrides)]));
    expect(result.error).toBeInstanceOf(X402ChallengeInvalidError);
    expect(result.signer.signCallCount).toBe(0);
    expect(result.records).toHaveLength(0);
  });

  it('still accepts the largest uint256 amount as a structurally valid challenge', () => {
    expect(() =>
      validateRequirements(
        option({ amount: String(2n ** 256n - 1n) }) as unknown as X402PaymentRequirements,
      ),
    ).not.toThrow();
  });
});
