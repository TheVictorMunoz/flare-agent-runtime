/**
 * Regression tests for the grant-scope bypass.
 *
 * Found on 2026-08-10 while preparing the B3 adversarial review: `assertGrant`
 * checked that a grant was live but never that the request being signed was the
 * action the grant authorised. A grant obtained for a trivial allowed transfer
 * was therefore a bearer token to sign an arbitrary transaction: policy
 * evaluated action A while the signer produced a signature over transaction B.
 *
 * These tests assert the bypass stays closed. They belong in `tests/attack/`
 * with any further proof-of-concept work.
 */

import { describe, expect, it } from 'vitest';
import { normalizeAction } from '../../src/actions/normalize.js';
import { SignerUnavailableError } from '../../src/core/errors.js';
import { ALICE, BOB, MALLORY, VAULT, basePolicy, buildHarness } from '../helpers.js';

const ONE = '1000000000000000000';

describe('attack: a grant must not authorise a different transaction', () => {
  it('refuses to sign a transfer to a different recipient', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());

    // A perfectly ordinary, allowed action.
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    // Same grant, entirely different transaction.
    await expect(
      wallet.signEvmTransaction(grant, {
        to: MALLORY,
        value: 10n ** 21n,
        chainId: 114,
        gas: 21_000n,
        maxFeePerGas: 50_000_000_000n,
      }),
    ).rejects.toBeInstanceOf(SignerUnavailableError);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses to sign a larger value than was authorized', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    await expect(
      wallet.signEvmTransaction(grant, {
        to: BOB,
        value: BigInt(ONE),
        chainId: 114,
        gas: 21_000n,
        maxFeePerGas: 50_000_000_000n,
      }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses to attach calldata that was never evaluated', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    await expect(
      wallet.signEvmTransaction(grant, {
        to: BOB,
        value: 1n,
        chainId: 114,
        // Smuggling an ERC-20 transfer into a "native transfer" grant.
        data: '0xa9059cbb',
      }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses to sign for a different chain', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    await expect(
      wallet.signEvmTransaction(grant, { to: BOB, value: 1n, chainId: 14 }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('refuses to redirect an authorized contract call to another contract', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const action = normalizeAction({
      type: 'contract_call',
      network: 'coston2',
      contract: VAULT,
      abi: ['function deposit(uint256 assets, address receiver) returns (uint256)'],
      functionName: 'deposit',
      args: [1n, ALICE],
    });
    const grant = await wallet.authorize(action, { selfEvmAddress: ALICE });

    await expect(
      wallet.signEvmTransaction(grant, {
        to: MALLORY,
        data: action.data,
        value: 0n,
        chainId: 114,
        gas: 21_000n,
        maxFeePerGas: 50_000_000_000n,
      }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('still signs the transaction that was actually authorized', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '5' }),
    );

    await wallet.signEvmTransaction(grant, {
      to: BOB,
      value: 5n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    });
    expect(evmSigner.signCallCount).toBe(1);
  });
});

describe('attack: typed-data signing is scoped to the payment', () => {
  it('refuses typed data when the grant is not an x402 payment', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    await expect(
      wallet.signTypedData(grant, {
        domain: { name: 'X', version: '1', chainId: 114, verifyingContract: VAULT },
        types: { TransferWithAuthorization: [{ name: 'to', type: 'address' }] },
        primaryType: 'TransferWithAuthorization',
        message: { to: MALLORY, value: '999999' },
      }),
    ).rejects.toThrow(/only authorised for x402 payments/);
    expect(evmSigner.signCallCount).toBe(0);
  });
});

describe('attack: XRPL signing is scoped to the payment', () => {
  it('refuses an XRPL transaction with a different destination', async () => {
    const { wallet, xrplSigner } = buildHarness(
      basePolicy({
        xrpl: {
          enabled: true,
          maxAmountXrp: '100',
          allowedDestinations: ['rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh'],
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
      account: 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC',
      destination: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
      amountDrops: '1000000',
    });

    await expect(
      wallet.signXrplTransaction(grant, {
        transaction: {
          TransactionType: 'Payment',
          Account: 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC',
          Destination: 'rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq',
          Amount: '99000000',
        },
      }),
    ).rejects.toThrow(/does not match the authorized action/);
    expect(xrplSigner.signCallCount).toBe(0);
  });
});
