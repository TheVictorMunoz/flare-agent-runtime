/**
 * x402 wire-protocol conformance, against the official schemas.
 *
 * The runtime reimplements the x402 v2 wire format in-tree rather than taking a
 * dependency on it. That is a defensible choice for a signing library and it
 * carries an obvious risk: a reimplementation drifts, and every test written
 * against it would keep passing while it did. So the bytes this client actually
 * puts on the wire are parsed here by `@x402/core`'s own zod schemas.
 *
 * ## Which official package, and why this one
 *
 * `@x402/core@2.22.0`, pinned. Its only dependency is `zod`.
 *
 * The other candidate, `x402@1.2.0`, is a different and older package: it
 * depends on `wagmi` and pulls `@wagmi/connectors`,
 * `@walletconnect/ethereum-provider`, `@reown/appkit` and the Solana kit.
 * Installing it added **24 advisories, 2 of them high** to the dev tree and
 * broke the `npm audit --audit-level=moderate` gate. It also encodes the *v1*
 * payload shape, with `scheme` and `network` at the top level, where v2 carries
 * the accepted requirement under `accepted`. Testing against it would have
 * measured conformance to the wrong version of the protocol while costing a
 * browser wallet stack in the dev tree.
 *
 * Nothing here signs with a real key or broadcasts anything. The recording
 * signer produces a signature, no network is touched, and no value moves.
 */

import { describe, expect, it } from 'vitest';
import {
  PaymentPayloadV2Schema,
  PaymentRequiredV2Schema,
  isPaymentPayloadV2,
} from '@x402/core/schemas';
import { silentLogger } from '../src/core/logger.js';
import { X402Client } from '../src/x402/client.js';
import { DEFAULT_URL_POLICY } from '../src/core/url-policy.js';
import {
  PROOFRAILS_FACILITATOR,
  PROOFRAILS_PAYTO,
  USDT0,
  basePolicy,
  buildHarness,
  publicTestDns,
} from './helpers.js';

const ENDPOINT = 'https://app.proofrails.com/v1/fx';

const encodeBase64Json = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
const decodeBase64Json = (value: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as Record<string, unknown>;

const CHALLENGE = {
  x402Version: 2,
  resource: { url: ENDPOINT, description: 'FX lookup' },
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

/**
 * A server that enforces the protocol rather than echoing what the client sent.
 *
 * Every rejection below is a way a client can be wrong while still appearing to
 * work against a permissive server.
 */
function conformantServer() {
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const violations: string[] = [];

  const impl = (async (input: string | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    requests.push({ url, headers });

    const signature = headers['payment-signature'];
    if (!signature) {
      return new Response('payment required', {
        status: 402,
        headers: { 'PAYMENT-REQUIRED': encodeBase64Json(CHALLENGE) },
      });
    }

    // The retry must arrive at the same endpoint the challenge came from.
    if (url !== ENDPOINT) violations.push(`retry went to ${url}, not the challenged endpoint`);

    let payload: Record<string, unknown>;
    try {
      payload = decodeBase64Json(signature);
    } catch {
      violations.push('PAYMENT-SIGNATURE is not base64-encoded JSON');
      return new Response('bad payload', { status: 400 });
    }

    // The official schema decides whether this is a valid v2 payload, not a
    // hand-written idea of one. A drift in the in-tree encoder fails here.
    const parsed = PaymentPayloadV2Schema.safeParse(payload);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        violations.push(
          `payload fails @x402/core schema at ${issue.path.join('.')}: ${issue.message}`,
        );
      }
      return new Response('bad payload', { status: 400 });
    }

    const accepted = payload['accepted'] as Record<string, unknown> | undefined;
    if (accepted?.['scheme'] !== 'exact')
      violations.push('payload scheme is not the offered scheme');
    if (accepted?.['network'] !== 'eip155:14') {
      violations.push('payload network is not the offered one');
    }

    const p = payload['payload'] as Record<string, unknown> | undefined;
    const authorization = p?.['authorization'] as Record<string, unknown> | undefined;
    if (!authorization) {
      violations.push('payload carries no EIP-3009 authorization');
      return new Response('bad payload', { status: 400 });
    }

    // The authorization must match what was demanded, not merely be well formed.
    if (String(authorization['to']).toLowerCase() !== PROOFRAILS_PAYTO.toLowerCase()) {
      violations.push('authorization pays a different recipient than the challenge named');
    }
    if (String(authorization['value']) !== '1000') {
      violations.push('authorization value does not equal the demanded amount');
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(authorization['nonce']))) {
      violations.push('authorization nonce is not 32 bytes of hex');
    }
    if (!/^0x[0-9a-fA-F]{130}$/.test(String(p?.['signature'] ?? ''))) {
      violations.push('signature is not a 65-byte secp256k1 signature');
    }
    const validBefore = Number(authorization['validBefore']);
    const validAfter = Number(authorization['validAfter']);
    if (!(validBefore > validAfter)) violations.push('validBefore is not after validAfter');

    return new Response(JSON.stringify({ rate: '0.00628055', source: 'coingecko' }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'PAYMENT-RESPONSE': encodeBase64Json({
          success: true,
          transaction: `0x${'5e'.repeat(32)}`,
          network: 'eip155:14',
          payer: '0x1111111111111111111111111111111111111111',
        }),
      },
    });
  }) as unknown as typeof fetch;

  return { impl, requests, violations };
}

function buildClient(fetchImpl: typeof fetch) {
  const harness = buildHarness(
    basePolicy({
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
    fetchImpl,
    resolveDns: publicTestDns,
    urlPolicy: { ...DEFAULT_URL_POLICY, allowedHosts: ['app.proofrails.com'] },
  });
  return { ...harness, client };
}

describe('x402: the full exchange against a specification-enforcing server', () => {
  it('completes 402, PAYMENT-SIGNATURE retry, useful response', async () => {
    const server = conformantServer();
    const { client } = buildClient(server.impl);

    const result = await client.fetch(ENDPOINT);

    expect(server.violations).toEqual([]);
    expect(result.response.status).toBe(200);
    expect(result.data).toEqual({ rate: '0.00628055', source: 'coingecko' });
  });

  it('makes exactly two requests, both to the challenged endpoint', async () => {
    const server = conformantServer();
    const { client } = buildClient(server.impl);

    await client.fetch(ENDPOINT);

    expect(server.requests).toHaveLength(2);
    expect(server.requests.map((r) => r.url)).toEqual([ENDPOINT, ENDPOINT]);
    expect(server.requests[0]?.headers['payment-signature']).toBeUndefined();
    expect(server.requests[1]?.headers['payment-signature']).toBeTruthy();
  });

  it('reports the settlement the server returned', async () => {
    const server = conformantServer();
    const { client } = buildClient(server.impl);

    const result = await client.fetch(ENDPOINT);

    expect(result.payment?.transactionHash).toBe(`0x${'5e'.repeat(32)}`);
    expect(result.payment?.network).toBe('eip155:14');
    expect(result.payment?.amount).toBe('1000');
    expect(result.payment?.recipient).toBe(PROOFRAILS_PAYTO);
  });

  it('persists the payment before the signed request leaves the process', async () => {
    const server = conformantServer();
    const { client, store } = buildClient(server.impl);

    await client.fetch(ENDPOINT);

    const payments = await store.listX402Payments(10);
    expect(payments).toHaveLength(1);
    expect(payments[0]?.endpoint).toBe(ENDPOINT);
    // Recorded so a lost response is always reconcilable.
    expect(payments[0]?.nonce).toMatch(/^0x[0-9a-fA-F]{64}$/);
  });

  // `inspect` is the read half of the protocol: it must decode a challenge and
  // report the policy decision without ever sending a PAYMENT-SIGNATURE.
  it('inspects a challenge without paying', async () => {
    const server = conformantServer();
    const { client } = buildClient(server.impl);

    const result = await client.inspect(ENDPOINT);

    expect(result.status).toBe(402);
    expect(result.free).toBe(false);
    expect(result.challenge?.x402Version).toBe(2);
    expect(result.selected?.payTo).toBe(PROOFRAILS_PAYTO);
    expect(result.evaluation?.decision).toBe('ALLOW');

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.headers['payment-signature']).toBeUndefined();
  });

  // The conformance server is only meaningful if it can actually fail. Without
  // this, an empty `violations` array proves nothing.
  it('the conformance server rejects a malformed payment header', async () => {
    const server = conformantServer();

    const response = await server.impl(ENDPOINT, {
      headers: { 'PAYMENT-SIGNATURE': 'not-base64-json' },
    } as RequestInit);

    expect(response.status).toBe(400);
    expect(server.violations).toContain('PAYMENT-SIGNATURE is not base64-encoded JSON');
  });

  it('the conformance server rejects an authorization for the wrong recipient', async () => {
    const server = conformantServer();

    // v2-shaped, so it passes the official schema and reaches the semantic
    // checks. A payload can be perfectly well formed and still pay the wrong
    // person, which is the case the schema cannot catch and this can.
    await server.impl(ENDPOINT, {
      headers: {
        'PAYMENT-SIGNATURE': encodeBase64Json({
          x402Version: 2,
          resource: { url: ENDPOINT, description: 'FX lookup' },
          accepted: CHALLENGE.accepts[0],
          payload: {
            signature: `0x${'ab'.repeat(65)}`,
            authorization: {
              from: '0x1111111111111111111111111111111111111111',
              to: '0x9999999999999999999999999999999999999999',
              value: '1000',
              nonce: `0x${'11'.repeat(32)}`,
              validAfter: '0',
              validBefore: '99999999999',
            },
          },
        }),
      },
    } as RequestInit);

    expect(server.violations).toContain(
      'authorization pays a different recipient than the challenge named',
    );
  });

  // The schema check must be able to fail, or "valid" means nothing.
  it('rejects a v1-shaped payload as not conformant to v2', async () => {
    const server = conformantServer();

    const response = await server.impl(ENDPOINT, {
      headers: {
        'PAYMENT-SIGNATURE': encodeBase64Json({
          x402Version: 2,
          // v1 put scheme and network at the top level; v2 carries the accepted
          // requirement under `accepted`.
          scheme: 'exact',
          network: 'eip155:14',
          payload: {
            signature: `0x${'ab'.repeat(65)}`,
            authorization: {
              from: '0x1111111111111111111111111111111111111111',
              to: PROOFRAILS_PAYTO,
              value: '1000',
              nonce: `0x${'11'.repeat(32)}`,
              validAfter: '0',
              validBefore: '99999999999',
            },
          },
        }),
      },
    } as RequestInit);

    expect(response.status).toBe(400);
    expect(server.violations.some((v) => v.includes('@x402/core schema'))).toBe(true);
  });

  it('the official type guard agrees the client payload is a v2 payload', async () => {
    const server = conformantServer();
    const { client } = buildClient(server.impl);

    await client.fetch(ENDPOINT);

    const header = server.requests[1]?.headers['payment-signature'];
    expect(header).toBeTruthy();
    expect(isPaymentPayloadV2(decodeBase64Json(header!))).toBe(true);
  });

  it('the challenge this client decodes is a valid v2 PaymentRequired', () => {
    expect(PaymentRequiredV2Schema.safeParse(CHALLENGE).success).toBe(true);
  });
});
