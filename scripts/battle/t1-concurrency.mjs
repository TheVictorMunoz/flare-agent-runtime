#!/usr/bin/env node
/**
 * Battle test T1: cross-process concurrency against one store file (closes B4).
 *
 * Drives real OS processes, not workers or promises, through the public
 * `AgentWallet.authorize` path with a recording signer. Nothing is signed for
 * real and nothing touches a network.
 *
 *   npm run build
 *   FLARE_AGENT_STORE=.flare-agent/battle-t1.db \
 *     node scripts/battle/t1-concurrency.mjs --processes 8 --actions 50 --runs 20
 *
 * Scenarios (`--scenario`, default `all`):
 *   limit   N processes race one cumulative limit; summed spend must stay within it
 *   busy    one process holds the write lock past busy_timeout; others must fail cleanly
 *   kill    processes are SIGKILLed mid-reservation; the file must stay consistent
 *   memory  the same race against the in-memory store, which cannot enforce it
 *
 * Exit code 0 only when every assertion in every run held. Each failed
 * assertion is printed; nothing is retried to turn a run green.
 */

import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SCRIPT), '..', '..');
const DIST = pathToFileURL(resolve(ROOT, 'dist', 'index.js')).href;

const LIMIT_USD = 100;
const ACTION_USD = 1;
/** Native amounts are base units: 10^18 wei is one C2FLR, priced at $1. */
const ACTION_WEI = (10n ** 18n * BigInt(ACTION_USD)).toString();
const BOB = '0x2222222222222222222222222222222222222222';
const ALICE = '0x1111111111111111111111111111111111111111';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key.slice(2)] = true;
    else {
      args[key.slice(2)] = next;
      i += 1;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

// ---------------------------------------------------------------------------
// Child roles
// ---------------------------------------------------------------------------

async function buildWallet(storeKind, storePath, limitUsd, warnings) {
  const rt = await import(DIST);
  const logger = rt.createLogger({
    level: 'warn',
    sink: (line) => warnings.push(line),
  });
  const store = await rt.openStore(
    storeKind === 'memory' ? { kind: 'memory' } : { kind: 'sqlite', path: storePath },
    { logger },
  );
  const policy = rt.parsePolicy({
    agent: { name: 'battle-t1' },
    networks: ['coston2'],
    simulation: { requireForEvmWrites: false, allowFailureOverride: false },
    contracts: { default: 'allow', allow: [], block: [], allowUndecodable: false },
    spending: { dailyUsd: String(limitUsd), totalUsd: String(limitUsd) },
  });
  const clock = rt.systemClock;
  const resolver = new rt.ChainedPriceResolver([
    new rt.StaticPriceResolver({ 'coston2:native': '1' }),
    new rt.NullPriceResolver(),
  ]);
  const engine = new rt.PolicyEngine(policy, resolver, clock);
  const approvals = new rt.ApprovalManager(store, clock, policy.approval.expiryMinutes);
  const audit = new rt.AuditLog(store, clock, rt.silentLogger);
  const evmSigner = {
    kind: 'recording',
    developmentOnly: true,
    async getAddress() {
      return ALICE;
    },
    async signTransaction() {
      return `0x${'ab'.repeat(32)}`;
    },
    async signTypedData() {
      return `0x${'cd'.repeat(65)}`;
    },
  };
  const wallet = new rt.AgentWallet({
    engine,
    approvals,
    store,
    audit,
    clock,
    logger: rt.silentLogger,
    evmSigner,
  });
  return { rt, wallet, store };
}

function classify(error) {
  const name = error?.name ?? '';
  const message = String(error?.message ?? error);
  if (name === 'PolicyDeniedError') return { outcome: 'denied', detail: message };
  if (name === 'ReconciliationRequiredError') return { outcome: 'duplicate', detail: message };
  if (/database is locked|SQLITE_BUSY|busy/i.test(message))
    return { outcome: 'busy', detail: message };
  return { outcome: 'error', detail: `${name}: ${message}` };
}

function emit(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

async function runWorker() {
  const id = String(args.id);
  const actions = Number(args.actions);
  const shared = Number(args.shared ?? Math.floor(actions / 2));
  const startAt = Number(args['start-at'] ?? 0);
  const limitUsd = Number(args.limit ?? LIMIT_USD);
  const loop = Boolean(args.loop);
  const warnings = [];
  const { rt, wallet, store } = await buildWallet(args.store, args.path, limitUsd, warnings);

  // Line every process up on one instant so the reservations really overlap.
  while (Date.now() < startAt) await new Promise((r) => setTimeout(r, 1));
  emit({ type: 'ready', id, storeKind: store.kind, warnings });

  for (let i = 0; loop || i < actions; i += 1) {
    // The first `shared` keys are the same in every process, so duplicate
    // reservations of one intent race each other. The rest are unique.
    const key = !loop && i < shared ? `shared-${i}` : `p${id}-${i}`;
    const action = rt.normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: ACTION_WEI,
    });
    const started = Date.now();
    try {
      const grant = await wallet.authorize(action, { idempotencyKey: key });
      emit({
        type: 'attempt',
        id,
        key,
        outcome: 'reserved',
        spendId: grant.spendId,
        started,
        ended: Date.now(),
      });
    } catch (error) {
      emit({ type: 'attempt', id, key, ...classify(error), started, ended: Date.now() });
    }
  }
  await store.close();
  emit({ type: 'done', id });
}

async function runHolder() {
  // Create the schema through the real store, then take the write lock raw and
  // sit on it longer than busy_timeout (5000 ms).
  const rt = await import(DIST);
  const store = await rt.openStore({ kind: 'sqlite', path: args.path });
  await store.close();
  const db = new DatabaseSync(args.path);
  db.exec('BEGIN IMMEDIATE');
  emit({ type: 'locked', at: Date.now() });
  await new Promise((r) => setTimeout(r, Number(args['hold-ms'])));
  db.exec('ROLLBACK');
  emit({ type: 'unlocked', at: Date.now() });
  db.close();
}

// ---------------------------------------------------------------------------
// Parent
// ---------------------------------------------------------------------------

function child(role, extra) {
  const argv = [SCRIPT, '--role', role];
  for (const [k, v] of Object.entries(extra)) argv.push(`--${k}`, String(v));
  const proc = spawn(process.execPath, ['--no-warnings', ...argv], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const records = [];
  let buffer = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        const record = JSON.parse(line);
        records.push(record);
        proc.emit('record', record);
      } catch {
        stderr += `unparseable stdout: ${line}\n`;
      }
    }
  });
  proc.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((r) =>
    proc.on('exit', (code, signal) => r({ code, signal, records, stderr })),
  );
  return { proc, records, exited };
}

function freshPath(base, label) {
  const path = resolve(ROOT, `${base}.${label}`);
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(path + suffix)) rmSync(path + suffix);
  }
  return path;
}

function readDb(path) {
  const db = new DatabaseSync(path);
  const integrity = db.prepare('PRAGMA integrity_check').get();
  const rows = db.prepare('SELECT * FROM spend').all();
  db.close();
  return { integrity: Object.values(integrity)[0], rows };
}

const CONSUMING = new Set(['reserved', 'submitted', 'confirmed']);
const STATES = new Set(['reserved', 'submitted', 'confirmed', 'released', 'failed']);

/** A row is torn if any field the runtime always writes is missing or invalid. */
function tornRow(row) {
  for (const field of [
    'id',
    'idempotency_key',
    'action_hash',
    'action_type',
    'asset_key',
    'asset_amount',
    'created_at',
    'updated_at',
    'meta',
  ]) {
    if (row[field] === null || row[field] === undefined || row[field] === '')
      return `${field} empty`;
  }
  if (!STATES.has(row.state)) return `state ${row.state}`;
  try {
    JSON.parse(row.meta);
  } catch {
    return 'meta not JSON';
  }
  return null;
}

function check(failures, condition, message) {
  if (!condition) failures.push(message);
}

/** Every worker asked for SQLite. One that got anything else is enforcing a private budget. */
function checkStoreKind(failures, results) {
  const ready = results.flatMap((r) => r.records.filter((x) => x.type === 'ready'));
  const wrong = ready.filter((r) => r.storeKind !== 'sqlite');
  check(
    failures,
    wrong.length === 0,
    `FELL BACK: ${wrong.length} of ${ready.length} workers asked for SQLite and silently got ${wrong[0]?.storeKind}: ${wrong[0]?.warnings?.[0] ?? 'no warning'}`,
  );
  return wrong.length;
}

async function scenarioLimit(run, base, processes, actions) {
  const path = freshPath(base, `limit-${run}`);
  // Create the schema once so no child races the CREATE TABLE statements.
  const rt = await import(DIST);
  await (await rt.openStore({ kind: 'sqlite', path })).close();

  const startAt = Date.now() + 1500;
  const children = Array.from({ length: processes }, (_, i) =>
    child('worker', { id: i, store: 'sqlite', path, actions, 'start-at': startAt }),
  );
  const results = await Promise.all(children.map((c) => c.exited));
  const attempts = results.flatMap((r) => r.records.filter((x) => x.type === 'attempt'));
  const failures = [];

  results.forEach((r, i) =>
    check(
      failures,
      r.code === 0,
      `worker ${i} exited ${r.code ?? r.signal}: ${r.stderr.slice(0, 300)}`,
    ),
  );
  const fellBack = checkStoreKind(failures, results);

  const { integrity, rows } = readDb(path);
  const consuming = rows.filter((r) => CONSUMING.has(r.state));
  const spent = consuming.reduce((sum, r) => sum + Number(r.usd_amount), 0);
  const counts = Object.groupBy(attempts, (a) => a.outcome);
  const tally = Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, v.length]));

  check(failures, integrity === 'ok', `integrity_check: ${integrity}`);
  check(
    failures,
    spent <= LIMIT_USD,
    `OVERSPEND: ${spent} USD reserved against a ${LIMIT_USD} USD limit`,
  );
  check(
    failures,
    attempts.length === processes * actions,
    `expected ${processes * actions} attempts, saw ${attempts.length}`,
  );
  check(
    failures,
    !counts.error,
    `unexpected errors: ${(counts.error ?? [])
      .slice(0, 3)
      .map((a) => a.detail)
      .join(' | ')}`,
  );

  // No intent reserved twice, in the database or in what the processes saw.
  const byKey = Object.groupBy(consuming, (r) => r.idempotency_key);
  const doubled = Object.entries(byKey).filter(([, v]) => v.length > 1);
  check(
    failures,
    doubled.length === 0,
    `keys reserved twice in the store: ${doubled.map(([k]) => k).join(', ')}`,
  );
  const reservedAttempts = counts.reserved ?? [];
  const reservedByKey = Object.groupBy(reservedAttempts, (a) => a.key);
  const doubleReported = Object.entries(reservedByKey).filter(([, v]) => v.length > 1);
  check(
    failures,
    doubleReported.length === 0,
    `keys two processes both believed they reserved: ${doubleReported.map(([k]) => k).join(', ')}`,
  );

  // Every reservation a process was told about exists, and nothing exists that
  // no process was told about.
  const rowIds = new Set(consuming.map((r) => r.id));
  const reportedIds = new Set(reservedAttempts.map((a) => a.spendId));
  check(
    failures,
    [...reportedIds].every((id) => rowIds.has(id)),
    'a process holds a grant whose reservation is not in the store',
  );
  check(
    failures,
    [...rowIds].every((id) => reportedIds.has(id)),
    'the store holds a reservation no process was told about',
  );

  // A denial must leave nothing behind for a key only that process used.
  const rowKeys = new Set(consuming.map((r) => r.idempotency_key));
  const deniedUnique = (counts.denied ?? []).filter((a) => !a.key.startsWith('shared-'));
  const deniedButReserved = deniedUnique.filter((a) => rowKeys.has(a.key));
  check(
    failures,
    deniedButReserved.length === 0,
    `denied and reserved: ${deniedButReserved.map((a) => a.key).join(', ')}`,
  );

  // A duplicate answer is only correct when the key really is held.
  const badDuplicates = (counts.duplicate ?? []).filter((a) => !rowKeys.has(a.key));
  check(
    failures,
    badDuplicates.length === 0,
    `duplicate reported for a key nobody holds: ${badDuplicates.map((a) => a.key).join(', ')}`,
  );

  // With more distinct keys than budget, a correct store fills the budget
  // exactly. Less means spurious denials, which is a finding even if safe.
  check(
    failures,
    spent === LIMIT_USD || (counts.busy ?? []).length > 0,
    `budget underfilled: ${spent} of ${LIMIT_USD} with no busy errors to explain it`,
  );

  return { scenario: 'limit', run, spent, rows: rows.length, fellBack, tally, failures };
}

async function scenarioBusy(run, base) {
  const path = freshPath(base, `busy-${run}`);
  const holdMs = 8000;
  const holder = child('holder', { path, 'hold-ms': holdMs });
  const locked = await new Promise((r) =>
    holder.proc.on('record', (rec) => rec.type === 'locked' && r(rec.at)),
  );
  const workers = Array.from({ length: 4 }, (_, i) =>
    child('worker', { id: i, store: 'sqlite', path, actions: 3, shared: 0, 'start-at': 0 }),
  );
  const [holderResult, ...results] = await Promise.all([
    holder.exited,
    ...workers.map((w) => w.exited),
  ]);
  const unlocked = holderResult.records.find((r) => r.type === 'unlocked')?.at ?? Infinity;
  const attempts = results.flatMap((r) => r.records.filter((x) => x.type === 'attempt'));
  const failures = [];

  results.forEach((r, i) =>
    check(
      failures,
      r.code === 0,
      `worker ${i} exited ${r.code ?? r.signal}: ${r.stderr.slice(0, 300)}`,
    ),
  );
  const busy = attempts.filter((a) => a.outcome === 'busy');
  const errors = attempts.filter((a) => a.outcome === 'error');
  const reservedDuringLock = attempts.filter((a) => a.outcome === 'reserved' && a.ended < unlocked);
  const reservedAfter = attempts.filter((a) => a.outcome === 'reserved' && a.ended >= unlocked);
  const shortWaits = busy.filter((a) => a.ended - a.started < 4500);

  check(failures, busy.length > 0, 'no attempt hit busy_timeout while the lock was held');
  check(
    failures,
    errors.length === 0,
    `unclean failures: ${errors
      .slice(0, 3)
      .map((a) => a.detail)
      .join(' | ')}`,
  );
  check(
    failures,
    reservedDuringLock.length === 0,
    `${reservedDuringLock.length} reservations completed while another process held the write lock`,
  );
  check(
    failures,
    shortWaits.length === 0,
    `${shortWaits.length} busy failures returned before busy_timeout (5000 ms)`,
  );
  check(failures, reservedAfter.length > 0, 'nothing could reserve after the lock was released');

  const { integrity, rows } = readDb(path);
  check(failures, integrity === 'ok', `integrity_check: ${integrity}`);
  const torn = rows.map(tornRow).filter(Boolean);
  check(failures, torn.length === 0, `torn rows: ${torn.join(', ')}`);
  check(
    failures,
    rows.length === reservedAfter.length,
    `store holds ${rows.length} rows, processes reported ${reservedAfter.length} reservations`,
  );

  return {
    scenario: 'busy',
    run,
    lockHeldMs: unlocked - locked,
    tally: { busy: busy.length, reservedAfter: reservedAfter.length, errors: errors.length },
    failures,
  };
}

async function scenarioKill(run, base, processes, kills) {
  const path = freshPath(base, `kill-${run}`);
  const rt = await import(DIST);
  await (await rt.openStore({ kind: 'sqlite', path })).close();

  // A limit high enough that every attempt is a real write transaction, so a
  // kill lands inside one as often as possible.
  const limit = 1_000_000;
  const all = [];
  let killed = 0;
  let spawned = 0;
  const live = new Set();

  const spawnOne = () => {
    const c = child('worker', {
      id: `k${spawned}`,
      store: 'sqlite',
      path,
      loop: true,
      limit,
      'start-at': 0,
    });
    spawned += 1;
    live.add(c);
    all.push(c);
    return c;
  };
  for (let i = 0; i < processes; i += 1) spawnOne();

  while (killed < kills) {
    await new Promise((r) => setTimeout(r, 40 + Math.random() * 160));
    const ready = [...live].filter((c) => c.records.some((r) => r.type === 'ready'));
    if (ready.length === 0) continue;
    const victim = ready[Math.floor(Math.random() * ready.length)];
    victim.proc.kill('SIGKILL');
    live.delete(victim);
    killed += 1;
    spawnOne();
  }
  for (const c of live) c.proc.kill('SIGKILL');
  const results = await Promise.all(all.map((c) => c.exited));

  const failures = [];
  const attempts = results.flatMap((r) => r.records.filter((x) => x.type === 'attempt'));
  const errors = attempts.filter((a) => a.outcome === 'error');
  check(
    failures,
    errors.length === 0,
    `unclean failures: ${errors
      .slice(0, 3)
      .map((a) => a.detail)
      .join(' | ')}`,
  );
  const fellBack = checkStoreKind(failures, results);

  const { integrity, rows } = readDb(path);
  check(failures, integrity === 'ok', `integrity_check: ${integrity}`);
  const torn = rows.map(tornRow).filter(Boolean);
  check(failures, torn.length === 0, `torn rows: ${torn.join(', ')}`);

  // A kill between COMMIT and the process hearing about it leaves a
  // reservation nobody holds a grant for. At most one per kill is possible.
  const reported = new Set(attempts.filter((a) => a.outcome === 'reserved').map((a) => a.spendId));
  const rowIds = new Set(rows.map((r) => r.id));
  const lost = [...reported].filter((id) => !rowIds.has(id));
  check(
    failures,
    lost.length === 0,
    `LOST: ${lost.length} reservations a process was granted are not in the store, so their spend is no longer counted`,
  );
  const orphans = rows.filter((r) => !reported.has(r.id));
  check(
    failures,
    orphans.length <= killed + processes,
    `${orphans.length} orphaned reservations from ${killed + processes} kills`,
  );
  const nonConsumingOrphans = orphans.filter((r) => !CONSUMING.has(r.state));
  check(
    failures,
    nonConsumingOrphans.length === 0,
    'an orphan is in a non-consuming state, so its spend is no longer counted',
  );

  // The lock must not survive the processes that died holding it, and the
  // orphans must be visible to the runtime's own reconciliation view.
  const warnings = [];
  const { wallet, store } = await buildWallet('sqlite', path, limit, warnings);
  const started = Date.now();
  const action = rt.normalizeAction({
    type: 'native_transfer',
    network: 'coston2',
    recipient: BOB,
    amount: ACTION_WEI,
  });
  let after = 'reserved';
  try {
    await wallet.authorize(action, { idempotencyKey: `after-kill-${run}` });
  } catch (error) {
    after = classify(error).detail;
  }
  const outstanding = await wallet.outstandingSignedActions();
  await store.close();
  const outstandingIds = new Set(outstanding.map((r) => r.id));
  check(
    failures,
    after === 'reserved',
    `a fresh process could not reserve after the kills: ${after}`,
  );
  check(
    failures,
    Date.now() - started < 4500,
    'a fresh reservation waited on a lock held by a dead process',
  );
  check(
    failures,
    orphans.every((r) => outstandingIds.has(r.id)),
    'an orphaned reservation is missing from outstandingSignedActions',
  );

  return {
    scenario: 'kill',
    run,
    kills: killed + processes,
    rows: rows.length,
    orphans: orphans.length,
    lost: lost.length,
    fellBack,
    tally: { reserved: reported.size, errors: errors.length },
    failures,
  };
}

async function scenarioMemory(run, processes, actions) {
  const startAt = Date.now() + 1500;
  const children = Array.from({ length: processes }, (_, i) =>
    child('worker', { id: i, store: 'memory', actions, shared: 0, 'start-at': startAt }),
  );
  const results = await Promise.all(children.map((c) => c.exited));
  const attempts = results.flatMap((r) => r.records.filter((x) => x.type === 'attempt'));
  const reserved = attempts.filter((a) => a.outcome === 'reserved').length;
  const spent = reserved * ACTION_USD;
  const ready = results.flatMap((r) => r.records.filter((x) => x.type === 'ready'));
  const warned = ready.filter((r) => r.warnings.length > 0).length;

  // The memory store cannot see other processes, so it will overspend. The
  // requirement is that it says so, not that it holds.
  const failures = [];
  check(
    failures,
    ready.every((r) => r.storeKind === 'memory'),
    'a worker did not get the memory store',
  );
  check(
    failures,
    warned === processes,
    `${processes - warned} of ${processes} processes enforced a ${LIMIT_USD} USD limit they cannot enforce, without a warning; ${spent} USD reserved in total`,
  );
  return { scenario: 'memory', run, spent, warnedProcesses: warned, failures };
}

async function main() {
  if (args.role === 'worker') return runWorker();
  if (args.role === 'holder') return runHolder();

  const base = process.env.FLARE_AGENT_STORE ?? '.flare-agent/battle-t1.db';
  const processes = Number(args.processes ?? 8);
  const actions = Number(args.actions ?? 50);
  const runs = Number(args.runs ?? 20);
  const scenario = String(args.scenario ?? 'all');
  const want = (s) => scenario === 'all' || scenario === s;

  console.log(
    `T1 cross-process concurrency: ${processes} processes x ${actions} actions, ${runs} runs, limit ${LIMIT_USD} USD`,
  );
  const reports = [];
  const log = (r) => {
    reports.push(r);
    const status = r.failures.length === 0 ? 'PASS' : 'FAIL';
    const { failures, scenario: s, run, ...rest } = r;
    console.log(`${status} ${s} run ${run} ${JSON.stringify(rest)}`);
    for (const f of failures) console.log(`     - ${f}`);
  };

  if (want('limit'))
    for (let run = 1; run <= runs; run += 1)
      log(await scenarioLimit(run, base, processes, actions));
  if (want('busy'))
    for (let run = 1; run <= Math.min(runs, 3); run += 1) log(await scenarioBusy(run, base));
  if (want('kill'))
    for (let run = 1; run <= Math.min(runs, 5); run += 1)
      log(await scenarioKill(run, base, processes, 30));
  if (want('memory')) log(await scenarioMemory(1, processes, actions));

  const bySc = Object.groupBy(reports, (r) => r.scenario);
  console.log('\nSummary');
  for (const [s, rs] of Object.entries(bySc)) {
    const failed = rs.filter((r) => r.failures.length > 0).length;
    console.log(`  ${s}: ${rs.length - failed}/${rs.length} runs passed`);
  }
  const anyFail = reports.some((r) => r.failures.length > 0);
  process.exitCode = anyFail ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});
