/**
 * Smart Accounts and XRPL.
 *
 * Covers instruction encoding against fixtures, that XRP movement is policed
 * like any other value movement, that prepare-only works with no signer at all,
 * and that the signer path still goes through policy first.
 */

import { describe, expect, it } from 'vitest';
import {
  RpcRequestError,
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionResult,
  keccak256,
  parseAbi,
  toFunctionSelector,
  type AbiFunction,
} from 'viem';
import type { XrplPaymentAction } from '../src/actions/types.js';
import { PolicyDeniedError, SignerUnavailableError } from '../src/core/errors.js';
import type { Address, Hex } from '../src/core/types.js';
import {
  MEMO_OPCODE,
  SmartAccounts,
  encodeInstructionMemo,
  encodePackedUserOperation,
  userOperationHash,
  type PackedUserOperation,
} from '../src/smart-accounts/index.js';
import { MASTER_ACCOUNT_CONTROLLER_ABI } from '../src/smart-accounts/abi.js';
import { toMemoHex } from '../src/xrpl/client.js';
import { basePolicy, buildHarness } from './helpers.js';

/** The registered Coston2 provider wallet, read from MasterAccountController. */
const PROVIDER_WALLET = 'rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq';
const USER_XRPL = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
const OTHER_XRPL = 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC';
const MASTER_ACCOUNT_CONTROLLER: Address = '0x434936d47503353f06750Db1A444DBDC5F0AD37c';

const FIXTURE_USER_OP: PackedUserOperation = {
  sender: '0x86Eb54288f0d86ebB6EF3883f62034D55e5459D9',
  nonce: 1n,
  initCode: '0x',
  callData: '0xa9059cbb',
  accountGasLimits: `0x${'00'.repeat(32)}`,
  preVerificationGas: 21_000n,
  gasFees: `0x${'00'.repeat(32)}`,
  paymasterAndData: '0x',
  signature: '0x',
};

function xrplPayment(overrides: Partial<XrplPaymentAction> = {}): XrplPaymentAction {
  return {
    type: 'xrpl_payment',
    domain: 'xrpl',
    xrplNetwork: 'testnet',
    account: USER_XRPL,
    destination: PROVIDER_WALLET,
    amountDrops: '10000000',
    ...overrides,
  };
}

function xrplPolicy(overrides: Record<string, unknown> = {}) {
  return basePolicy({
    xrpl: {
      enabled: true,
      maxAmountXrp: '100',
      allowedDestinations: [PROVIDER_WALLET],
      blockedDestinations: [],
      requireSmartAccountDestination: false,
      allowedNetworks: ['testnet'],
      ...overrides,
    },
  });
}

describe('smart accounts: instruction encoding', () => {
  it('encodes a packed user operation deterministically', () => {
    const encoded = encodePackedUserOperation(FIXTURE_USER_OP);
    expect(encoded).toMatch(/^0x[0-9a-f]+$/);
    // Encoding the same operation twice must give byte-identical output.
    expect(encodePackedUserOperation(FIXTURE_USER_OP)).toBe(encoded);
    expect(userOperationHash(FIXTURE_USER_OP)).toBe(keccak256(encoded));
  });

  it('builds a 42-byte 0xFE memo: opcode, walletId, executor fee, operation hash', () => {
    const memo = encodeInstructionMemo({
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
      walletId: 42,
      executorFeeUBA: 1_000_000n,
      userOperation: FIXTURE_USER_OP,
    });

    expect(memo.opcode).toBe('0xFE');
    expect(memo.memoData).toHaveLength(42 * 2);
    expect(memo.memoData.slice(0, 2)).toBe('FE');
    expect(memo.memoData.slice(2, 4)).toBe('2A');
    // Eight bytes, big endian.
    expect(memo.memoData.slice(4, 20)).toBe('00000000000F4240');
    expect(`0x${memo.memoData.slice(20).toLowerCase()}`).toBe(userOperationHash(FIXTURE_USER_OP));
    expect(memo.walletId).toBe(42);
    expect(memo.executorFeeUBA).toBe(1_000_000n);
  });

  it('matches the hash the Flare contract authors reproduced', () => {
    // Confirmed 2026-10-02: keccak256(abi.encode(op)) as one tuple, signature
    // included, not the ERC-4337 userOpHash.
    const operation: PackedUserOperation = {
      sender: '0x1111111111111111111111111111111111111111',
      nonce: 0n,
      initCode: '0x',
      callData: '0xdeadbeef',
      accountGasLimits: `0x${'00'.repeat(32)}`,
      preVerificationGas: 0n,
      gasFees: `0x${'00'.repeat(32)}`,
      paymasterAndData: '0x',
      signature: '0x',
    };
    expect(userOperationHash(operation)).toBe(
      '0xdb7b0656e14de517c16125cc17d6f7349911e9e53bad0830ef5a97f957ecd4bf',
    );
    const memo = encodeInstructionMemo({
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
      walletId: 0,
      executorFeeUBA: 0n,
      userOperation: operation,
    });
    expect(memo.memoData).toBe(
      'FE000000000000000000DB7B0656E14DE517C16125CC17D6F7349911E9E53BAD0830EF5A97F957ECD4BF',
    );
  });

  it('builds a 0xFF memo: the same 10-byte header, then the operation inline', () => {
    const memo = encodeInstructionMemo({
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_INLINE,
      walletId: 7,
      executorFeeUBA: 0n,
      userOperation: FIXTURE_USER_OP,
    });

    expect(memo.opcode).toBe('0xFF');
    expect(memo.memoData.slice(0, 20)).toBe('FF070000000000000000');
    const inline = `0x${memo.memoData.slice(20).toLowerCase()}`;
    expect(inline).toBe(encodePackedUserOperation(FIXTURE_USER_OP).toLowerCase());
  });

  it('accepts a pre-computed hash for a 0xFE instruction', () => {
    const hash = `0x${'ab'.repeat(32)}` as Hex;
    const memo = encodeInstructionMemo({
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
      walletId: 255,
      executorFeeUBA: 2n ** 64n - 1n,
      userOperationHash: hash,
    });
    expect(memo.memoData).toBe(`FEFF${'FF'.repeat(8)}${'AB'.repeat(32)}`);
  });

  it('refuses a walletId or executor fee that does not fit its field', () => {
    const base = {
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
      userOperationHash: `0x${'ab'.repeat(32)}` as Hex,
    };
    for (const walletId of [-1, 256, 1.5, Number.NaN]) {
      expect(() => encodeInstructionMemo({ ...base, walletId, executorFeeUBA: 0n })).toThrow(
        /walletId/,
      );
    }
    for (const executorFeeUBA of [-1n, 2n ** 64n]) {
      expect(() => encodeInstructionMemo({ ...base, walletId: 0, executorFeeUBA })).toThrow(
        /executorFeeUBA/,
      );
    }
  });

  it('refuses a 0xFE hash that is not 32 bytes', () => {
    expect(() =>
      encodeInstructionMemo({
        opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
        walletId: 0,
        executorFeeUBA: 0n,
        userOperationHash: `0x${'ab'.repeat(31)}` as Hex,
      }),
    ).toThrow(/32 bytes/);
  });

  it('refuses a 0xFF instruction with nothing to inline', () => {
    expect(() =>
      encodeInstructionMemo({
        opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_INLINE,
        walletId: 0,
        executorFeeUBA: 0n,
      }),
    ).toThrow(/needs a userOperation/);
  });

  it('encodes memo text as uppercase hex', () => {
    expect(toMemoHex('flare')).toBe('666C617265');
  });
});

describe('smart accounts: XRP movement is policed', () => {
  it('denies a destination outside the allowlist', async () => {
    const { wallet } = buildHarness(xrplPolicy());
    const evaluation = await wallet.evaluate(xrplPayment({ destination: OTHER_XRPL }));
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('allowedDestinations');
  });

  it('denies a blocked destination', async () => {
    const { wallet } = buildHarness(
      xrplPolicy({ allowedDestinations: [], blockedDestinations: [OTHER_XRPL] }),
    );
    const evaluation = await wallet.evaluate(xrplPayment({ destination: OTHER_XRPL }));
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('is blocked');
  });

  it('denies an amount above the XRP cap', async () => {
    const { wallet } = buildHarness(xrplPolicy({ maxAmountXrp: '5' }));
    const evaluation = await wallet.evaluate(xrplPayment({ amountDrops: '10000000' }));
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('maxAmountXrp');
  });

  it('denies an XRPL network outside the allowlist', async () => {
    const { wallet } = buildHarness(xrplPolicy({ allowedNetworks: ['testnet'] }));
    const evaluation = await wallet.evaluate(xrplPayment({ xrplNetwork: 'mainnet' }));
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('allowedNetworks');
  });

  it('requires the Smart Account destination when policy demands it', async () => {
    const { wallet } = buildHarness(
      xrplPolicy({ allowedDestinations: [], requireSmartAccountDestination: true }),
    );

    const denied = await wallet.evaluate(xrplPayment({ destination: OTHER_XRPL }), {
      smartAccountProviderWallets: [PROVIDER_WALLET],
    });
    expect(denied.decision).toBe('DENY');
    expect(denied.reasons.join(' ')).toContain('is not the Smart Account destination');

    const allowed = await wallet.evaluate(xrplPayment(), {
      smartAccountProviderWallets: [PROVIDER_WALLET],
    });
    expect(allowed.decision).toBe('ALLOW');
  });

  it('fails closed when the Smart Account destination cannot be read', async () => {
    const { wallet } = buildHarness(
      xrplPolicy({ allowedDestinations: [], requireSmartAccountDestination: true }),
    );
    // No provider list supplied, e.g. the RPC read failed.
    const evaluation = await wallet.evaluate(xrplPayment());
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain(
      'Smart Account destination (FAssets direct-minting address) is unavailable',
    );
  });

  it('enforces a cumulative daily XRP limit', async () => {
    const { wallet } = buildHarness(xrplPolicy({ dailyAmountXrp: '15' }));

    await wallet.authorize(xrplPayment({ idempotencyKey: 'xrp-1' }));
    // A second payment of 9 XRP would take the day to 19 against a 15 cap.
    // (A different amount: an identical copy is refused as a repeat first.)
    await expect(
      wallet.authorize(xrplPayment({ idempotencyKey: 'xrp-2', amountDrops: '9000000' })),
    ).rejects.toThrow(/dailyAmountXrp/);
  });

  it('classifies a Smart Account instruction as cross-chain', async () => {
    const { wallet } = buildHarness(xrplPolicy());
    const evaluation = await wallet.evaluate(
      xrplPayment({
        smartAccountInstruction: {
          opcode: '0xFE',
          masterAccountController: MASTER_ACCOUNT_CONTROLLER,
          userOperationHash: userOperationHash(FIXTURE_USER_OP),
        },
      }),
    );
    expect(evaluation.riskClass).toBe('cross-chain-write');
  });
});

describe('smart accounts: prepare-only and signer modes', () => {
  it('evaluates in prepare-only mode with no XRPL signer configured', async () => {
    const { wallet } = buildHarness(xrplPolicy(), { withXrplSigner: false });

    const evaluation = await wallet.evaluate(xrplPayment());
    expect(evaluation.decision).toBe('ALLOW');
    expect(wallet.hasXrplSigner()).toBe(false);
  });

  it('reports SIGNER_UNAVAILABLE when authorising for execution without a signer', async () => {
    const { wallet } = buildHarness(xrplPolicy(), { withXrplSigner: false });
    await expect(wallet.authorize(xrplPayment())).rejects.toBeInstanceOf(SignerUnavailableError);
  });

  it('runs policy before the signer is reached', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy({ maxAmountXrp: '1' }));

    await expect(wallet.authorize(xrplPayment())).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(xrplSigner.signCallCount).toBe(0);
  });

  it('permits signing only after a grant', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy());

    const action = xrplPayment();
    const grant = await wallet.authorize(action);
    // The transaction presented must be the one that was authorized, and its
    // envelope must be within policy (FLARE-RT-001).
    await wallet.signXrplTransaction(grant, {
      transaction: {
        TransactionType: 'Payment',
        Account: action.account,
        Destination: action.destination,
        Amount: action.amountDrops,
        Fee: '12',
        Sequence: 42,
        LastLedgerSequence: 5_000_020,
      },
    });
    expect(xrplSigner.signCallCount).toBe(1);
  });
});

describe('smart accounts: the executor fee is bounded by policy', () => {
  function feeMemo(executorFeeUBA: bigint): string {
    return encodeInstructionMemo({
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
      walletId: 0,
      executorFeeUBA,
      userOperationHash: `0x${'ab'.repeat(32)}`,
    }).memoData;
  }

  it('allows a fee within xrpl.maxExecutorFeeDrops', async () => {
    const { wallet } = buildHarness(xrplPolicy({ maxExecutorFeeDrops: '500000' }));
    const evaluation = await wallet.evaluate(xrplPayment({ memos: [{ data: feeMemo(500_000n) }] }));
    expect(evaluation.reasons.join(' ')).not.toContain('executor fee');
  });

  it('denies a fee above xrpl.maxExecutorFeeDrops', async () => {
    const { wallet } = buildHarness(xrplPolicy({ maxExecutorFeeDrops: '500000' }));
    const evaluation = await wallet.evaluate(xrplPayment({ memos: [{ data: feeMemo(500_001n) }] }));
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('maxExecutorFeeDrops');
  });

  it('defaults the ceiling to 1 XRP when the owner sets none', async () => {
    const { wallet } = buildHarness(xrplPolicy());
    const evaluation = await wallet.evaluate(
      xrplPayment({ memos: [{ data: feeMemo(1_000_001n) }] }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('maxExecutorFeeDrops 1000000');
  });

  it('denies a fee larger than the payment that carries it', async () => {
    const { wallet } = buildHarness(xrplPolicy({ maxExecutorFeeDrops: '100000000' }));
    const evaluation = await wallet.evaluate(
      xrplPayment({ amountDrops: '1000', memos: [{ data: feeMemo(1_001n) }] }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('exceeds the payment amount');
  });

  it('reads the fee from the signed memo, not from the summary', async () => {
    const { wallet } = buildHarness(xrplPolicy({ maxExecutorFeeDrops: '500000' }));
    const evaluation = await wallet.evaluate(
      xrplPayment({
        memos: [{ data: feeMemo(9_000_000n) }],
        smartAccountInstruction: {
          opcode: '0xFE',
          walletId: 0,
          executorFeeUBA: '0',
          masterAccountController: '0x0000000000000000000000000000000000000001',
        },
      }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('maxExecutorFeeDrops');
    expect(evaluation.reasons.join(' ')).toContain('no memo carries that fee');
  });

  it('denies an FE memo of the old 33-byte layout', async () => {
    const { wallet } = buildHarness(xrplPolicy());
    const evaluation = await wallet.evaluate(
      xrplPayment({ memos: [{ data: `FE${'AB'.repeat(32)}` }] }),
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('it must be 42');
  });
});

describe('smart accounts: memo instructions route through FAssets direct minting', () => {
  const DIRECT_MINTING_XRPL = 'rDirectMintingAddressxxxxxxxxxxxxx';
  const PERSONAL = '0x00000000000000000000000000000000000000Aa' as Address;

  function smartAccounts(directMinting?: string) {
    const client = {
      async readContract({ functionName }: { functionName: string }): Promise<unknown> {
        if (functionName === 'getPersonalAccount') return PERSONAL;
        if (functionName === 'getXrplProviderWallets') return [PROVIDER_WALLET];
        throw new Error(`unexpected read: ${functionName}`);
      },
    } as unknown as ConstructorParameters<typeof SmartAccounts>[0];
    const registry = {
      async address(): Promise<Address> {
        return '0x434936d47503353f06750Db1A444DBDC5F0AD37c';
      },
    } as unknown as ConstructorParameters<typeof SmartAccounts>[1];
    return new SmartAccounts(client, registry, async () => directMinting);
  }

  const options = {
    xrplAccount: USER_XRPL,
    xrplNetwork: 'testnet' as const,
    amountDrops: '10000000',
    opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
    walletId: 0,
    executorFeeUBA: 0n,
    // A full operation: a bare hash is refused since C2.
    userOperation: FIXTURE_USER_OP,
  };

  it('pays the direct-minting address by default, not a provider wallet', async () => {
    const action = await smartAccounts(DIRECT_MINTING_XRPL).prepareInstruction(options);
    expect(action.destination).toBe(DIRECT_MINTING_XRPL);
  });

  it('refuses rather than guessing when the network has no direct-minting address', async () => {
    await expect(smartAccounts(undefined).prepareInstruction(options)).rejects.toThrow(
      /direct-minting address/,
    );
  });

  it('never falls back to a provider wallet when built without a direct-minting reader', async () => {
    const client = {
      async readContract({ functionName }: { functionName: string }): Promise<unknown> {
        if (functionName === 'getPersonalAccount') return PERSONAL;
        if (functionName === 'getXrplProviderWallets') return [PROVIDER_WALLET];
        throw new Error(`unexpected read: ${functionName}`);
      },
    } as unknown as ConstructorParameters<typeof SmartAccounts>[0];
    const registry = {
      async address(): Promise<Address> {
        return MASTER_ACCOUNT_CONTROLLER;
      },
    } as unknown as ConstructorParameters<typeof SmartAccounts>[1];
    await expect(new SmartAccounts(client, registry).prepareInstruction(options)).rejects.toThrow(
      /direct-minting address/,
    );
  });

  it('still honours an explicit destination', async () => {
    const action = await smartAccounts(DIRECT_MINTING_XRPL).prepareInstruction({
      ...options,
      destination: PROVIDER_WALLET,
    });
    expect(action.destination).toBe(PROVIDER_WALLET);
  });
});

describe('smart accounts: legacy provider wallets after Flare removed them', () => {
  const PERSONAL = '0x00000000000000000000000000000000000000aa' as Address;
  const FUNCTION_NOT_FOUND = encodeErrorResult({
    abi: parseAbi(['error FunctionNotFound(bytes4 selector)']),
    errorName: 'FunctionNotFound',
    args: ['0x3b4f2e1c'],
  });

  /** A real viem client against a JSON-RPC stub, so errors take viem's real shape. */
  function smartAccounts(
    providerReply: { result: Hex } | { error: { code: number; message: string; data?: Hex } },
  ) {
    const transport = custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        if (method === 'eth_chainId') return '0x72';
        if (method === 'eth_getCode') return '0x00';
        if (method !== 'eth_call') throw new Error(`stub has no ${method}`);
        const data = ((params as [{ data: Hex }])[0].data ?? '').slice(0, 10);
        const fn = (name: string) =>
          toFunctionSelector(
            MASTER_ACCOUNT_CONTROLLER_ABI.find(
              (item) => 'name' in item && item.name === name,
            ) as AbiFunction,
          );
        if (data === fn('getXrplProviderWallets')) {
          if ('error' in providerReply) {
            throw new RpcRequestError({ body: {}, url: 'stub', error: providerReply.error });
          }
          return providerReply.result;
        }
        if (data === fn('getPersonalAccount'))
          return encodeAbiParameters([{ type: 'address' }], [PERSONAL]);
        if (data === fn('getNonce')) return encodeAbiParameters([{ type: 'uint256' }], [0n]);
        if (data === fn('getExecutor'))
          return encodeAbiParameters([{ type: 'address' }], [PERSONAL]);
        if (data === fn('getBalances')) {
          const item = MASTER_ACCOUNT_CONTROLLER_ABI.find(
            (entry) =>
              'name' in entry && entry.name === 'getBalances' && entry.inputs[0]?.type === 'string',
          ) as AbiFunction;
          return encodeFunctionResult({
            abi: [item],
            functionName: 'getBalances',
            result: {
              natBalance: 0n,
              wNat: { token: PERSONAL, balance: 0n },
              fXrp: { token: PERSONAL, balance: 0n },
              vaults: [],
            },
          } as never);
        }
        throw new Error(`stub has no call ${data}`);
      },
    });
    const client = createPublicClient({ transport });
    const registry = {
      async address(): Promise<Address> {
        return MASTER_ACCOUNT_CONTROLLER;
      },
    } as unknown as ConstructorParameters<typeof SmartAccounts>[1];
    return new SmartAccounts(
      client as never,
      registry,
      async () => 'rDirectMintingAddressxxxxxxxxxxxxx',
    );
  }

  it('reads an empty list where getXrplProviderWallets no longer exists', async () => {
    const accounts = smartAccounts({
      error: { code: 3, message: 'execution reverted', data: FUNCTION_NOT_FOUND },
    });
    expect(await accounts.getProviderWallets()).toEqual([]);
  });

  it('still throws any other failure', async () => {
    const accounts = smartAccounts({ error: { code: -32000, message: 'header not found' } });
    await expect(accounts.getProviderWallets()).rejects.toThrow();
  });

  it('lookup works without provider wallets and names the direct-minting address', async () => {
    const accounts = smartAccounts({
      error: { code: 3, message: 'execution reverted', data: FUNCTION_NOT_FOUND },
    });
    const state = await accounts.lookup(USER_XRPL);
    expect(state.providerWallets).toEqual([]);
    expect(state.directMintingAddress).toBe('rDirectMintingAddressxxxxxxxxxxxxx');
    expect(state.personalAccount.toLowerCase()).toBe(PERSONAL);
  });
});
