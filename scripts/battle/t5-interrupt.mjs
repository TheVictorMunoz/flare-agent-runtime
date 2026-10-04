#!/usr/bin/env node
/**
 * Battle test T5: interrupted EVM broadcast and the reconciliation path.
 *
 * Real Coston2 transactions from a funded throwaway key. A local JSON-RPC
 * proxy sits between the runtime and Coston2 and interrupts one worker process
 * at an exact point per case:
 *
 *   kill-before-broadcast  SIGKILL the worker when it sends the signed
 *                          transaction; the proxy never forwards it
 *   kill-after-broadcast   forward it, then SIGKILL before the worker hears back
 *   accepted-then-unknown  forward it and return the hash, then answer every
 *                          lookup for that hash with null, even after the restart
 *   accepted-then-unknown-honest-restart
 *                          the same, but the RPC tells the truth after the restart
 *
 * After each case a fresh process opens the same store and is asked to
 * reconcile, then to replay the same idempotency key. The chain is the judge:
 * the sink address, unknown to anyone else, must receive at most one payment.
 *
 *   npm run build
 *   FLARE_AGENT_EVM_PRIVATE_KEY=0x... node scripts/battle/t5-interrupt.mjs
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SCRIPT), '..', '..');
const DIST = pathToFileURL(resolve(ROOT, 'dist', 'index.js')).href;
const UPSTREAM = process.env.T5_UPSTREAM_RPC ?? 'https://coston2-api.flare.network/ext/C/rpc';
const AMOUNT_WEI = 10_000_000_000_000_000n; // 0.01 C2FLR

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, value, i, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[i + 1]]);
    return pairs;
  }, []),
);

function emit(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

// ---------------------------------------------------------------------------
// Child roles
// ---------------------------------------------------------------------------

async function openRuntime(rt) {
  return rt.createFlareAgentRuntime({
    network: 'coston2',
    logLevel: 'silent',
    rpcUrl: args.rpc,
    store: { kind: 'sqlite', path: args.store },
    evmSigner: new rt.DevEvmSigner({ privateKey: process.env.FLARE_AGENT_EVM_PRIVATE_KEY }),
    staticPrices: { 'coston2:native': '1' },
    policy: rt.parsePolicy({
      agent: { name: 'battle-t5' },
      networks: ['coston2'],
      spending: { perTransactionUsd: '1', dailyUsd: '5', perAsset: {} },
      contracts: { default: 'deny', allow: [], block: [], allowUndecodable: false },
      simulation: { requireForEvmWrites: true, allowFailureOverride: false },
    }),
  });
}

function action(rt) {
  return rt.normalizeAction({
    type: 'native_transfer',
    network: 'coston2',
    recipient: args.sink,
    amount: AMOUNT_WEI.toString(),
  });
}

async function runExecute() {
  const rt = await import(DIST);
  const runtime = await openRuntime(rt);
  try {
    const result = await runtime.execute(action(rt), {
      idempotencyKey: args.idem,
      timeoutMs: Number(args['timeout-ms'] ?? 120_000),
    });
    emit({ type: 'result', status: result.status, hash: result.transactionHash });
  } catch (error) {
    emit({ type: 'error', name: error?.name, message: String(error?.message ?? error) });
  }
  await runtime.close();
}

async function runRestart() {
  const rt = await import(DIST);
  const runtime = await openRuntime(rt);
  const outstanding = await runtime.wallet.outstandingSignedActions();
  emit({
    type: 'outstanding',
    records: outstanding.map((r) => ({
      state: r.state,
      txHash: r.txHash ?? null,
      idempotencyKey: r.idempotencyKey,
      meta: r.meta,
    })),
  });
  if (typeof runtime.reconcile === 'function') {
    try {
      emit({ type: 'reconcile', result: await runtime.reconcile() });
    } catch (error) {
      emit({ type: 'reconcile-error', message: String(error?.message ?? error) });
    }
  } else {
    emit({ type: 'reconcile', result: 'runtime.reconcile() does not exist' });
  }
  try {
    const result = await runtime.execute(action(rt), { idempotencyKey: args.idem });
    emit({ type: 'replay', outcome: 'executed', status: result.status, hash: result.transactionHash });
  } catch (error) {
    emit({ type: 'replay', outcome: 'refused', name: error?.name, message: String(error?.message ?? error) });
  }
  const after = await runtime.store.findSpendByIdempotencyKey(args.idem);
  emit({ type: 'final', state: after?.state ?? null, txHash: after?.txHash ?? null });
  await runtime.close();
}

// ---------------------------------------------------------------------------
// Parent: proxy, cases, chain checks
// ---------------------------------------------------------------------------

async function upstream(body) {
  const response = await fetch(UPSTREAM, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  return response.text();
}

function startProxy() {
  const state = { mode: 'pass', child: null, sentHashes: [], hidden: new Set() };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    const send = calls.find((c) => c.method === 'eth_sendRawTransaction');

    if (send && state.mode === 'kill-before-broadcast') {
      const { keccak256 } = await import('viem');
      state.sentHashes.push(keccak256(send.params[0]));
      state.child?.kill('SIGKILL');
      req.socket.destroy();
      return;
    }

    if (send && state.mode === 'kill-after-broadcast') {
      const text = await upstream(body);
      state.sentHashes.push(JSON.parse(text).result ?? text);
      state.child?.kill('SIGKILL');
      req.socket.destroy();
      return;
    }

    if (send && state.mode.startsWith('accepted-then-unknown')) {
      const text = await upstream(body);
      const hash = JSON.parse(text).result;
      if (hash) {
        state.sentHashes.push(hash);
        state.hidden.add(hash.toLowerCase());
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(text);
      return;
    }

    const lookup = calls.find(
      (c) =>
        (c.method === 'eth_getTransactionReceipt' || c.method === 'eth_getTransactionByHash') &&
        state.hidden.has(String(c.params?.[0]).toLowerCase()),
    );
    if (lookup) {
      const reply = calls.map((c) => ({ jsonrpc: '2.0', id: c.id, result: null }));
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(Array.isArray(parsed) ? reply : reply[0]));
      return;
    }

    const text = await upstream(body);
    res.writeHead(200, { 'content-type': 'application/json' }).end(text);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, port: server.address().port })));
}

function child(role, extra, state) {
  const argv = [SCRIPT, '--role', role];
  for (const [k, v] of Object.entries(extra)) argv.push(`--${k}`, String(v));
  const proc = spawn(process.execPath, ['--no-warnings', ...argv], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  if (state) state.child = proc;
  const records = [];
  let out = '';
  let err = '';
  proc.stdout.on('data', (c) => (out += c));
  proc.stderr.on('data', (c) => (err += c));
  return new Promise((r) =>
    proc.on('exit', (code, signal) => {
      for (const line of out.split('\n')) {
        try {
          if (line.trim()) records.push(JSON.parse(line));
        } catch {
          /* not a record */
        }
      }
      r({ code, signal, records, stderr: err.slice(0, 500) });
    }),
  );
}

async function main() {
  if (args.role === 'execute') return runExecute();
  if (args.role === 'restart') return runRestart();

  if (!/^0x[0-9a-fA-F]{64}$/.test(process.env.FLARE_AGENT_EVM_PRIVATE_KEY ?? '')) {
    throw new Error('FLARE_AGENT_EVM_PRIVATE_KEY must be set to a funded Coston2 key');
  }
  const { createPublicClient, http, formatEther } = await import('viem');
  const { privateKeyToAccount, generatePrivateKey } = await import('viem/accounts');
  const pub = createPublicClient({ transport: http(UPSTREAM) });
  const self = privateKeyToAccount(process.env.FLARE_AGENT_EVM_PRIVATE_KEY).address;
  console.log(`T5 interrupted broadcast on Coston2 from ${self}, balance ${formatEther(await pub.getBalance({ address: self }))} C2FLR`);

  const { server, state, port } = await startProxy();
  const rpc = `http://127.0.0.1:${port}`;
  const dir = resolve(ROOT, '.flare-agent', 'battle-t5');
  mkdirSync(dir, { recursive: true });
  const cases = (
    args.cases ??
    'kill-before-broadcast,kill-after-broadcast,accepted-then-unknown,accepted-then-unknown-honest-restart'
  ).split(',');
  const reports = [];

  for (const mode of cases) {
    const store = resolve(dir, `${mode}.db`);
    for (const suffix of ['', '-wal', '-shm']) rmSync(store + suffix, { force: true });
    const sink = privateKeyToAccount(generatePrivateKey()).address;
    const idem = `t5-${mode}-${Date.now()}`;
    const nonceBefore = await pub.getTransactionCount({ address: self });

    state.mode = mode;
    state.sentHashes = [];
    state.hidden = new Set();
    const first = await child('execute', { store, rpc, sink, idem, 'timeout-ms': 30_000 }, state);
    state.mode = 'pass';
    state.child = null;
    // The honest variant: the RPC answers truthfully again after the restart.
    if (mode === 'accepted-then-unknown-honest-restart') state.hidden = new Set();
    // Give a forwarded transaction time to land before judging.
    await new Promise((r) => setTimeout(r, 15_000));
    const second = await child('restart', { store, rpc, sink, idem });
    await new Promise((r) => setTimeout(r, 15_000));

    const sinkBalance = await pub.getBalance({ address: sink });
    const landed = sinkBalance / AMOUNT_WEI;
    const nonceAfter = await pub.getTransactionCount({ address: self });
    const rec = (type) => second.records.find((r) => r.type === type);
    const outstanding = rec('outstanding')?.records ?? [];
    const failures = [];
    // Before broadcast nothing reached the chain, so either outcome is sound:
    // nothing lands, or reconcile rebroadcasts the one stored signature.
    const expectedLanded = mode === 'kill-before-broadcast' ? null : 1n;
    if (landed > 1n) failures.push(`DUPLICATE: ${landed} payments reached the sink for one intent`);
    if (expectedLanded !== null && landed !== expectedLanded && landed <= 1n) {
      failures.push(`expected ${expectedLanded} payment on chain, saw ${landed}`);
    }
    if (rec('replay')?.outcome === 'executed' && landed > 1n) failures.push('replay signed a second transaction');
    const identified = outstanding.some((r) => r.txHash) || rec('final')?.txHash;
    if (expectedLanded === 1n && !identified) failures.push('restart cannot identify the transaction that landed: no hash in the store');

    reports.push({
      mode,
      firstProcess: first.signal ?? first.records.at(-1),
      proxySaw: state.sentHashes,
      outstanding,
      reconcile: rec('reconcile')?.result ?? rec('reconcile-error'),
      replay: rec('replay'),
      final: rec('final'),
      onChain: { landed: landed.toString(), nonceDelta: nonceAfter - nonceBefore },
      failures,
    });
    const r = reports.at(-1);
    console.log(`${failures.length ? 'FAIL' : 'PASS'} ${mode}`);
    console.log(JSON.stringify(r, null, 2));
  }
  server.close();
  process.exitCode = reports.some((r) => r.failures.length) ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});
