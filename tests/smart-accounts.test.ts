/**
 * Smart Accounts and XRPL.
 *
 * Covers instruction encoding against fixtures, that XRP movement is policed
 * like any other value movement, that prepare-only works with no signer at all,
 * and that the signer path still goes through policy first.
 */

import { describe, expect, it } from 'vitest';
import { keccak256 } from 'viem';
import type { XrplPaymentAction } from '../src/actions/types.js';
import { PolicyDeniedError, SignerUnavailableError } from '../src/core/errors.js';
import type { Address, Hex } from '../src/core/types.js';
import {
  MEMO_OPCODE,
  encodeInstructionMemo,
  encodePackedUserOperation,
  userOperationHash,
  type PackedUserOperation,
} from '../src/smart-accounts/index.js';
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

  it('builds a 0xFE memo carrying the operation hash', () => {
    const memo = encodeInstructionMemo({
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
      userOperation: FIXTURE_USER_OP,
    });

    expect(memo.opcode).toBe('0xFE');
    expect(memo.memoData.startsWith('FE')).toBe(true);
    // One opcode byte plus a 32-byte hash.
    expect(memo.memoData).toHaveLength(2 + 64);
    expect(`0x${memo.memoData.slice(2).toLowerCase()}`).toBe(userOperationHash(FIXTURE_USER_OP));
  });

  it('builds a 0xFF memo carrying the operation inline', () => {
    const memo = encodeInstructionMemo({
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_INLINE,
      userOperation: FIXTURE_USER_OP,
    });

    expect(memo.opcode).toBe('0xFF');
    expect(memo.memoData.startsWith('FF')).toBe(true);
    const inline = `0x${memo.memoData.slice(2).toLowerCase()}`;
    expect(inline).toBe(encodePackedUserOperation(FIXTURE_USER_OP).toLowerCase());
  });

  it('accepts a pre-computed hash for a 0xFE instruction', () => {
    const hash = `0x${'ab'.repeat(32)}` as Hex;
    const memo = encodeInstructionMemo({
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
      userOperationHash: hash,
    });
    expect(memo.memoData).toBe(`FE${'AB'.repeat(32)}`);
  });

  it('refuses a 0xFF instruction with nothing to inline', () => {
    expect(() => encodeInstructionMemo({ opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_INLINE })).toThrow(
      /needs a userOperation/,
    );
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

  it('requires a registered provider wallet when policy demands it', async () => {
    const { wallet } = buildHarness(
      xrplPolicy({ allowedDestinations: [], requireSmartAccountDestination: true }),
    );

    const denied = await wallet.evaluate(xrplPayment({ destination: OTHER_XRPL }), {
      smartAccountProviderWallets: [PROVIDER_WALLET],
    });
    expect(denied.decision).toBe('DENY');
    expect(denied.reasons.join(' ')).toContain('registered Smart Account provider wallet');

    const allowed = await wallet.evaluate(xrplPayment(), {
      smartAccountProviderWallets: [PROVIDER_WALLET],
    });
    expect(allowed.decision).toBe('ALLOW');
  });

  it('fails closed when the provider wallet list cannot be read', async () => {
    const { wallet } = buildHarness(
      xrplPolicy({ allowedDestinations: [], requireSmartAccountDestination: true }),
    );
    // No provider list supplied, e.g. the RPC read failed.
    const evaluation = await wallet.evaluate(xrplPayment());
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toContain('provider wallet list is unavailable');
  });

  it('enforces a cumulative daily XRP limit', async () => {
    const { wallet } = buildHarness(xrplPolicy({ dailyAmountXrp: '15' }));

    await wallet.authorize(xrplPayment({ idempotencyKey: 'xrp-1' }));
    // A second 10 XRP payment would take the day to 20 against a 15 cap.
    await expect(wallet.authorize(xrplPayment({ idempotencyKey: 'xrp-2' }))).rejects.toThrow(
      /dailyAmountXrp/,
    );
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
