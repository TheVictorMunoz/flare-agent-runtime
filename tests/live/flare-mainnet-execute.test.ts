/**
 * Live EVM execution on Flare MAINNET. SPENDS REAL FLR.
 *
 * Opt in with both `LIVE_FLARE_MAINNET_EXECUTE_TESTS=true` and
 * `FLARE_AGENT_ALLOW_MAINNET=true`, plus `FLARE_AGENT_EVM_PRIVATE_KEY` for a
 * funded mainnet account. One run moves about 3 FLR plus gas: cents.
 *
 * The Coston2 suite (`evm-execute.test.ts`) proves the pipeline on a testnet.
 * This one proves the same pipeline on chain 14, priced by the live FTSO feed
 * rather than a pinned test price, and adds the restart case of the 2026-10-30
 * release review: an approval used on mainnet, the process restarted over the
 * same SQLite file, and the same approval presented again.
 *
 * Every result is checked by reading the chain, not the runtime's return value.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, formatEther, http, parseAbi, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  ApprovalMismatchError,
  ApprovalRequiredError,
  PolicyDeniedError,
  ReconciliationRequiredError,
} from '../../src/core/errors.js';
import { parsePolicy } from '../../src/policy/schema.js';
import { DevEvmSigner } from '../../src/signers/evm-dev.js';
import { FLARE_NETWORKS } from '../../src/flare/chains.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import type { Address } from '../../src/core/types.js';

const privateKey = process.env['FLARE_AGENT_EVM_PRIVATE_KEY'] as `0x${string}` | undefined;
const enabled =
  process.env['LIVE_FLARE_MAINNET_EXECUTE_TESTS'] === 'true' &&
  process.env['FLARE_AGENT_ALLOW_MAINNET'] === 'true' &&
  Boolean(privateKey);
const suite = enabled ? describe : describe.skip;

const WNAT_ABI = parseAbi([
  'function deposit() payable',
  'function withdraw(uint256 amount)',
  'function balanceOf(address owner) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
]);

/** A recipient nobody else has seen, so balance deltas measure only this run. */
const SINK: Address = privateKeyToAccount(generatePrivateKey()).address;

const NATIVE = parseEther('0.5');
const WRAP = parseEther('0.5');
const TOKEN = parseEther('0.25');
/** Above the approval threshold, under the per-transaction cap. */
const APPROVAL_SIZED = parseEther('2');

suite('live: Flare mainnet signed execution (SPENDS REAL FLR)', () => {
  let runtime: FlareAgentRuntime;
  let self: Address;
  let wnat: Address;
  let flrUsd: number;
  let dir: string;
  let dbPath: string;
  const pub = createPublicClient({
    chain: FLARE_NETWORKS.flare.chain,
    transport: http(FLARE_NETWORKS.flare.defaultRpcUrl),
  });

  /** Policy sized from the live FLR price: approval above 1.5 FLR, cap at 3 FLR. */
  function policy() {
    const usd = (flr: number) => (flr * flrUsd).toFixed(6);
    return parsePolicy({
      agent: { name: 'live-evm-mainnet' },
      networks: ['flare'],
      spending: { perTransactionUsd: usd(3), dailyUsd: usd(10), perAsset: {} },
      contracts: {
        default: 'deny',
        allow: [{ address: wnat, methods: ['deposit()', 'transfer(address,uint256)'] }],
        block: [],
        allowUndecodable: false,
      },
      approval: {
        requiredAboveUsd: usd(1.5),
        requiredAboveUnits: {},
        requireForActionTypes: [],
        expiryMinutes: 30,
        requireWhenUnpriced: true,
      },
      simulation: { requireForEvmWrites: true, allowFailureOverride: false },
    });
  }

  async function boot(): Promise<FlareAgentRuntime> {
    return createFlareAgentRuntime({
      network: 'flare',
      logLevel: 'silent',
      store: { kind: 'sqlite', path: dbPath },
      evmSigner: new DevEvmSigner({ privateKey: privateKey as string, allowMainnet: true }),
      // WNat is 1:1 wrapped FLR. Native FLR is priced by the live FTSO feed.
      staticPrices: { [wnat.toLowerCase()]: flrUsd.toString() },
      policy: policy(),
    });
  }

  beforeAll(async () => {
    self = privateKeyToAccount(privateKey as `0x${string}`).address;
    dir = mkdtempSync(join(tmpdir(), 'far-mainnet-'));
    dbPath = join(dir, 'runtime.db');

    const bootstrap = await createFlareAgentRuntime({
      network: 'flare',
      logLevel: 'silent',
      store: { kind: 'memory' },
      policy: parsePolicy({ agent: { name: 'bootstrap' }, networks: ['flare'] }),
    });
    wnat = await bootstrap.flare.registry.address('WNat');
    flrUsd = Number((await bootstrap.flare.ftso.getFeed('FLR/USD')).price);
    await bootstrap.close();
    expect(flrUsd).toBeGreaterThan(0);
    console.log(`  payer ${self}  sink ${SINK}  WNat ${wnat}  FLR/USD ${flrUsd}`);

    const balance = await pub.getBalance({ address: self });
    if (balance < parseEther('5')) {
      throw new Error(`Mainnet account ${self} holds ${formatEther(balance)} FLR; needs 5.`);
    }
    runtime = await boot();
  }, 120_000);

  afterAll(async () => {
    await runtime?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('denies an over-cap transfer before reaching the signer', async () => {
    await expect(
      runtime.execute(
        {
          type: 'native_transfer',
          network: 'flare',
          recipient: SINK,
          amount: parseEther('4').toString(),
        },
        { idempotencyKey: 'mn-over' },
      ),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
  }, 60_000);

  it('denies a selector that is not allowlisted on an allowlisted contract', async () => {
    await expect(
      runtime.execute(
        {
          type: 'contract_call',
          network: 'flare',
          contract: wnat,
          abi: ['function withdraw(uint256 amount)'],
          functionName: 'withdraw',
          args: [1n],
        },
        { idempotencyKey: 'mn-selector' },
      ),
    ).rejects.toThrow(/is not allowed on contract/);
  }, 60_000);

  it('signs, broadcasts and confirms a native transfer', async () => {
    const before = await pub.getBalance({ address: SINK });
    const result = await runtime.execute(
      { type: 'native_transfer', network: 'flare', recipient: SINK, amount: NATIVE.toString() },
      { idempotencyKey: 'mn-native-1' },
    );
    console.log(`  native transfer ${result.transactionHash}`);
    expect(result.status).toBe('confirmed');

    const receipt = await pub.getTransactionReceipt({
      hash: result.transactionHash as `0x${string}`,
    });
    expect(receipt.status).toBe('success');
    expect(receipt.to?.toLowerCase()).toBe(SINK.toLowerCase());
    expect((await pub.getBalance({ address: SINK })) - before).toBe(NATIVE);
  }, 180_000);

  it('executes WNat.deposit() and moves real state', async () => {
    const read = () =>
      pub.readContract({ address: wnat, abi: WNAT_ABI, functionName: 'balanceOf', args: [self] });
    const before = await read();
    const result = await runtime.execute(
      {
        type: 'contract_call',
        network: 'flare',
        contract: wnat,
        abi: ['function deposit() payable'],
        functionName: 'deposit',
        args: [],
        value: WRAP.toString(),
      },
      { idempotencyKey: 'mn-wrap-1' },
    );
    console.log(`  WNat.deposit ${result.transactionHash}`);
    expect(result.status).toBe('confirmed');
    expect((await read()) - before).toBe(WRAP);
  }, 180_000);

  it('executes an ERC-20 transfer of WNat', async () => {
    const read = () =>
      pub.readContract({ address: wnat, abi: WNAT_ABI, functionName: 'balanceOf', args: [SINK] });
    const before = await read();
    const result = await runtime.execute(
      { type: 'token_transfer', network: 'flare', token: wnat, recipient: SINK, amount: TOKEN },
      { idempotencyKey: 'mn-erc20-1' },
    );
    console.log(`  WNat transfer ${result.transactionHash}`);
    expect(result.status).toBe('confirmed');
    expect((await read()) - before).toBe(TOKEN);
  }, 180_000);

  it('refuses to pay again under a used idempotency key', async () => {
    const before = await pub.getBalance({ address: SINK });
    await expect(
      runtime.execute(
        { type: 'native_transfer', network: 'flare', recipient: SINK, amount: NATIVE.toString() },
        { idempotencyKey: 'mn-native-1' },
      ),
    ).rejects.toBeInstanceOf(ReconciliationRequiredError);
    expect(await pub.getBalance({ address: SINK })).toBe(before);
  }, 60_000);

  it('approval: binds to the exact action, pays once, and cannot be replayed after a restart', async () => {
    const action = {
      type: 'native_transfer' as const,
      network: 'flare' as const,
      recipient: SINK,
      amount: APPROVAL_SIZED.toString(),
    };

    const raised = await runtime
      .execute(action, { idempotencyKey: 'mn-approval-1' })
      .catch((error: unknown) => error);
    expect(raised).toBeInstanceOf(ApprovalRequiredError);
    const approvalId = (raised as ApprovalRequiredError).approvalId;
    await runtime.owner.approvals.approve(approvalId, 'test-owner');

    await expect(
      runtime.execute(
        { ...action, recipient: '0x000000000000000000000000000000000000bEEF' },
        { approvalId, idempotencyKey: 'mn-approval-tamper' },
      ),
    ).rejects.toThrow(/action hash no longer matches/);

    const before = await pub.getBalance({ address: SINK });
    const result = await runtime.execute(action, { approvalId, idempotencyKey: 'mn-approval-2' });
    console.log(`  approved transfer ${result.transactionHash}`);
    expect(result.status).toBe('confirmed');
    const paid = await pub.getBalance({ address: SINK });
    expect(paid - before).toBe(APPROVAL_SIZED);

    // Restart: close the process state, reopen the same database file.
    await runtime.close();
    runtime = await boot();
    expect((await runtime.owner.approvals.get(approvalId))?.status).toBe('consumed');

    for (const key of ['mn-approval-2', 'mn-approval-3']) {
      await expect(
        runtime.execute(action, { approvalId, idempotencyKey: key }),
      ).rejects.toBeInstanceOf(ApprovalMismatchError);
    }
    // The decisive check: nothing more reached the chain.
    expect(await pub.getBalance({ address: SINK })).toBe(paid);
  }, 300_000);
});
