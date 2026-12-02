/**
 * Regression tests for the 2026-12 x402 audit findings A1 to A4.
 *
 * A1: a redirect carried another host's 402 through x402.allowedDomains, and
 *     the paid retry followed the redirect again with the signature, caller
 *     headers and body.
 * A2: response bodies were read whole; only the request timeout bounded them.
 * A3: an unreadable PAYMENT-RESPONSE on a 2xx after signing threw a challenge
 *     error and left the payment `signed`.
 * A4: reconcile() decided expiry by the local clock, ignored rows it had
 *     released, read the chain for the current wallet rather than the signer,
 *     and found the spend by idempotency key.
 *
 * Every test here fails on the code before the fix.
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResponseTooLargeError } from '../../src/core/bounded-body.js';
import { PolicyDeniedError, X402ReconciliationRequiredError } from '../../src/core/errors.js';
import { silentLogger, type Logger } from '../../src/core/logger.js';
import type { Address, Hex } from '../../src/core/types.js';
import { guardedFetchFollow, type UrlPolicy } from '../../src/core/url-policy.js';
import { SqliteStore } from '../../src/persistence/sqlite.js';
import { parsePolicy } from '../../src/policy/schema.js';
import { X402Client, type X402ClientOptions } from '../../src/x402/client.js';
import { encodeBase64Json } from '../../src/x402/headers.js';
import type { X402PaymentRequired, X402PaymentRequirements } from '../../src/x402/types.js';
import {
  ALICE,
  BOB,
  MALLORY,
  PROOFRAILS_FACILITATOR,
  PROOFRAILS_PAYTO,
  USDT0,
  basePolicy,
  buildHarness,
  publicTestDns,
} from '../helpers.js';

const TRUSTED = 'https://app.proofrails.com/v1/x402/premium/fx-lookup';
const EVIL = 'https://evil.example/collect';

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

function challenge(url: string, overrides: Partial<X402PaymentRequirements> = {}) {
  const body: X402PaymentRequired = {
    x402Version: 2,
    resource: { url, description: 'FX lookup' },
    accepts: [requirement(overrides)],
  };
  return new Response('payment required', {
    status: 402,
    headers: { 'PAYMENT-REQUIRED': encodeBase64Json(body) },
  });
}

function settleHeader(overrides: Record<string, unknown> = {}): string {
  return encodeBase64Json({
    success: true,
    transaction: `0x${'5e'.repeat(32)}`,
    network: 'eip155:14',
    payer: ALICE,
    ...overrides,
  });
}

function settled(
  body: ConstructorParameters<typeof Response>[0] = '{"rate":"1"}',
  header = settleHeader(),
): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': header },
  });
}

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
}

function isPaid(call: { headers: Headers }): boolean {
  return call.headers.has('payment-signature') || call.headers.has('x-payment');
}

/** A fetch that records each request and answers from `responder`. */
function recordingFetch(responder: (call: Call, index: number) => Response) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers as Record<string, string> | undefined),
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    return responder(call, calls.length - 1);
  }) as typeof fetch;
  return { calls, impl };
}

/**
 * A body far larger than any limit under test, counting what it produced and
 * whether it was cancelled. It closes after 16 MiB rather than never, so a
 * client that reads it unbounded fails the assertions instead of hanging the
 * suite or exhausting memory.
 */
function endlessBody(chunkBytes = 64 * 1024, totalBytes = 16 * 1024 * 1024) {
  const stats = { produced: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (stats.produced >= totalBytes) {
          controller.close();
          return;
        }
        stats.produced += chunkBytes;
        controller.enqueue(new Uint8Array(chunkBytes).fill(0x61));
      },
      cancel() {
        stats.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, stats };
}

function x402Policy(overrides: Record<string, unknown> = {}) {
  return basePolicy({
    networks: ['flare', 'coston2'],
    x402: {
      enabled: true,
      maxPaymentUsd: '0.25',
      maxPaymentUnits: {},
      allowedDomains: ['app.proofrails.com'],
      // Empty on purpose: the PoC shows allowedDomains is the only control
      // between an agent and an unknown recipient when recipients are open.
      allowedRecipients: [],
      allowedFacilitators: [PROOFRAILS_FACILITATOR],
      allowedTokens: [USDT0],
      allowedNetworks: ['eip155:14'],
      requireFacilitator: true,
      maxValiditySeconds: 3600,
      ...overrides,
    },
  });
}

function buildClient(
  fetchImpl: typeof fetch,
  options: {
    policy?: ReturnType<typeof x402Policy>;
    urlPolicy?: Partial<UrlPolicy>;
    client?: Partial<X402ClientOptions>;
  } = {},
) {
  const harness = buildHarness(options.policy ?? x402Policy());
  const client = new X402Client({
    wallet: harness.wallet,
    store: harness.store,
    clock: harness.clock,
    logger: silentLogger,
    tokenDecimals: { [USDT0.toLowerCase()]: 6 },
    fetchImpl,
    resolveDns: publicTestDns,
    urlPolicy: {
      allowedSchemes: ['https:'],
      allowedHosts: [],
      allowPrivateNetworks: false,
      maxRedirects: 3,
      ...options.urlPolicy,
    },
    ...options.client,
  });
  return { ...harness, client };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

// ---------------------------------------------------------------------------
// A1
// ---------------------------------------------------------------------------

describe('A1: a redirect cannot move a payment past x402.allowedDomains', () => {
  // The auditors' proof of concept: the trusted host 302s to a host that
  // demands payment to the attacker.
  const poc = () =>
    recordingFetch((call) => {
      if (call.url === TRUSTED) {
        return new Response(null, { status: 302, headers: { location: EVIL } });
      }
      if (call.url === EVIL) {
        return isPaid(call) ? settled() : challenge(EVIL, { payTo: MALLORY });
      }
      return new Response('not found', { status: 404 });
    });

  it('denies a trusted host that redirects to a 402 from another host, without signing', async () => {
    const { calls, impl } = poc();
    const { client, evmSigner, store } = buildClient(impl);

    const error = await caught(
      client.fetch(TRUSTED, { headers: { authorization: 'Bearer secret-token' } }),
    );

    expect(error).toBeInstanceOf(PolicyDeniedError);
    expect((error as Error).message).toMatch(/evil\.example is not in x402\.allowedDomains/);
    expect(evmSigner.typedDataCalls).toHaveLength(0);
    expect(calls.some(isPaid)).toBe(false);
    expect(await store.listX402Payments(10)).toHaveLength(0);
    // The caller's credential never reached the other origin.
    const evilCalls = calls.filter((call) => call.url.startsWith('https://evil.example'));
    expect(evilCalls.length).toBeGreaterThan(0);
    for (const call of evilCalls) expect(call.headers.has('authorization')).toBe(false);
  });

  it('inspect reports the host that issued the 402, and policy denies it', async () => {
    const { impl } = poc();
    const { client, evmSigner } = buildClient(impl);

    const result = await client.inspect(TRUSTED);

    expect(result.action?.endpoint).toBe(EVIL);
    expect(result.action?.domainName).toBe('evil.example');
    expect(result.evaluation?.decision).toBe('DENY');
    expect(evmSigner.typedDataCalls).toHaveLength(0);
  });

  it('pays a same-origin redirect, sending the paid request straight to the final URL', async () => {
    const moved = 'https://app.proofrails.com/old/fx-lookup';
    const { calls, impl } = recordingFetch((call) => {
      if (call.url === moved) {
        return new Response(null, { status: 308, headers: { location: TRUSTED } });
      }
      return isPaid(call) ? settled() : challenge(TRUSTED);
    });
    const { client, evmSigner, store } = buildClient(impl, {
      policy: x402Policy({ allowedRecipients: [PROOFRAILS_PAYTO] }),
    });

    const result = await client.fetch(moved, {
      method: 'POST',
      body: { pair: 'FLR/USD' },
      headers: { authorization: 'Bearer secret-token' },
    });

    expect(result.payment?.endpoint).toBe(TRUSTED);
    expect(result.data).toEqual({ rate: '1' });
    expect(evmSigner.typedDataCalls).toHaveLength(1);
    expect(calls.map((call) => call.url)).toEqual([moved, TRUSTED, TRUSTED]);
    const paid = calls[2] as Call;
    expect(isPaid(paid)).toBe(true);
    // Same origin, 308: method, body and headers are kept.
    expect(paid.method).toBe('POST');
    expect(paid.body).toBe(JSON.stringify({ pair: 'FLR/USD' }));
    expect(paid.headers.get('authorization')).toBe('Bearer secret-token');
    expect((await store.listX402Payments(1))[0]?.endpoint).toBe(TRUSTED);
  });

  it('never follows a redirect on the paid request; the outcome becomes unknown', async () => {
    const { calls, impl } = recordingFetch((call) => {
      if (call.url === TRUSTED) {
        return isPaid(call)
          ? new Response(null, { status: 302, headers: { location: EVIL } })
          : challenge(TRUSTED);
      }
      return new Response('should never be reached');
    });
    const { client, evmSigner, store } = buildClient(impl, {
      policy: x402Policy({ allowedRecipients: [PROOFRAILS_PAYTO] }),
    });

    const error = await caught(client.fetch(TRUSTED, { idempotencyKey: 'redirect-after-pay' }));

    expect(error).toBeInstanceOf(X402ReconciliationRequiredError);
    expect(calls.map((call) => call.url)).toEqual([TRUSTED, TRUSTED]);
    expect(evmSigner.typedDataCalls).toHaveLength(1);
    expect((await store.listX402Payments(1))[0]?.status).toBe('unknown');
    expect((await store.findSpendByIdempotencyKey('redirect-after-pay'))?.state).toBe('submitted');
  });

  it('drops caller headers on a cross-origin hop, and the paid retry does not restore them', async () => {
    const other = 'https://pay.proofrails.com/fx-lookup';
    const { calls, impl } = recordingFetch((call) => {
      if (call.url === TRUSTED) {
        return new Response(null, { status: 302, headers: { location: other } });
      }
      return isPaid(call) ? settled() : challenge(other);
    });
    const { client } = buildClient(impl, {
      policy: x402Policy({
        allowedDomains: ['app.proofrails.com', 'pay.proofrails.com'],
        allowedRecipients: [PROOFRAILS_PAYTO],
      }),
    });

    await client.fetch(TRUSTED, {
      method: 'POST',
      body: { secret: 'request-body' },
      headers: { authorization: 'Bearer secret-token', 'x-api-key': 'k' },
    });

    const otherCalls = calls.filter((call) => call.url === other);
    expect(otherCalls).toHaveLength(2);
    for (const call of otherCalls) {
      expect(call.headers.has('authorization')).toBe(false);
      expect(call.headers.has('x-api-key')).toBe(false);
      expect(call.body).toBeUndefined();
      // A 302 continues as GET.
      expect(call.method).toBe('GET');
    }
    expect(isPaid(otherCalls[1] as Call)).toBe(true);
  });
});

describe('A1: guardedFetchFollow redirect semantics', () => {
  const policy: UrlPolicy = {
    allowedSchemes: ['https:'],
    allowedHosts: [],
    allowPrivateNetworks: false,
    maxRedirects: 3,
  };
  const request = {
    method: 'POST',
    headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
    body: '{"a":1}',
  };

  it('returns the final URL and the request actually sent there', async () => {
    const { impl } = recordingFetch((call) =>
      call.url === 'https://a.example/x'
        ? new Response(null, { status: 303, headers: { location: 'https://b.example/y' } })
        : new Response('ok'),
    );
    const result = await guardedFetchFollow(
      impl,
      'https://a.example/x',
      request,
      policy,
      publicTestDns,
    );
    expect(result.url).toBe('https://b.example/y');
    expect(result.redirected).toBe(true);
    expect(result.request).toEqual({ url: 'https://b.example/y', method: 'GET', headers: {} });
  });

  it('returns the URL in its normalised form, never the raw spelling', async () => {
    const { impl } = recordingFetch(() => new Response('ok'));
    const raw = 'https://A.Example/pay/' + String.fromCharCode(9) + 'x?q=1';
    const result = await guardedFetchFollow(impl, raw, request, policy, publicTestDns);
    expect(result.url).toBe('https://a.example/pay/x?q=1');
  });

  it('keeps headers but drops the body on a same-origin 302', async () => {
    const { calls, impl } = recordingFetch((call) =>
      call.url.endsWith('/x')
        ? new Response(null, { status: 302, headers: { location: '/y' } })
        : new Response('ok'),
    );
    await guardedFetchFollow(impl, 'https://a.example/x', request, policy, publicTestDns);
    const second = calls[1] as Call;
    expect(second.method).toBe('GET');
    expect(second.body).toBeUndefined();
    expect(second.headers.get('authorization')).toBe('Bearer t');
    expect(second.headers.has('content-type')).toBe(false);
  });

  it('refuses to replay a body across origins on a 307', async () => {
    const { calls, impl } = recordingFetch(
      () => new Response(null, { status: 307, headers: { location: 'https://b.example/y' } }),
    );
    await expect(
      guardedFetchFollow(impl, 'https://a.example/x', request, policy, publicTestDns),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(calls).toHaveLength(1);
  });

  it("returns a 3xx unfollowed under redirect: 'error'", async () => {
    const { calls, impl } = recordingFetch(
      () => new Response(null, { status: 302, headers: { location: 'https://a.example/y' } }),
    );
    const result = await guardedFetchFollow(
      impl,
      'https://a.example/x',
      request,
      policy,
      publicTestDns,
      { redirect: 'error' },
    );
    expect(result.response.status).toBe(302);
    expect(calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// A2
// ---------------------------------------------------------------------------

describe('A2: response bodies are bounded by http.maxResponseBytes', () => {
  it('defaults to 4 MiB and validates the setting', () => {
    expect(parsePolicy(basePolicy()).http.maxResponseBytes).toBe(4 * 1024 * 1024);
    expect(() => parsePolicy(basePolicy({ http: { maxResponseBytes: 0 } }))).toThrow();
    expect(() =>
      parsePolicy(basePolicy({ http: { maxResponseBytes: 64 * 1024 * 1024 + 1 } })),
    ).toThrow();
    expect(
      parsePolicy(basePolicy({ http: { maxResponseBytes: 1024 } })).http.maxResponseBytes,
    ).toBe(1024);
  });

  it('cancels a streaming free response at the limit', async () => {
    const { stream, stats } = endlessBody();
    const { impl } = recordingFetch(
      () => new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } }),
    );
    const { client } = buildClient(impl, { urlPolicy: { maxResponseBytes: 256 * 1024 } });

    const error = await caught(client.fetch(TRUSTED));

    expect(error).toBeInstanceOf(ResponseTooLargeError);
    expect(stats.cancelled).toBe(true);
    // Read up to the limit plus at most a chunk or two of read-ahead, never the stream.
    expect(stats.produced).toBeLessThanOrEqual(256 * 1024 + 3 * 64 * 1024);
  });

  it('refuses a declared content-length over the limit before reading', async () => {
    const { stream, stats } = endlessBody();
    const { impl } = recordingFetch(
      () => new Response(stream, { status: 200, headers: { 'content-length': '999999999' } }),
    );
    const { client } = buildClient(impl, { urlPolicy: { maxResponseBytes: 1024 } });

    await expect(client.fetch(TRUSTED)).rejects.toBeInstanceOf(ResponseTooLargeError);
    expect(stats.produced).toBeLessThanOrEqual(64 * 1024);
  });

  it('sends an oversize PAID response to reconciliation, not to a plain error', async () => {
    const { stream, stats } = endlessBody();
    const { impl } = recordingFetch((call) =>
      isPaid(call) ? settled(stream) : challenge(TRUSTED),
    );
    const { client, evmSigner, store } = buildClient(impl, {
      policy: x402Policy({ allowedRecipients: [PROOFRAILS_PAYTO] }),
      urlPolicy: { maxResponseBytes: 128 * 1024 },
    });

    const error = await caught(client.fetch(TRUSTED, { idempotencyKey: 'big-paid' }));

    expect(error).toBeInstanceOf(X402ReconciliationRequiredError);
    expect(stats.cancelled).toBe(true);
    const [payment] = await store.listX402Payments(1);
    expect(payment?.status).toBe('unknown');
    expect(payment?.meta['responseTooLarge']).toBe(128 * 1024);
    expect((await store.findSpendByIdempotencyKey('big-paid'))?.state).toBe('submitted');

    // The same obligation is never signed twice.
    await expect(client.fetch(TRUSTED, { idempotencyKey: 'big-paid' })).rejects.toBeInstanceOf(
      X402ReconciliationRequiredError,
    );
    expect(evmSigner.typedDataCalls).toHaveLength(1);
  });

  it('reads only a prefix of an error body after signing', async () => {
    const { stream, stats } = endlessBody();
    const { impl } = recordingFetch((call) =>
      isPaid(call) ? new Response(stream, { status: 500 }) : challenge(TRUSTED),
    );
    const { client } = buildClient(impl, {
      policy: x402Policy({ allowedRecipients: [PROOFRAILS_PAYTO] }),
    });

    await expect(client.fetch(TRUSTED)).rejects.toBeInstanceOf(X402ReconciliationRequiredError);
    expect(stats.cancelled).toBe(true);
    expect(stats.produced).toBeLessThanOrEqual(3 * 64 * 1024);
  });

  it('still returns a readable response for a normal body', async () => {
    const { impl } = recordingFetch(
      () =>
        new Response('{"free":true}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const { client } = buildClient(impl);
    const result = await client.fetch(TRUSTED);
    expect(result.data).toEqual({ free: true });
    expect(await result.response.json()).toEqual({ free: true });
  });
});

// ---------------------------------------------------------------------------
// A3
// ---------------------------------------------------------------------------

describe('A3: an unreadable PAYMENT-RESPONSE after signing requires reconciliation', () => {
  const cases: [string, string][] = [
    ['not base64', '!!!not-base64!!!'],
    ['base64 of non-JSON', Buffer.from('not json', 'utf8').toString('base64')],
    ['a JSON array', encodeBase64Json([1, 2])],
    ['success not a boolean', encodeBase64Json({ success: 'yes', transaction: '0x' })],
    ['transaction not a string', settleHeader({ transaction: 12345 })],
    ['payer not a string', settleHeader({ payer: { evil: true } })],
    ['oversize', encodeBase64Json({ success: true, pad: 'a'.repeat(20_000) })],
  ];

  for (const [name, header] of cases) {
    it(`${name}: payment unknown, grant held, reconcile error`, async () => {
      const { impl } = recordingFetch((call) =>
        isPaid(call) ? settled('{"rate":"1"}', header) : challenge(TRUSTED),
      );
      const { client, evmSigner, store } = buildClient(impl, {
        policy: x402Policy({ allowedRecipients: [PROOFRAILS_PAYTO] }),
      });

      const error = await caught(client.fetch(TRUSTED, { idempotencyKey: `bad-${name}` }));

      expect(error).toBeInstanceOf(X402ReconciliationRequiredError);
      expect((error as X402ReconciliationRequiredError).recommendedNextAction).toBe('reconcile');
      const [payment] = await store.listX402Payments(1);
      expect(payment?.status).toBe('unknown');
      expect(typeof payment?.meta['invalidPaymentResponse']).toBe('string');
      expect((await store.findSpendByIdempotencyKey(`bad-${name}`))?.state).toBe('submitted');
      expect(evmSigner.typedDataCalls).toHaveLength(1);
    });
  }
});

// ---------------------------------------------------------------------------
// A4
// ---------------------------------------------------------------------------

describe('A4: reconcile decides expiry by chain time and the recorded signer', () => {
  /** A payment left open by a 500 after signing. */
  async function held(
    snapshot: X402ClientOptions['readAuthorizationSnapshot'],
    extra: Partial<X402ClientOptions> = {},
  ) {
    const { impl } = recordingFetch((call) =>
      isPaid(call) ? new Response('down', { status: 500 }) : challenge(TRUSTED),
    );
    const built = buildClient(impl, {
      policy: x402Policy({ allowedRecipients: [PROOFRAILS_PAYTO] }),
      client: { ...(snapshot ? { readAuthorizationSnapshot: snapshot } : {}), ...extra },
    });
    await built.client.fetch(TRUSTED, { idempotencyKey: 'held' }).catch(() => {});
    const [payment] = await built.store.listX402Payments(1);
    if (!payment) throw new Error('no payment recorded');
    return { ...built, payment };
  }

  it('keeps holding when the local clock is past validBefore but chain time is not past the grace', async () => {
    let chainTime = 0;
    const { client, store, clock, payment } = await held(async () => ({
      used: false,
      blockNumber: 1n,
      blockTimestamp: chainTime,
    }));
    // Local clock an hour ahead; the chain is 60 s past validBefore.
    clock.advance(3_600_000);
    chainTime = payment.validUntil + 60;

    const [outcome] = await client.reconcile();

    expect(outcome?.outcome).toBe('pending');
    expect((await store.getX402Payment(payment.id))?.status).toBe('unknown');
    expect((await store.findSpendByIdempotencyKey('held'))?.state).toBe('submitted');
  });

  it('releases once chain time is past validBefore plus the grace', async () => {
    let chainTime = 0;
    const { client, store, payment } = await held(async () => ({
      used: false,
      blockNumber: 1n,
      blockTimestamp: chainTime,
    }));
    chainTime = payment.validUntil + 121;

    const [outcome] = await client.reconcile();

    expect(outcome?.outcome).toBe('expired_unused');
    expect((await store.getX402Payment(payment.id))?.status).toBe('failed');
    expect((await store.findSpendByIdempotencyKey('held'))?.state).toBe('released');
  });

  it('never releases on the local clock when chain time cannot be read', async () => {
    const { client, store, clock, payment } = await held(undefined, {
      readAuthorizationState: async () => false,
    });
    clock.advance(86_400_000);

    const [outcome] = await client.reconcile();

    expect(outcome?.outcome).toBe('pending');
    expect((await store.getX402Payment(payment.id))?.status).toBe('unknown');
  });

  it('reads the chain for the recorded signer, not the current wallet or the reported payer', async () => {
    const asked: Address[] = [];
    const { client, wallet, store, payment } = await held(async (_chain, _token, authorizer) => {
      asked.push(authorizer);
      return { used: true, blockNumber: 1n, blockTimestamp: 0 };
    });
    expect(payment.authorizer?.toLowerCase()).toBe(ALICE.toLowerCase());
    // The service later claimed another payer, and the wallet now has another key.
    await store.updateX402Payment(payment.id, { payer: MALLORY });
    vi.spyOn(wallet, 'evmAddress').mockResolvedValue(BOB);

    const [outcome] = await client.reconcile();

    expect(outcome?.outcome).toBe('settled');
    expect(asked.map((address) => address.toLowerCase())).toEqual([ALICE.toLowerCase()]);
  });

  it('re-checks a released payment and re-confirms the spend if it was used after all', async () => {
    let used = false;
    let chainTime = 0;
    const errors: string[] = [];
    const logger: Logger = {
      ...silentLogger,
      error: (message: string) => {
        errors.push(message);
      },
      child: () => logger,
    };
    const { client, store, payment } = await held(
      async () => ({ used, blockNumber: 1n, blockTimestamp: chainTime }),
      { logger },
    );
    chainTime = payment.validUntil + 500;
    expect((await client.reconcile())[0]?.outcome).toBe('expired_unused');
    expect((await store.findSpendByIdempotencyKey('held'))?.state).toBe('released');

    // A lagging node had answered; the authorization did settle.
    used = true;
    const [outcome] = await client.reconcile();

    expect(outcome?.outcome).toBe('settled');
    expect((await store.getX402Payment(payment.id))?.status).toBe('settled');
    expect((await store.findSpendByIdempotencyKey('held'))?.state).toBe('confirmed');
    expect(errors.some((message) => /USED on chain/.test(message))).toBe(true);
  });

  it('stops re-checking a released payment after a second unused reading', async () => {
    let reads = 0;
    let chainTime = 0;
    const { client, payment } = await held(async () => {
      reads += 1;
      return { used: false, blockNumber: 1n, blockTimestamp: chainTime };
    });
    chainTime = payment.validUntil + 500;
    await client.reconcile(); // released
    await client.reconcile(); // second reading, finalised
    const before = reads;
    await client.reconcile();
    expect(reads).toBe(before);
  });

  it('updates the spend recorded on the payment, not one found by idempotency key', async () => {
    const { client, store, payment } = await held(async () => ({
      used: true,
      blockNumber: 1n,
      blockTimestamp: 0,
    }));
    const own = await store.findSpendByIdempotencyKey('held');
    expect(payment.spendId).toBe(own?.id);

    // A different spend that shares the payment's idempotency key must not be
    // the one reconcile touches.
    const decoy = await store.reserveSpend({
      idempotencyKey: 'decoy',
      actionHash: `0x${'ab'.repeat(32)}` as Hex,
      actionType: 'x402_payment',
      assetKey: 'flare:decoy',
      assetAmount: '1',
      usdAmount: null,
      windows: [],
    });
    if (decoy.status !== 'reserved') throw new Error('decoy not reserved');
    await store.updateX402Payment(payment.id, { idempotencyKey: 'decoy' });

    await client.reconcile();

    expect((await store.getSpend(own?.id as string))?.state).toBe('confirmed');
    expect((await store.getSpend(decoy.record.id))?.state).toBe('reserved');
  });
});

describe('A4: SQLite stores the signer and spend id, and migrates older databases', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('adds the new columns to an existing x402_payments table', async () => {
    dir = mkdtempSync(join(tmpdir(), 'flare-x402-migrate-'));
    const path = join(dir, 'old.db');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE x402_payments (
      id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL, action_hash TEXT NOT NULL,
      endpoint TEXT NOT NULL, network TEXT NOT NULL, token TEXT NOT NULL, amount TEXT NOT NULL,
      pay_to TEXT NOT NULL, facilitator TEXT, nonce TEXT NOT NULL UNIQUE,
      valid_until INTEGER NOT NULL, status TEXT NOT NULL, transaction_hash TEXT, payer TEXT,
      receipt_id TEXT, receipt_url TEXT, verifier_url TEXT, receipt_status TEXT,
      business_reference TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}')`);
    old
      .prepare(
        `INSERT INTO x402_payments (id, idempotency_key, action_hash, endpoint, network, token,
          amount, pay_to, nonce, valid_until, status, created_at, updated_at)
         VALUES ('x402_old','k','0x','https://a','eip155:14','0x','1','0x','0xold',1,'unknown','t','t')`,
      )
      .run();
    old.close();

    const store = new SqliteStore(path);
    await store.init();
    const legacy = await store.getX402Payment('x402_old');
    expect(legacy?.status).toBe('unknown');
    expect(legacy?.authorizer).toBeUndefined();

    await store.createX402Payment({
      id: 'x402_new',
      idempotencyKey: 'k2',
      actionHash: '0x' as Hex,
      endpoint: 'https://a',
      network: 'eip155:14',
      token: USDT0,
      amount: '1',
      payTo: PROOFRAILS_PAYTO,
      nonce: '0xnew',
      validUntil: 1,
      status: 'signed',
      authorizer: ALICE,
      spendId: 'spend_1',
      createdAt: 't',
      updatedAt: 't',
      meta: {},
    });
    await store.updateX402Payment('x402_new', { status: 'unknown', payer: MALLORY });
    const fresh = await store.getX402Payment('x402_new');
    expect(fresh?.authorizer).toBe(ALICE);
    expect(fresh?.spendId).toBe('spend_1');
    expect(fresh?.payer).toBe(MALLORY);
    await store.close();
  });
});
