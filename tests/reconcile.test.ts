/**
 * Reconciliation of interrupted EVM executions (battle test T5).
 *
 * A crash between signing and hearing back from the node used to leave a
 * reservation with no hash, which nothing could ever resolve. The executor now
 * stores the signed transaction before broadcast, and `runtime.reconcile()`
 * settles each open record against the chain. These tests drive both against a
 * local JSON-RPC stub; `scripts/battle/t5-interrupt.mjs` does the same against
 * Coston2 with real kills.
 */

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { keccak256 } from 'viem';
import { normalizeAction } from '../src/actions/normalize.js';
import type { FlareClient } from '../src/flare/client.js';
import { FlareExecutor } from '../src/flare/executor.js';
import { silentLogger } from '../src/core/logger.js';
import { parsePolicy } from '../src/policy/schema.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../src/runtime.js';
import type { Hex, JsonObject } from '../src/core/types.js';
import { ALICE, BOB, basePolicy, buildHarness } from './helpers.js';

const SIGNED_HASH = `0x${'aa'.repeat(32)}` as Hex;
const RAW = '0x02f8deadbeef' as Hex;

interface Chain {
  receipt: 'success' | 'reverted' | null;
  latestNonce: number;
  sent: string[];
  sendError?: string;
}

const chain: Chain = { receipt: null, latestNonce: 0, sent: [] };

function receiptJson(status: 'success' | 'reverted') {
  return {
    transactionHash: SIGNED_HASH,
    transactionIndex: '0x0',
    blockHash: `0x${'bb'.repeat(32)}`,
    blockNumber: '0x10',
    from: ALICE.toLowerCase(),
    to: BOB.toLowerCase(),
    cumulativeGasUsed: '0x5208',
    gasUsed: '0x5208',
    effectiveGasPrice: '0x1',
    contractAddress: null,
    logs: [],
    logsBloom: `0x${'00'.repeat(256)}`,
    status: status === 'success' ? '0x1' : '0x0',
    type: '0x2',
  };
}

function answer(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'eth_chainId':
      return '0x72';
    case 'eth_getTransactionReceipt':
      return chain.receipt ? receiptJson(chain.receipt) : null;
    case 'eth_getTransactionCount':
      return `0x${chain.latestNonce.toString(16)}`;
    case 'eth_sendRawTransaction':
      if (chain.sendError) throw new Error(chain.sendError);
      chain.sent.push(String(params[0]));
      return SIGNED_HASH;
    default:
      throw new Error(`stub has no ${method}`);
  }
}

let server: Server;
let rpcUrl: string;
const dirs: string[] = [];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as
      | { id: number; method: string; params: unknown[] }
      | { id: number; method: string; params: unknown[] }[];
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    const replies = calls.map((call) => {
      try {
        return { jsonrpc: '2.0', id: call.id, result: answer(call.method, call.params ?? []) };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id: call.id,
          error: { code: -32000, message: (error as Error).message },
        };
      }
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  rpcUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(() => {
  server.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  chain.receipt = null;
  chain.latestNonce = 0;
  chain.sent = [];
  delete chain.sendError;
});

async function runtimeWithRecord(meta: JsonObject): Promise<{
  runtime: FlareAgentRuntime;
  spendId: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'flare-agent-reconcile-'));
  dirs.push(dir);
  const runtime = await createFlareAgentRuntime({
    network: 'coston2',
    rpcUrl,
    logLevel: 'silent',
    store: { kind: 'sqlite', path: join(dir, 'runtime.db') },
    policy: parsePolicy({ agent: { name: 'reconcile' }, networks: ['coston2'] }),
  });
  const outcome = await runtime.store.reserveSpend({
    idempotencyKey: 'intent-1',
    actionHash: `0x${'11'.repeat(32)}`,
    actionType: 'native_transfer',
    assetKey: 'coston2:native',
    assetAmount: '1',
    usdAmount: '1',
    windows: [],
  });
  if (outcome.status !== 'reserved') throw new Error('setup failed');
  await runtime.store.updateSpendState(outcome.record.id, 'reserved', { meta });
  return { runtime, spendId: outcome.record.id };
}

const SIGNED = {
  signingStartedAt: '2026-10-04T00:00:00Z',
  signedTransaction: { hash: SIGNED_HASH, raw: RAW, nonce: 5, from: ALICE, chainId: 114 },
};

describe('reconcile: interrupted EVM executions are settled from the chain', () => {
  it('confirms a signed transaction that has a successful receipt', async () => {
    chain.receipt = 'success';
    const { runtime, spendId } = await runtimeWithRecord(SIGNED);
    const [outcome] = await runtime.reconcile();
    expect(outcome?.outcome).toBe('confirmed');
    expect((await runtime.store.getSpend(spendId))?.state).toBe('confirmed');
    expect(chain.sent).toEqual([]);
    await runtime.close();
  });

  it('releases a signed transaction whose receipt shows a revert', async () => {
    chain.receipt = 'reverted';
    const { runtime, spendId } = await runtimeWithRecord(SIGNED);
    const [outcome] = await runtime.reconcile();
    expect(outcome?.outcome).toBe('released');
    expect((await runtime.store.getSpend(spendId))?.state).toBe('released');
    await runtime.close();
  });

  it('keeps open a transaction whose nonce is spent but whose receipt is missing', async () => {
    // Either a different transaction used the nonce or the RPC is not reporting
    // this one. Releasing would let a replay pay twice, which T5 reproduced.
    chain.latestNonce = 6;
    const { runtime, spendId } = await runtimeWithRecord(SIGNED);
    const [outcome] = await runtime.reconcile();
    expect(outcome?.outcome).toBe('unknown');
    expect(outcome?.detail).toContain('nonce 5 is spent');
    expect((await runtime.store.getSpend(spendId))?.state).toBe('reserved');
    expect(chain.sent).toEqual([]);
    await runtime.close();
  });

  it('rebroadcasts the stored bytes, never a new signature, while the nonce is free', async () => {
    chain.latestNonce = 5;
    const { runtime, spendId } = await runtimeWithRecord(SIGNED);
    const [outcome] = await runtime.reconcile();
    expect(outcome?.outcome).toBe('rebroadcast');
    expect(chain.sent).toEqual([RAW]);
    const record = await runtime.store.getSpend(spendId);
    expect(record?.state).toBe('submitted');
    expect(record?.txHash).toBe(SIGNED_HASH);
    await runtime.close();
  });

  it('treats "already known" from the node as a successful rebroadcast', async () => {
    chain.latestNonce = 5;
    chain.sendError = 'already known';
    const { runtime } = await runtimeWithRecord(SIGNED);
    const [outcome] = await runtime.reconcile();
    expect(outcome?.outcome).toBe('rebroadcast');
    await runtime.close();
  });

  it('releases a reservation that never reached the signer, once past the lease', async () => {
    const { runtime, spendId } = await runtimeWithRecord({});
    // Lease 0: the record was just created; the default lease keeps it (D1).
    const [outcome] = await runtime.reconcile({ inFlightLeaseMs: 0 });
    expect(outcome?.outcome).toBe('released');
    expect((await runtime.store.getSpend(spendId))?.state).toBe('released');
    await runtime.close();
  });

  it('leaves a reservation that reached the signer with no stored signature for an operator', async () => {
    const { runtime, spendId } = await runtimeWithRecord({
      signingStartedAt: '2026-10-04T00:00:00Z',
    });
    const [outcome] = await runtime.reconcile();
    expect(outcome?.outcome).toBe('unknown');
    expect((await runtime.store.getSpend(spendId))?.state).toBe('reserved');
    await runtime.close();
  });
});

describe('reconcile: the executor stores the signature before broadcast', () => {
  it('leaves a findable hash and the raw bytes when broadcast fails', async () => {
    const { wallet, store } = buildHarness(basePolicy());
    const client = {
      network: 'coston2',
      chainId: 114,
      publicClient: {
        call: vi.fn(async () => ({ data: '0x' })),
        estimateGas: vi.fn(async () => 21_000n),
        estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n })),
        getTransactionCount: vi.fn(async () => 7),
        sendRawTransaction: vi.fn(async () => {
          throw new Error('socket hang up');
        }),
      },
      explorerTxUrl: (hash: string) => hash,
    } as unknown as FlareClient;
    const executor = new FlareExecutor(client, wallet, silentLogger);
    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '1',
    });
    const grant = await wallet.authorize(action);

    await expect(
      executor.execute(grant, action, ALICE, { ok: true, gasEstimate: '21000' }),
    ).rejects.toThrow(/Broadcast failed after signing/);

    const record = await store.getSpend(grant.spendId as string);
    const signed = record?.meta['signedTransaction'] as {
      hash: string;
      raw: string;
      nonce: number;
    };
    expect(signed.nonce).toBe(7);
    expect(signed.hash).toBe(keccak256(signed.raw as Hex));
    expect(record?.txHash).toBe(signed.hash);
    expect(record?.meta['signingStartedAt']).toBeDefined();
  });
});

describe('reconcile: interrupted XRPL payments are settled from the ledger', () => {
  const XRPL_HASH = 'C'.repeat(64);

  async function runtimeWithXrplRecord(
    patch: { txHash?: string; meta?: JsonObject },
    finalOutcome: { outcome: 'success' | 'failed' | 'expired' | 'unknown'; detail: string },
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'flare-agent-reconcile-xrpl-'));
    dirs.push(dir);
    const runtime = await createFlareAgentRuntime({
      network: 'coston2',
      rpcUrl,
      logLevel: 'silent',
      xrpl: { network: 'testnet' },
      store: { kind: 'sqlite', path: join(dir, 'runtime.db') },
      policy: parsePolicy({ agent: { name: 'reconcile-xrpl' }, networks: ['coston2'] }),
    });
    const outcome = await runtime.store.reserveSpend({
      idempotencyKey: 'xrpl-1',
      actionHash: `0x${'22'.repeat(32)}`,
      actionType: 'xrpl_payment',
      assetKey: 'xrpl:XRP',
      assetAmount: '1000000',
      usdAmount: '1',
      windows: [],
    });
    if (outcome.status !== 'reserved') throw new Error('setup failed');
    await runtime.store.updateSpendState(
      outcome.record.id,
      patch.txHash ? 'submitted' : 'reserved',
      patch,
    );
    const lookup = vi.fn(async () => finalOutcome);
    vi.spyOn(runtime, 'xrplClient').mockReturnValue({
      finalOutcome: lookup,
    } as unknown as ReturnType<FlareAgentRuntime['xrplClient']>);
    return { runtime, spendId: outcome.record.id, lookup };
  }

  const SUBMITTED = {
    txHash: XRPL_HASH,
    meta: {
      xrplSubmission: { network: 'testnet', lastLedgerSequence: 120, ledgerIndexAtPrepare: 100 },
    },
  };

  it('confirms a payment the ledger validated with tesSUCCESS', async () => {
    const { runtime, spendId, lookup } = await runtimeWithXrplRecord(SUBMITTED, {
      outcome: 'success',
      detail: 'validated tesSUCCESS',
    });
    const [outcome] = await runtime.reconcile();
    expect(outcome?.outcome).toBe('confirmed');
    expect(lookup).toHaveBeenCalledWith(XRPL_HASH, 100, 120);
    expect((await runtime.store.getSpend(spendId))?.state).toBe('confirmed');
    await runtime.close();
  });

  it('releases a payment proven absent up to its passed LastLedgerSequence', async () => {
    const { runtime, spendId } = await runtimeWithXrplRecord(SUBMITTED, {
      outcome: 'expired',
      detail: 'not in ledgers 100..120',
    });
    const [outcome] = await runtime.reconcile();
    expect(outcome?.outcome).toBe('released');
    expect((await runtime.store.getSpend(spendId))?.state).toBe('released');
    await runtime.close();
  });

  it('keeps open a payment whose outcome the ledger cannot yet prove', async () => {
    const { runtime, spendId } = await runtimeWithXrplRecord(SUBMITTED, {
      outcome: 'unknown',
      detail: 'not found yet',
    });
    const [outcome] = await runtime.reconcile();
    expect(outcome?.outcome).toBe('unknown');
    expect((await runtime.store.getSpend(spendId))?.state).toBe('submitted');
    await runtime.close();
  });

  it('releases a payment that never reached submission past the lease, without a ledger lookup', async () => {
    const { runtime, spendId, lookup } = await runtimeWithXrplRecord(
      {},
      { outcome: 'unknown', detail: 'unused' },
    );
    const [outcome] = await runtime.reconcile({ inFlightLeaseMs: 0 });
    expect(outcome?.outcome).toBe('released');
    expect(lookup).not.toHaveBeenCalled();
    expect((await runtime.store.getSpend(spendId))?.state).toBe('released');
    await runtime.close();
  });

  it('leaves a payment recorded on another XRPL network alone', async () => {
    const { runtime, spendId, lookup } = await runtimeWithXrplRecord(
      { txHash: XRPL_HASH, meta: { xrplSubmission: { network: 'mainnet' } } },
      { outcome: 'success', detail: 'unused' },
    );
    expect(await runtime.reconcile()).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
    expect((await runtime.store.getSpend(spendId))?.state).toBe('submitted');
    await runtime.close();
  });

  it('lists the open payment in status so an agent sees it before retrying', async () => {
    const { runtime } = await runtimeWithXrplRecord(SUBMITTED, {
      outcome: 'unknown',
      detail: 'unused',
    });
    vi.spyOn(runtime.flare, 'networkInfo').mockResolvedValue({} as never);
    const open = (await runtime.status())['openActions'] as JsonObject[];
    expect(open).toHaveLength(1);
    expect(open[0]?.['transactionHash']).toBe(XRPL_HASH);
    await runtime.close();
  });
});

describe('reconcile: a crash cannot turn a retry into a second payment', () => {
  it('refuses the same action under a fresh key while the first copy is unsettled', async () => {
    // Joint test 2026-12-01: the server was killed after broadcasting an
    // unwrap. The agent's retry would carry a new idempotency key, and before
    // this guard the runtime would have signed the same unwrap again.
    const { wallet } = buildHarness(basePolicy());
    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '1',
    });
    const first = await wallet.authorize(action, { idempotencyKey: 'before-crash' });
    await wallet.markSubmitted(first, SIGNED_HASH);

    const retry = wallet.authorize(action, { idempotencyKey: 'after-restart' });
    await expect(retry).rejects.toMatchObject({
      code: 'RECONCILIATION_REQUIRED',
      details: { match: 'same_action', existingIdempotencyKey: 'before-crash' },
    });
    await expect(retry).rejects.toThrow(SIGNED_HASH);
  });
});

describe('reconcile: a failure before signing does not block the retry', () => {
  const transfer = () =>
    normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' });
  const request = {
    to: BOB,
    data: '0x' as const,
    value: 1n,
    chainId: 114,
    gas: 21_000n,
    maxFeePerGas: 25_000_000_000n,
  };

  it('releases a grant that never signed, so the same action can run again', async () => {
    const { wallet, store } = buildHarness(basePolicy());
    const grant = await wallet.authorize(transfer(), { idempotencyKey: 'estimate-failed' });
    await wallet.closeAfterFailure(grant, new Error('gas estimation failed'));

    expect((await store.getSpend(grant.spendId as string))?.state).toBe('released');
    await expect(wallet.authorize(transfer(), { idempotencyKey: 'retry' })).resolves.toBeDefined();
  });

  it('keeps a grant that signed on hold, and the same action stays refused', async () => {
    const { wallet, store } = buildHarness(basePolicy());
    const grant = await wallet.authorize(transfer(), { idempotencyKey: 'signed-then-lost' });
    await wallet.signEvmTransaction(grant, request);
    await wallet.closeAfterFailure(grant, new Error('socket hang up'));

    expect((await store.getSpend(grant.spendId as string))?.state).toBe('submitted');
    await expect(wallet.authorize(transfer(), { idempotencyKey: 'retry' })).rejects.toMatchObject({
      code: 'RECONCILIATION_REQUIRED',
    });
  });
});
