/**
 * x402 with ProofRails receipts.
 *
 * Runs fully mocked by default: a local fake server issues a 402 challenge that
 * mirrors the hosted ProofRails Flare tuple, and the runtime does the real
 * inspect -> policy -> sign -> retry sequence against it. Nothing is spent.
 *
 * Run mocked:  npm run example:x402
 * Run live:    LIVE=1 npm run example:x402
 *
 * The live path spends REAL USD₮0 on Flare mainnet. It requires
 * FLARE_AGENT_EVM_PRIVATE_KEY, FLARE_AGENT_ALLOW_MAINNET=true, and a policy
 * whose networks include `flare`.
 */

import { createFlareAgentRuntime } from '../../src/runtime.js';
import { isRuntimeError } from '../../src/core/errors.js';
import { encodeBase64Json } from '../../src/x402/headers.js';

const LIVE = process.env['LIVE'] === '1';
const USDT0 = '0xe7cd86e13AC4309349F30B3435a9d337750fC82D';
const PAY_TO = '0x0A617D605a1010a74B8dA756E48D75bCef110ef4';
const FACILITATOR = '0xa78F15ee5a1Ff1D89F6AD782a5f9b81f7C2aA4aE';
const ENDPOINT = 'https://app.proofrails.com/v1/x402/premium/fx-lookup';

/** A stand-in for the hosted endpoint, using the documented payment tuple. */
function mockFetch(): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const paid = Boolean(headers['PAYMENT-SIGNATURE']);
    void url;

    if (!paid) {
      return new Response('payment required', {
        status: 402,
        headers: {
          'PAYMENT-REQUIRED': encodeBase64Json({
            x402Version: 2,
            resource: { url: ENDPOINT, description: 'FX lookup' },
            accepts: [
              {
                scheme: 'exact',
                network: 'eip155:14',
                asset: USDT0,
                amount: '1000',
                payTo: PAY_TO,
                maxTimeoutSeconds: 300,
                extra: { name: 'USD₮0', version: '1', facilitator: FACILITATOR },
              },
            ],
          }),
        },
      });
    }

    return new Response(JSON.stringify({ rate: '0.00628055', source: 'coingecko' }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'PAYMENT-RESPONSE': encodeBase64Json({
          success: true,
          network: 'eip155:14',
          transaction: '0x' + 'ab'.repeat(32),
          payer: '0x' + '11'.repeat(20),
          receiptId: '00000000-0000-4000-8000-000000000000',
          receiptUrl:
            'https://app.proofrails.com/v1/iso/receipts/00000000-0000-4000-8000-000000000000',
          verifierUrl: 'https://app.proofrails.com/verify/00000000-0000-4000-8000-000000000000',
        }),
      },
    });
  }) as typeof fetch;
}

async function main(): Promise<void> {
  const runtime = await createFlareAgentRuntime({
    network: LIVE ? 'flare' : 'coston2',
    // The live path needs a policy whose `networks` include `flare` and whose
    // x402 allowlists name the hosted mainnet tuple. Point FLARE_AGENT_POLICY at
    // one you have written and reviewed yourself; there is deliberately no
    // shipped mainnet policy, because a default that spends real money is a trap.
    policy: LIVE
      ? (process.env['FLARE_AGENT_POLICY'] ??
        (() => {
          throw new Error(
            'LIVE=1 requires FLARE_AGENT_POLICY to point at your own mainnet policy file. See docs/proofrails.md.',
          );
        })())
      : './examples/x402-proofrails/policy.yaml',
    store: { kind: 'memory' },
    logLevel: 'warn',
    proofrails: { enabled: true },
    ...(LIVE ? {} : { fetchImpl: mockFetch() }),
  });

  try {
    console.log(
      LIVE ? '*** LIVE: this spends real USD₮0 ***' : '--- mocked run, nothing is spent ---',
    );

    console.log('\n--- 1. inspect the 402 without paying ---');
    const inspection = await runtime.x402.inspect(ENDPOINT, {
      method: 'POST',
      body: { base_ccy: 'USD', quote_ccy: 'FLR' },
    });
    console.log({
      status: inspection.status,
      amount: inspection.action?.amount,
      token: inspection.action?.token,
      payTo: inspection.action?.payTo,
      facilitator: inspection.action?.facilitator,
      decision: inspection.evaluation?.decision,
      usd: inspection.evaluation?.usdAmount,
      reasons: inspection.evaluation?.reasons,
    });

    if (inspection.evaluation?.decision !== 'ALLOW') {
      console.log('\nPolicy did not authorise this payment. Stopping without signing.');
      return;
    }

    if (!runtime.wallet.hasEvmSigner()) {
      console.log(
        '\nNo EVM signer is configured, so the run stops before signing.\n' +
          'That is the whole point of the inspect step: the payment requirement was\n' +
          'fetched, normalized and ruled on without any key being involved.\n\n' +
          'Note that this example uses the real hosted tuple, which is Flare mainnet\n' +
          '(eip155:14). A development signer is refused on chain 14 unless you set\n' +
          'FLARE_AGENT_ALLOW_MAINNET=true, because that path spends real USD₮0.\n' +
          'For a safe end-to-end signed walkthrough, run: npm run example:give-claude-10',
      );
      return;
    }

    console.log('\n--- 2. pay, but only because policy said so ---');
    const result = await runtime.x402.fetch(ENDPOINT, {
      method: 'POST',
      body: { base_ccy: 'USD', quote_ccy: 'FLR' },
      reference: `fx-${Date.now()}`,
      idempotencyKey: `fx-lookup-${Date.now()}`,
    });

    console.log('resource:', result.data);
    console.log('payment:', result.payment);

    if (!result.payment?.receiptId) {
      console.log('\nNo ProofRails receipt id was returned; nothing further to verify.');
      return;
    }

    console.log('\n--- 3. wait for the receipt to anchor ---');
    if (!LIVE) {
      console.log('Mocked run: receipt polling is skipped because no hosted receipt exists.');
      console.log('Captured identifiers:', result.evidence);
      return;
    }

    const receipt = await runtime.proofrails!.waitForReceipt(result.payment.receiptId, {
      timeoutMs: 300_000,
      onPoll: (state, attempt) => console.log(`  poll ${attempt}: ${state.status}`),
    });
    console.log('receipt:', receipt);

    console.log('\n--- 4. verify the evidence and report every check ---');
    const verification = await runtime.verifyEvidence(result.payment.receiptId);
    for (const check of verification.checks) {
      console.log(`  [${check.result.toUpperCase()}] ${check.name}: ${check.detail}`);
    }
    console.log('\nverified:', verification.verified);
    console.log('scope:', verification.scope);
  } catch (error) {
    if (isRuntimeError(error)) {
      console.error('\nRuntime stopped:', error.code, '-', error.message);
      console.error('recommended next action:', error.recommendedNextAction);
      if (error.code === 'X402_RECONCILIATION_REQUIRED') {
        console.error('Do NOT retry this as a new payment. Reconcile the recorded payment first.');
      }
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    await runtime.close();
  }
}

await main();
