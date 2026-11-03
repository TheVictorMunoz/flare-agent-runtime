/**
 * x402.
 *
 * The 402 challenge is untrusted input from a remote server, so most of these
 * tests are about rejecting a challenge that does not match what the owner
 * authorised — and about never signing a second authorization when the first
 * one's outcome is unclear.
 */

import { describe, expect, it, vi } from 'vitest';
import { X402ReconciliationRequiredError } from '../src/core/errors.js';
import { silentLogger } from '../src/core/logger.js';
import { X402Client } from '../src/x402/client.js';
import {
  encodeBase64Json,
  decodePaymentRequiredHeader,
  encodePaymentSignatureHeader,
} from '../src/x402/headers.js';
import type { X402PaymentRequired, X402PaymentRequirements } from '../src/x402/types.js';
import {
  PROOFRAILS_FACILITATOR,
  PROOFRAILS_PAYTO,
  USDT0,
  basePolicy,
  buildHarness,
  publicTestDns,
} from './helpers.js';

const ENDPOINT = 'https://app.proofrails.com/v1/x402/premium/fx-lookup';

/** Mirrors the hosted ProofRails Flare option documented on docs.proofrails.com. */
function requirement(overrides: Partial<X402PaymentRequirements> = {}): X402PaymentRequirements {
  return {
    scheme: 'exact',
    network: 'eip155:14',
    asset: USDT0,
    amount: '1000',
    payTo: PROOFRAILS_PAYTO,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD₮0', version: '1', facilitator: PROOFRAILS_FACILITATOR },
    ...overrides,
  };
}

function challenge(options: Partial<X402PaymentRequirements> = {}): X402PaymentRequired {
  return {
    x402Version: 2,
    resource: { url: ENDPOINT, description: 'FX lookup' },
    accepts: [requirement(options)],
  };
}

function challengeResponse(body: X402PaymentRequired): Response {
  return new Response('payment required', {
    status: 402,
    headers: { 'PAYMENT-REQUIRED': encodeBase64Json(body) },
  });
}

function settledResponse(
  overrides: Record<string, unknown> = {},
  body: unknown = { rate: '0.00628055', source: 'coingecko' },
): Response {
  const payment = {
    success: true,
    transaction: '0x5e4895837a68210f853f6e087de913b4d2c5ab573fe7b73f302026a8bebb6340',
    network: 'eip155:14',
    payer: '0x1111111111111111111111111111111111111111',
    receiptId: 'dec5a106-3216-4543-bfb6-e669dc83f4d7',
    receiptUrl: 'https://app.proofrails.com/v1/iso/receipts/dec5a106-3216-4543-bfb6-e669dc83f4d7',
    verifierUrl: 'https://app.proofrails.com/verify/dec5a106-3216-4543-bfb6-e669dc83f4d7',
    ...overrides,
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'PAYMENT-RESPONSE': encodeBase64Json(payment),
    },
  });
}

/** Policy that permits exactly the documented ProofRails hosted payment. */
function x402Policy(overrides: Record<string, unknown> = {}) {
  return basePolicy({
    networks: ['flare', 'coston2'],
    x402: {
      enabled: true,
      maxPaymentUsd: '0.25',
      maxPaymentUnits: {},
      allowedDomains: ['app.proofrails.com'],
      allowedRecipients: [PROOFRAILS_PAYTO],
      allowedFacilitators: [PROOFRAILS_FACILITATOR],
      allowedTokens: [USDT0],
      allowedNetworks: ['eip155:14'],
      requireFacilitator: true,
      maxValiditySeconds: 3600,
      ...overrides,
    },
  });
}

function buildClient(policy: ReturnType<typeof x402Policy>, fetchImpl: typeof fetch) {
  const harness = buildHarness(policy);
  const client = new X402Client({
    wallet: harness.wallet,
    store: harness.store,
    clock: harness.clock,
    logger: silentLogger,
    // USD₮0 has 6 decimals; declared because these tests read no chain.
    tokenDecimals: { [USDT0.toLowerCase()]: 6 },
    fetchImpl,
    resolveDns: publicTestDns,
  });
  return { ...harness, client };
}

describe('x402: header codec', () => {
  it('round-trips a challenge through base64 JSON', () => {
    const encoded = encodeBase64Json(challenge());
    const decoded = decodePaymentRequiredHeader(encoded);
    expect(decoded.accepts[0]?.payTo).toBe(PROOFRAILS_PAYTO);
    expect(decoded.x402Version).toBe(2);
  });

  it('rejects a header that is not valid base64 JSON', () => {
    expect(() => decodePaymentRequiredHeader('!!!not base64!!!')).toThrow(/base64/);
  });

  it('rejects a challenge that offers no options', () => {
    expect(() =>
      decodePaymentRequiredHeader(
        encodeBase64Json({ x402Version: 2, accepts: [], resource: { url: ENDPOINT } }),
      ),
    ).toThrow(/no payment options/);
  });

  it('produces a payment signature header the reference client would accept', () => {
    const encoded = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted: requirement(),
      payload: { authorization: {}, signature: '0x00' },
    });
    const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as Record<
      string,
      unknown
    >;
    expect(decoded['x402Version']).toBe(2);
    expect(decoded['accepted']).toBeDefined();
    expect(decoded['payload']).toBeDefined();
  });
});

describe('x402: inspection before signing', () => {
  it('inspects a 402 without producing any signature', async () => {
    const fetchImpl = vi.fn(async () => challengeResponse(challenge()));
    const { client, evmSigner } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

    const result = await client.inspect(ENDPOINT, { method: 'POST', body: { base_ccy: 'USD' } });

    expect(result.status).toBe(402);
    expect(result.action?.amount).toBe('1000');
    expect(result.action?.facilitator).toBe(PROOFRAILS_FACILITATOR);
    expect(result.evaluation?.decision).toBe('ALLOW');
    expect(evmSigner.signCallCount).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('x402: policy rejects a mismatched challenge', () => {
  const cases: { name: string; option: Partial<X402PaymentRequirements>; expect: RegExp }[] = [
    {
      name: 'wrong token',
      option: { asset: '0x9999999999999999999999999999999999999999' },
      expect: /allowedTokens/,
    },
    {
      name: 'wrong network',
      option: { network: 'eip155:8453' },
      expect: /allowedNetworks|allowed networks/,
    },
    {
      name: 'unexpected recipient',
      option: { payTo: '0x8888888888888888888888888888888888888888' },
      expect: /allowedRecipients/,
    },
    {
      name: 'unexpected facilitator',
      option: {
        extra: {
          name: 'USD₮0',
          version: '1',
          facilitator: '0x7777777777777777777777777777777777777777',
        },
      },
      expect: /allowedFacilitators/,
    },
    {
      name: 'excessive amount',
      option: { amount: '1000000' },
      expect: /maxPaymentUsd/,
    },
    {
      name: 'validity window too long',
      option: { maxTimeoutSeconds: 999_999 },
      expect: /maxValiditySeconds/,
    },
  ];

  for (const testCase of cases) {
    it(`denies a ${testCase.name} and signs nothing`, async () => {
      const fetchImpl = vi.fn(async () => challengeResponse(challenge(testCase.option)));
      const { client, evmSigner } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

      await expect(client.fetch(ENDPOINT, { method: 'POST', body: {} })).rejects.toThrow(
        testCase.expect,
      );
      expect(evmSigner.signCallCount).toBe(0);
      // Only the unpaid probe was sent; there was no paid retry.
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  }

  it('denies a challenge with no facilitator when policy requires one', async () => {
    const fetchImpl = vi.fn(async () =>
      challengeResponse(challenge({ extra: { name: 'USD₮0', version: '1' } })),
    );
    const { client, evmSigner } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

    await expect(client.fetch(ENDPOINT, { method: 'POST', body: {} })).rejects.toThrow(
      /facilitator/,
    );
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('denies an endpoint on a host outside the allowlist', async () => {
    const fetchImpl = vi.fn(async () => challengeResponse(challenge()));
    const { client, evmSigner } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

    await expect(
      client.fetch('https://evil.example.com/paid', { method: 'POST', body: {} }),
    ).rejects.toThrow(/allowedDomains/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('rejects a challenge missing the EIP-712 domain parameters', async () => {
    const fetchImpl = vi.fn(async () =>
      challengeResponse(challenge({ extra: { facilitator: PROOFRAILS_FACILITATOR } })),
    );
    const { client, evmSigner } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

    await expect(client.fetch(ENDPOINT, { method: 'POST', body: {} })).rejects.toThrow(
      /EIP-712 domain/,
    );
    expect(evmSigner.signCallCount).toBe(0);
  });
});

describe('x402: the paid retry', () => {
  it('reads the receipt from the snake_case fields the hosted ProofRails server sends', async () => {
    // Shape copied from `_add_v2_payment_response` in proofrails/middleware
    // app/x402.py (deployed 2026-10-22): receipt_id, receipt_url, verify_url.
    const id = '3b0c4c1e-7f43-4e57-9a43-0f1c2d3e4f50';
    let call = 0;
    const fetchImpl = vi.fn(async () =>
      ++call === 1
        ? challengeResponse(challenge())
        : settledResponse({
            receiptId: undefined,
            receiptUrl: undefined,
            verifierUrl: undefined,
            receipt_id: id,
            receipt_url: `https://app.proofrails.com/v1/iso/receipts/${id}`,
            verify_url: 'https://app.proofrails.com/v1/iso/verify',
          }),
    );
    const { client, store } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

    const result = await client.fetch(ENDPOINT, { method: 'POST', body: {} });

    expect(result.payment?.receiptId).toBe(id);
    expect(result.payment?.receiptUrl).toBe(`https://app.proofrails.com/v1/iso/receipts/${id}`);
    expect(result.payment?.verifierUrl).toBe('https://app.proofrails.com/v1/iso/verify');
    expect(result.evidence?.['receiptId']).toBe(id);
    const [stored] = await store.listX402Payments();
    expect(stored?.receiptId).toBe(id);
  });

  it('ignores a receipt reference that is not a plain string', async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () =>
      ++call === 1
        ? challengeResponse(challenge())
        : settledResponse({ receiptId: undefined, receipt_id: { $ne: null } }),
    );
    const { client } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

    const result = await client.fetch(ENDPOINT, { method: 'POST', body: {} });

    expect(result.payment?.receiptId).toBeUndefined();
    expect(result.evidence).toBeUndefined();
  });

  it('pays only after authorization, then returns the resource and receipt ids', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return calls.length === 1 ? challengeResponse(challenge()) : settledResponse();
    });

    const { client, evmSigner, store } = buildClient(
      x402Policy(),
      fetchImpl as unknown as typeof fetch,
    );

    const result = await client.fetch(ENDPOINT, {
      method: 'POST',
      body: { base_ccy: 'USD', quote_ccy: 'FLR' },
      reference: 'order-1842',
    });

    expect(calls).toHaveLength(2);
    // The first call carried no payment header; the second did.
    expect(
      (calls[0]?.init?.headers as Record<string, string>)?.['PAYMENT-SIGNATURE'],
    ).toBeUndefined();
    expect(
      (calls[1]?.init?.headers as Record<string, string>)?.['PAYMENT-SIGNATURE'],
    ).toBeDefined();

    expect(evmSigner.typedDataCalls).toHaveLength(1);
    const typed = evmSigner.typedDataCalls[0];
    expect(typed?.primaryType).toBe('TransferWithAuthorization');
    expect(typed?.domain.verifyingContract?.toLowerCase()).toBe(USDT0.toLowerCase());
    expect(typed?.domain.chainId).toBe(14);
    expect(typed?.message['value']).toBe(1000n);

    expect(result.payment?.transactionHash).toContain('0x5e4895');
    expect(result.payment?.receiptId).toBe('dec5a106-3216-4543-bfb6-e669dc83f4d7');
    expect(result.evidence?.['receiptId']).toBe('dec5a106-3216-4543-bfb6-e669dc83f4d7');
    expect(result.data).toEqual({ rate: '0.00628055', source: 'coingecko' });

    // The authorization was persisted, with its nonce, so it can be reconciled.
    const payments = await store.listX402Payments();
    expect(payments).toHaveLength(1);
    expect(payments[0]?.status).toBe('settled');
    expect(payments[0]?.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(payments[0]?.businessReference).toBe('order-1842');
  });

  it('returns the resource without paying when it is free', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ free: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const { client, evmSigner } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

    const result = await client.fetch(ENDPOINT);
    expect(result.payment).toBeUndefined();
    expect(evmSigner.signCallCount).toBe(0);
    expect(result.data).toEqual({ free: true });
  });

  it('stops when the payment exceeds the owner approval threshold', async () => {
    const policy = x402Policy();
    policy.approval = {
      requiredAboveUsd: '0.0001',
      requiredAboveUnits: {},
      requireForActionTypes: [],
      expiryMinutes: 30,
      requireWhenUnpriced: false,
    };
    const fetchImpl = vi.fn(async () => challengeResponse(challenge()));
    const { client, evmSigner, approvals } = buildClient(
      policy,
      fetchImpl as unknown as typeof fetch,
    );

    await expect(client.fetch(ENDPOINT, { method: 'POST', body: {} })).rejects.toThrow(
      /approval is required/i,
    );
    expect(evmSigner.signCallCount).toBe(0);
    expect(await approvals.list('pending')).toHaveLength(1);
  });
});

describe('x402: never pay twice', () => {
  it('reconciles instead of re-paying on a 409 nonce_already_used', async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      if (call === 1) return challengeResponse(challenge());
      return new Response(JSON.stringify({ error: 'nonce_already_used' }), { status: 409 });
    });

    const { client, evmSigner, store } = buildClient(
      x402Policy(),
      fetchImpl as unknown as typeof fetch,
    );

    const error = await client
      .fetch(ENDPOINT, { method: 'POST', body: {} })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(X402ReconciliationRequiredError);
    expect((error as X402ReconciliationRequiredError).recommendedNextAction).toBe('reconcile');
    // Exactly one authorization was signed, and no third request was made.
    expect(evmSigner.typedDataCalls).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const payments = await store.listX402Payments();
    expect(payments[0]?.status).toBe('unknown');
  });

  it('reconciles instead of re-paying when the response is lost in transit', async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      if (call === 1) return challengeResponse(challenge());
      throw new Error('socket hang up');
    });

    const { client, evmSigner, store } = buildClient(
      x402Policy(),
      fetchImpl as unknown as typeof fetch,
    );

    const error = await client
      .fetch(ENDPOINT, { method: 'POST', body: {} })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(X402ReconciliationRequiredError);
    expect(evmSigner.typedDataCalls).toHaveLength(1);
    const payments = await store.listX402Payments();
    expect(payments[0]?.status).toBe('unknown');
    // The nonce survives so the payment can be looked up later.
    expect(await client.findPaymentByNonce(payments[0]?.nonce ?? '')).toBeDefined();
  });

  it('reconciles instead of re-paying on a 5xx after signing', async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      if (call === 1) return challengeResponse(challenge());
      return new Response('upstream failure', { status: 502 });
    });

    const { client, evmSigner } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

    await expect(client.fetch(ENDPOINT, { method: 'POST', body: {} })).rejects.toBeInstanceOf(
      X402ReconciliationRequiredError,
    );
    expect(evmSigner.typedDataCalls).toHaveLength(1);
  });

  it('refuses a second payment for the same idempotency key', async () => {
    // A faithful server: an unpaid probe always gets a 402, a signed retry gets
    // the resource. Without this the second run would just see a free 200.
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      return headers['PAYMENT-SIGNATURE'] ? settledResponse() : challengeResponse(challenge());
    });

    const { client, evmSigner } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

    await client.fetch(ENDPOINT, { method: 'POST', body: {}, idempotencyKey: 'fx-1' });
    expect(evmSigner.typedDataCalls).toHaveLength(1);

    await expect(
      client.fetch(ENDPOINT, { method: 'POST', body: {}, idempotencyKey: 'fx-1' }),
    ).rejects.toBeInstanceOf(X402ReconciliationRequiredError);
    // No second authorization was produced.
    expect(evmSigner.typedDataCalls).toHaveLength(1);
  });

  it('holds the budget on a 4xx after signing, because the authorization can still settle', async () => {
    // This test used to assert that a 400 released the hold. The signed
    // authorization stays valid on chain until validBefore, so a server can
    // reject the request and still submit it; a release let a retry sign a
    // second payment (battle test T4). Only reconcile() against the chain
    // releases it now.
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      if (call === 1) return challengeResponse(challenge());
      return new Response('bad authorization', { status: 400 });
    });

    const { client, store } = buildClient(x402Policy(), fetchImpl as unknown as typeof fetch);

    await expect(client.fetch(ENDPOINT, { method: 'POST', body: {} })).rejects.toBeInstanceOf(
      X402ReconciliationRequiredError,
    );

    const payments = await store.listX402Payments();
    expect(payments[0]?.status).toBe('unknown');
    const spend = await store.listSpend();
    expect(spend[0]?.state).not.toBe('released');
  });
});
