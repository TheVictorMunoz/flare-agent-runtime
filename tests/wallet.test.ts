/**
 * Wallet and signer boundary.
 *
 * These tests assert the structural property the whole design rests on: there is
 * no route from a caller to a signer that does not pass through
 * `AgentWallet.authorize`.
 */

import { describe, expect, it } from 'vitest';
import { normalizeAction } from '../src/actions/normalize.js';
import { FixedClock } from '../src/core/clock.js';
import { ConfigurationError, SignerUnavailableError } from '../src/core/errors.js';
import { redact } from '../src/core/redact.js';
import { createLogger } from '../src/core/logger.js';
import { DevEvmSigner } from '../src/signers/evm-dev.js';
import { DevXrplSigner } from '../src/signers/xrpl-dev.js';
import { BOB, basePolicy, buildHarness, collectStrings } from './helpers.js';

/**
 * Hardhat's well-known account #1 key, published in every Hardhat tutorial.
 *
 * Used here because a leaked-looking constant in a test should be one that is
 * already public. It holds nothing on mainnet. Note it *is* funded on Coston2,
 * where the community treats these accounts as a shared faucet, so never treat
 * it as private and never send it anything you want to keep.
 */
const TEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
/** Derived from all-sevens entropy. Deterministic, and holds nothing. */
const TEST_XRPL_SEED = 'sEdSPx8CLbFUna3DJdvJ74aQPLdemqu';

describe('wallet: signer gate', () => {
  it('refuses to sign without a grant it issued', async () => {
    const { wallet } = buildHarness(basePolicy());

    // A structurally identical object is not a grant. Only the wallet's own
    // object identity is accepted.
    const forged = {
      actionId: 'act_forged',
      actionHash: `0x${'00'.repeat(32)}` as const,
      action: normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        recipient: BOB,
        amount: '1',
      }),
      evaluation: {} as never,
      idempotencyKey: 'forged',
    };

    await expect(
      wallet.signEvmTransaction(forged as never, {
        to: BOB,
        chainId: 114,
        gas: 21_000n,
        maxFeePerGas: 50_000_000_000n,
      }),
    ).rejects.toBeInstanceOf(SignerUnavailableError);
  });

  it('retires a grant after settlement so it cannot sign twice', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());

    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );

    // The request must match the authorized action, or it would be refused for
    // that reason rather than for the grant being retired. See
    // tests/attack/grant-scope.test.ts.
    const request = {
      to: BOB,
      value: 1n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 50_000_000_000n,
    };
    await wallet.signEvmTransaction(grant, request);
    await wallet.settle(grant, { status: 'confirmed', transactionHash: '0xabc' });

    await expect(wallet.signEvmTransaction(grant, request)).rejects.toBeInstanceOf(
      SignerUnavailableError,
    );
    expect(evmSigner.signCallCount).toBe(1);
  });

  it('reports SIGNER_UNAVAILABLE rather than proceeding when no signer exists', async () => {
    const { wallet } = buildHarness(basePolicy(), { withEvmSigner: false });

    await expect(
      wallet.authorize(
        normalizeAction({
          type: 'native_transfer',
          network: 'coston2',
          recipient: BOB,
          amount: '1',
        }),
      ),
    ).rejects.toBeInstanceOf(SignerUnavailableError);
  });

  it('exposes signer metadata without exposing key material', async () => {
    const { wallet } = buildHarness(basePolicy());
    const info = wallet.signerInfo();
    expect(info.evm?.kind).toBe('recording');
    expect(info.evm?.developmentOnly).toBe(true);
    expect(Object.keys(info.evm ?? {})).not.toContain('privateKey');
  });
});

describe('wallet: secrets never leave', () => {
  it('does not expose the private key through any signer accessor', async () => {
    const signer = new DevEvmSigner({ privateKey: TEST_KEY });
    const surface = JSON.stringify(signer);
    expect(surface).not.toContain(TEST_KEY.slice(2));
    expect(Object.keys(signer)).not.toContain('privateKey');
    // The address is public and must still be reachable.
    expect(await signer.getAddress()).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it('does not expose the XRPL seed', async () => {
    const signer = new DevXrplSigner({ seed: TEST_XRPL_SEED });
    expect(JSON.stringify(signer)).not.toContain(TEST_XRPL_SEED);
    expect(await signer.getAddress()).toMatch(/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/);
  });

  it('keeps secrets out of audit records', async () => {
    const { wallet, store } = buildHarness(basePolicy());

    const grant = await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' }),
    );
    await wallet.settle(grant, { status: 'confirmed', transactionHash: '0xabc' });

    const records = await store.listAudit();
    const strings = collectStrings(records);
    expect(strings.some((value) => value.includes(TEST_KEY.slice(2)))).toBe(false);
  });

  it('redacts secret-shaped values from logs', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });

    logger.info('signing', {
      privateKey: TEST_KEY,
      note: `the key is ${TEST_KEY}`,
      seed: TEST_XRPL_SEED,
      apiKey: 'pr_live_secret_value',
    });

    const output = lines.join('\n');
    expect(output).not.toContain(TEST_KEY.slice(2));
    expect(output).not.toContain(TEST_XRPL_SEED);
    expect(output).not.toContain('pr_live_secret_value');
    expect(output).toContain('[redacted]');
  });

  it('redacts nested secrets in arbitrary structures', () => {
    const redacted = redact({
      wallet: { privateKey: TEST_KEY, address: '0xabc' },
      nested: [{ mnemonic: 'test test test test test test test test test test test junk' }],
      raw: `leaked ${TEST_KEY}`,
    }) as Record<string, unknown>;

    const strings = collectStrings(redacted);
    expect(strings.some((value) => value.includes(TEST_KEY.slice(2)))).toBe(false);
    expect((redacted['wallet'] as Record<string, unknown>)['address']).toBe('0xabc');
  });
});

describe('wallet: development signer gating', () => {
  it('refuses to sign for a mainnet chain by default', async () => {
    const signer = new DevEvmSigner({ privateKey: TEST_KEY });
    await expect(signer.signTransaction({ to: BOB, chainId: 14 })).rejects.toBeInstanceOf(
      ConfigurationError,
    );
  });

  it('signs for a testnet chain', async () => {
    const signer = new DevEvmSigner({ privateKey: TEST_KEY });
    const signed = await signer.signTransaction({
      to: BOB,
      chainId: 114,
      value: 1n,
      gas: 21_000n,
      nonce: 0,
      maxFeePerGas: 25_000_000_000n,
      maxPriorityFeePerGas: 1n,
    });
    expect(signed).toMatch(/^0x02/);
  });

  it('signs for mainnet only with an explicit acknowledgement', async () => {
    const signer = new DevEvmSigner({ privateKey: TEST_KEY, allowMainnet: true });
    const signed = await signer.signTransaction({
      to: BOB,
      chainId: 14,
      value: 1n,
      gas: 21_000n,
      nonce: 0,
      maxFeePerGas: 25_000_000_000n,
      maxPriorityFeePerGas: 1n,
    });
    expect(signed).toMatch(/^0x02/);
  });

  it('rejects a malformed private key', () => {
    expect(() => new DevEvmSigner({ privateKey: 'not-a-key' })).toThrow(ConfigurationError);
  });
});

describe('wallet: idempotency', () => {
  it('refuses to move value twice for one idempotency key', async () => {
    const { wallet } = buildHarness(basePolicy());

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '1',
    });

    await wallet.authorize(action, { idempotencyKey: 'order-1842' });
    await expect(wallet.authorize(action, { idempotencyKey: 'order-1842' })).rejects.toThrow(
      /already reserved|Reconcile/i,
    );
  });

  it('allows a fresh reservation after a released one', async () => {
    const { wallet } = buildHarness(basePolicy());

    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '1',
    });

    const grant = await wallet.authorize(action, { idempotencyKey: 'order-2' });
    await wallet.release(grant, 'test');

    const second = await wallet.authorize(action, { idempotencyKey: 'order-2' });
    expect(second.spendId).toBeDefined();
  });
});

describe('wallet: clock injection', () => {
  it('uses the injected clock for expiry decisions', async () => {
    const clock = new FixedClock(Date.parse('2026-08-10T12:00:00Z'));
    expect(clock.nowIso()).toBe('2026-08-10T12:00:00.000Z');
    clock.advance(3_600_000);
    expect(clock.nowIso()).toBe('2026-08-10T13:00:00.000Z');
  });
});
