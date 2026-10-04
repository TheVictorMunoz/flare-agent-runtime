/**
 * Independent remediation-review PoCs for B3, 2026-08-11.
 *
 * These tests intentionally PASS when the documented remediation remains
 * bypassable or leaves the spend ledger inconsistent. They use only the
 * deterministic in-memory harness and recording signers: no key, RPC, faucet,
 * deployment, or network interaction is involved.
 */

import { describe, expect, it } from 'vitest';
import { BOB, USDT0, basePolicy, buildHarness } from '../helpers.js';

const XRPL_ACCOUNT = 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC';
const XRPL_DESTINATION = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
const ASSET_MANAGER = '0x5555555555555555555555555555555555555555' as const;
const FASSET = '0x6666666666666666666666666666666666666666' as const;
const VALID_UNTIL = Math.floor(Date.parse('2026-08-10T13:00:00Z') / 1000);

function x402ActionWithoutDomain() {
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
  };
}

function matchingTypedData(overrides: { name?: string; version?: string } = {}) {
  return {
    domain: {
      name: overrides.name ?? 'ATTACKER_DOMAIN',
      version: overrides.version ?? '999',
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
      from: '0x1111111111111111111111111111111111111111',
      to: BOB,
      value: '1000',
      validAfter: '0',
      validBefore: String(VALID_UNTIL),
      nonce: `0x${'ab'.repeat(32)}`,
    },
  };
}

function fassetAction() {
  return {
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
    value: '1000000000000000000',
  };
}

/**
 * Independent remediation review, 2026-08-11.
 *
 * These were written as proof-of-concept exploits against the first round of B3
 * fixes and passed at the time. All four defects were then fixed; each case has
 * been inverted in place to assert the attack is refused, with the original
 * exploit recorded in its comment.
 */
describe('B3 remediation review PoCs', () => {
  // Previously: one mismatched request consumed the grant, so the legitimate
  // request could never sign. Validation now runs before consumption.
  it('B3-01: an invalid request does not burn the grant', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize({
      type: 'native_transfer',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      recipient: BOB,
      amount: '1',
    });

    await expect(
      wallet.signEvmTransaction(grant, {
        to: '0x3333333333333333333333333333333333333333',
        value: 1n,
        chainId: 114,
        gas: 21_000n,
        maxFeePerGas: 50_000_000_000n,
      }),
    ).rejects.toThrow(/does not match/);

    // The grant survived the rejection and still authorises its own action.
    await wallet.signEvmTransaction(grant, {
      to: BOB,
      value: 1n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    });
    expect(evmSigner.signCallCount).toBe(1);
  });

  // Previously: eip712Name/Version were optional, so a directly built action
  // skipped the domain check. They are now required at signing.
  it('B3-03: an action without a declared EIP-712 domain cannot sign', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    const grant = await wallet.authorize(x402ActionWithoutDomain());

    await expect(wallet.signTypedData(grant, matchingTypedData())).rejects.toThrow(
      /does not declare its EIP-712 domain/,
    );
    expect(evmSigner.signCallCount).toBe(0);
  });

  // Previously: only MemoData was compared, leaving type and format free.
  it('B3-04: MemoType and MemoFormat are bound to the action', async () => {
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
    const memoData = `FE00${'00'.repeat(8)}${'11'.repeat(32)}`;
    const grant = await wallet.authorize({
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: 'testnet',
      account: XRPL_ACCOUNT,
      destination: XRPL_DESTINATION,
      amountDrops: '1000000',
      memos: [{ type: 'authorized-type', format: 'authorized-format', data: memoData }],
    });

    await expect(
      wallet.signXrplTransaction(grant, {
        transaction: {
          TransactionType: 'Payment',
          Account: XRPL_ACCOUNT,
          Destination: XRPL_DESTINATION,
          Amount: '1000000',
          Memos: [
            {
              Memo: {
                MemoType: 'attacker-type',
                MemoFormat: 'attacker-format',
                MemoData: memoData,
              },
            },
          ],
        },
      }),
    ).rejects.toThrow(/does not match the authorized action/);

    expect(xrplSigner.signCallCount).toBe(0);
  });

  // Previously: only the primary spendId was tracked, so the native hold stayed
  // reserved after settlement and silently consumed future budget.
  it('B3-05: settlement releases the attached native reservation', async () => {
    const { wallet, store } = buildHarness(basePolicy());
    const grant = await wallet.authorize(fassetAction());

    await wallet.signEvmTransaction(grant, {
      to: ASSET_MANAGER,
      data: '0x12345678',
      value: 1_000_000_000_000_000_000n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    });
    await wallet.markSubmitted(grant, '0xabc');
    await wallet.settle(grant, { status: 'confirmed', transactionHash: '0xabc' });

    const spend = await store.listSpend();
    expect(spend.find((record) => record.assetKey === `coston2:${FASSET}`)?.state).toBe(
      'confirmed',
    );
    expect(spend.find((record) => record.assetKey === 'coston2:native')?.state).toBe('confirmed');
  });

  // Previously: release() left the native hold reserved.
  it('B3-05: release also releases the attached native reservation', async () => {
    const { wallet, store } = buildHarness(basePolicy());
    const grant = await wallet.authorize(fassetAction());

    await wallet.release(grant, 'review PoC');

    const spend = await store.listSpend();
    expect(spend.find((record) => record.assetKey === `coston2:${FASSET}`)?.state).toBe('released');
    expect(spend.find((record) => record.assetKey === 'coston2:native')?.state).toBe('released');
  });
});
