/**
 * On-chain preconditions.
 *
 * The owner names a view function that must return `true` before the agent
 * moves value. These tests cover how the policy file is validated, what the
 * engine reads and how it decides. The bypass attempts are in
 * `tests/attack/preconditions.test.ts`.
 */

import { encodeFunctionData, parseAbi } from 'viem';
import { describe, expect, it } from 'vitest';
import { normalizeAction } from '../src/actions/normalize.js';
import type { FccAction } from '../src/actions/types.js';
import { FixedClock } from '../src/core/clock.js';
import { ConfigurationError } from '../src/core/errors.js';
import { registerSensitiveEndpoint } from '../src/core/redact.js';
import type { Address } from '../src/core/types.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { NullPriceResolver } from '../src/policy/price.js';
import { parsePolicy, policySchema, type PolicyInput } from '../src/policy/schema.js';
import { createFlareAgentRuntime } from '../src/runtime.js';
import { ABI_FALSE, BOB, ScriptedChainReader, basePolicy, buildHarness } from './helpers.js';

const GATE: Address = '0x6666666666666666666666666666666666666666';
const RESERVES: Address = '0x7777777777777777777777777777777777777777';

type PreconditionInput = NonNullable<PolicyInput['preconditions']>[number];

const UNIT_VERIFIED: PreconditionInput = {
  description: 'unit KP-0001 verified',
  network: 'coston2',
  contract: GATE,
  method: 'isVerified(string)',
  args: ['KP-0001'],
};

function policyWith(preconditions: PolicyInput['preconditions']): PolicyInput {
  return basePolicy({ preconditions });
}

const transfer = () =>
  normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' });

/** The policy errors for a single precondition, or undefined when it parses. */
function policyError(entry: Record<string, unknown>): string | undefined {
  const parsed = policySchema.safeParse(policyWith([entry as never]));
  return parsed.success ? undefined : parsed.error.issues.map((issue) => issue.message).join('; ');
}

describe('preconditions: policy file', () => {
  it('accepts a canonical signature with arguments of each elementary type', () => {
    expect(
      policyError({
        network: 'coston2',
        contract: GATE,
        method: 'check(string,uint256,int8,bool,address,bytes32,bytes)',
        args: ['KP-0001', '5', '-3', 'true', BOB, `0x${'ab'.repeat(32)}`, '0x01'],
      }),
    ).toBeUndefined();
  });

  it('defaults to no preconditions', () => {
    expect(parsePolicy(basePolicy()).preconditions).toEqual([]);
  });

  it('names the canonical form of a signature written with aliases or parameter names', () => {
    expect(policyError({ ...UNIT_VERIFIED, method: 'isVerified(string unitId)' })).toContain(
      'write isVerified(string)',
    );
    expect(policyError({ ...UNIT_VERIFIED, method: 'isHealthy(uint)', args: ['1'] })).toContain(
      'write isHealthy(uint256)',
    );
  });

  it('rejects tuple and array parameters', () => {
    expect(policyError({ ...UNIT_VERIFIED, method: 'f((uint256,bool))', args: ['1'] })).toContain(
      'elementary parameter types',
    );
    expect(policyError({ ...UNIT_VERIFIED, method: 'f(uint256[])', args: ['1'] })).toContain(
      'is not supported',
    );
  });

  it('rejects the wrong number of arguments', () => {
    expect(policyError({ ...UNIT_VERIFIED, args: [] })).toContain('expects 1 argument, 0 given');
  });

  it('rejects an argument that does not fit its type', () => {
    const one = (method: string, arg: string) =>
      policyError({ ...UNIT_VERIFIED, method, args: [arg] });
    expect(one('f(bool)', 'yes')).toContain('"true" or "false"');
    expect(one('f(uint256)', '-1')).toContain('decimal integer');
    expect(one('f(uint8)', '256')).toContain('do not encode');
    expect(one('f(address)', 'bob')).toContain('0x address');
    expect(one('f(bytes32)', '0x01')).toContain('do not encode');
  });

  it('reports an argument error at that argument', () => {
    const parsed = policySchema.safeParse(
      policyWith([{ ...UNIT_VERIFIED, method: 'f(string,uint256)', args: ['KP-0001', 'ten'] }]),
    );
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toEqual(['preconditions', 0, 'args', 1]);
  });

  it('rejects unknown fields', () => {
    expect(policyError({ ...UNIT_VERIFIED, expect: 'false' })).toBeDefined();
  });
});

describe('preconditions: evaluation', () => {
  it('allows a value-moving action while the precondition holds, reading the owner’s call', async () => {
    const chain = new ScriptedChainReader();
    const { wallet } = buildHarness(policyWith([UNIT_VERIFIED]), { preconditionReader: chain });

    const evaluation = await wallet.evaluate(transfer());

    expect(evaluation.decision).toBe('ALLOW');
    expect(chain.calls).toEqual([
      {
        to: GATE.toLowerCase(),
        data: encodeFunctionData({
          abi: parseAbi(['function isVerified(string) view returns (bool)']),
          args: ['KP-0001'],
        }),
      },
    ]);
  });

  it('denies when a precondition returns false, and names it', async () => {
    const chain = new ScriptedChainReader();
    chain.answers.set(GATE, ABI_FALSE);
    const { wallet } = buildHarness(
      policyWith([
        UNIT_VERIFIED,
        { network: 'coston2', contract: RESERVES, method: 'isHealthy()', args: [] },
      ]),
      { preconditionReader: chain },
    );

    const evaluation = await wallet.evaluate(transfer());

    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons).toEqual([
      `precondition "unit KP-0001 verified" does not hold: isVerified(string) on ${GATE} returned false`,
    ]);
    expect(chain.calls).toHaveLength(2);
  });

  it('labels a precondition without a description by its position', async () => {
    const chain = new ScriptedChainReader();
    chain.answer = ABI_FALSE;
    const { wallet } = buildHarness(
      policyWith([{ network: 'coston2', contract: RESERVES, method: 'isHealthy()' }]),
      { preconditionReader: chain },
    );

    const evaluation = await wallet.evaluate(transfer());

    expect(evaluation.reasons[0]).toContain('precondition "preconditions[0]" does not hold');
  });

  it('denies when the read fails, without repeating the endpoint', async () => {
    // As the runtime does for its RPC URL, whose path may carry an API key.
    registerSensitiveEndpoint('https://rpc.example/v2/key-0123456789abcdef');
    const chain = new ScriptedChainReader();
    chain.answer = new Error(
      'HTTP request failed at https://rpc.example/v2/key-0123456789abcdef\n\nRequest body: {...}',
    );
    const { wallet } = buildHarness(policyWith([UNIT_VERIFIED]), { preconditionReader: chain });

    const evaluation = await wallet.evaluate(transfer());

    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons[0]).toContain('could not be read');
    expect(evaluation.reasons[0]).not.toContain('key-0123456789abcdef');
    expect(evaluation.reasons[0]).not.toContain('Request body');
  });

  it('shortens a revert reason the contract chose', async () => {
    const chain = new ScriptedChainReader();
    chain.answer = new Error(`Execution reverted with reason: ${'x'.repeat(1000)}`);
    const { wallet } = buildHarness(policyWith([UNIT_VERIFIED]), { preconditionReader: chain });

    const [reason = ''] = (await wallet.evaluate(transfer())).reasons;

    expect(reason).toContain('could not be read');
    expect(reason.length).toBeLessThan(400);
  });

  it('reads again for every evaluation', async () => {
    const chain = new ScriptedChainReader();
    const { wallet } = buildHarness(policyWith([UNIT_VERIFIED]), { preconditionReader: chain });

    expect((await wallet.evaluate(transfer())).decision).toBe('ALLOW');
    chain.answer = ABI_FALSE;
    expect((await wallet.evaluate(transfer())).decision).toBe('DENY');
    expect(chain.calls).toHaveLength(2);
  });

  it('does not read for an action that moves no value', async () => {
    const chain = new ScriptedChainReader();
    chain.answer = ABI_FALSE;
    const { wallet } = buildHarness(
      basePolicy({ preconditions: [UNIT_VERIFIED], fcc: { enabled: true } }),
      { preconditionReader: chain },
    );
    const unpaid: FccAction = {
      type: 'fcc_invoke',
      domain: 'http',
      extension: '0x01',
      method: 'status',
      endpoint: 'https://fcc.example/invoke',
      domainName: 'fcc.example',
      payloadHash: `0x${'00'.repeat(32)}`,
    };

    expect((await wallet.evaluate(unpaid)).decision).toBe('ALLOW');
    expect(chain.calls).toHaveLength(0);
  });

  it('lists the preconditions in the effective limits', () => {
    const { engine } = buildHarness(policyWith([UNIT_VERIFIED]), {
      preconditionReader: new ScriptedChainReader(),
    });

    expect(engine.effectiveLimits().preconditions).toEqual([UNIT_VERIFIED]);
  });
});

describe('preconditions: construction', () => {
  const policy = parsePolicy(policyWith([UNIT_VERIFIED]));
  const build = (reader?: ScriptedChainReader) =>
    new PolicyEngine(policy, new NullPriceResolver(), new FixedClock(0), reader);

  it('refuses a policy with preconditions and no reader', () => {
    expect(() => build()).toThrow(ConfigurationError);
  });

  it('refuses a reader for a different network', () => {
    expect(() => build(new ScriptedChainReader('flare'))).toThrow(
      /reads coston2, but this runtime reads flare/,
    );
  });

  it('needs no reader when the policy has no preconditions', () => {
    expect(
      () => new PolicyEngine(parsePolicy(basePolicy()), new NullPriceResolver(), new FixedClock(0)),
    ).not.toThrow();
  });

  it('stops the runtime at startup when a precondition names another network', async () => {
    await expect(
      createFlareAgentRuntime({
        network: 'coston2',
        policy: basePolicy({
          networks: ['coston2', 'flare'],
          preconditions: [{ ...UNIT_VERIFIED, network: 'flare' }],
        }),
        store: { kind: 'memory' },
        logLevel: 'silent',
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
  });
});
