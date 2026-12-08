/**
 * Live Coston2: policy preconditions read from a real contract.
 *
 * Opt-in. Set `LIVE_COSTON2_TESTS=true` to run. Read-only and free: no signer
 * is configured and nothing is sent; each case only evaluates an action.
 *
 * The gate is the FXRP AssetManager, resolved through FlareContractRegistry.
 * It is a diamond, so it implements ERC-165: `supportsInterface(0x01ffc9a7)`
 * returns true and `supportsInterface(0xffffffff)` returns false, by the
 * standard. That gives one real precondition that holds and one that does not.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { normalizeAction } from '../../src/actions/normalize.js';
import type { Address } from '../../src/core/types.js';
import { FlareClient } from '../../src/flare/client.js';
import type { PolicyInput } from '../../src/policy/schema.js';
import { createFlareAgentRuntime } from '../../src/runtime.js';
import { BOB, basePolicy } from '../helpers.js';

const enabled = process.env['LIVE_COSTON2_TESTS'] === 'true';
const suite = enabled ? describe : describe.skip;

/** An address with no code: `eth_call` to it returns empty data. */
const NO_CODE: Address = '0x000000000000000000000000000000000000dEaD';

suite('live: Coston2 policy preconditions', () => {
  let assetManager: Address;

  beforeAll(async () => {
    assetManager = (await new FlareClient('coston2').registry.address(
      'AssetManagerFXRP',
    )) as Address;
  });

  async function evaluate(contract: Address, interfaceId: string) {
    const policy: PolicyInput = basePolicy({
      preconditions: [
        {
          description: 'live gate',
          network: 'coston2',
          contract,
          method: 'supportsInterface(bytes4)',
          args: [interfaceId],
        },
      ],
      simulation: { requireForEvmWrites: false },
    });
    const runtime = await createFlareAgentRuntime({
      network: 'coston2',
      logLevel: 'silent',
      store: { kind: 'memory' },
      policy,
    });
    return runtime.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
  }

  it('allows while a real precondition returns true', async () => {
    const evaluation = await evaluate(assetManager, '0x01ffc9a7');
    expect(evaluation.reasons.join('\n')).not.toContain('precondition');
    expect(evaluation.decision).toBe('ALLOW');
  });

  it('denies while a real precondition returns false', async () => {
    const evaluation = await evaluate(assetManager, '0xffffffff');
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons).toContainEqual(
      expect.stringContaining('precondition "live gate" does not hold'),
    );
  });

  it('denies when the contract returns no data', async () => {
    const evaluation = await evaluate(NO_CODE, '0x01ffc9a7');
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons).toContainEqual(expect.stringContaining('could not be read'));
  });
});
