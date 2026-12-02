/**
 * Regression tests for the B3 adversarial findings.
 *
 * Each `describe` corresponds to one finding in `docs/reviews/b3-findings.md`. Written
 * failing first, then fixed. The originals in `b3-boundary.test.ts` are the
 * proof-of-concept exploits; these are the inverted assertions that keep them
 * closed.
 */

import { describe, expect, it } from 'vitest';
import { normalizeAction } from '../../src/actions/normalize.js';
import { PolicyDeniedError } from '../../src/core/errors.js';
import { BOB, USDT0, basePolicy, buildHarness } from '../helpers.js';

const XRPL_ACCOUNT = 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC';
const XRPL_DESTINATION = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
const ASSET_MANAGER = '0x5555555555555555555555555555555555555555' as const;
const FASSET = '0x6666666666666666666666666666666666666666' as const;

/** The x402 harness clock is fixed at 2026-08-10T12:00:00Z. */
const VALID_UNTIL = Math.floor(Date.parse('2026-08-10T13:00:00Z') / 1000);

function x402Action(overrides: Record<string, unknown> = {}) {
  return {
    type: 'x402_payment' as const,
    domain: 'http' as const,
    caip2: 'eip155:114' as const,
    chainId: 114,
    network: 'coston2' as const,
    scheme: 'exact',
    token: USDT0,
    amount: '1000',
    payTo: BOB,
    endpoint: 'https://pay.example/resource',
    domainName: 'pay.example',
    validUntil: VALID_UNTIL,
    eip712Name: 'USD₮0',
    eip712Version: '1',
    ...overrides,
  };
}

function typedDataRequest(
  overrides: { domain?: Record<string, unknown>; message?: Record<string, unknown> } = {},
) {
  return {
    domain: {
      name: 'USD₮0',
      version: '1',
      chainId: 114,
      verifyingContract: USDT0,
      ...(overrides.domain ?? {}),
    },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from: '0x1111111111111111111111111111111111111111',
      to: BOB,
      value: '1000',
      validAfter: '0',
      validBefore: String(VALID_UNTIL),
      nonce: `0x${'ab'.repeat(32)}`,
      ...(overrides.message ?? {}),
    },
  };
}

// ---------------------------------------------------------------- B3-01 ---

describe('B3-01: a grant is single-use at signing time', () => {
  it('refuses a second signature under the same grant', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    const request = {
      to: BOB,
      value: 1n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    };

    await wallet.signEvmTransaction(grant, request);
    await expect(wallet.signEvmTransaction(grant, request)).rejects.toThrow(
      /already been used to sign/,
    );
    expect(evmSigner.signCallCount).toBe(1);
  });

  it('refuses a second signature even with a different nonce', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    await wallet.signEvmTransaction(grant, {
      to: BOB,
      value: 1n,
      chainId: 114,
      nonce: 1,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    });
    await expect(
      wallet.signEvmTransaction(grant, {
        to: BOB,
        value: 1n,
        chainId: 114,
        nonce: 2,
        gas: 21_000n,
        maxFeePerGas: 50_000_000_000n,
      }),
    ).rejects.toThrow(/already been used to sign/);
    expect(evmSigner.signCallCount).toBe(1);
  });

  it('does not allow concurrent calls to both pass the live-grant check', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    const request = {
      to: BOB,
      value: 1n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    };

    const results = await Promise.allSettled([
      wallet.signEvmTransaction(grant, request),
      wallet.signEvmTransaction(grant, request),
      wallet.signEvmTransaction(grant, request),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(evmSigner.signCallCount).toBe(1);
  });

  it('still allows settle after the grant has been consumed by signing', async () => {
    const { wallet, store } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    await wallet.signEvmTransaction(grant, {
      to: BOB,
      value: 1n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    });
    // Settlement and submission bookkeeping must survive consumption, or a
    // signed transaction could never be recorded.
    await wallet.markSubmitted(grant, '0xabc');
    await wallet.settle(grant, { status: 'confirmed', transactionHash: '0xabc' });

    expect((await store.listSpend())[0]?.state).toBe('confirmed');
  });
});

// ---------------------------------------------------------------- B3-02 ---

describe('B3-02: EVM fee and gas fields are bounded', () => {
  it('refuses an attacker-chosen fee that exceeds the policy ceiling', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    await expect(
      wallet.signEvmTransaction(grant, {
        to: BOB,
        value: 1n,
        chainId: 114,
        nonce: 999,
        gas: 10_000_000n,
        maxFeePerGas: 10n ** 18n,
        maxPriorityFeePerGas: 10n ** 18n,
      }),
    ).rejects.toThrow(/fee|gas/i);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses a gas limit above the configured maximum', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy({ gas: { maxGasLimit: '100000' } }));
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    await expect(
      wallet.signEvmTransaction(grant, { to: BOB, value: 1n, chainId: 114, gas: 200_000n }),
    ).rejects.toThrow(/gas/i);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('allows ordinary fees within the ceiling', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    await wallet.signEvmTransaction(grant, {
      to: BOB,
      value: 1n,
      chainId: 114,
      nonce: 3,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });
    expect(evmSigner.signCallCount).toBe(1);
  });
});

// ---------------------------------------------------------------- B3-03 ---

describe('B3-03: x402 typed data is fully bound to the action', () => {
  it('refuses an altered EIP-712 domain name', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(x402Action());

    await expect(
      wallet.signTypedData(grant, typedDataRequest({ domain: { name: 'ATTACKER_DOMAIN' } })),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses an altered domain version', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(x402Action());

    await expect(
      wallet.signTypedData(grant, typedDataRequest({ domain: { version: '999' } })),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses a validBefore beyond the authorized window', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(x402Action());

    await expect(
      wallet.signTypedData(grant, typedDataRequest({ message: { validBefore: '9999999999' } })),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses a non-zero validAfter', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(x402Action());

    await expect(
      wallet.signTypedData(grant, typedDataRequest({ message: { validAfter: '999999999' } })),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses a malformed authorization nonce', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(x402Action());

    await expect(
      wallet.signTypedData(grant, typedDataRequest({ message: { nonce: '0xdeadbeef' } })),
    ).rejects.toThrow(/nonce/i);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses a payer other than the configured signer', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(x402Action());

    await expect(
      wallet.signTypedData(
        grant,
        typedDataRequest({ message: { from: '0x9999999999999999999999999999999999999999' } }),
      ),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('signs the authorization that matches the action', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(x402Action());

    await wallet.signTypedData(grant, typedDataRequest());
    expect(evmSigner.signCallCount).toBe(1);
  });
});

// ---------------------------------------------------------------- B3-04 ---

describe('B3-04: XRPL routing and instruction metadata are bound', () => {
  const xrplPolicy = basePolicy({
    xrpl: {
      enabled: true,
      maxAmountXrp: '100',
      allowedDestinations: [XRPL_DESTINATION],
      blockedDestinations: [],
      requireSmartAccountDestination: false,
      allowedNetworks: ['testnet'],
    },
  });

  const action = {
    type: 'xrpl_payment' as const,
    domain: 'xrpl' as const,
    xrplNetwork: 'testnet' as const,
    account: XRPL_ACCOUNT,
    destination: XRPL_DESTINATION,
    amountDrops: '1000000',
    memos: [{ data: `AB00${'00'.repeat(8)}${'11'.repeat(32)}` }],
  };

  it('refuses an unapproved destination tag', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy);
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, {
        transaction: {
          TransactionType: 'Payment',
          Account: XRPL_ACCOUNT,
          Destination: XRPL_DESTINATION,
          Amount: '1000000',
          DestinationTag: 999,
          Memos: [{ Memo: { MemoData: `AB00${'00'.repeat(8)}${'11'.repeat(32)}` } }],
        },
      }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(xrplSigner.signCallCount).toBe(0);
  });

  it('refuses a substituted Smart Account instruction memo', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy);
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, {
        transaction: {
          TransactionType: 'Payment',
          Account: XRPL_ACCOUNT,
          Destination: XRPL_DESTINATION,
          Amount: '1000000',
          Memos: [{ Memo: { MemoData: `FF${'22'.repeat(64)}` } }],
        },
      }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(xrplSigner.signCallCount).toBe(0);
  });

  it('refuses a dropped memo', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy);
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, {
        transaction: {
          TransactionType: 'Payment',
          Account: XRPL_ACCOUNT,
          Destination: XRPL_DESTINATION,
          Amount: '1000000',
        },
      }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(xrplSigner.signCallCount).toBe(0);
  });

  it('signs the transaction that matches the action exactly', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy);
    const grant = await wallet.authorize(action);

    // Fee, Sequence and LastLedgerSequence are what an autofill supplies and
    // are mandatory at the signing boundary (FLARE-RT-001); see
    // `xrpl-envelope.test.ts` for the bounds on each.
    await wallet.signXrplTransaction(grant, {
      transaction: {
        TransactionType: 'Payment',
        Account: XRPL_ACCOUNT,
        Destination: XRPL_DESTINATION,
        Amount: '1000000',
        Memos: [{ Memo: { MemoData: `AB00${'00'.repeat(8)}${'11'.repeat(32)}` } }],
        Fee: '12',
        Sequence: 42,
        LastLedgerSequence: 5_000_020,
      },
    });
    expect(xrplSigner.signCallCount).toBe(1);
  });
});

// ---------------------------------------------------------------- B3-05 ---

describe('B3-05: FAsset native collateral is accounted', () => {
  const fassetAction = (value: string) => ({
    type: 'fasset_reserve_collateral' as const,
    domain: 'evm' as const,
    network: 'coston2' as const,
    chainId: 114,
    assetManager: ASSET_MANAGER,
    fAsset: FASSET,
    lots: '0',
    amount: '0',
    signature: 'reserveCollateral(uint256)',
    selector: '0x12345678' as const,
    data: '0x12345678' as const,
    value,
  });

  it('reserves the attached native collateral, not just the fAsset units', async () => {
    const { wallet, store } = buildHarness(basePolicy());
    const grant = await wallet.authorize(fassetAction('1000000000000000000'));

    const spend = await store.listSpend();
    const native = spend.find((record) => record.assetKey === 'coston2:native');
    expect(native, 'the native collateral must appear in the spend ledger').toBeDefined();
    expect(native?.assetAmount).toBe('1000000000000000000');
    expect(grant.spendId).toBeDefined();
  });

  it('denies when the native collateral breaches the per-transaction limit', async () => {
    const { wallet, evmSigner } = buildHarness(
      basePolicy({ spending: { perTransactionUsd: '0.5', perAsset: {} } }),
    );

    // 1 C2FLR is priced at $1 by the harness, so this is $1 against a $0.50 cap.
    await expect(wallet.authorize(fassetAction('1000000000000000000'))).rejects.toBeInstanceOf(
      PolicyDeniedError,
    );
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('leaves a zero-collateral action with a single reservation', async () => {
    const { wallet, store } = buildHarness(basePolicy());
    await wallet.authorize(fassetAction('0'));

    const spend = await store.listSpend();
    expect(spend).toHaveLength(1);
  });
});

// ------------------------------------------------- regression on the fix ---

describe('B3-03 fix: the authorization window is derived, not recomputed', () => {
  it('signs even when the clock advances between building and signing', async () => {
    const { wallet, evmSigner, clock } = buildHarness(basePolicy());
    const grant = await wallet.authorize(x402Action());

    // The x402 client builds the action and the authorization at different
    // moments. If `validBefore` were recomputed from the clock rather than
    // derived from the action, a single second of drift would make the binding
    // check reject a legitimate payment.
    clock.advance(3_000);

    await wallet.signTypedData(grant, typedDataRequest());
    expect(evmSigner.signCallCount).toBe(1);
  });
});

// --------------------------------------------------- B3-02 residual close ---

describe('B3-02 residual: the fee ceiling cannot be skipped by omission', () => {
  it('refuses an EVM request that omits gas', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    // Previously the ceiling was only applied to fields that were present, so
    // omitting them skipped it entirely. A bound that can be opted out of by
    // leaving a field blank is not a bound.
    await expect(
      wallet.signEvmTransaction(grant, { to: BOB, value: 1n, chainId: 114, maxFeePerGas: 1n }),
    ).rejects.toThrow(/gas/i);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses an EVM request that omits maxFeePerGas', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    await expect(
      wallet.signEvmTransaction(grant, { to: BOB, value: 1n, chainId: 114, gas: 21_000n }),
    ).rejects.toThrow(/maxFeePerGas/i);
    expect(evmSigner.signCallCount).toBe(0);
  });
});
