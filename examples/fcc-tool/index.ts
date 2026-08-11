/**
 * FCC-backed tool.
 *
 * Generalises the pattern from `flare-foundation/fce-weather-insurance-x402-agent`:
 * a TEE proxy is registered as a runtime tool, an agent invokes it by name, and
 * the result lifecycle is polled to completion. The whole insurance application
 * is deliberately not reproduced.
 *
 * Runs against a local in-process fake proxy by default so it needs no
 * infrastructure. Point FCC_PROXY_URL at a real extension proxy to use one.
 *
 * Run:  npm run example:fcc
 */

import { createFlareAgentRuntime } from '../../src/runtime.js';
import { isRuntimeError } from '../../src/core/errors.js';

const PROXY = process.env['FCC_PROXY_URL'] ?? 'https://weather-tee.example.invalid';
const USE_REAL_PROXY = Boolean(process.env['FCC_PROXY_URL']);

/** Stand-in for a TEE proxy: accepts an invocation, then reports a result. */
function mockProxyFetch(): typeof fetch {
  const results = new Map<string, { status: string; result?: unknown; attestation?: unknown }>();
  let counter = 0;

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);

    if (url.endsWith('/info')) {
      return Response.json({
        extension: 'weather',
        codeVersions: ['sha256:6f1c…'],
        registeredMachines: 2,
        attestationPolicy: 'fdc-verified',
      });
    }

    if (url.endsWith('/invoke')) {
      counter += 1;
      const requestId = `req-${counter}`;
      // Pending on the first poll, complete on the second.
      results.set(requestId, { status: 'pending' });
      setTimeout(() => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { payload?: { lat?: number } };
        results.set(requestId, {
          status: 'completed',
          result: { tempC: 21.4, precipitationMm: 0, lat: body.payload?.lat ?? null },
          attestation: { quoteVerified: true, machine: 'tee-2' },
        });
      }, 5);
      return Response.json({ requestId });
    }

    const requestId = url.split('/').pop() ?? '';
    const record = results.get(requestId);
    if (!record) return new Response('not found', { status: 404 });
    return Response.json(record);
  }) as typeof fetch;
}

async function main(): Promise<void> {
  const runtime = await createFlareAgentRuntime({
    network: 'coston2',
    policy: './examples/fcc-tool/policy.yaml',
    store: { kind: 'memory' },
    logLevel: 'warn',
    ...(USE_REAL_PROXY ? {} : { fetchImpl: mockProxyFetch() }),
  });

  try {
    console.log('--- register a third-party FCC extension as a tool ---');
    // Registering an extension requires no change to the core runtime.
    const adapter = runtime.registerFccExtension({
      extension: 'weather',
      baseUrl: PROXY,
      // Set `paid: true` for an x402-gated proxy; the payment then goes through
      // the same policy path as any other payment.
      paid: false,
      toolName: 'weather_lookup',
      description: 'TEE-backed weather lookup for a coordinate',
      method: 'forecast',
      inputSchema: {
        type: 'object',
        properties: {
          lat: { type: 'number' },
          lon: { type: 'number' },
        },
        required: ['lat', 'lon'],
      },
    });

    console.log('registered tools:', runtime.tools.list());

    console.log('\n--- extension info ---');
    console.log((await adapter.getExtensionInfo()).info);

    console.log('\n--- invoke through the tool registry ---');
    const result = await runtime.callTool(
      'weather_lookup',
      { lat: 46.0569, lon: 14.5058 },
      { taskId: 'demo-task' },
    );
    console.log(result);

    console.log('\n--- the same call, showing the normalized action policy would see ---');
    const action = adapter.buildAction('forecast', { lat: 46.0569, lon: 14.5058 });
    console.log({
      type: action.type,
      extension: action.extension,
      method: action.method,
      // The confidential payload never appears; only its digest does.
      payloadHash: action.payloadHash,
      paid: action.paid ?? false,
    });
    console.log('policy decision:', (await runtime.evaluate(action)).decision);
  } catch (error) {
    if (isRuntimeError(error)) {
      console.error('\nRuntime stopped:', error.code, '-', error.message);
      console.error('recommended next action:', error.recommendedNextAction);
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    await runtime.close();
  }
}

await main();
