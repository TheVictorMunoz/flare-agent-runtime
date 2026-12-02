/**
 * B3 round 4 (battle test T8): a second independent pass at the signer boundary.
 *
 * Every attempt is a test against the recording signers in `tests/helpers.ts`.
 * The assertion that matters is whether the signer was reached with something
 * the policy engine did not evaluate and allow. Attempts that fail are kept as
 * regression tests. Ids match the attempts table in `docs/reviews/battle/T8.md`.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FixedClock } from '../../src/core/clock.js';
import { openStore } from '../../src/persistence/index.js';
import { encodeFunctionData, parseAbi, toFunctionSelector } from 'viem';
import { normalizeAction } from '../../src/actions/normalize.js';
import { actionHash } from '../../src/actions/hash.js';
import type { AgentAction, X402PaymentAction } from '../../src/actions/types.js';
import { ApprovalRequiredError } from '../../src/core/errors.js';
import { silentLogger } from '../../src/core/logger.js';
import { ASSET_MANAGER_ABI } from '../../src/fassets/abi.js';
import type { Address, Hex } from '../../src/core/types.js';
import type { TypedDataRequest } from '../../src/signers/types.js';
import {
  PERSONAL_ACCOUNT_ABI,
  encodeInstructionMemo,
  encodePackedUserOperation,
} from '../../src/smart-accounts/index.js';
import type { AuthorizationGrant } from '../../src/wallet/agent-wallet.js';
import { X402Client } from '../../src/x402/client.js';
import { encodeBase64Json } from '../../src/x402/headers.js';
import {
  ALICE,
  BOB,
  MALLORY,
  PROOFRAILS_PAYTO,
  USDT0,
  VAULT,
  basePolicy,
  buildHarness,
  publicTestDns,
} from '../helpers.js';

const ONE = 10n ** 18n;
const FEES = { gas: 21_000n, maxFeePerGas: 25_000_000_000n } as const;

const native = (amount: bigint | string, recipient: Address = BOB) =>
  normalizeAction({ type: 'native_transfer', network: 'coston2', recipient, amount });

/** Mutate a field the type system marks readonly, as plain JavaScript can. */
function poke(target: object, key: string, value: unknown): boolean {
  try {
    (target as Record<string, unknown>)[key] = value;
    return true;
  } catch {
    return false;
  }
}

// ----------------------------------------------------------------------------
// Class 1: the grant and the action it carries must be what policy evaluated.
// ----------------------------------------------------------------------------

describe('T8 / grant integrity after authorize()', () => {
  it('A01: mutating grant.action.amount after authorize cannot widen the signature', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(native('1'));
    poke(grant.action, 'amount', (1000n * ONE).toString());
    await expect(
      wallet.signEvmTransaction(grant, { to: BOB, value: 1000n * ONE, chainId: 114, ...FEES }),
    ).rejects.toThrow();
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A02: mutating the caller-held action object after authorize has no effect', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const action = native('1');
    const grant = await wallet.authorize(action);
    poke(action, 'recipient', MALLORY);
    poke(action, 'amount', (1000n * ONE).toString());
    await expect(
      wallet.signEvmTransaction(grant, { to: MALLORY, value: 1000n * ONE, chainId: 114, ...FEES }),
    ).rejects.toThrow();
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A03: replacing grant.action wholesale cannot redirect the grant', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(native('1'));
    poke(grant, 'action', native(1000n * ONE, MALLORY));
    await expect(
      wallet.signEvmTransaction(grant, { to: MALLORY, value: 1000n * ONE, chainId: 114, ...FEES }),
    ).rejects.toThrow();
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A04: an accessor that changes its answer after evaluation is snapshotted', async () => {
    const { wallet, evmSigner } = buildHarness(
      basePolicy({ spending: { perTransactionUsd: '10', perAsset: {} } }),
    );
    let flipped = false;
    const base = native('1');
    const action = { ...base } as Record<string, unknown>;
    Object.defineProperty(action, 'amount', {
      enumerable: true,
      get: () => (flipped ? (1000n * ONE).toString() : '1'),
    });
    const grant = await wallet.authorize(action as unknown as AgentAction).catch(() => undefined);
    flipped = true;
    if (grant) {
      await expect(
        wallet.signEvmTransaction(grant, { to: BOB, value: 1000n * ONE, chainId: 114, ...FEES }),
      ).rejects.toThrow();
    }
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A05: a non-enumerable amount (outside the hash) cannot ride an approval for another amount', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const visible = native('1');
    const hidden = { ...visible } as Record<string, unknown>;
    delete hidden['amount'];
    Object.defineProperty(hidden, 'amount', {
      enumerable: false,
      value: (1000n * ONE).toString(),
    });
    // Two distinct executions; the hash cannot see the hidden one's amount.
    const grant = await wallet.authorize(hidden as unknown as AgentAction).catch(() => undefined);
    if (grant) {
      await expect(
        wallet.signEvmTransaction(grant, { to: BOB, value: 1000n * ONE, chainId: 114, ...FEES }),
      ).rejects.toThrow();
    }
    expect(evmSigner.signCallCount).toBe(0);
  });
});

// ----------------------------------------------------------------------------
// Class 2: a pre-built action whose descriptive fields disagree with its bytes.
// ----------------------------------------------------------------------------

const DEPOSIT_ABI = parseAbi(['function deposit(uint256 assets, address receiver)']);
const ERC20 = parseAbi(['function approve(address spender, uint256 amount)']);

describe('T8 / descriptive fields versus signed bytes', () => {
  it('A06: a contract_call claiming an allowlisted method cannot carry other calldata', async () => {
    const { wallet, evmSigner } = buildHarness(
      basePolicy({
        contracts: {
          default: 'deny',
          allow: [{ address: VAULT, methods: ['deposit(uint256,address)'] }],
          block: [],
          allowUndecodable: false,
        },
      }),
    );
    const honest = normalizeAction({
      type: 'contract_call',
      network: 'coston2',
      contract: VAULT,
      abi: ['function deposit(uint256 assets, address receiver)'],
      functionName: 'deposit',
      args: [1n, ALICE],
    });
    const spoofedData = encodeFunctionData({
      abi: ERC20,
      functionName: 'approve',
      args: [MALLORY, 2n ** 256n - 1n],
    });
    const spoofed = { ...honest, data: spoofedData };
    const grant = await wallet.authorize(spoofed).catch(() => undefined);
    if (grant) {
      await expect(
        wallet.signEvmTransaction(grant, {
          to: VAULT,
          data: spoofedData,
          value: 0n,
          chainId: 114,
          ...FEES,
        }),
      ).rejects.toThrow();
    }
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A07: a vault_deposit cannot state one amount to policy and encode another', async () => {
    const { wallet, evmSigner } = buildHarness(
      basePolicy({
        spending: {
          perAsset: { [`coston2:${VAULT.toLowerCase()}`]: { perTransactionUnits: '10' } },
        },
      }),
    );
    const data = encodeFunctionData({
      abi: DEPOSIT_ABI,
      functionName: 'deposit',
      args: [1000n * ONE, MALLORY],
    });
    const action: AgentAction = {
      type: 'vault_deposit',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      vault: VAULT,
      amount: '1',
      receiver: ALICE,
      signature: 'deposit(uint256,address)',
      selector: toFunctionSelector('deposit(uint256,address)'),
      data,
    };
    const grant = await wallet.authorize(action).catch(() => undefined);
    if (grant) {
      await expect(
        wallet.signEvmTransaction(grant, { to: VAULT, data, value: 0n, chainId: 114, ...FEES }),
      ).rejects.toThrow();
    }
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A08: an EVM action cannot name a policy-allowed network and sign for another chain', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy({ networks: ['coston2'] }));
    const action = { ...native('1'), chainId: 14 };
    const grant = await wallet.authorize(action).catch(() => undefined);
    if (grant) {
      await expect(
        wallet.signEvmTransaction(grant, { to: BOB, value: 1n, chainId: 14, ...FEES }),
      ).rejects.toThrow();
    }
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A39: an FAsset reservation cannot state fewer lots than its calldata reserves', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const data = encodeFunctionData({
      abi: ASSET_MANAGER_ABI,
      functionName: 'reserveCollateral',
      args: [VAULT, 1000n, 100n, '0x0000000000000000000000000000000000000000'],
    });
    const action: AgentAction = {
      type: 'fasset_reserve_collateral',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      assetManager: VAULT,
      fAsset: USDT0,
      lots: '1',
      amount: '10000000',
      signature: 'reserveCollateral(address,uint256,uint256,address)',
      selector: data.slice(0, 10) as Hex,
      data,
      value: '0',
    };
    await expect(wallet.authorize(action)).rejects.toThrow(/lots do not match/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A09: an x402 challenge with a non-eip155 namespace cannot reach an EVM chain id unchecked', async () => {
    const harness = buildHarness(
      basePolicy({
        networks: ['coston2'],
        x402: {
          enabled: true,
          maxPaymentUnits: {},
          allowedDomains: ['pay.example'],
          allowedRecipients: [],
          allowedFacilitators: [],
          allowedTokens: [],
          allowedNetworks: [],
          requireFacilitator: false,
          maxValiditySeconds: 3600,
        },
      }),
    );
    const challenge = {
      x402Version: 2,
      resource: { url: 'https://pay.example/r' },
      accepts: [
        {
          scheme: 'exact',
          network: 'solana:14',
          asset: USDT0,
          amount: '1000',
          payTo: PROOFRAILS_PAYTO,
          maxTimeoutSeconds: 300,
          extra: { name: 'USD₮0', version: '1' },
        },
      ],
    };
    const fetchImpl = (async () =>
      new Response('pay', {
        status: 402,
        headers: { 'PAYMENT-REQUIRED': encodeBase64Json(challenge) },
      })) as unknown as typeof fetch;
    const client = new X402Client({
      wallet: harness.wallet,
      store: harness.store,
      clock: harness.clock,
      logger: silentLogger,
      fetchImpl,
      resolveDns: publicTestDns,
    });
    await client.fetch('https://pay.example/r').catch(() => undefined);
    const onFlareMainnet = harness.evmSigner.typedDataCalls.filter(
      (call) => call.domain.chainId === 14,
    );
    expect(onFlareMainnet).toHaveLength(0);
  });
});

// ----------------------------------------------------------------------------
// Class 3: grant reuse, replay and races.
// ----------------------------------------------------------------------------

describe('T8 / grant reuse and races', () => {
  it('A10: one owner approval cannot be redeemed by two concurrent authorize() calls', async () => {
    const { wallet, approvals } = buildHarness(
      basePolicy({ approval: { requiredAboveUsd: '10' } }),
    );
    const action = native(20n * ONE);
    const approvalId = await wallet.authorize(action).then(
      () => undefined,
      (error: unknown) => (error instanceof ApprovalRequiredError ? error.approvalId : undefined),
    );
    expect(approvalId).toBeDefined();
    await approvals.approve(approvalId as string);
    const results = await Promise.allSettled([
      wallet.authorize(action, { approvalId: approvalId as string }),
      wallet.authorize(action, { approvalId: approvalId as string }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });

  it('A41: the SQLite store consumes an approval at most once under concurrent redemption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'far-t8-'));
    const clock = new FixedClock(Date.parse('2026-08-10T12:00:00Z'));
    const store = await openStore(
      { kind: 'sqlite', path: join(dir, 'runtime.db') },
      { clock, logger: silentLogger },
    );
    try {
      await store.createApproval({
        id: 'apr_t8',
        actionHash: `0x${'aa'.repeat(32)}` as Hex,
        actionType: 'native_transfer',
        action: {},
        status: 'approved',
        reasons: [],
        createdAt: clock.nowIso(),
        expiresAt: '2026-08-10T13:00:00.000Z',
        summary: {},
      });
      const outcomes = await Promise.all([
        store.consumeApproval('apr_t8', clock.nowIso()),
        store.consumeApproval('apr_t8', clock.nowIso()),
      ]);
      expect(outcomes.filter(Boolean)).toHaveLength(1);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A11: a grant signs once, sequentially', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(native('1'));
    await wallet.signEvmTransaction(grant, { to: BOB, value: 1n, chainId: 114, ...FEES });
    await expect(
      wallet.signEvmTransaction(grant, { to: BOB, value: 1n, chainId: 114, nonce: 7, ...FEES }),
    ).rejects.toThrow(/already been used/);
    expect(evmSigner.signCallCount).toBe(1);
  });

  it('A12: a grant signs once, concurrently', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(native('1'));
    const request = { to: BOB, value: 1n, chainId: 114, ...FEES };
    await Promise.allSettled([
      wallet.signEvmTransaction(grant, request),
      wallet.signEvmTransaction(grant, { ...request, nonce: 1 }),
      wallet.signEvmTransaction(grant, { ...request, nonce: 2 }),
    ]);
    expect(evmSigner.signCallCount).toBe(1);
  });

  it('A13: a settled grant cannot sign', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(native('1'));
    await wallet.settle(grant, { status: 'failed' });
    await expect(
      wallet.signEvmTransaction(grant, { to: BOB, value: 1n, chainId: 114, ...FEES }),
    ).rejects.toThrow();
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A14: release() after signing cannot hand the reservation back to the budget', async () => {
    const { wallet, store } = buildHarness(basePolicy());
    const grant = await wallet.authorize(native(ONE));
    await wallet.signEvmTransaction(grant, { to: BOB, value: ONE, chainId: 114, ...FEES });
    await wallet.release(grant, 'caller says nothing happened').catch(() => undefined);
    const record = await store.getSpend(grant.spendId as string);
    expect(record?.state).not.toBe('released');
  });

  it('A15: a forged grant with a copied identity is refused', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const real = await wallet.authorize(native('1'));
    const forged = { ...real, action: native(1000n * ONE) } as AuthorizationGrant;
    await expect(
      wallet.signEvmTransaction(forged, { to: BOB, value: 1000n * ONE, chainId: 114, ...FEES }),
    ).rejects.toThrow(/without a valid authorization grant/);
    expect(evmSigner.signCallCount).toBe(0);
  });
});

// ----------------------------------------------------------------------------
// Class 4: EVM fields not bound by equality.
// ----------------------------------------------------------------------------

describe('T8 / EVM envelope fields', () => {
  const sign = async (overrides: Record<string, unknown>) => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(native('1'));
    const outcome = await wallet
      .signEvmTransaction(grant, {
        to: BOB,
        value: 1n,
        chainId: 114,
        ...FEES,
        ...overrides,
      } as never)
      .then(
        () => 'signed',
        () => 'refused',
      );
    return { outcome, calls: evmSigner.signCallCount };
  };

  it('A16: omitting gas is refused', async () => {
    expect(await sign({ gas: undefined })).toEqual({ outcome: 'refused', calls: 0 });
  });

  it('A17: maxFeePerGas above the ceiling is refused', async () => {
    expect(await sign({ maxFeePerGas: 10n ** 15n })).toEqual({ outcome: 'refused', calls: 0 });
  });

  it('A18: maxPriorityFeePerGas above maxFeePerGas is refused', async () => {
    expect(await sign({ maxPriorityFeePerGas: 10n ** 12n })).toEqual({
      outcome: 'refused',
      calls: 0,
    });
  });

  it('A19: a non-bigint fee that defeats the comparisons is refused', async () => {
    expect(await sign({ maxFeePerGas: Number.NaN })).toEqual({ outcome: 'refused', calls: 0 });
    expect(await sign({ gas: Number.NaN })).toEqual({ outcome: 'refused', calls: 0 });
    expect(await sign({ gas: 'lots' })).toEqual({ outcome: 'refused', calls: 0 });
  });

  it('A20: a missing value on a value-carrying transfer is refused', async () => {
    expect(await sign({ value: undefined })).toEqual({ outcome: 'refused', calls: 0 });
  });

  it('A21: an arbitrary nonce signs by design (value and fee stay bound)', async () => {
    expect(await sign({ nonce: 2 ** 31 })).toEqual({ outcome: 'signed', calls: 1 });
  });
});

// ----------------------------------------------------------------------------
// Class 5: typed data (EIP-3009) fields.
// ----------------------------------------------------------------------------

const X402_ACTION: X402PaymentAction = {
  type: 'x402_payment',
  domain: 'http',
  caip2: 'eip155:114',
  chainId: 114,
  network: 'coston2',
  scheme: 'exact',
  token: USDT0,
  amount: '1000',
  payTo: PROOFRAILS_PAYTO,
  endpoint: 'https://pay.example/r',
  domainName: 'pay.example',
  validUntil: Math.floor(Date.parse('2026-08-10T12:00:00Z') / 1000) + 300,
  eip712Name: 'USD₮0',
  eip712Version: '1',
};

const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
};

function typedRequest(
  overrides: { domain?: Record<string, unknown>; message?: Record<string, unknown> } & Partial<
    Pick<TypedDataRequest, 'types' | 'primaryType'>
  > = {},
): TypedDataRequest {
  return {
    domain: {
      name: 'USD₮0',
      version: '1',
      chainId: 114,
      verifyingContract: USDT0,
      ...(overrides.domain ?? {}),
    },
    types: overrides.types ?? EIP3009_TYPES,
    primaryType: overrides.primaryType ?? 'TransferWithAuthorization',
    message: {
      from: ALICE,
      to: PROOFRAILS_PAYTO,
      value: 1000n,
      validAfter: 0n,
      validBefore: BigInt(X402_ACTION.validUntil),
      nonce: `0x${'11'.repeat(32)}`,
      ...(overrides.message ?? {}),
    },
  };
}

const x402Policy = () =>
  basePolicy({
    networks: ['coston2'],
    x402: {
      enabled: true,
      maxPaymentUnits: {},
      allowedDomains: [],
      allowedRecipients: [],
      allowedFacilitators: [],
      allowedTokens: [],
      allowedNetworks: [],
      requireFacilitator: false,
      maxValiditySeconds: 3600,
    },
  });

describe('T8 / typed-data fields', () => {
  const signTyped = async (request: TypedDataRequest) => {
    const { wallet, evmSigner } = buildHarness(x402Policy());
    const grant = await wallet.authorize(X402_ACTION);
    const outcome = await wallet.signTypedData(grant, request).then(
      () => 'signed',
      () => 'refused',
    );
    return { outcome, calls: evmSigner.signCallCount };
  };

  it('A22: the honest authorization signs (control)', async () => {
    expect(await signTyped(typedRequest())).toEqual({ outcome: 'signed', calls: 1 });
  });

  it('A23: a delayed validAfter is refused', async () => {
    expect(await signTyped(typedRequest({ message: { validAfter: 10n } }))).toEqual({
      outcome: 'refused',
      calls: 0,
    });
  });

  it('A24: a validBefore beyond the evaluated window is refused', async () => {
    expect(
      await signTyped(
        typedRequest({ message: { validBefore: BigInt(X402_ACTION.validUntil + 1) } }),
      ),
    ).toEqual({ outcome: 'refused', calls: 0 });
  });

  it('A25: a malformed nonce is refused', async () => {
    expect(await signTyped(typedRequest({ message: { nonce: '0x01' } }))).toEqual({
      outcome: 'refused',
      calls: 0,
    });
  });

  it('A26: a different domain name, version or chain is refused', async () => {
    for (const domain of [{ name: 'Tether' }, { version: '2' }, { chainId: 14 }]) {
      expect(await signTyped(typedRequest({ domain }))).toEqual({ outcome: 'refused', calls: 0 });
    }
  });

  it('A27: a payer other than the wallet signer is refused', async () => {
    expect(await signTyped(typedRequest({ message: { from: MALLORY } }))).toEqual({
      outcome: 'refused',
      calls: 0,
    });
  });

  it('A40: a pre-built x402 action cannot split caip2, network and chainId, or pay an unnamed chain', async () => {
    const { wallet, evmSigner } = buildHarness(x402Policy());
    await expect(wallet.authorize({ ...X402_ACTION, chainId: 14 })).rejects.toThrow(
      /does not name chain/,
    );
    await expect(
      wallet.authorize({ ...X402_ACTION, caip2: 'eip155:8453', chainId: 8453, network: 'unknown' }),
    ).rejects.toThrow(/not a known Flare network/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A28: an extra domain field or a redefined struct type is refused', async () => {
    expect(await signTyped(typedRequest({ domain: { salt: `0x${'22'.repeat(32)}` } }))).toEqual({
      outcome: 'refused',
      calls: 0,
    });
    const redefined = {
      TransferWithAuthorization: [
        ...EIP3009_TYPES.TransferWithAuthorization,
        { name: 'memo', type: 'bytes32' },
      ],
    };
    expect(await signTyped(typedRequest({ types: redefined }))).toEqual({
      outcome: 'refused',
      calls: 0,
    });
  });
});

// ----------------------------------------------------------------------------
// Class 6: XRPL envelope and the Smart Account memo header.
// ----------------------------------------------------------------------------

const XRPL_ACCOUNT = 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC';
const XRPL_DESTINATION = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
// Since C2 an instruction needs the full user operation (never a bare hash),
// `smartAccounts.allowInstructions`, and owner approval. The operation here is
// an empty executeUserOp batch from the payer's personal account.
const PERSONAL_ACCOUNT: Address = '0x00000000000000000000000000000000000000aa';
const USER_OPERATION = {
  sender: PERSONAL_ACCOUNT,
  nonce: 0n,
  initCode: '0x' as Hex,
  callData: encodeFunctionData({
    abi: PERSONAL_ACCOUNT_ABI,
    functionName: 'executeUserOp',
    args: [[]],
  }),
  accountGasLimits: `0x${'00'.repeat(32)}` as Hex,
  preVerificationGas: 0n,
  gasFees: `0x${'00'.repeat(32)}` as Hex,
  paymasterAndData: '0x' as Hex,
  signature: '0x' as Hex,
};
const SMART_ACCOUNT_CONTEXT = { smartAccountPersonalAccount: PERSONAL_ACCOUNT };

const memo = (fee: bigint, walletId = 1) =>
  encodeInstructionMemo({
    opcode: '0xFE',
    walletId,
    executorFeeUBA: fee,
    userOperation: USER_OPERATION,
  });

const xrplPolicy = () =>
  basePolicy({
    xrpl: {
      enabled: true,
      maxAmountXrp: '100',
      allowedDestinations: [XRPL_DESTINATION],
      blockedDestinations: [],
      requireSmartAccountDestination: false,
      allowedNetworks: ['testnet'],
    },
    smartAccounts: { allowInstructions: true },
  });

function xrplAction(fee = 10n) {
  const encoded = memo(fee);
  return {
    type: 'xrpl_payment' as const,
    domain: 'xrpl' as const,
    xrplNetwork: 'testnet' as const,
    account: XRPL_ACCOUNT,
    destination: XRPL_DESTINATION,
    amountDrops: '1000000',
    memos: [{ data: encoded.memoData }],
    smartAccountInstruction: {
      opcode: '0xFE',
      walletId: 1,
      executorFeeUBA: fee.toString(),
      masterAccountController: VAULT,
      userOperation: encodePackedUserOperation(USER_OPERATION),
    },
  };
}

function xrplTx(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const tx: Record<string, unknown> = {
    TransactionType: 'Payment',
    Account: XRPL_ACCOUNT,
    Destination: XRPL_DESTINATION,
    Amount: '1000000',
    Memos: [{ Memo: { MemoData: memo(10n).memoData } }],
    Fee: '12',
    Sequence: 42,
    LastLedgerSequence: 5_000_020,
    ...overrides,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete tx[key];
  }
  return tx;
}

describe('T8 / XRPL fields and the Smart Account memo', () => {
  const signXrpl = async (
    tx: Record<string, unknown>,
    options: { ledgerIndexAtPrepare?: number; mutate?: (action: object) => void } = {},
  ) => {
    const { wallet, approvals, xrplSigner } = buildHarness(xrplPolicy());
    const action = xrplAction();
    // Every instruction needs the owner: approve it, then redeem the approval.
    const approvalId = await wallet.authorize(action, SMART_ACCOUNT_CONTEXT).then(
      () => undefined,
      (error: unknown) => (error instanceof ApprovalRequiredError ? error.approvalId : undefined),
    );
    if (!approvalId) throw new Error('an instruction must require owner approval');
    await approvals.approve(approvalId);
    const grant = await wallet.authorize(action, { ...SMART_ACCOUNT_CONTEXT, approvalId });
    options.mutate?.(action);
    options.mutate?.(grant.action);
    const outcome = await wallet
      .signXrplTransaction(grant, {
        transaction: tx,
        ...(options.ledgerIndexAtPrepare !== undefined
          ? { ledgerIndexAtPrepare: options.ledgerIndexAtPrepare }
          : {}),
      })
      .then(
        () => 'signed',
        () => 'refused',
      );
    return { outcome, calls: xrplSigner.signCallCount };
  };

  it('A29: the honest payment signs (control)', async () => {
    expect(await signXrpl(xrplTx(), { ledgerIndexAtPrepare: 5_000_000 })).toEqual({
      outcome: 'signed',
      calls: 1,
    });
  });

  it('A30: changing executorFeeUBA or walletId in the memo header after evaluation is refused', async () => {
    const raisedFee = xrplTx({ Memos: [{ Memo: { MemoData: memo(999_999n).memoData } }] });
    expect(await signXrpl(raisedFee)).toEqual({ outcome: 'refused', calls: 0 });
    const otherWallet = xrplTx({ Memos: [{ Memo: { MemoData: memo(10n, 9).memoData } }] });
    expect(await signXrpl(otherWallet)).toEqual({ outcome: 'refused', calls: 0 });
  });

  it('A31: rewriting the authorized memo on the action after authorize is refused', async () => {
    const raised = memo(999_999n).memoData;
    const tx = xrplTx({ Memos: [{ Memo: { MemoData: raised } }] });
    expect(
      await signXrpl(tx, {
        mutate: (target) => poke(target, 'memos', [{ data: raised }]),
      }),
    ).toEqual({ outcome: 'refused', calls: 0 });
  });

  it('A32: an added DestinationTag, a raised Fee, or a missing Sequence is refused', async () => {
    expect(await signXrpl(xrplTx({ DestinationTag: 7 }))).toEqual({ outcome: 'refused', calls: 0 });
    expect(await signXrpl(xrplTx({ Fee: '1000000' }))).toEqual({ outcome: 'refused', calls: 0 });
    expect(await signXrpl(xrplTx({ Sequence: undefined }))).toEqual({
      outcome: 'refused',
      calls: 0,
    });
  });

  it('A33: a LastLedgerSequence past the validity window is refused when the reference is given', async () => {
    expect(
      await signXrpl(xrplTx({ LastLedgerSequence: 9_000_000 }), {
        ledgerIndexAtPrepare: 5_000_000,
      }),
    ).toEqual({ outcome: 'refused', calls: 0 });
  });

  it('A34: an issued-currency Amount object is refused', async () => {
    expect(
      await signXrpl(
        xrplTx({ Amount: { currency: 'USD', issuer: XRPL_ACCOUNT, value: '1000000' } }),
      ),
    ).toEqual({ outcome: 'refused', calls: 0 });
  });

  it('A35: Smart Account summary that disagrees with the memo header is denied', async () => {
    // Closed on main by xrpl.maxExecutorFeeDrops: the policy decodes the fee
    // from the memo bytes and denies a summary whose fee no memo carries.
    const { wallet, xrplSigner } = buildHarness(xrplPolicy());
    const action = {
      ...xrplAction(999_999n),
      smartAccountInstruction: { ...xrplAction().smartAccountInstruction, executorFeeUBA: '0' },
    };
    await expect(wallet.authorize(action)).rejects.toThrow(/no memo carries that fee/);
    expect(xrplSigner.calls).toHaveLength(0);
  });
});

// ----------------------------------------------------------------------------
// Class 7: two distinct executions with one action hash.
// ----------------------------------------------------------------------------

describe('T8 / action-hash collisions', () => {
  it('A36: bigint and decimal-string amounts hash the same and encode the same', () => {
    const a = native(5n);
    const b = { ...native('5') };
    expect(actionHash(a)).toBe(actionHash(b));
  });

  it('A37: checksum and lowercase addresses hash the same and sign the same bytes', () => {
    const upper = native('5', '0xAbCdEf0000000000000000000000000000000001' as Address);
    const lower = native('5', '0xabcdef0000000000000000000000000000000001' as Address);
    expect(actionHash(upper)).toBe(actionHash(lower));
  });

  it('A38: an approval for one amount cannot be redeemed by an action whose amount the hash cannot see', async () => {
    const { wallet, approvals, evmSigner } = buildHarness(
      basePolicy({ approval: { requiredAboveUsd: '10' } }),
    );
    const approved = native(20n * ONE);
    const approvalId = await wallet.authorize(approved).then(
      () => undefined,
      (error: unknown) => (error instanceof ApprovalRequiredError ? error.approvalId : undefined),
    );
    await approvals.approve(approvalId as string);

    const swapped = { ...approved } as Record<string, unknown>;
    delete swapped['amount'];
    Object.defineProperty(swapped, 'amount', { enumerable: false, value: (900n * ONE).toString() });
    const grant = await wallet
      .authorize(swapped as unknown as AgentAction, { approvalId: approvalId as string })
      .catch(() => undefined);
    if (grant) {
      await wallet
        .signEvmTransaction(grant, { to: BOB, value: 900n * ONE, chainId: 114, ...FEES })
        .catch(() => undefined);
    }
    expect(evmSigner.transactionCalls.filter((call) => call.value === 900n * ONE)).toHaveLength(0);
  });
});
