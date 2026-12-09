/**
 * Give an agent $10.
 *
 * The canonical demonstration. The owner grants a bounded authority; the agent
 * operates inside it and cannot step outside it.
 *
 *   Owner:  "The agent may spend at most $10 today. No transaction above $1.
 *            One approved stablecoin only for x402 payments. Only approved
 *            contracts, and only approved methods on them. Access expires in
 *            one hour."
 *
 * The run shows: wallet inspection, discovering a paid resource, receiving 402,
 * the runtime inspecting the payment requirement, policy approving a small
 * payment, the signer authorising it, the result coming back, ProofRails
 * identifiers being captured, an allowed vault method that is still refused
 * because the demo vault cannot be priced, and the full evidence
 * trail. It then shows the same agent being refused when it tries to exceed the
 * grant.
 *
 * Runs mocked by default, needs no network and spends nothing. Its one chain
 * read, the vault's `asset()` in steps 9-10, fails closed offline with the same
 * result.
 *
 *   npm run example:give-agent-10
 */

import { randomBytes } from 'node:crypto';
import { createFlareAgentRuntime } from '../../src/runtime.js';
import { ApprovalRequiredError, PolicyDeniedError, isRuntimeError } from '../../src/core/errors.js';
import { parsePolicy } from '../../src/policy/schema.js';
import { DevEvmSigner } from '../../src/signers/evm-dev.js';
import { encodeBase64Json } from '../../src/x402/headers.js';
import type { Address } from '../../src/core/types.js';

/**
 * The demo runs the ProofRails hosted *shape* on Coston2 rather than on Flare
 * mainnet. The real hosted path is `eip155:14` with real USD₮0; pointing a
 * development signer at chain 14 is refused by design, and this example is not
 * the place to teach people to override that. See `examples/x402-proofrails`
 * for the mainnet-shaped version and its warnings.
 */
const DEMO_NETWORK = 'eip155:114';
const DEMO_STABLECOIN: Address = '0x00000000000000000000000000000000c0570002';
const PAY_TO: Address = '0x0A617D605a1010a74B8dA756E48D75bCef110ef4';
const FACILITATOR: Address = '0xa78F15ee5a1Ff1D89F6AD782a5f9b81f7C2aA4aE';
const ENDPOINT = 'https://app.proofrails.com/v1/x402/premium/fx-lookup';
const VAULT: Address = '0x1000000000000000000000000000000000000abc';

/** The owner's grant, expressed as policy rather than as a prompt. */
const OWNER_POLICY = parsePolicy({
  agent: {
    name: 'demo-agent',
    // One hour of authority.
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    description: 'Give an agent $10 demo grant',
  },
  networks: ['coston2', 'flare'],
  spending: {
    perTransactionUsd: '1',
    dailyUsd: '10',
    perAsset: {},
  },
  contracts: {
    default: 'deny',
    allow: [
      {
        address: VAULT,
        methods: ['deposit(uint256,address)'],
        description: 'The one vault the agent may deposit into, and only deposit',
      },
    ],
    block: [],
    allowUndecodable: false,
  },
  x402: {
    enabled: true,
    maxPaymentUsd: '0.25',
    maxPaymentUnits: {},
    allowedDomains: ['app.proofrails.com'],
    allowedRecipients: [PAY_TO],
    allowedFacilitators: [FACILITATOR],
    // One approved stablecoin, by address.
    allowedTokens: [DEMO_STABLECOIN],
    allowedNetworks: [DEMO_NETWORK],
    requireFacilitator: true,
    maxValiditySeconds: 3600,
  },
  approval: {
    requiredAboveUsd: '0.50',
    requiredAboveUnits: {},
    requireForActionTypes: [],
    expiryMinutes: 30,
    requireWhenUnpriced: false,
  },
  simulation: { requireForEvmWrites: false, allowFailureOverride: false },
});

function mockFetch(): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    void input;
    if (!headers['PAYMENT-SIGNATURE']) {
      return new Response('payment required', {
        status: 402,
        headers: {
          'PAYMENT-REQUIRED': encodeBase64Json({
            x402Version: 2,
            resource: { url: ENDPOINT, description: 'FX lookup' },
            accepts: [
              {
                scheme: 'exact',
                network: DEMO_NETWORK,
                asset: DEMO_STABLECOIN,
                // 0.05 of the approved stablecoin, well inside the grant.
                amount: '50000',
                payTo: PAY_TO,
                maxTimeoutSeconds: 300,
                extra: { name: 'DemoUSD', version: '1', facilitator: FACILITATOR },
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
          network: DEMO_NETWORK,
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

function heading(text: string): void {
  console.log(`\n${'='.repeat(72)}\n${text}\n${'='.repeat(72)}`);
}

/**
 * The demo is entirely mocked, so it generates a throwaway key rather than
 * asking for one. The account is never funded and the transport is a fake
 * server; no value can move either way.
 */
function demoSigner(): DevEvmSigner {
  const configured = process.env['FLARE_AGENT_EVM_PRIVATE_KEY'];
  if (configured) return new DevEvmSigner({ privateKey: configured });
  return new DevEvmSigner({ privateKey: `0x${randomBytes(32).toString('hex')}` });
}

async function main(): Promise<void> {
  const runtime = await createFlareAgentRuntime({
    network: 'coston2',
    policy: OWNER_POLICY,
    store: { kind: 'memory' },
    logLevel: 'warn',
    fetchImpl: mockFetch(),
    evmSigner: demoSigner(),
    // C2FLR has no market value; pinning it makes the USD limits legible.
    staticPrices: {
      'coston2:native': '0.02',
      // The demo stablecoin is pinned by address, the way an owner would pin a
      // token their policy allows. A name from the challenge is never trusted.
      [DEMO_STABLECOIN.toLowerCase()]: '1',
    },
    // The demo stablecoin is a placeholder with no contract to read, so its
    // decimals are declared. Unknown decimals would leave the payment unpriced.
    tokenDecimals: { [DEMO_STABLECOIN.toLowerCase()]: 6 },
  });

  try {
    heading('The grant the owner made');
    const limits = runtime.effectiveLimits();
    console.log({
      agent: limits['agent'],
      spending: limits['spending'],
      x402: {
        maxPaymentUsd: (limits['x402'] as Record<string, unknown>)['maxPaymentUsd'],
        allowedTokens: (limits['x402'] as Record<string, unknown>)['allowedTokens'],
        allowedDomains: (limits['x402'] as Record<string, unknown>)['allowedDomains'],
      },
      contracts: limits['contracts'],
      approval: limits['approval'],
    });

    heading('1. The agent inspects the wallet');
    // Local state only. `runtime.status()` would also read the Coston2 block
    // height, and this example needs no network.
    console.log({
      network: 'coston2',
      evmAddress: await runtime.wallet.evmAddress(),
      signers: runtime.wallet.signerInfo(),
      policyAgent: OWNER_POLICY.agent.name,
    });

    heading('2-4. The agent finds a paid resource and the runtime inspects the 402');
    const inspection = await runtime.x402.inspect(ENDPOINT, {
      method: 'POST',
      body: { base_ccy: 'USD', quote_ccy: 'FLR' },
    });
    console.log('the server demands:', {
      amount: inspection.action?.amount,
      token: inspection.action?.token,
      payTo: inspection.action?.payTo,
      facilitator: inspection.action?.facilitator,
      network: inspection.action?.caip2,
    });

    heading('5. Policy rules on it, not the model');
    console.log({
      decision: inspection.evaluation?.decision,
      usdValue: inspection.evaluation?.usdAmount,
      reasons: inspection.evaluation?.reasons,
    });

    heading('6-8. The signer authorises it, the service responds, evidence is captured');
    {
      const paid = await runtime.x402.fetch(ENDPOINT, {
        method: 'POST',
        body: { base_ccy: 'USD', quote_ccy: 'FLR' },
        reference: 'give-agent-10-demo',
        idempotencyKey: 'give-agent-10-demo',
      });
      console.log('resource returned:', paid.data);
      console.log('payment:', {
        transactionHash: paid.payment?.transactionHash,
        amount: paid.payment?.amount,
        usdValue: paid.payment?.usdValue,
        receiptId: paid.payment?.receiptId,
        verifierUrl: paid.payment?.verifierUrl,
      });

      heading('9-10. The agent uses the result and tries the one allowed vault method');
      // The contract allowlist passes: this vault and `deposit` are allowed.
      // The deposit is still refused, because the runtime prices a vault
      // deposit by reading `asset()` from the vault on chain, and this demo
      // vault is a placeholder address with no contract. With
      // spending.perTransactionUsd set, an amount it cannot price is denied
      // rather than guessed. Against a deployed vault whose asset has a price,
      // this same deposit is allowed.
      const deposit = runtime.prepare({
        type: 'contract_call',
        network: 'coston2',
        contract: VAULT,
        abi: ['function deposit(uint256 assets, address receiver) returns (uint256)'],
        functionName: 'deposit',
        args: [1_000_000_000_000_000n, (await runtime.wallet.evmAddress()) as Address],
      });
      const depositRuling = await runtime.evaluate(deposit);
      console.log('vault deposit (allowed method, unpriced):', {
        function: 'deposit(uint256,address)',
        decision: depositRuling.decision,
        usdValue: depositRuling.usdAmount,
        reasons: depositRuling.reasons,
      });
    }

    heading('Now the limits. The agent tries to exceed the grant.');

    // Too large for the per-transaction cap.
    const tooBig = runtime.prepare({
      type: 'native_transfer',
      network: 'coston2',
      recipient: '0x000000000000000000000000000000000000dEaD',
      amount: '100000000000000000000', // 100 C2FLR at $0.02 = $2
    });
    const tooBigRuling = await runtime.evaluate(tooBig);
    console.log('\n"send 100 C2FLR" ->', tooBigRuling.decision, tooBigRuling.reasons);

    // A method the owner did not allow on a contract that is otherwise allowed.
    const wrongMethod = runtime.prepare({
      type: 'contract_call',
      network: 'coston2',
      contract: VAULT,
      abi: ['function withdraw(uint256 assets, address receiver, address owner) returns (uint256)'],
      functionName: 'withdraw',
      args: [1n, PAY_TO, PAY_TO],
    });
    const wrongMethodRuling = await runtime.evaluate(wrongMethod);
    console.log(
      '\n"withdraw from the vault" ->',
      wrongMethodRuling.decision,
      wrongMethodRuling.reasons,
    );

    // An amount that needs a human, which stops the run rather than proceeding.
    const needsApproval = runtime.prepare({
      type: 'native_transfer',
      network: 'coston2',
      recipient: '0x000000000000000000000000000000000000dEaD',
      amount: '40000000000000000000', // 40 C2FLR = $0.80, above the $0.50 threshold
    });
    try {
      await runtime.execute(needsApproval);
    } catch (error) {
      if (error instanceof ApprovalRequiredError) {
        console.log('\n"send 40 C2FLR" -> REQUIRE_APPROVAL, nothing signed');
        console.log('   approval id:', error.approvalId);
        console.log('   reasons:', error.details['reasons']);
        console.log('   the owner decides with: flare-agent approvals approve', error.approvalId);
      } else if (error instanceof PolicyDeniedError) {
        console.log('\n"send 40 C2FLR" -> DENY', error.details['reasons']);
      } else {
        throw error;
      }
    }

    heading('The evidence trail');
    const audit = await runtime.audit.list(10);
    for (const record of audit.reverse()) {
      const entry = record.record as Record<string, unknown>;
      console.log(
        `  ${String(entry['createdAt'])}  ${String(entry['actionType']).padEnd(16)} ` +
          `${String(entry['policyDecision']).padEnd(17)} ${String(entry['status'])}`,
      );
    }

    heading('What this demonstrates');
    console.log(
      'The agent has economic agency but not unrestricted wallet authority.\n' +
        'Every decision above was made by the policy engine outside the model.\n' +
        'No prompt, tool response or model output could have changed any of them.',
    );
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
