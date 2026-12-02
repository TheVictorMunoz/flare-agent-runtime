/**
 * Regressions for the battle-test T2 findings (policy schema fuzzing).
 *
 * Each block reproduces one counterexample the fuzzer in
 * `tests/policy-fuzz.test.ts` or the hand review of `src/policy/schema.ts`
 * produced: a policy document whose plain reading forbids an action that the
 * wallet nonetheless granted. Write-ups are in `docs/reviews/battle/T2.md`.
 */

import { describe, expect, it, vi } from 'vitest';
import { normalizeAction, normalizeContractCall } from '../../src/actions/normalize.js';
import { PolicyDeniedError } from '../../src/core/errors.js';
import { xrpToDrops } from '../../src/policy/engine.js';
import { computeUsd } from '../../src/policy/price.js';
import { parsePolicy } from '../../src/policy/schema.js';
import { createFlareAgentRuntime } from '../../src/runtime.js';
import { BOB, USDT0, basePolicy, buildHarness } from '../helpers.js';

describe('T2-01: ERC-20 calldata sent as a raw contract_call', () => {
  const policy = basePolicy({
    spending: { perTransactionUsd: '1', perAsset: {} },
    recipients: { default: 'deny', allow: [], block: [] },
  });

  it('cannot move USD₮0 past the spending limit and the recipient rule', async () => {
    const { wallet, evmSigner } = buildHarness(policy);
    // 1,000,000 USD₮0 to a recipient the policy does not allow.
    const call = normalizeContractCall({
      type: 'contract_call',
      network: 'coston2',
      contract: USDT0,
      abi: ['function transfer(address to, uint256 amount) returns (bool)'],
      functionName: 'transfer',
      args: [BOB, 1_000_000_000_000n],
    });

    const evaluation = await wallet.evaluate(call);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('token_transfer');
    await expect(wallet.authorize(call)).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('denies approve, transferFrom and increaseAllowance by selector, whatever ABI names them', async () => {
    const { wallet } = buildHarness(basePolicy());
    const calls = [
      { abi: 'function approve(address spender, uint256 amount)', fn: 'approve', args: [BOB, 1n] },
      {
        abi: 'function transferFrom(address from, address to, uint256 amount)',
        fn: 'transferFrom',
        args: [BOB, BOB, 1n],
      },
      {
        abi: 'function increaseAllowance(address spender, uint256 added)',
        fn: 'increaseAllowance',
        args: [BOB, 1n],
      },
    ];
    for (const { abi, fn, args } of calls) {
      const action = normalizeContractCall({
        type: 'contract_call',
        network: 'coston2',
        contract: USDT0,
        abi: [abi],
        functionName: fn,
        args,
      });
      const evaluation = await wallet.evaluate(action);
      expect(evaluation.decision, fn).toBe('DENY');
    }
  });

  it('still allows the same movement as a token_transfer inside the limits', async () => {
    const { wallet } = buildHarness(
      basePolicy({
        spending: { perTransactionUsd: '1', perAsset: {} },
        recipients: { default: 'deny', allow: [BOB], block: [] },
      }),
    );
    const evaluation = await wallet.evaluate(
      normalizeAction({
        type: 'token_transfer',
        network: 'coston2',
        token: USDT0,
        recipient: BOB,
        amount: '500000',
        decimals: 6,
      }),
    );
    expect(evaluation.decision).toBe('ALLOW');
  });
});

describe('T2-02: token decimals the caller did not establish', () => {
  // The MCP action schema has no `decimals` field, so every token_transfer an
  // agent sends arrives without one. 1,000,000 USD₮0 is 10^12 base units.
  const million = '1000000000000';

  it('treats a token transfer without decimals as unpriced, so USD limits deny it', async () => {
    const { wallet, evmSigner } = buildHarness(
      basePolicy({ spending: { perTransactionUsd: '1', perAsset: {} } }),
    );
    const action = normalizeAction({
      type: 'token_transfer',
      network: 'coston2',
      token: USDT0,
      recipient: BOB,
      amount: million,
    });
    const evaluation = await wallet.evaluate(action);
    expect(evaluation.usdAmount).toBeNull();
    expect(evaluation.decision).toBe('DENY');
    await expect(wallet.authorize(action)).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('applies to token_approve too', async () => {
    const { wallet } = buildHarness(
      basePolicy({ spending: { perTransactionUsd: '1', perAsset: {} } }),
    );
    const evaluation = await wallet.evaluate(
      normalizeAction({
        type: 'token_approve',
        network: 'coston2',
        token: USDT0,
        spender: BOB,
        amount: million,
      }),
    );
    expect(evaluation.decision).toBe('DENY');
  });

  it('the runtime reads decimals and symbol from the chain and overrides the caller', async () => {
    const runtime = await createFlareAgentRuntime({
      network: 'coston2',
      policy: basePolicy({ spending: { perTransactionUsd: '1', perAsset: {} } }),
      store: { kind: 'memory' },
      logLevel: 'silent',
      staticPrices: { [USDT0.toLowerCase()]: '1' },
    });
    const read = vi
      .spyOn(runtime.flare, 'readTokenPolicyMetadata')
      .mockResolvedValue({ decimals: 6, symbol: 'USD₮0' });
    try {
      const input = {
        type: 'token_transfer' as const,
        network: 'coston2' as const,
        token: USDT0,
        recipient: BOB,
        amount: million,
        // A caller claiming 18 decimals is overridden by the chain.
        decimals: 18,
      };
      const prepared = await runtime.prepareForPolicy(input);
      expect(prepared).toMatchObject({ decimals: 6, symbol: 'USD₮0' });

      const over = await runtime.evaluate(input, { simulation: { ok: true } });
      expect(over.usdAmount).toBe('1000000');
      expect(over.decision).toBe('DENY');

      const within = await runtime.evaluate(
        { ...input, amount: '500000' },
        { simulation: { ok: true } },
      );
      expect(within.usdAmount).toBe('0.5');
      expect(within.decision).toBe('ALLOW');
      expect(read).toHaveBeenCalled();

      // A token whose decimals() cannot be read stays unpriced.
      read.mockResolvedValue(undefined);
      const unread = await runtime.evaluate(
        { ...input, decimals: undefined, amount: '500000' },
        { simulation: { ok: true } },
      );
      expect(unread.usdAmount).toBeNull();
      expect(unread.decision).toBe('DENY');
    } finally {
      await runtime.store.close?.();
    }
  });
});

describe('T2-03: unit-limit keys that parse but never match', () => {
  const xrplPayment = (drops: string) => ({
    type: 'xrpl_payment' as const,
    domain: 'xrpl' as const,
    xrplNetwork: 'testnet' as const,
    account: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
    destination: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe',
    amountDrops: drops,
  });

  it('applies a perAsset limit keyed by a checksummed token address', async () => {
    const { wallet } = buildHarness(
      basePolicy({
        spending: { perAsset: { [`coston2:${USDT0}`]: { perTransactionUnits: '1000000' } } },
      }),
    );
    const evaluation = await wallet.evaluate(
      normalizeAction({
        type: 'token_transfer',
        network: 'coston2',
        token: USDT0,
        recipient: BOB,
        amount: '1000001',
        decimals: 6,
      }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('perTransactionUnits');
  });

  it('applies xrpl:xrp the same as xrpl:XRP, for limits, windows and approvals', async () => {
    const { wallet } = buildHarness(
      basePolicy({
        spending: { perAsset: { 'xrpl:xrp': { perTransactionUnits: '5000000' } } },
        approval: { requiredAboveUnits: { 'XRPL:XRP': '1000000' } },
      }),
    );
    const over = await wallet.evaluate(xrplPayment('5000001'));
    expect(over.decision).toBe('DENY');
    const needsHuman = await wallet.evaluate(xrplPayment('2000000'));
    expect(needsHuman.decision).toBe('REQUIRE_APPROVAL');
  });

  it('applies a dailyUnits window under an upper-case network name', async () => {
    const { wallet } = buildHarness(
      basePolicy({ spending: { perAsset: { 'COSTON2:native': { dailyUnits: '100' } } } }),
    );
    const evaluation = await wallet.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    expect(evaluation.assetWindows.map((w) => w.maxUnits)).toEqual(['100']);
  });

  it('applies x402.maxPaymentUnits keyed by a checksummed address', () => {
    const policy = parsePolicy(basePolicy({ x402: { maxPaymentUnits: { [USDT0]: '2000' } } }));
    expect(policy.x402.maxPaymentUnits).toEqual({ [USDT0.toLowerCase()]: '2000' });
  });

  it('rejects a key that cannot name an asset, and two spellings of one key', () => {
    expect(() =>
      parsePolicy(basePolicy({ spending: { perAsset: { 'flare:USDT0': { dailyUnits: '1' } } } })),
    ).toThrow(/perAsset/);
    expect(() =>
      parsePolicy(basePolicy({ approval: { requiredAboveUnits: { USDT0: '1' } } })),
    ).toThrow(/requiredAboveUnits/);
    expect(() =>
      parsePolicy(basePolicy({ x402: { maxPaymentUnits: { 'flare:native': '1' } } })),
    ).toThrow(/maxPaymentUnits/);
    expect(() =>
      parsePolicy(
        basePolicy({
          spending: {
            perAsset: {
              [`coston2:${USDT0}`]: { dailyUnits: '1' },
              [`coston2:${USDT0.toLowerCase()}`]: { dailyUnits: '1000000000' },
            },
          },
        }),
      ),
    ).toThrow(/duplicates key/);
  });
});

describe('T2-04: x402 payment on a chain outside networks', () => {
  const payment = (caip2: string, chainId: number, network: 'coston2' | 'unknown') => ({
    type: 'x402_payment' as const,
    domain: 'http' as const,
    caip2: caip2 as `${string}:${string}`,
    chainId,
    network,
    scheme: 'exact',
    token: USDT0,
    amount: '1000',
    payTo: BOB,
    endpoint: 'https://pay.example.com/r',
    domainName: 'pay.example.com',
    validUntil: Math.floor(Date.parse('2026-08-10T12:00:00Z') / 1000) + 60,
    eip712Name: 'USD₮0',
    eip712Version: '1',
  });

  it('denies a Base payment under networks: [coston2] and no x402.allowedNetworks', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const action = payment('eip155:8453', 8453, 'unknown');
    const evaluation = await wallet.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('not a policy network');
    await expect(wallet.authorize(action)).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('allows it once the owner lists the chain, and still allows a policy network', async () => {
    const listed = buildHarness(basePolicy({ x402: { allowedNetworks: ['eip155:8453'] } }));
    expect((await listed.wallet.evaluate(payment('eip155:8453', 8453, 'unknown'))).decision).toBe(
      'ALLOW',
    );
    const { wallet } = buildHarness(basePolicy());
    expect((await wallet.evaluate(payment('eip155:114', 114, 'coston2'))).decision).toBe('ALLOW');
  });
});

describe('T2-05: approval.requiredAboveUsd and an unpriced action', () => {
  const unpriced = normalizeAction({
    type: 'native_transfer',
    network: 'coston2',
    recipient: BOB,
    amount: '1000000000000000000000000',
  });

  it('requires a human when the threshold is set and requireWhenUnpriced is omitted', async () => {
    const { wallet, evmSigner } = buildHarness(
      basePolicy({ approval: { requiredAboveUsd: '10' } }),
      { prices: {} },
    );
    const evaluation = await wallet.evaluate(unpriced);
    expect(evaluation.decision).toBe('REQUIRE_APPROVAL');
    expect(evaluation.approvalReasons.join(' ')).toContain('no USD price');
    await expect(wallet.authorize(unpriced)).rejects.toThrow(/approval/i);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('honours an explicit requireWhenUnpriced: false', async () => {
    const { wallet } = buildHarness(
      basePolicy({ approval: { requiredAboveUsd: '10', requireWhenUnpriced: false } }),
      { prices: {} },
    );
    expect((await wallet.evaluate(unpriced)).decision).toBe('ALLOW');
  });
});

describe('T2-06: assets named by symbol', () => {
  const WFLR = '0x1D80c49BbBCd1C0911346656B529DF9E5c2F783d';

  it('blocks the native coin by its symbol', async () => {
    const { wallet } = buildHarness(basePolicy({ assets: { blocked: ['C2FLR'] } }));
    const evaluation = await wallet.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('C2FLR is blocked');
  });

  it('denies a token transfer whose symbol is unknown when the blocklist names symbols', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy({ assets: { blocked: ['WFLR'] } }));
    const action = normalizeAction({
      type: 'token_transfer',
      network: 'coston2',
      token: WFLR,
      recipient: BOB,
      amount: '1',
    });
    const evaluation = await wallet.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('could not be established');
    await expect(wallet.authorize(action)).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('still blocks by symbol when it is known, and allows a different known token', async () => {
    const { wallet } = buildHarness(basePolicy({ assets: { blocked: ['WFLR'] } }));
    const transfer = (symbol: string) =>
      normalizeAction({
        type: 'token_transfer',
        network: 'coston2',
        token: WFLR,
        recipient: BOB,
        amount: '1',
        decimals: 18,
        symbol,
      });
    expect((await wallet.evaluate(transfer('WFLR'))).decision).toBe('DENY');
    expect((await wallet.evaluate(transfer('USDT0'))).decision).toBe('ALLOW');
  });
});

describe('T2-07: an explicitly empty assets.allowed', () => {
  it('allows no value-moving asset, rather than every asset', async () => {
    const { wallet } = buildHarness(basePolicy({ assets: { allowed: [] } }));
    const evaluation = await wallet.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('not in the allowed assets list');
  });

  it('leaves an absent allowlist unrestricted', async () => {
    const { wallet } = buildHarness(basePolicy({ assets: { blocked: [] } }));
    const evaluation = await wallet.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    expect(evaluation.decision).toBe('ALLOW');
  });
});

describe('T2-08: contracts.block and the token contract', () => {
  it('denies a transfer or approval of a token whose contract the owner blocked', async () => {
    const { wallet } = buildHarness(
      basePolicy({ contracts: { default: 'allow', allow: [], block: [USDT0.toLowerCase()] } }),
    );
    for (const type of ['token_transfer', 'token_approve'] as const) {
      const action =
        type === 'token_transfer'
          ? normalizeAction({
              type,
              network: 'coston2',
              token: USDT0,
              recipient: BOB,
              amount: '1',
              decimals: 6,
            })
          : normalizeAction({
              type,
              network: 'coston2',
              token: USDT0,
              spender: BOB,
              amount: '1',
              decimals: 6,
            });
      const evaluation = await wallet.evaluate(action);
      expect(evaluation.decision, type).toBe('DENY');
      expect(evaluation.reasons.join(' ')).toContain('blocked contracts list');
    }
  });
});

describe('T2-09: method allowlist and letter case', () => {
  const VAULT_ADDRESS = '0x4444444444444444444444444444444444444444';
  const policy = basePolicy({
    // The deposit names BOB as its receiver, which must be owner-listed (C3).
    recipients: { default: 'allow', allow: [BOB], block: [] },
    contracts: {
      default: 'deny',
      allow: [{ address: VAULT_ADDRESS, methods: ['deposit(uint256,address)'] }],
      block: [],
      allowUndecodable: false,
    },
  });
  const call = (name: string) =>
    normalizeContractCall({
      type: 'contract_call',
      network: 'coston2',
      contract: VAULT_ADDRESS,
      abi: [`function ${name}(uint256 assets, address receiver)`],
      functionName: name,
      args: [1n, BOB],
    });

  it('does not let deposit(uint256,address) admit Deposit(uint256,address)', async () => {
    const { wallet } = buildHarness(policy);
    const evaluation = await wallet.evaluate(call('Deposit'));
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('is not allowed on contract');
    expect((await wallet.evaluate(call('deposit'))).decision).toBe('ALLOW');
  });

  it('still matches a listed selector in any hex case', async () => {
    const selector = call('deposit').selector.toUpperCase().replace('0X', '0x');
    const { wallet } = buildHarness(
      basePolicy({
        // The deposit names BOB as its receiver, which must be owner-listed (C3).
        recipients: { default: 'allow', allow: [BOB], block: [] },
        contracts: {
          default: 'deny',
          allow: [{ address: VAULT_ADDRESS, methods: [selector] }],
          block: [],
          allowUndecodable: false,
        },
      }),
    );
    expect((await wallet.evaluate(call('deposit'))).decision).toBe('ALLOW');
  });
});

describe('T2-10: sub-micro-dollar values against a USD cap', () => {
  it('denies one wei of a priced coin under perTransactionUsd: "0"', async () => {
    const { wallet } = buildHarness(basePolicy({ spending: { perTransactionUsd: '0' } }));
    const evaluation = await wallet.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    expect(evaluation.usdAmount).toBe('0.000001');
    expect(evaluation.decision).toBe('DENY');
  });

  it('denies $1 plus one wei under a $1 cap', async () => {
    const { wallet } = buildHarness(basePolicy({ spending: { perTransactionUsd: '1' } }));
    const evaluation = await wallet.evaluate(
      normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        recipient: BOB,
        amount: '1000000000000000001',
      }),
    );
    expect(evaluation.decision).toBe('DENY');
  });

  it('keeps exact values exact', () => {
    expect(computeUsd('1500000', 6, 10n ** 18n, 18)).toBe('1.5');
    expect(computeUsd('0', 18, 10n ** 18n, 18)).toBe('0');
    expect(computeUsd('1', 18, 10n ** 18n, 18)).toBe('0.000001');
  });
});

describe('T2-11: XRP caps converted through a float', () => {
  const payment = (drops: string) => ({
    type: 'xrpl_payment' as const,
    domain: 'xrpl' as const,
    xrplNetwork: 'testnet' as const,
    account: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
    destination: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe',
    amountDrops: drops,
  });

  it('does not round maxAmountXrp up to the next drop', async () => {
    const { wallet } = buildHarness(basePolicy({ xrpl: { maxAmountXrp: '0.0000015' } }));
    expect((await wallet.evaluate(payment('1'))).decision).toBe('ALLOW');
    expect((await wallet.evaluate(payment('2'))).decision).toBe('DENY');
  });

  it('converts dailyAmountXrp exactly, however large', async () => {
    const { wallet } = buildHarness(basePolicy({ xrpl: { dailyAmountXrp: '9007199254.7409915' } }));
    const evaluation = await wallet.evaluate(payment('1'));
    const daily = evaluation.assetWindows.find((w) => w.label === 'xrpl.dailyAmountXrp');
    expect(daily?.maxUnits).toBe('9007199254740991');
  });

  it('converts whole and fractional XRP exactly', () => {
    expect(xrpToDrops('100')).toBe(100_000_000n);
    expect(xrpToDrops('0.000001')).toBe(1n);
    expect(xrpToDrops('1.23456789')).toBe(1_234_567n);
  });
});
