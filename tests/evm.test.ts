/**
 * EVM normalization, simulation gating and receipt handling.
 */

import { describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, parseAbi } from 'viem';
import { actionHash, sameAction } from '../src/actions/hash.js';
import {
  ERC20_ABI,
  normalizeAction,
  normalizeContractCall,
  selectorFor,
  tryDecodeCalldata,
} from '../src/actions/normalize.js';
import { silentLogger } from '../src/core/logger.js';
import { UnsupportedActionError } from '../src/core/errors.js';
import { encodeEvmAction, FlareExecutor, summarizeReceipt } from '../src/flare/executor.js';
import type { FlareClient } from '../src/flare/client.js';
import { feedId } from '../src/flare/ftso.js';
import { ALICE, BOB, VAULT, basePolicy, buildHarness } from './helpers.js';
import type { Hex } from '../src/core/types.js';

describe('action normalization', () => {
  it('rejects a non-integer amount rather than coercing it', () => {
    expect(() =>
      normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        recipient: BOB,
        amount: '1.5',
      }),
    ).toThrow(UnsupportedActionError);
  });

  it('rejects a malformed address', () => {
    expect(() =>
      normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        recipient: 'not-an-address',
        amount: '1',
      }),
    ).toThrow(/20-byte 0x address/);
  });

  it('decodes ERC-20 calldata into a signature and selector', () => {
    const data = encodeFunctionData({
      abi: ERC20_ABI,
      functionName: 'transfer',
      args: [BOB, 1000n],
    });
    const decoded = tryDecodeCalldata(data as Hex);
    expect(decoded?.functionName).toBe('transfer');
    expect(decoded?.signature).toBe('transfer(address,uint256)');
    expect(decoded?.args).toEqual([BOB, '1000']);
  });

  it('marks calldata it cannot attribute as undecodable', () => {
    const action = normalizeContractCall({
      type: 'contract_call',
      network: 'coston2',
      contract: VAULT,
      data: '0x12345678',
    });
    expect(action.undecodable).toBe(true);
    expect(action.selector).toBe('0x12345678');
  });

  it('decodes a call built from a supplied ABI', () => {
    const action = normalizeContractCall({
      type: 'contract_call',
      network: 'coston2',
      contract: VAULT,
      abi: ['function deposit(uint256 assets, address receiver) returns (uint256)'],
      functionName: 'deposit',
      args: [1000n, ALICE],
    });
    expect(action.undecodable).toBeUndefined();
    expect(action.signature).toBe('deposit(uint256,address)');
    expect(action.selector).toBe(selectorFor('deposit(uint256,address)'));
  });

  it('rejects calldata without a selector', () => {
    expect(() =>
      normalizeContractCall({
        type: 'contract_call',
        network: 'coston2',
        contract: VAULT,
        data: '0x1234',
      }),
    ).toThrow(/4-byte selector/);
  });
});

describe('action hashing', () => {
  const base = {
    type: 'token_transfer' as const,
    network: 'coston2' as const,
    token: VAULT,
    recipient: BOB,
    amount: '1000',
  };

  it('is stable across key order and address casing', () => {
    const a = normalizeAction(base);
    const b = normalizeAction({ ...base, token: VAULT.toUpperCase().replace('0X', '0x') });
    expect(actionHash(a)).toBe(actionHash(b));
  });

  it('ignores bookkeeping fields that carry no authority', () => {
    const a = normalizeAction({ ...base, taskId: 'task-1', idempotencyKey: 'key-1' });
    const b = normalizeAction({ ...base, taskId: 'task-2', idempotencyKey: 'key-2' });
    expect(sameAction(a, b)).toBe(true);
  });

  it('changes when the amount, recipient, token or network changes', () => {
    const original = normalizeAction(base);
    const variants = [
      normalizeAction({ ...base, amount: '1001' }),
      normalizeAction({ ...base, recipient: ALICE }),
      normalizeAction({ ...base, token: ALICE }),
      normalizeAction({ ...base, network: 'flare' }),
    ];
    for (const variant of variants) {
      expect(actionHash(variant)).not.toBe(actionHash(original));
    }
  });

  it('changes when calldata changes', () => {
    const first = normalizeContractCall({
      type: 'contract_call',
      network: 'coston2',
      contract: VAULT,
      abi: ['function deposit(uint256 assets, address receiver) returns (uint256)'],
      functionName: 'deposit',
      args: [1n, ALICE],
    });
    const second = normalizeContractCall({
      type: 'contract_call',
      network: 'coston2',
      contract: VAULT,
      abi: ['function deposit(uint256 assets, address receiver) returns (uint256)'],
      functionName: 'deposit',
      args: [2n, ALICE],
    });
    expect(actionHash(first)).not.toBe(actionHash(second));
  });
});

describe('evm encoding', () => {
  it('encodes a native transfer with empty calldata', () => {
    const encoded = encodeEvmAction(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '5' }),
    );
    expect(encoded.to).toBe(BOB);
    expect(encoded.data).toBe('0x');
    expect(encoded.value).toBe(5n);
  });

  it('encodes an ERC-20 transfer to the token contract', () => {
    const encoded = encodeEvmAction(
      normalizeAction({
        type: 'token_transfer',
        network: 'coston2',
        token: VAULT,
        recipient: BOB,
        amount: '1000',
      }),
    );
    expect(encoded.to).toBe(VAULT);
    expect(encoded.value).toBe(0n);
    expect(encoded.data.startsWith(selectorFor('transfer(address,uint256)'))).toBe(true);
  });
});

describe('simulation gating', () => {
  /** A public client stubbed just enough to exercise the executor. */
  function stubClient(overrides: Record<string, unknown> = {}): FlareClient {
    return {
      network: 'coston2',
      chainId: 114,
      publicClient: {
        call: vi.fn(async () => ({ data: '0x' })),
        estimateGas: vi.fn(async () => 21_000n),
        estimateFeesPerGas: vi.fn(async () => ({
          maxFeePerGas: 25_000_000_000n,
          maxPriorityFeePerGas: 1n,
        })),
        getTransactionCount: vi.fn(async () => 0),
        sendRawTransaction: vi.fn(async () => `0x${'ee'.repeat(32)}`),
        ...overrides,
      },
      waitForReceipt: vi.fn(async () => ({
        transactionHash: `0x${'ee'.repeat(32)}`,
        status: 'success',
        blockNumber: 1n,
        gasUsed: 21_000n,
        effectiveGasPrice: 25_000_000_000n,
        from: ALICE,
        to: BOB,
        logs: [],
      })),
      explorerTxUrl: (hash: string) => `https://coston2-explorer.flare.network/tx/${hash}`,
      waitPastOwnWrite: vi.fn(async () => {}),
    } as unknown as FlareClient;
  }

  it('reports a successful simulation with a gas estimate', async () => {
    const { wallet } = buildHarness(basePolicy());
    const executor = new FlareExecutor(stubClient(), wallet, silentLogger);

    const result = await executor.simulate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
      ALICE,
    );
    expect(result.ok).toBe(true);
    expect(result.gasEstimate).toBe('21000');
    expect(result.effectiveFeeWei).toBe((21_000n * 25_000_000_000n).toString());
  });

  it('reports a reverting simulation instead of throwing', async () => {
    const { wallet } = buildHarness(basePolicy());
    const client = stubClient({
      call: vi.fn(async () => {
        throw new Error('execution reverted: ERC20: insufficient balance');
      }),
    });
    const executor = new FlareExecutor(client, wallet, silentLogger);

    const result = await executor.simulate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
      ALICE,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('insufficient balance');
  });

  it('blocks execution when a failed simulation is supplied and policy requires one', async () => {
    const { wallet } = buildHarness(
      basePolicy({ simulation: { requireForEvmWrites: true, allowFailureOverride: false } }),
    );

    const evaluation = await wallet.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
      { simulation: { ok: false, revertReason: 'ERC20InsufficientBalance()' } },
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('simulation failed');
  });

  it('blocks execution when policy requires simulation and none was run', async () => {
    const { wallet } = buildHarness(
      basePolicy({ simulation: { requireForEvmWrites: true, allowFailureOverride: false } }),
    );

    const evaluation = await wallet.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('no simulation result was supplied');
  });

  it('honours an override only when policy separately allows it', async () => {
    const strict = buildHarness(
      basePolicy({ simulation: { requireForEvmWrites: true, allowFailureOverride: false } }),
    );
    const permissive = buildHarness(
      basePolicy({ simulation: { requireForEvmWrites: true, allowFailureOverride: true } }),
    );

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '1',
    });
    const context = {
      simulation: { ok: false, revertReason: 'X()' },
      overrideSimulationFailure: true,
    };

    expect((await strict.wallet.evaluate(action, context)).decision).toBe('DENY');
    expect((await permissive.wallet.evaluate(action, context)).decision).toBe('ALLOW');
  });

  it('enforces gas limits against the simulated estimate', async () => {
    const { wallet } = buildHarness(basePolicy({ gas: { maxGasLimit: '20000' } }));

    const evaluation = await wallet.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
      { simulation: { ok: true, gasEstimate: '21000' } },
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('maxGasLimit');
  });

  it('enforces a maximum transaction fee', async () => {
    const { wallet } = buildHarness(basePolicy({ gas: { maxTransactionFeeWei: '1000' } }));

    const evaluation = await wallet.evaluate(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
      { simulation: { ok: true, gasEstimate: '21000', effectiveFeeWei: '525000000000000' } },
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('maxTransactionFeeWei');
  });

  it('signs and broadcasts once authorised, then reports the receipt', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const client = stubClient();
    const executor = new FlareExecutor(client, wallet, silentLogger);

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '1',
    });
    const grant = await wallet.authorize(action);
    const result = await executor.execute(grant, action, ALICE, { ok: true, gasEstimate: '21000' });

    expect(evmSigner.transactionCalls).toHaveLength(1);
    // 20% headroom over the estimate.
    expect(evmSigner.transactionCalls[0]?.gas).toBe(25_200n);
    expect(result.status).toBe('confirmed');
    expect(result.explorerUrl).toContain('coston2-explorer');
  });
});

describe('receipt summary and feed ids', () => {
  it('summarises a receipt without bigints', () => {
    const summary = summarizeReceipt({
      transactionHash: `0x${'ee'.repeat(32)}`,
      status: 'success',
      blockNumber: 42n,
      gasUsed: 21_000n,
      effectiveGasPrice: 25n,
      from: ALICE,
      to: BOB,
      logs: [],
    } as never);
    expect(summary['blockNumber']).toBe('42');
    expect(summary['gasUsed']).toBe('21000');
  });

  it('derives FTSO feed ids from the feed name', () => {
    // Verified against the live Coston2 FtsoV2 contract on 2026-08-10.
    expect(feedId('FLR/USD')).toBe('0x01464c522f55534400000000000000000000000000');
    expect(feedId('XRP/USD')).toBe('0x015852502f55534400000000000000000000000000');
  });
});

describe('ABI helpers', () => {
  it('parses human-readable fragments', () => {
    const abi = parseAbi(['function deposit(uint256 assets, address receiver) returns (uint256)']);
    expect(abi[0]?.type).toBe('function');
  });
});
