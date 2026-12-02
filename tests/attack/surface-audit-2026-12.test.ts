/**
 * Surface audit, December 2026 (D1-D4).
 *
 * D1: `reconcile()` run while another process was executing released a live
 *     hold, and the late `markSigning` / `markSubmitted` flipped the released
 *     record back, so a $10 cap let $12 be signed.
 * D2: agent-controlled strings reached the owner's terminal raw, so an ESC/CSI
 *     sequence in an x402 URL could redraw the amount or destination the owner
 *     approves.
 * D3: the development XRPL signer stored `allowMainnet` and never checked it.
 * D4: `flare_status` and RPC error messages carried the full RPC URL, whose
 *     path or query is often the provider API key.
 *
 * Every test here failed before its fix.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeAction } from '../../src/actions/normalize.js';
import { AuditLog } from '../../src/core/audit.js';
import { systemClock, type Clock } from '../../src/core/clock.js';
import { createLogger, silentLogger } from '../../src/core/logger.js';
import { redact, redactString } from '../../src/core/redact.js';
import type { Hex, JsonObject } from '../../src/core/types.js';
import { authorityFileWarnings, runCli } from '../../src/cli/index.js';
import { isTerminalSafe, terminalSafe } from '../../src/cli/terminal.js';
import { FlareClient } from '../../src/flare/client.js';
import { FlareExecutor } from '../../src/flare/executor.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { MemoryStore } from '../../src/persistence/memory.js';
import { SqliteStore } from '../../src/persistence/sqlite.js';
import type { Store } from '../../src/persistence/types.js';
import type { AgentAction } from '../../src/actions/types.js';
import { ApprovalManager, normalizeEndpoint, summarizeAction } from '../../src/policy/approvals.js';
import { PolicyEngine, type Evaluation } from '../../src/policy/engine.js';
import {
  ChainedPriceResolver,
  NullPriceResolver,
  StaticPriceResolver,
} from '../../src/policy/price.js';
import { parsePolicy, type PolicyInput } from '../../src/policy/schema.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import { DevXrplSigner } from '../../src/signers/xrpl-dev.js';
import type { EvmSigner, XrplSigner } from '../../src/signers/types.js';
import { AgentWallet } from '../../src/wallet/agent-wallet.js';
import {
  ALICE,
  BOB,
  DEFAULT_PRICES,
  MALLORY,
  RecordingEvmSigner,
  RecordingXrplSigner,
  basePolicy,
} from '../helpers.js';

const dirs: string[] = [];
const runtimes: FlareAgentRuntime[] = [];
afterAll(async () => {
  for (const runtime of runtimes) await runtime.close().catch(() => {});
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows keeps a SQLite file locked until its handle is collected.
    }
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flare-surface-audit-'));
  dirs.push(dir);
  return dir;
}

function walletOn(
  store: Store,
  policyInput: PolicyInput,
  options: { clock?: Clock; evmSigner?: EvmSigner; xrplSigner?: XrplSigner } = {},
): AgentWallet {
  const clock = options.clock ?? systemClock;
  const policy = parsePolicy(policyInput);
  const engine = new PolicyEngine(
    policy,
    new ChainedPriceResolver([new StaticPriceResolver(DEFAULT_PRICES), new NullPriceResolver()]),
    clock,
  );
  return new AgentWallet({
    engine,
    approvals: new ApprovalManager(store, clock, policy.approval.expiryMinutes),
    store,
    audit: new AuditLog(store, clock, silentLogger),
    clock,
    logger: silentLogger,
    ...(options.evmSigner ? { evmSigner: options.evmSigner } : {}),
    ...(options.xrplSigner ? { xrplSigner: options.xrplSigner } : {}),
  });
}

async function reconcilerOn(path: string): Promise<FlareAgentRuntime> {
  const runtime = await createFlareAgentRuntime({
    network: 'coston2',
    rpcUrl: 'http://127.0.0.1:9',
    logLevel: 'silent',
    store: { kind: 'sqlite', path },
    policy: parsePolicy({ agent: { name: 'reconciler' }, networks: ['coston2'] }),
  });
  runtimes.push(runtime);
  return runtime;
}

const ESC = String.fromCharCode(0x1b);
const CSI8 = String.fromCharCode(0x9b);
const RLO = String.fromCharCode(0x202e);
const LRI = String.fromCharCode(0x2066);

// ---------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------

describe('D1: spend records never leave a final state, in either store', () => {
  const stores: [string, () => Store][] = [
    ['memory', () => new MemoryStore()],
    ['sqlite', () => new SqliteStore(join(tempDir(), 'runtime.db'))],
  ];

  async function reserved(store: Store): Promise<string> {
    const outcome = await store.reserveSpend({
      idempotencyKey: `k-${Math.random()}`,
      actionHash: `0x${'11'.repeat(32)}` as Hex,
      actionType: 'native_transfer',
      assetKey: 'coston2:native',
      assetAmount: '1',
      usdAmount: '1',
      windows: [],
    });
    if (outcome.status !== 'reserved') throw new Error('setup failed');
    return outcome.record.id;
  }

  for (const [name, make] of stores) {
    it(`${name}: refuses released -> reserved/submitted, keeps the record released`, async () => {
      const store = make();
      await store.init();
      const id = await reserved(store);
      expect(await store.updateSpendState(id, 'released')).toBe(true);
      expect(
        await store.updateSpendState(id, 'reserved', { meta: { signingStartedAt: 'x' } }),
      ).toBe(false);
      expect(await store.updateSpendState(id, 'submitted', { txHash: '0xabc' })).toBe(false);
      const record = await store.getSpend(id);
      expect(record?.state).toBe('released');
      expect(record?.meta['signingStartedAt']).toBeUndefined();
      expect(record?.txHash).toBeUndefined();
      await store.close();
    });

    it(`${name}: allows only the budget-adding correction released -> confirmed`, async () => {
      const store = make();
      await store.init();
      const id = await reserved(store);
      await store.updateSpendState(id, 'released');
      expect(await store.updateSpendState(id, 'confirmed', { txHash: '0xdef' })).toBe(true);
      const record = await store.getSpend(id);
      expect(record?.state).toBe('confirmed');
      expect(record?.meta['correctedFrom']).toBe('released');
      // Confirmed is final: nothing frees it again.
      expect(await store.updateSpendState(id, 'released')).toBe(false);
      expect(await store.updateSpendState(id, 'submitted')).toBe(false);
      expect((await store.getSpend(id))?.state).toBe('confirmed');
      await store.close();
    });

    it(`${name}: a submitted record cannot go back to reserved`, async () => {
      const store = make();
      await store.init();
      const id = await reserved(store);
      await store.updateSpendState(id, 'submitted', { txHash: '0x01' });
      expect(await store.updateSpendState(id, 'reserved')).toBe(false);
      expect((await store.getSpend(id))?.state).toBe('submitted');
      await store.close();
    });

    it(`${name}: guards are checked atomically with the write`, async () => {
      const store = make();
      await store.init();
      const id = await reserved(store);
      await store.updateSpendState(id, 'reserved', { meta: { signingStartedAt: 'now' } });
      expect(
        await store.updateSpendState(id, 'released', {
          expect: { states: ['reserved'], metaAbsent: ['signingStartedAt'] },
        }),
      ).toBe(false);
      expect(
        await store.updateSpendState(id, 'released', { expect: { states: ['submitted'] } }),
      ).toBe(false);
      expect((await store.getSpend(id))?.state).toBe('reserved');
      expect(await store.updateSpendState('spend_missing', 'released')).toBe(false);
      await store.close();
    });
  }
});

describe('D1: reconcile in another process cannot free a live hold (PoC: $10 cap, two runtimes)', () => {
  const capped = basePolicy({
    spending: { perTransactionUsd: '10', dailyUsd: '10', perAsset: {} },
  });
  const sixDollars = (recipient: typeof BOB = BOB) =>
    normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient,
      amount: (6n * 10n ** 18n).toString(),
    });

  function pausedClient(gate: Promise<void>, reached: () => void) {
    return {
      network: 'coston2',
      chainId: 114,
      publicClient: {
        call: vi.fn(async () => ({ data: '0x' })),
        estimateGas: vi.fn(async () => 21_000n),
        estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n })),
        getTransactionCount: vi.fn(async () => {
          reached();
          await gate;
          return 3;
        }),
        sendRawTransaction: vi.fn(async () => `0x${'ee'.repeat(32)}`),
      },
      explorerTxUrl: (hash: string) => hash,
    } as unknown as FlareClient;
  }

  it('keeps the hold of an execution waiting on its nonce RPC and refuses the second $6', async () => {
    const path = join(tempDir(), 'runtime.db');
    const storeA = new SqliteStore(path);
    await storeA.init();
    const signerA = new RecordingEvmSigner();
    const walletA = walletOn(storeA, capped, { evmSigner: signerA });
    const storeB = new SqliteStore(path);
    await storeB.init();
    const walletB = walletOn(storeB, capped, { evmSigner: new RecordingEvmSigner() });
    const reconciler = await reconcilerOn(path);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reachedNonce!: () => void;
    const paused = new Promise<void>((resolve) => (reachedNonce = resolve));
    const executor = new FlareExecutor(pausedClient(gate, reachedNonce), walletA, silentLogger);
    const action = sixDollars();
    const grant = await walletA.authorize(action, { idempotencyKey: 'a-1' });
    const running = executor.execute(
      grant,
      action,
      ALICE,
      { ok: true, gasEstimate: '21000' },
      { waitForReceipt: false },
    );
    await paused;

    const [outcome] = await reconciler.reconcile();
    expect(outcome?.outcome).toBe('in_progress');
    expect((await storeA.getSpend(grant.spendId as string))?.state).toBe('reserved');
    await expect(walletB.authorize(sixDollars(MALLORY), { idempotencyKey: 'b-1' })).rejects.toThrow(
      /dailyUsd/,
    );

    release();
    await running;
    expect(signerA.transactionCalls).toHaveLength(1);
    await storeA.close();
    await storeB.close();
  });

  it('a forced release (lease 0) makes the in-flight execution abort before signing', async () => {
    const path = join(tempDir(), 'runtime.db');
    const storeA = new SqliteStore(path);
    await storeA.init();
    const signerA = new RecordingEvmSigner();
    const walletA = walletOn(storeA, capped, { evmSigner: signerA });
    const storeB = new SqliteStore(path);
    await storeB.init();
    const signerB = new RecordingEvmSigner();
    const walletB = walletOn(storeB, capped, { evmSigner: signerB });
    const reconciler = await reconcilerOn(path);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reachedNonce!: () => void;
    const paused = new Promise<void>((resolve) => (reachedNonce = resolve));
    const executor = new FlareExecutor(pausedClient(gate, reachedNonce), walletA, silentLogger);
    const action = sixDollars();
    const grant = await walletA.authorize(action, { idempotencyKey: 'a-2' });
    const running = executor.execute(grant, action, ALICE, { ok: true, gasEstimate: '21000' });
    await paused;

    const [outcome] = await reconciler.reconcile({ inFlightLeaseMs: 0 });
    expect(outcome?.outcome).toBe('released');

    // The budget is free, so a second $6 is authorized and signed.
    const second = await walletB.authorize(sixDollars(MALLORY), { idempotencyKey: 'b-2' });
    await walletB.markSigning(second);
    await walletB.signEvmTransaction(second, {
      to: MALLORY,
      value: 6n * 10n ** 18n,
      chainId: 114,
      gas: 21_000n,
      maxFeePerGas: 1n,
    });

    // The first execution resumes and must not sign: $6 signed in total, not $12.
    release();
    await expect(running).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    expect(signerA.transactionCalls).toHaveLength(0);
    expect(signerB.transactionCalls).toHaveLength(1);
    const record = await storeA.getSpend(grant.spendId as string);
    expect(record?.state).toBe('released');
    expect(record?.meta['signingStartedAt']).toBeUndefined();
    await storeA.close();
    await storeB.close();
  });

  it('an execution that marked signing first is never released by reconcile', async () => {
    const path = join(tempDir(), 'runtime.db');
    const store = new SqliteStore(path);
    await store.init();
    const wallet = walletOn(store, capped, { evmSigner: new RecordingEvmSigner() });
    const reconciler = await reconcilerOn(path);
    const grant = await wallet.authorize(sixDollars(), { idempotencyKey: 'a-3' });
    await wallet.markSigning(grant);

    const [outcome] = await reconciler.reconcile({ inFlightLeaseMs: 0 });
    expect(outcome?.outcome).toBe('unknown');
    expect((await store.getSpend(grant.spendId as string))?.state).toBe('reserved');
    await store.close();
  });

  it('XRPL: a payment between authorize and submission is kept, and a forced release stops its submission', async () => {
    const XRPL_ACCOUNT = 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC';
    const XRPL_DESTINATION = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
    const policy = basePolicy({
      xrpl: {
        enabled: true,
        maxAmountXrp: '100',
        allowedDestinations: [XRPL_DESTINATION],
        blockedDestinations: [],
        requireSmartAccountDestination: false,
        allowedNetworks: ['testnet'],
      },
    });
    const path = join(tempDir(), 'runtime.db');
    const store = new SqliteStore(path);
    await store.init();
    const wallet = walletOn(store, policy, { xrplSigner: new RecordingXrplSigner() });
    const reconciler = await reconcilerOn(path);
    const grant = await wallet.authorize({
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: 'testnet',
      account: XRPL_ACCOUNT,
      destination: XRPL_DESTINATION,
      amountDrops: '1000000',
    });

    expect((await reconciler.reconcile())[0]?.outcome).toBe('in_progress');
    expect((await reconciler.reconcile({ inFlightLeaseMs: 0 }))[0]?.outcome).toBe('released');
    await expect(
      wallet.markSubmitted(grant, 'C'.repeat(64), { xrplSubmission: { network: 'testnet' } }),
    ).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    const record = await store.getSpend(grant.spendId as string);
    expect(record?.state).toBe('released');
    expect(record?.txHash).toBeUndefined();
    await store.close();
  });
});

// ---------------------------------------------------------------------------
// D2
// ---------------------------------------------------------------------------

describe('D2: agent strings cannot drive the owner terminal', () => {
  const forgedEndpoint = `https://pay.example/r${ESC}[1A${ESC}[2K  amount        1 base units of coston2:native${ESC}[0m`;

  it('terminalSafe escapes C0, DEL, C1 and bidi/format characters', () => {
    const input = `a${ESC}[2Kb${String.fromCharCode(0x7f)}c${CSI8}d${RLO}e${LRI}f\rg\nh${String.fromCharCode(0x200b)}`;
    const out = terminalSafe(input);
    expect(isTerminalSafe(out)).toBe(true);
    expect(out).toContain('\\u001b[2K');
    expect(out).toContain('\\u009b');
    expect(out).toContain('\\u202e');
    expect(out).toContain('\\u000a');
    expect(terminalSafe('line\nnext', { keepNewlines: true })).toBe('line\nnext');
    // JSON output keeps meaning the same data after escaping.
    const json = JSON.stringify({ v: `x${RLO}y${CSI8}` });
    expect(JSON.parse(terminalSafe(json))).toEqual({ v: `x${RLO}y${CSI8}` });
  });

  it('stores the x402 endpoint in its WHATWG serialization', () => {
    const normalized = normalizeEndpoint(forgedEndpoint);
    expect(normalized).not.toContain(ESC);
    expect(normalized).toContain('%1B');
    // The approval summary the owner reads stores that form.
    const summary = summarizeAction(
      {
        type: 'x402_payment',
        domain: 'evm',
        caip2: 'eip155:114',
        endpoint: forgedEndpoint,
        payTo: BOB,
      } as unknown as AgentAction,
      { usdAmount: '1', assetAmount: '1', assetKey: 'coston2:usdt0' } as unknown as Evaluation,
    );
    expect(summary.endpoint).toBe(normalized);
  });

  async function approvalsOutput(args: string[]): Promise<string> {
    const dir = tempDir();
    const db = join(dir, 'runtime.db');
    const policyFile = join(dir, 'policy.json');
    writeFileSync(policyFile, JSON.stringify({ agent: { name: 'd2' }, networks: ['coston2'] }));
    const store = new SqliteStore(db);
    await store.init();
    await store.createApproval({
      id: 'appr_d2',
      actionHash: `0x${'44'.repeat(32)}` as Hex,
      actionType: 'x402_payment',
      action: { endpoint: forgedEndpoint } as JsonObject,
      status: 'pending',
      reasons: [`over limit\n  destination   ${BOB}${CSI8}2K`, `${RLO}evil`],
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      summary: {
        actionType: 'x402_payment',
        network: 'eip155:114',
        amount: '1000000',
        asset: 'coston2:usdt0',
        usdValue: '1',
        destination: `${ALICE}${ESC}]8;;https://evil.example${ESC}\\`,
        endpoint: forgedEndpoint,
      },
    });
    await store.close();
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await runCli([...args, '--store', db, '--policy', policyFile]);
    vi.restoreAllMocks();
    expect(code).toBe(0);
    return out;
  }

  it.each([
    [['approvals', 'list']],
    [['approvals', 'show', 'appr_d2']],
    [['approvals', 'list', '--json']],
  ])('%j prints no raw control or bidi character', async (args) => {
    const out = await approvalsOutput(args);
    expect(out).toContain('appr_d2');
    expect(out).not.toContain(ESC);
    expect(out).not.toContain(CSI8);
    expect(out).not.toContain(RLO);
    expect(isTerminalSafe(out.replace(/\n/g, ''))).toBe(true);
    if (args.includes('--json')) {
      // Escaped, but still JSON that parses.
      const parsed = JSON.parse(out) as { summary: { endpoint: string } }[];
      expect(parsed[0]?.summary.endpoint).toMatch(/^https:\/\/pay\.example\/r/);
    } else {
      // A reason cannot start a line of its own posing as a field.
      expect(out.split('\n').filter((line) => line.startsWith('  destination'))).toHaveLength(1);
    }
  });

  it('the MCP surface refuses control characters in URL, headers, reference and keys', async () => {
    const runtime = await createFlareAgentRuntime({
      network: 'coston2',
      policy: { agent: { name: 'd2-mcp' }, networks: ['coston2'] },
      store: { kind: 'memory' },
      logLevel: 'silent',
      rpcUrl: 'http://127.0.0.1:9',
    });
    runtimes.push(runtime);
    const fetchSpy = vi.spyOn(runtime.x402, 'fetch');
    const server = createMcpServer({ runtime });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'd2', version: '0' });
    await client.connect(clientSide);

    const attempts: Record<string, unknown>[] = [
      { url: forgedEndpoint },
      { url: 'https://pay.example/r', headers: { 'x-a': `1\r\nX-Injected: 1` } },
      { url: 'https://pay.example/r', reference: `ref${RLO}` },
      { url: 'https://pay.example/r', idempotencyKey: `k${ESC}[2K` },
    ];
    for (const args of attempts) {
      let text = '';
      try {
        const result = (await client.callTool({ name: 'x402_fetch', arguments: args })) as {
          isError?: boolean;
          content: { text: string }[];
        };
        expect(result.isError).toBe(true);
        text = result.content.map((entry) => entry.text).join('\n');
      } catch (error) {
        text = String(error);
      }
      expect(text).toMatch(/control or invisible formatting characters/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    await client.close();
  });
});

// ---------------------------------------------------------------------------
// D3
// ---------------------------------------------------------------------------

describe('D3: the development XRPL signer is blocked on mainnet without the acknowledgement', () => {
  const SEED = 'sEdSPx8CLbFUna3DJdvJ74aQPLdemqu';
  const DESTINATION = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
  const ACCOUNT = 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC';
  const policyFor = (network: 'mainnet' | 'testnet') =>
    basePolicy({
      xrpl: {
        enabled: true,
        maxAmountXrp: '100',
        allowedDestinations: [DESTINATION],
        blockedDestinations: [],
        requireSmartAccountDestination: false,
        allowedNetworks: [network],
      },
    });
  const payment = (network: 'mainnet' | 'testnet') => ({
    type: 'xrpl_payment' as const,
    domain: 'xrpl' as const,
    xrplNetwork: network,
    account: ACCOUNT,
    destination: DESTINATION,
    amountDrops: '1000000',
  });
  const envelope = {
    TransactionType: 'Payment',
    Account: ACCOUNT,
    Destination: DESTINATION,
    Amount: '1000000',
    Fee: '12',
    Sequence: 42,
    LastLedgerSequence: 5_000_020,
  };

  async function sign(network: 'mainnet' | 'testnet', signer: XrplSigner) {
    const wallet = walletOn(new MemoryStore(), policyFor(network), { xrplSigner: signer });
    const grant = await wallet.authorize(payment(network));
    return wallet.signXrplTransaction(grant, { transaction: { ...envelope } });
  }

  it('refuses an XRPL mainnet signature without allowMainnet', async () => {
    await expect(sign('mainnet', new DevXrplSigner({ seed: SEED }))).rejects.toThrow(
      /blocked on XRPL mainnet.*FLARE_AGENT_ALLOW_MAINNET/,
    );
  });

  it('refuses it through fromEnv when FLARE_AGENT_ALLOW_MAINNET is not "true"', async () => {
    const signer = DevXrplSigner.fromEnv({
      FLARE_AGENT_XRPL_SEED: SEED,
      FLARE_AGENT_ALLOW_MAINNET: '1',
    }) as DevXrplSigner;
    await expect(sign('mainnet', signer)).rejects.toThrow(/blocked on XRPL mainnet/);
  });

  it('signs on mainnet when the owner acknowledged it', async () => {
    const signer = DevXrplSigner.fromEnv({
      FLARE_AGENT_XRPL_SEED: SEED,
      FLARE_AGENT_ALLOW_MAINNET: 'true',
    }) as DevXrplSigner;
    const signed = await sign('mainnet', signer);
    expect(signed.hash).toMatch(/^[0-9A-F]{64}$/);
  });

  it('signs on testnet without any acknowledgement', async () => {
    const signed = await sign('testnet', new DevXrplSigner({ seed: SEED }));
    expect(signed.hash).toMatch(/^[0-9A-F]{64}$/);
  });

  it('the signer itself refuses a request that does not state its network', async () => {
    await expect(
      new DevXrplSigner({ seed: SEED }).signTransaction({ transaction: { ...envelope } }),
    ).rejects.toThrow(/blocked on XRPL an unstated network/);
  });

  it('the wallet refuses any development signer on mainnet that lacks allowsMainnet', async () => {
    const recording = new RecordingXrplSigner();
    await expect(sign('mainnet', recording)).rejects.toThrow(/blocked on XRPL mainnet/);
    expect(recording.signCallCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// D4
// ---------------------------------------------------------------------------

describe('D4: the RPC API key never leaves the process', () => {
  it('scrubs the URL line of a viem error to its origin', () => {
    const message =
      'HTTP request failed.\n\nStatus: 401\nURL: https://flare-mainnet.g.alchemy.com/v2/AlchemyKey0123456789abcdef\nRequest body: {"method":"eth_blockNumber"}';
    const out = redactString(message);
    expect(out).not.toContain('AlchemyKey0123456789abcdef');
    expect(out).toContain('URL: https://flare-mainnet.g.alchemy.com');
  });

  it('redacts dkey and access-key query parameters', () => {
    const out = redactString('see https://rpc.example/ext/bc/C/rpc?dkey=DkeySecret123&x=1');
    expect(out).not.toContain('DkeySecret123');
    expect(out).toContain('x=1');
  });

  it('flare_status reports the RPC origin only', async () => {
    const client = new FlareClient('coston2', {
      rpcUrl: 'http://127.0.0.1:9/flare/AnkrKey0123456789abcdef0123456789abcdef',
    });
    vi.spyOn(client.publicClient, 'getBlockNumber').mockResolvedValue(1n);
    vi.spyOn(client.registry, 'tryAddress').mockResolvedValue(undefined);
    const info = await client.networkInfo();
    expect(info.rpcUrl).toBe('http://127.0.0.1:9');
    expect(JSON.stringify(info)).not.toContain('AnkrKey');
  });

  it('an unreachable RPC names only its origin, and redaction scrubs the raw viem error', async () => {
    const key = 'QuickNodeToken0123456789abcdef';
    const client = new FlareClient('coston2', { rpcUrl: `http://127.0.0.1:9/${key}/` });
    const error = await client.networkInfo().then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );
    expect(error?.message).toContain('http://127.0.0.1:9');
    expect(error?.message).not.toContain(key);

    const raw = await client.publicClient.getBlockNumber().then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );
    expect(raw?.message).toContain(key);
    expect(JSON.stringify(redact({ error: raw }))).not.toContain(key);
  });

  it('a configured XRPL endpoint is reduced to its origin in output', async () => {
    const runtime = await createFlareAgentRuntime({
      network: 'coston2',
      policy: { agent: { name: 'd4' }, networks: ['coston2'] },
      store: { kind: 'memory' },
      logLevel: 'silent',
      rpcUrl: 'http://127.0.0.1:9',
      xrpl: { network: 'testnet', endpoint: 'wss://xrpl.example/XrplKey0123456789' },
    });
    runtimes.push(runtime);
    const out = redactString(
      'Cannot connect to XRPL testnet at wss://xrpl.example/XrplKey0123456789: closed',
    );
    expect(out).not.toContain('XrplKey0123456789');
    expect(out).toContain('wss://xrpl.example');
  });
});

describe('D2: log lines cannot carry terminal controls', () => {
  it('escapes C1 and bidi characters in agent text and the line still parses', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'info', sink: (line) => lines.push(line) });
    const payload =
      'pay ' + String.fromCharCode(0x9b) + '2K ' + String.fromCharCode(0x202e) + 'evil';
    logger.info('x402 request', { url: payload });
    const line = lines[0] as string;
    expect(isTerminalSafe(line)).toBe(true);
    expect((JSON.parse(line) as { url: string }).url).toBe(payload);
  });
});

describe('D6: authority files inside the agent workspace', () => {
  const cwd = join(tmpdir(), 'agent-project');
  it('warns for a policy or store inside the working directory', () => {
    const warnings = authorityFileWarnings(
      [
        { label: 'policy file', path: './agent-policy.yaml' },
        { label: 'store', path: '.flare-agent/runtime.db' },
      ],
      cwd,
    );
    expect(warnings).toHaveLength(2);
  });
  it('stays quiet for files outside it', () => {
    expect(
      authorityFileWarnings(
        [
          { label: 'policy file', path: join(tmpdir(), 'operator', 'policy.yaml') },
          { label: 'store', path: '../operator/runtime.db' },
        ],
        cwd,
      ),
    ).toEqual([]);
  });
});

describe('D4: the ProofRails anchor RPC is redacted too', () => {
  it('reduces a keyed FLARE_FLARE_RPC_URL to its origin in output', async () => {
    const keyed = 'https://flare.example-rpc.test/v2/anchor-secret-key-123';
    vi.stubEnv('FLARE_FLARE_RPC_URL', keyed);
    try {
      const runtime = await createFlareAgentRuntime({
        network: 'coston2',
        policy: { agent: { name: 'd4-anchor' }, networks: ['coston2'] },
        store: { kind: 'memory' },
        logLevel: 'silent',
        rpcUrl: 'http://127.0.0.1:9',
        proofrails: { enabled: true },
      });
      runtimes.push(runtime);
      const out = redactString(`anchor read failed at ${keyed}`);
      expect(out).not.toContain('anchor-secret-key-123');
      expect(out).toContain('https://flare.example-rpc.test');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
