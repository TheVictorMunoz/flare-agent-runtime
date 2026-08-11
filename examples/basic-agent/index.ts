/**
 * Basic agent.
 *
 * Reads chain state, normalizes an action, simulates it and asks policy for a
 * ruling — all without a signer and without spending anything.
 *
 * Run:  npm run example:basic
 *
 * Set FLARE_AGENT_EVM_PRIVATE_KEY and pass --execute to actually send a Coston2
 * transaction. Without that flag nothing is broadcast.
 */

import { createFlareAgentRuntime } from '../../src/runtime.js';
import { isRuntimeError } from '../../src/core/errors.js';
import type { Address } from '../../src/core/types.js';

const EXECUTE = process.argv.includes('--execute');
const RECIPIENT: Address =
  (process.env['EXAMPLE_RECIPIENT'] as Address | undefined) ??
  '0x000000000000000000000000000000000000dEaD';

async function main(): Promise<void> {
  const runtime = await createFlareAgentRuntime({
    network: 'coston2',
    policy: './agent-policy.yaml',
    store: { kind: 'memory' },
    logLevel: 'warn',
  });

  try {
    console.log('--- status ---');
    console.log(await runtime.status());

    console.log('\n--- reads (free, no signature) ---');
    const info = await runtime.flare.networkInfo();
    console.log(`network ${info.displayName} chain ${info.chainId} block ${info.blockNumber}`);

    const flrUsd = await runtime.flare.ftso.getFeed('FLR/USD');
    console.log(`FTSO FLR/USD = ${flrUsd.price} (round ${flrUsd.timestamp})`);

    const address = await runtime.wallet.evmAddress();
    if (address) {
      const balance = await runtime.flare.getNativeBalance(address as Address);
      console.log(`balance of ${address}: ${balance.formatted} ${balance.symbol}`);
    } else {
      console.log('no EVM signer configured; running read-only');
    }

    console.log('\n--- prepare ---');
    const prepared = await runtime.prepareDetailed({
      type: 'native_transfer',
      network: 'coston2',
      recipient: RECIPIENT,
      amount: '1000000000000000', // 0.001 C2FLR
      ...(address ? {} : { from: RECIPIENT }),
    });
    console.log('action hash', prepared.actionHash);
    console.log('transaction', prepared.transaction);

    console.log('\n--- simulate ---');
    const simulation = await runtime.simulate(prepared.action);
    console.log(simulation);

    console.log('\n--- policy ---');
    const evaluation = await runtime.evaluate(prepared.action, { simulation });
    console.log({
      decision: evaluation.decision,
      usd: evaluation.usdAmount,
      reasons: evaluation.reasons,
      approvalReasons: evaluation.approvalReasons,
    });

    if (!EXECUTE) {
      console.log('\nDry run complete. Pass --execute with a funded Coston2 key to send it.');
      return;
    }

    console.log('\n--- execute ---');
    const result = await runtime.execute(prepared.action, { simulation });
    console.log(result);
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
