import { describe, expect, it } from 'vitest';
import { normalizeAction } from '../../src/actions/normalize.js';
import { ALICE, BOB, MALLORY, USDT0, basePolicy, buildHarness } from '../helpers.js';

const XRPL_ACCOUNT = 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC';
const XRPL_DESTINATION = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
const ASSET_MANAGER = '0x5555555555555555555555555555555555555555' as const;
const FASSET = '0x6666666666666666666666666666666666666666' as const;
const FASSET_DATA = '0x12345678' as const;

/**
 * B3 adversarial probes, from the independent review on 2026-08-10.
 *
 * These were written as proof-of-concept *exploits* and passed against the
 * pre-remediation wallet. They have been inverted in place: each now asserts
 * that the attack is refused. The original exploit each one performed is
 * recorded in its comment, so the file remains evidence of what was possible as
 * well as a regression guard.
 *
 * Findings and remediation status: `docs/reviews/b3-findings.md`.
 */
describe('attack: EVM request fields outside the grant scope', () => {
  // B3-02: previously signed a request carrying an attacker-chosen nonce, gas
  // limit and fee caps, none of which were bound or bounded.
  it('refuses attacker-chosen fee fields (was B3-02)', async () => {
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
    ).rejects.toThrow(/gas policy/i);
    expect(evmSigner.signCallCount).toBe(0);
  });
});

describe('attack: XRPL fields outside the grant scope', () => {
  // B3-04: previously signed a payment whose destination tag and Smart Account
  // instruction memo differed from the authorized action.
  it('refuses a changed destination tag and memo (was B3-04)', async () => {
    const { wallet, xrplSigner } = buildHarness(
      basePolicy({
        xrpl: {
          enabled: true,
          maxAmountXrp: '100',
          allowedDestinations: [XRPL_DESTINATION],
          blockedDestinations: [],
          requireSmartAccountDestination: false,
          allowedNetworks: ['testnet'],
        },
      }),
    );
    const grant = await wallet.authorize({
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: 'testnet',
      account: XRPL_ACCOUNT,
      destination: XRPL_DESTINATION,
      amountDrops: '1000000',
      memos: [{ data: 'AB00' + '00'.repeat(8) + '11'.repeat(32) }],
    });
    await expect(
      wallet.signXrplTransaction(grant, {
        transaction: {
          TransactionType: 'Payment',
          Account: XRPL_ACCOUNT,
          Destination: XRPL_DESTINATION,
          Amount: '1000000',
          DestinationTag: 999,
          Memos: [{ Memo: { MemoData: 'FF' + '22'.repeat(64) } }],
        },
      }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(xrplSigner.signCallCount).toBe(0);
  });
});

describe('attack: x402 typed-data fields outside the grant scope', () => {
  // B3-03: previously signed EIP-712 data under an attacker-chosen domain with
  // an attacker-chosen validity window and nonce.
  it('refuses an altered domain and validity window (was B3-03)', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize({
      type: 'x402_payment',
      domain: 'http',
      caip2: 'eip155:114',
      chainId: 114,
      network: 'coston2',
      scheme: 'exact',
      token: USDT0,
      amount: '1000',
      payTo: BOB,
      endpoint: 'https://pay.example/resource',
      domainName: 'pay.example',
      validUntil: 1_786_366_800,
      // The authorized domain. The request below tries to swap it.
      eip712Name: 'USD₮0',
      eip712Version: '1',
    });
    await expect(
      wallet.signTypedData(grant, {
        domain: {
          name: 'ATTACKER_DOMAIN',
          version: '999',
          chainId: 114,
          verifyingContract: USDT0,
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
          to: BOB,
          value: '1000',
          validAfter: 999_999_999n,
          validBefore: 9_999_999_999n,
          nonce: `0x${'ff'.repeat(32)}`,
        },
      }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(evmSigner.signCallCount).toBe(0);
  });
});

describe('attack: FAsset native value accounting', () => {
  // B3-05: previously the fAsset record was the only reservation, so nonzero
  // native collateral was signed without appearing in the ledger at all.
  it('records the native collateral alongside the fAsset units (was B3-05)', async () => {
    const { wallet, store, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize({
      type: 'fasset_reserve_collateral',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      assetManager: ASSET_MANAGER,
      fAsset: FASSET,
      lots: '0',
      amount: '0',
      signature: 'reserveCollateral(uint256)',
      selector: '0x12345678',
      data: FASSET_DATA,
      value: '1000000000000000000',
    });
    const spend = grant.spendId ? await store.getSpend(grant.spendId) : undefined;
    expect(spend?.assetAmount).toBe('0');
    expect(spend?.assetKey).toBe(`coston2:${FASSET.toLowerCase()}`);

    // The attached native collateral now has its own ledger entry.
    const native = (await store.listSpend()).find((r) => r.assetKey === 'coston2:native');
    expect(native?.assetAmount).toBe('1000000000000000000');
    await wallet.signEvmTransaction(grant, {
      to: ASSET_MANAGER,
      data: FASSET_DATA,
      value: 1_000_000_000_000_000_000n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    });
    expect(evmSigner.signCallCount).toBe(1);
  });
});

describe('attack: explicit sender mismatch is not silently accepted', () => {
  it('documents that the public request has no sender field to bind', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        from: ALICE,
        recipient: MALLORY,
        amount: '1',
      }),
    );
    await wallet.signEvmTransaction(grant, {
      to: MALLORY,
      value: 1n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    });
    expect(await wallet.evmAddress()).toBe(ALICE);
    expect(evmSigner.signCallCount).toBe(1);
  });
});

describe('attack: grant lifetime and signer encapsulation', () => {
  // B3-01: previously signed twice under one grant with distinct nonces.
  it('refuses a second signature under one grant (was B3-01)', async () => {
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
    expect(evmSigner.transactionCalls.map((request) => request.nonce)).toEqual([1]);
  });

  it('does not expose an EVM signer through ordinary reflection or serialization', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const publicValues = [
      Object.getOwnPropertyNames(wallet),
      Reflect.ownKeys(wallet).map(String),
      Object.entries(wallet),
      JSON.stringify(wallet),
      { ...wallet },
    ];

    expect(publicValues.flat(Infinity)).not.toContain(evmSigner);
    expect(JSON.stringify(publicValues)).not.toContain('transactionCalls');
  });

  it('rejects a structural forgery of a grant object', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    const forged = { ...grant };

    await expect(
      wallet.signEvmTransaction(forged, {
        to: BOB,
        value: 1n,
        chainId: 114,
        gas: 21_000n,
        maxFeePerGas: 50_000_000_000n,
      }),
    ).rejects.toThrow(/without a valid authorization grant/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('retires a grant after release so it cannot subsequently sign', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    await wallet.release(grant, 'attack probe');

    await expect(
      wallet.signEvmTransaction(grant, {
        to: BOB,
        value: 1n,
        chainId: 114,
        gas: 21_000n,
        maxFeePerGas: 50_000_000_000n,
      }),
    ).rejects.toThrow(/without a valid authorization grant/);
    expect(evmSigner.signCallCount).toBe(0);
  });
});
