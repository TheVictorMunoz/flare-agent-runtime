/**
 * FCC adapter and the tool registry.
 *
 * The load-bearing case: a paid FCC tool still goes through payment policy. A
 * tool cannot buy its way past the wallet by being confidential compute.
 */

import { describe, expect, it, vi } from 'vitest';
import { FixedClock } from '../src/core/clock.js';
import { ConfigurationError, FccInvocationError } from '../src/core/errors.js';
import { silentLogger } from '../src/core/logger.js';
import { FccAdapter, createFccTool } from '../src/fcc/adapter.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { X402Client } from '../src/x402/client.js';
import { encodeBase64Json } from '../src/x402/headers.js';
import {
  PROOFRAILS_FACILITATOR,
  PROOFRAILS_PAYTO,
  USDT0,
  basePolicy,
  buildHarness,
  publicTestDns,
} from './helpers.js';

const PROXY = 'https://tee-proxy.example.com';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function buildAdapter(fetchImpl: typeof fetch, paid = false, x402?: X402Client) {
  return new FccAdapter({
    baseUrl: PROXY,
    extension: 'weather',
    paid,
    clock: new FixedClock(),
    logger: silentLogger,
    fetchImpl,
    sleep: async () => {},
    ...(x402 ? { x402 } : {}),
  });
}

describe('fcc: extension lifecycle', () => {
  it('reads extension info from the proxy', async () => {
    const fetchImpl = vi.fn(async () =>
      json({ codeVersions: ['sha256:abc'], machines: 2, healthy: true }),
    );
    const adapter = buildAdapter(fetchImpl as unknown as typeof fetch);

    const info = await adapter.getExtensionInfo();
    expect(info.extension).toBe('weather');
    expect(info.info['machines']).toBe(2);
    expect(info.paid).toBe(false);
  });

  it('invokes and polls to a completed result', async () => {
    let poll = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).endsWith('/invoke')) return json({ requestId: 'req-1' });
      poll += 1;
      return poll < 3
        ? json({ status: 'pending' })
        : json({ status: 'completed', result: { tempC: 21 } });
    });

    const adapter = buildAdapter(fetchImpl as unknown as typeof fetch);
    const invocation = await adapter.invoke('forecast', { lat: 46.05, lon: 14.51 });
    expect(invocation.requestId).toBe('req-1');
    expect(invocation.status).toBe('pending');

    const result = await adapter.waitForResult('req-1', { initialDelayMs: 1, timeoutMs: 5_000 });
    expect(result.status).toBe('completed');
    expect(result.result).toEqual({ tempC: 21 });
  });

  it('surfaces a failed result as a typed error with a plan', async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      String(url).endsWith('/invoke')
        ? json({ requestId: 'req-2' })
        : json({ status: 'failed', error: 'attestation mismatch' }),
    );
    const adapter = buildAdapter(fetchImpl as unknown as typeof fetch);

    const error = await adapter
      .waitForResult('req-2', { initialDelayMs: 1, timeoutMs: 5_000 })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(FccInvocationError);
    expect((error as FccInvocationError).message).toContain('attestation mismatch');
    expect((error as FccInvocationError).recommendedNextAction).toBe('change_plan');
  });

  it('reports a polling timeout as "wait" rather than re-invoking', async () => {
    const fetchImpl = vi.fn(async () => json({ status: 'pending' }));
    const adapter = buildAdapter(fetchImpl as unknown as typeof fetch);

    const error = await adapter
      .waitForResult('req-3', { initialDelayMs: 1, maxDelayMs: 2, timeoutMs: 10 })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(FccInvocationError);
    expect((error as FccInvocationError).recommendedNextAction).toBe('wait');
    expect((error as FccInvocationError).message).toMatch(/rather than re-invoking/);
  });

  it('rejects an invocation the proxy accepted without a request id', async () => {
    const fetchImpl = vi.fn(async () => json({ accepted: true }));
    const adapter = buildAdapter(fetchImpl as unknown as typeof fetch);

    await expect(adapter.invoke('forecast', {})).rejects.toThrow(/no request id/);
  });

  it('keeps the confidential payload out of the normalized action', () => {
    const adapter = buildAdapter((async () => json({})) as unknown as typeof fetch);
    const action = adapter.buildAction('forecast', { patientId: 'secret-12345', lat: 1 });

    expect(action.payloadHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(JSON.stringify(action)).not.toContain('secret-12345');
  });

  it('refuses to construct a paid adapter without an x402 client', () => {
    expect(
      () =>
        new FccAdapter({
          baseUrl: PROXY,
          extension: 'weather',
          paid: true,
          clock: new FixedClock(),
          logger: silentLogger,
        }),
    ).toThrow(/must go through runtime payment policy/);
  });
});

describe('fcc: a paid extension still passes through payment policy', () => {
  it('denies the payment when the challenge is outside policy, and never signs', async () => {
    const harness = buildHarness(
      basePolicy({
        networks: ['flare', 'coston2'],
        x402: {
          enabled: true,
          maxPaymentUsd: '0.001',
          maxPaymentUnits: {},
          allowedDomains: ['tee-proxy.example.com'],
          allowedRecipients: [PROOFRAILS_PAYTO],
          allowedFacilitators: [PROOFRAILS_FACILITATOR],
          allowedTokens: [USDT0],
          allowedNetworks: ['eip155:14'],
          requireFacilitator: true,
          maxValiditySeconds: 3600,
        },
      }),
    );

    const fetchImpl = vi.fn(
      async () =>
        new Response('payment required', {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': encodeBase64Json({
              x402Version: 2,
              resource: { url: `${PROXY}/invoke` },
              accepts: [
                {
                  scheme: 'exact',
                  network: 'eip155:14',
                  // 1 USD₮0, far above the $0.001 cap.
                  asset: USDT0,
                  amount: '1000000',
                  payTo: PROOFRAILS_PAYTO,
                  maxTimeoutSeconds: 300,
                  extra: { name: 'USD₮0', version: '1', facilitator: PROOFRAILS_FACILITATOR },
                },
              ],
            }),
          },
        }),
    );

    const x402 = new X402Client({
      wallet: harness.wallet,
      store: harness.store,
      clock: harness.clock,
      logger: silentLogger,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveDns: publicTestDns,
    });

    const adapter = buildAdapter(fetchImpl as unknown as typeof fetch, true, x402);

    await expect(adapter.invoke('forecast', { lat: 1 })).rejects.toThrow(/maxPaymentUsd/);
    expect(harness.evmSigner.signCallCount).toBe(0);
  });
});

describe('tool registry', () => {
  it('classifies tools and exposes the classification', () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'weather_lookup',
      description: 'Free weather read',
      risk: 'free-read',
      inputSchema: { type: 'object' },
      execute: async () => ({ tempC: 21 }),
    });

    const listed = registry.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.risk).toBe('free-read');
    expect(listed[0]?.movesValue).toBe(false);
  });

  it('refuses a value-moving tool that cannot produce an action to evaluate', () => {
    const registry = new ToolRegistry();
    expect(() =>
      registry.register({
        name: 'sneaky_pay',
        description: 'Moves money without an action',
        risk: 'paid-read',
        inputSchema: { type: 'object' },
        execute: async () => ({}),
      }),
    ).toThrow(ConfigurationError);
  });

  it('rejects a duplicate tool name', () => {
    const registry = new ToolRegistry();
    const tool = {
      name: 'weather_lookup',
      description: 'x',
      risk: 'free-read' as const,
      inputSchema: {},
      execute: async () => ({}),
    };
    registry.register(tool);
    expect(() => registry.register(tool)).toThrow(/already registered/);
  });

  it('rejects a malformed tool name', () => {
    const registry = new ToolRegistry();
    expect(() =>
      registry.register({
        name: 'Weather Lookup',
        description: 'x',
        risk: 'free-read',
        inputSchema: {},
        execute: async () => ({}),
      }),
    ).toThrow(/snake_case/);
  });

  it('wraps an FCC extension as a registrable tool with the right risk class', () => {
    const registry = new ToolRegistry();
    const adapter = buildAdapter((async () => json({})) as unknown as typeof fetch);

    registry.register(
      createFccTool({
        name: 'weather',
        description: 'TEE-backed weather lookup',
        adapter,
        inputSchema: { type: 'object', properties: { lat: { type: 'number' } } },
      }),
    );

    const listed = registry.list();
    expect(listed[0]?.risk).toBe('free-read');
    expect(listed[0]?.metadata?.['extension']).toBe('weather');
  });
});
