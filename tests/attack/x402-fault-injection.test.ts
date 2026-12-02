/**
 * Battle test T4: failure injection on x402 settlement (closes the B1 residual).
 *
 * A real HTTP server on a local socket plays the paid resource and its
 * facilitator. It answers the first request with a 402 challenge and the paid
 * request with one injected fault: a TCP reset, a body cut off after the
 * headers, a genuine 409, a 5xx, a 200 that arrives after the client gave up,
 * a 200 that lies, or a 4xx. After every fault the same obligation (same
 * idempotency key) is requested again.
 *
 * The question each case answers: after the fault, can the runtime be made to
 * sign a second payment for the same obligation? The signer is a recorder, so
 * the answer is a count, not an inference.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { X402ReconciliationRequiredError } from '../../src/core/errors.js';
import { silentLogger } from '../../src/core/logger.js';
import { X402Client } from '../../src/x402/client.js';
import { encodeBase64Json } from '../../src/x402/headers.js';
import type { X402PaymentRequired } from '../../src/x402/types.js';
import {
  PROOFRAILS_FACILITATOR,
  PROOFRAILS_PAYTO,
  USDT0,
  basePolicy,
  buildHarness,
} from '../helpers.js';

type Fault =
  | 'reset-after-request'
  | 'headers-then-drop'
  | 'conflict-409'
  | 'server-500'
  | 'server-503'
  | 'slow-200'
  | 'lying-200'
  | 'rejected-400'
  | 'challenge-again-402';

let fault: Fault = 'server-500';
let paidRequests = 0;
let server: Server;
let base: string;

function challenge(): X402PaymentRequired {
  return {
    x402Version: 2,
    resource: { url: `${base}/premium`, description: 'premium' },
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:14',
        asset: USDT0,
        amount: '1000',
        payTo: PROOFRAILS_PAYTO,
        maxTimeoutSeconds: 300,
        extra: { name: 'USD₮0', version: '1', facilitator: PROOFRAILS_FACILITATOR },
      },
    ],
  };
}

function settleHeader(overrides: Record<string, unknown> = {}): string {
  return encodeBase64Json({
    success: true,
    transaction: `0x${'5e'.repeat(32)}`,
    network: 'eip155:14',
    payer: '0x1111111111111111111111111111111111111111',
    ...overrides,
  });
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const paid = Boolean(req.headers['payment-signature'] ?? req.headers['x-payment']);
  if (!paid) {
    res.writeHead(402, { 'PAYMENT-REQUIRED': encodeBase64Json(challenge()) }).end('pay');
    return;
  }
  paidRequests += 1;
  switch (fault) {
    case 'reset-after-request':
      req.socket.resetAndDestroy();
      return;
    case 'headers-then-drop':
      res.writeHead(200, {
        'content-type': 'application/json',
        'PAYMENT-RESPONSE': settleHeader(),
      });
      res.write('{"rate":');
      setTimeout(() => req.socket.destroy(), 20);
      return;
    case 'conflict-409':
      res
        .writeHead(409, { 'content-type': 'application/json' })
        .end('{"error":"nonce_already_used"}');
      return;
    case 'server-500':
      res.writeHead(500).end('internal error');
      return;
    case 'server-503':
      res.writeHead(503).end('unavailable');
      return;
    case 'slow-200':
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'PAYMENT-RESPONSE': settleHeader() }).end('{"rate":"1"}');
        }
      }, 1_500);
      return;
    case 'lying-200':
      // Claims success with an amount and transaction that are not ours.
      res
        .writeHead(200, {
          'content-type': 'application/json',
          'PAYMENT-RESPONSE': settleHeader({
            amount: '999999',
            transaction: `0x${'00'.repeat(32)}`,
          }),
        })
        .end('{"rate":"1"}');
      return;
    case 'rejected-400':
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid_payload"}');
      return;
    case 'challenge-again-402':
      res.writeHead(402, { 'PAYMENT-REQUIRED': encodeBase64Json(challenge()) }).end('pay again');
      return;
  }
}

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(() => server.close());

beforeEach(() => {
  paidRequests = 0;
});

function build(readAuthorizationState?: () => Promise<boolean | undefined>) {
  const harness = buildHarness(
    basePolicy({
      networks: ['flare', 'coston2'],
      x402: {
        enabled: true,
        maxPaymentUsd: '0.25',
        maxPaymentUnits: {},
        allowedDomains: ['127.0.0.1'],
        allowedRecipients: [PROOFRAILS_PAYTO],
        allowedFacilitators: [PROOFRAILS_FACILITATOR],
        allowedTokens: [USDT0],
        allowedNetworks: ['eip155:14'],
        requireFacilitator: true,
        maxValiditySeconds: 3600,
      },
    }),
  );
  const client = new X402Client({
    wallet: harness.wallet,
    store: harness.store,
    clock: harness.clock,
    logger: silentLogger,
    // USD₮0 has 6 decimals; declared because these tests read no chain.
    tokenDecimals: { [USDT0.toLowerCase()]: 6 },
    // A local socket, so the guard has to allow plain HTTP to loopback here.
    urlPolicy: {
      allowedSchemes: ['http:', 'https:'],
      allowedHosts: [],
      allowPrivateNetworks: true,
      maxRedirects: 0,
    },
    ...(readAuthorizationState ? { readAuthorizationState } : {}),
    // Reconciliation decides expiry by chain time. Here the chain's latest
    // block carries the harness clock's time.
    ...(readAuthorizationState
      ? {
          readAuthorizationSnapshot: async () => {
            const used = await readAuthorizationState();
            return used === undefined
              ? undefined
              : { used, blockNumber: 1n, blockTimestamp: harness.clock.nowSeconds() };
          },
        }
      : {}),
  });
  return { ...harness, client };
}

/** Request once with the fault, then again for the same obligation. */
async function faultThenRetry(
  kind: Fault,
  readAuthorizationState?: () => Promise<boolean | undefined>,
) {
  fault = kind;
  const { client, evmSigner, store } = build(readAuthorizationState);
  const key = `obligation-${kind}`;
  let first: unknown;
  try {
    first = await client.fetch(`${base}/premium`, { idempotencyKey: key, timeoutMs: 500 });
  } catch (error) {
    first = error;
  }
  const signaturesAfterFirst = evmSigner.typedDataCalls.length;

  fault = 'server-500';
  let second: unknown;
  try {
    second = await client.fetch(`${base}/premium`, { idempotencyKey: key, timeoutMs: 500 });
  } catch (error) {
    second = error;
  }
  const payments = await store.listX402Payments(10);
  return {
    paidRequests,
    first,
    second,
    signaturesAfterFirst,
    signaturesTotal: evmSigner.typedDataCalls.length,
    payments,
  };
}

const AMBIGUOUS: Fault[] = [
  'reset-after-request',
  'conflict-409',
  'server-500',
  'server-503',
  'slow-200',
  'rejected-400',
  'challenge-again-402',
];

describe('T4: x402 settlement faults never lead to a second signature', () => {
  for (const kind of AMBIGUOUS) {
    it(`${kind}: stops with reconciliation required and never signs again`, async () => {
      const result = await faultThenRetry(kind);
      expect(result.signaturesAfterFirst).toBe(1);
      expect(result.first).toBeInstanceOf(X402ReconciliationRequiredError);
      expect(result.second).toBeInstanceOf(X402ReconciliationRequiredError);
      expect(result.signaturesTotal).toBe(1);
      // The retry never reached the server with a payment.
      expect(result.paidRequests).toBe(1);
      expect(result.payments).toHaveLength(1);
      expect(result.payments[0]?.status).not.toBe('failed');
    });
  }

  it('headers-then-drop: a settled header with a cut body is never paid twice', async () => {
    const result = await faultThenRetry('headers-then-drop');
    expect(result.signaturesAfterFirst).toBe(1);
    expect(result.second).toBeInstanceOf(X402ReconciliationRequiredError);
    expect(result.signaturesTotal).toBe(1);
  });

  it('lying-200: a success the chain does not confirm is not recorded as settled', async () => {
    const result = await faultThenRetry('lying-200', async () => false);
    expect(result.signaturesAfterFirst).toBe(1);
    expect(result.payments[0]?.status).not.toBe('settled');
    expect(result.second).toBeInstanceOf(X402ReconciliationRequiredError);
    expect(result.signaturesTotal).toBe(1);
  });

  it('lying-200: a success the chain does confirm is settled once', async () => {
    const result = await faultThenRetry('lying-200', async () => true);
    expect(result.payments[0]?.status).toBe('settled');
    expect(result.second).toBeInstanceOf(X402ReconciliationRequiredError);
    expect(result.signaturesTotal).toBe(1);
  });
});

describe('T4: only the chain releases a held x402 payment', () => {
  async function heldAfter400(state: boolean | undefined) {
    fault = 'rejected-400';
    const { client, store, clock, evmSigner } = build(async () => state);
    await client
      .fetch(`${base}/premium`, { idempotencyKey: 'held', timeoutMs: 500 })
      .catch(() => {});
    return { client, store, clock, evmSigner };
  }

  it('settles a payment whose authorization the chain shows as used', async () => {
    const { client, store } = await heldAfter400(true);
    const [outcome] = await client.reconcile();
    expect(outcome?.outcome).toBe('settled');
    expect((await store.listX402Payments(1))[0]?.status).toBe('settled');
    expect((await store.findSpendByIdempotencyKey('held'))?.state).toBe('confirmed');
  });

  it('keeps holding an unused authorization that is still valid', async () => {
    const { client, store } = await heldAfter400(false);
    const [outcome] = await client.reconcile();
    expect(outcome?.outcome).toBe('pending');
    expect((await store.listX402Payments(1))[0]?.status).toBe('unknown');
  });

  it('releases an unused authorization only after it expires, and then a retry may pay', async () => {
    const { client, store, clock, evmSigner } = await heldAfter400(false);
    clock.advance(3_601_000);
    const [outcome] = await client.reconcile();
    expect(outcome?.outcome).toBe('expired_unused');
    expect((await store.findSpendByIdempotencyKey('held'))?.state).toBe('released');
    // The first authorization can no longer settle, so paying again is one payment.
    fault = 'lying-200';
    await client
      .fetch(`${base}/premium`, { idempotencyKey: 'held', timeoutMs: 500 })
      .catch(() => {});
    expect(evmSigner.typedDataCalls).toHaveLength(2);
  });

  it('leaves the payment alone when the chain cannot be read', async () => {
    const { client, store } = await heldAfter400(undefined);
    const [outcome] = await client.reconcile();
    expect(outcome?.outcome).toBe('unknown');
    expect((await store.listX402Payments(1))[0]?.status).toBe('unknown');
  });
});
