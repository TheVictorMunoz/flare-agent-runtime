/**
 * Live EVM execution on Coston2: the full path, for real.
 *
 * Opt in with `LIVE_COSTON2_EXECUTE_TESTS=true`. This signs and broadcasts real
 * transactions on Coston2. The coins are worthless testnet C2FLR, but the
 * transactions are genuine and the results are checked by reading the chain
 * rather than by trusting this repository's own mocks.
 *
 * Funding: set `FLARE_AGENT_EVM_PRIVATE_KEY` to a funded Coston2 account, or let
 * the test fall back to `.flare-agent/coston2-test-key`. If neither is present
 * the suite skips rather than failing.
 *
 * This suite closes item B2 of `docs/reviews/pre-trust-review.md`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createPublicClient, formatEther, http, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  ApprovalRequiredError,
  PolicyDeniedError,
  ReconciliationRequiredError,
} from '../../src/core/errors.js';
import { parsePolicy } from '../../src/policy/schema.js';
import { DevEvmSigner } from '../../src/signers/evm-dev.js';
import { FLARE_NETWORKS } from '../../src/flare/chains.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import type { Address } from '../../src/core/types.js';

const KEY_FILE = '.flare-agent/coston2-test-key';
const privateKey = (process.env['FLARE_AGENT_EVM_PRIVATE_KEY'] ??
  (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, 'utf8').trim() : undefined)) as
  `0x${string}` | undefined;

const enabled = process.env['LIVE_COSTON2_EXECUTE_TESTS'] === 'true' && Boolean(privateKey);
const suite = enabled ? describe : describe.skip;

/** WNat is the canonical wrapped-native contract, resolved from the registry. */
const WNAT_ABI = parseAbi([
  'function deposit() payable',
  'function withdraw(uint256 amount)',
  'function balanceOf(address owner) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
]);

/**
 * A fresh recipient per run.
 *
 * Coston2 is a shared network: asserting a balance delta against a well-known
 * burn address measures everyone's traffic, not just this test's. An address
 * nobody else has ever seen makes the assertion sound.
 */
const SINK: Address = privateKeyToAccount(generatePrivateKey()).address;

suite('live: Coston2 signed execution', () => {
  let runtime: FlareAgentRuntime;
  let self: Address;
  let wnat: Address;
  const pub = createPublicClient({
    chain: FLARE_NETWORKS.coston2.chain,
    transport: http(FLARE_NETWORKS.coston2.defaultRpcUrl),
  });

  beforeAll(async () => {
    self = privateKeyToAccount(privateKey as `0x${string}`).address;

    const bootstrap = await createFlareAgentRuntime({
      network: 'coston2',
      logLevel: 'silent',
      store: { kind: 'memory' },
      policy: parsePolicy({ agent: { name: 'bootstrap' }, networks: ['coston2'] }),
    });
    wnat = await bootstrap.flare.registry.address('WNat');
    await bootstrap.close();

    runtime = await createFlareAgentRuntime({
      network: 'coston2',
      logLevel: 'silent',
      store: { kind: 'memory' },
      evmSigner: new DevEvmSigner({ privateKey: privateKey as string }),
      // C2FLR has no market price. Pinning it makes the USD limits legible and
      // keeps the test independent of the live FTSO feed.
      staticPrices: { 'coston2:native': '1', [wnat.toLowerCase()]: '1' },
      policy: parsePolicy({
        agent: { name: 'live-evm' },
        networks: ['coston2'],
        spending: { perTransactionUsd: '2', dailyUsd: '10', perAsset: {} },
        contracts: {
          default: 'deny',
          allow: [{ address: wnat, methods: ['deposit()', 'transfer(address,uint256)'] }],
          block: [],
          allowUndecodable: false,
        },
        approval: {
          requiredAboveUsd: '1.5',
          requiredAboveUnits: {},
          requireForActionTypes: [],
          expiryMinutes: 30,
          requireWhenUnpriced: false,
        },
        simulation: { requireForEvmWrites: true, allowFailureOverride: false },
      }),
    });

    const balance = await pub.getBalance({ address: self });
    if (balance < 3_000_000_000_000_000_000n) {
      throw new Error(
        `Coston2 account ${self} holds ${formatEther(balance)} C2FLR; the suite needs at least 3.`,
      );
    }
  }, 120_000);

  afterAll(async () => {
    await runtime?.close();
  });

  it('denies an over-limit transfer before reaching the signer', async () => {
    await expect(
      runtime.execute(
        {
          type: 'native_transfer',
          network: 'coston2',
          recipient: SINK,
          amount: '3000000000000000000', // $3 against a $2 cap
        },
        { idempotencyKey: 'evm-over' },
      ),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
  }, 60_000);

  it('denies a contract call whose selector is not allowlisted', async () => {
    // WNat is allowlisted, but only deposit() and transfer(). withdraw is not.
    await expect(
      runtime.execute(
        {
          type: 'contract_call',
          network: 'coston2',
          contract: wnat,
          abi: ['function withdraw(uint256 amount)'],
          functionName: 'withdraw',
          args: [1n],
        },
        { idempotencyKey: 'evm-selector' },
      ),
    ).rejects.toThrow(/is not allowed on contract/);
  }, 60_000);

  it('blocks execution when simulation fails', async () => {
    // Transferring more WNat than is held reverts; policy requires simulation.
    await expect(
      runtime.execute(
        {
          type: 'contract_call',
          network: 'coston2',
          contract: wnat,
          abi: ['function transfer(address to, uint256 amount) returns (bool)'],
          functionName: 'transfer',
          args: [SINK, 10n ** 30n],
        },
        { idempotencyKey: 'evm-revert' },
      ),
    ).rejects.toThrow(/simulation failed/i);
  }, 60_000);

  it('signs, broadcasts and confirms a native transfer', async () => {
    const before = await pub.getBalance({ address: SINK });

    const result = await runtime.execute(
      {
        type: 'native_transfer',
        network: 'coston2',
        recipient: SINK,
        amount: '100000000000000000', // 0.1 C2FLR
      },
      { idempotencyKey: 'evm-native-1' },
    );

    expect(result.status).toBe('confirmed');
    expect(result.transactionHash).toMatch(/^0x[0-9a-f]{64}$/);

    // Verified by reading the chain, not by trusting the return value.
    const receipt = await pub.getTransactionReceipt({
      hash: result.transactionHash as `0x${string}`,
    });
    expect(receipt.status).toBe('success');
    expect(receipt.to?.toLowerCase()).toBe(SINK.toLowerCase());

    const after = await pub.getBalance({ address: SINK });
    expect(after - before).toBe(100_000_000_000_000_000n);
  }, 180_000);

  it('executes an allowlisted contract call and moves real state', async () => {
    const before = (await pub.readContract({
      address: wnat,
      abi: WNAT_ABI,
      functionName: 'balanceOf',
      args: [self],
    })) as bigint;

    const result = await runtime.execute(
      {
        type: 'contract_call',
        network: 'coston2',
        contract: wnat,
        abi: ['function deposit() payable'],
        functionName: 'deposit',
        args: [],
        value: '200000000000000000', // wrap 0.2 C2FLR
      },
      { idempotencyKey: 'evm-wrap-1' },
    );

    expect(result.status).toBe('confirmed');

    const after = (await pub.readContract({
      address: wnat,
      abi: WNAT_ABI,
      functionName: 'balanceOf',
      args: [self],
    })) as bigint;
    expect(after - before).toBe(200_000_000_000_000_000n);
  }, 180_000);

  it('executes an ERC-20 transfer of the wrapped token', async () => {
    const before = (await pub.readContract({
      address: wnat,
      abi: WNAT_ABI,
      functionName: 'balanceOf',
      args: [SINK],
    })) as bigint;

    const result = await runtime.execute(
      // An ERC-20 movement goes through token_transfer, so asset, recipient
      // and spending limits apply. The same calldata as a raw contract_call is
      // now denied (battle test T2-01).
      {
        type: 'token_transfer',
        network: 'coston2',
        token: wnat,
        recipient: SINK,
        amount: 50_000_000_000_000_000n,
      },
      { idempotencyKey: 'evm-erc20-1' },
    );

    expect(result.status).toBe('confirmed');

    const after = (await pub.readContract({
      address: wnat,
      abi: WNAT_ABI,
      functionName: 'balanceOf',
      args: [SINK],
    })) as bigint;
    expect(after - before).toBe(50_000_000_000_000_000n);
  }, 180_000);

  it('refuses to re-broadcast under an already-used idempotency key', async () => {
    await expect(
      runtime.execute(
        {
          type: 'native_transfer',
          network: 'coston2',
          recipient: SINK,
          amount: '100000000000000000',
        },
        { idempotencyKey: 'evm-native-1' },
      ),
    ).rejects.toBeInstanceOf(ReconciliationRequiredError);
  }, 60_000);

  it('stops at REQUIRE_APPROVAL, then executes the exact action once approved', async () => {
    const action = {
      type: 'native_transfer' as const,
      network: 'coston2' as const,
      recipient: SINK,
      amount: '1800000000000000000', // $1.80: over the $1.50 threshold, under the $2 cap
    };

    const raised = await runtime
      .execute(action, { idempotencyKey: 'evm-approval-1' })
      .catch((error: unknown) => error);
    expect(raised).toBeInstanceOf(ApprovalRequiredError);
    const approvalId = (raised as ApprovalRequiredError).approvalId;

    // A different recipient must not be covered by that approval.
    await runtime.owner.approvals.approve(approvalId, 'test-owner');
    await expect(
      runtime.execute(
        { ...action, recipient: '0x000000000000000000000000000000000000bEEF' },
        { approvalId, idempotencyKey: 'evm-approval-tamper' },
      ),
    ).rejects.toThrow(/action hash no longer matches/);

    const before = await pub.getBalance({ address: SINK });
    const result = await runtime.execute(action, {
      approvalId,
      idempotencyKey: 'evm-approval-2',
    });
    expect(result.status).toBe('confirmed');

    const after = await pub.getBalance({ address: SINK });
    expect(after - before).toBe(1_800_000_000_000_000_000n);

    expect((await runtime.owner.approvals.get(approvalId))?.status).toBe('consumed');
  }, 240_000);
});
