/**
 * Persistence.
 *
 * The memory and SQLite adapters must behave identically for spend accounting,
 * so the same suite runs against both. SQLite additionally has to keep limits
 * intact across a restart, which is the whole reason it exists.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { FixedClock } from '../src/core/clock.js';
import { openStore } from '../src/persistence/index.js';
import { MemoryStore } from '../src/persistence/memory.js';
import { SqliteStore } from '../src/persistence/sqlite.js';
import { microsToUsd, usdToMicros } from '../src/persistence/accounting.js';
import type { Hex } from '../src/core/types.js';
import type { ReserveSpendRequest, Store } from '../src/persistence/types.js';

const HASH: Hex = `0x${'11'.repeat(32)}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const tempDirs: string[] = [];

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flare-agent-test-'));
  tempDirs.push(dir);
  return join(dir, 'runtime.db');
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

let hashCounter = 0;
/** A distinct action per call, unless a test pins `actionHash` to model a repeat. */
function distinctHash(): Hex {
  hashCounter += 1;
  return `0x${hashCounter.toString(16).padStart(64, '0')}`;
}

function request(overrides: Partial<ReserveSpendRequest> = {}): ReserveSpendRequest {
  return {
    idempotencyKey: `key-${Math.random()}`,
    actionHash: distinctHash(),
    actionType: 'native_transfer',
    assetKey: 'coston2:native',
    assetAmount: '1000',
    usdAmount: '1',
    windows: [{ windowMs: DAY_MS, maxUsd: '10', label: 'daily' }],
    ...overrides,
  };
}

describe('accounting arithmetic', () => {
  it('converts USD strings to micro-dollars without floating point', () => {
    expect(usdToMicros('0.25')).toBe(250_000n);
    expect(usdToMicros('10')).toBe(10_000_000n);
    expect(usdToMicros('0.000001')).toBe(1n);
    // Beyond six places the value truncates rather than rounding up.
    expect(usdToMicros('0.0000019')).toBe(1n);
  });

  it('round-trips through micro-dollars', () => {
    expect(microsToUsd(usdToMicros('12.5'))).toBe('12.5');
    expect(microsToUsd(usdToMicros('3'))).toBe('3');
  });

  it('rejects a malformed USD string rather than treating it as zero', () => {
    expect(() => usdToMicros('abc')).toThrow(/Invalid USD amount/);
    expect(() => usdToMicros('-1')).toThrow(/Invalid USD amount/);
  });
});

/** The same behavioural contract, run against every adapter. */
function describeStore(name: string, create: (clock: FixedClock) => Store): void {
  describe(`store: ${name}`, () => {
    it('reserves within the window and refuses beyond it', async () => {
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      for (let index = 0; index < 10; index += 1) {
        const outcome = await store.reserveSpend(request({ idempotencyKey: `k${index}` }));
        expect(outcome.status).toBe('reserved');
      }

      const eleventh = await store.reserveSpend(request({ idempotencyKey: 'k10' }));
      expect(eleventh.status).toBe('limit_exceeded');
      if (eleventh.status === 'limit_exceeded') {
        expect(eleventh.reasons[0]).toContain('daily');
      }
      await store.close();
    });

    it('returns the existing reservation for a repeated idempotency key', async () => {
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      const first = await store.reserveSpend(request({ idempotencyKey: 'same' }));
      const second = await store.reserveSpend(request({ idempotencyKey: 'same' }));

      expect(first.status).toBe('reserved');
      expect(second.status).toBe('duplicate');
      if (first.status === 'reserved' && second.status === 'duplicate') {
        expect(second.record.id).toBe(first.record.id);
      }
      await store.close();
    });

    it('refuses the same action under a new key while the first is unsettled', async () => {
      // After a crash the caller cannot tell whether the first copy went out.
      // A fresh idempotency key must not let it be signed a second time.
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      const first = await store.reserveSpend(request({ idempotencyKey: 'a', actionHash: HASH }));
      expect(first.status).toBe('reserved');
      if (first.status !== 'reserved') return;
      await store.updateSpendState(first.record.id, 'submitted', { txHash: '0xabc' });

      const again = await store.reserveSpend(request({ idempotencyKey: 'b', actionHash: HASH }));
      expect(again.status).toBe('duplicate');
      if (again.status === 'duplicate') {
        expect(again.match).toBe('same_action');
        expect(again.record.id).toBe(first.record.id);
      }
      await store.close();
    });

    it('allows the same action again once the first has settled', async () => {
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      const first = await store.reserveSpend(request({ idempotencyKey: 'a', actionHash: HASH }));
      if (first.status !== 'reserved') throw new Error('setup');
      await store.updateSpendState(first.record.id, 'confirmed');

      const again = await store.reserveSpend(request({ idempotencyKey: 'b', actionHash: HASH }));
      expect(again.status).toBe('reserved');
      await store.close();
    });

    it('does not treat a different action type with the same hash as a repeat', async () => {
      // Attached native collateral is reserved under the parent's hash.
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      await store.reserveSpend(request({ idempotencyKey: 'a', actionHash: HASH }));
      const native = await store.reserveSpend(
        request({
          idempotencyKey: 'a:native',
          actionHash: HASH,
          actionType: 'native_transfer:native',
        }),
      );
      expect(native.status).toBe('reserved');
      await store.close();
    });

    it('frees budget when a reservation is released', async () => {
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      const outcome = await store.reserveSpend(request({ idempotencyKey: 'r1', usdAmount: '10' }));
      expect(outcome.status).toBe('reserved');

      const blocked = await store.reserveSpend(request({ idempotencyKey: 'r2', usdAmount: '1' }));
      expect(blocked.status).toBe('limit_exceeded');

      if (outcome.status === 'reserved') {
        await store.updateSpendState(outcome.record.id, 'released');
      }

      const afterRelease = await store.reserveSpend(
        request({ idempotencyKey: 'r3', usdAmount: '1' }),
      );
      expect(afterRelease.status).toBe('reserved');
      await store.close();
    });

    it('rolls the window forward as time passes', async () => {
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      await store.reserveSpend(request({ idempotencyKey: 'd1', usdAmount: '10' }));
      expect((await store.reserveSpend(request({ idempotencyKey: 'd2' }))).status).toBe(
        'limit_exceeded',
      );

      clock.advance(DAY_MS + 1000);
      expect((await store.reserveSpend(request({ idempotencyKey: 'd3' }))).status).toBe('reserved');
      await store.close();
    });

    it('enforces a total limit that never rolls over', async () => {
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      const total = { windowMs: null, maxUsd: '5', label: 'total' } as const;
      await store.reserveSpend(request({ idempotencyKey: 't1', usdAmount: '5', windows: [total] }));
      clock.advance(DAY_MS * 30);
      const blocked = await store.reserveSpend(
        request({ idempotencyKey: 't2', usdAmount: '1', windows: [total] }),
      );
      expect(blocked.status).toBe('limit_exceeded');
      await store.close();
    });

    it('enforces deterministic per-asset unit limits', async () => {
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      const assetWindows = [{ windowMs: DAY_MS, maxUnits: '1500', label: 'perAsset.dailyUnits' }];
      const first = await store.reserveSpend(
        request({ idempotencyKey: 'a1', usdAmount: null, windows: [], assetWindows }),
      );
      expect(first.status).toBe('reserved');

      const second = await store.reserveSpend(
        request({ idempotencyKey: 'a2', usdAmount: null, windows: [], assetWindows }),
      );
      expect(second.status).toBe('limit_exceeded');
      await store.close();
    });

    it('fails closed when a USD window meets an unpriced action', async () => {
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      const outcome = await store.reserveSpend(request({ idempotencyKey: 'u1', usdAmount: null }));
      expect(outcome.status).toBe('limit_exceeded');
      if (outcome.status === 'limit_exceeded') {
        expect(outcome.reasons[0]).toContain('no price could be resolved');
      }
      await store.close();
    });

    it('does not let concurrent reservations exceed the window', async () => {
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      const attempts = Array.from({ length: 8 }, (_, index) =>
        store.reserveSpend(
          request({
            idempotencyKey: `c${index}`,
            usdAmount: '2',
            windows: [{ windowMs: DAY_MS, maxUsd: '10', label: 'daily' }],
          }),
        ),
      );
      const outcomes = await Promise.all(attempts);
      const reserved = outcomes.filter((outcome) => outcome.status === 'reserved');
      expect(reserved).toHaveLength(5);
      await store.close();
    });

    it('stores and retrieves approvals, executions, payments and workflows', async () => {
      const clock = new FixedClock();
      const store = create(clock);
      await store.init();

      await store.createApproval({
        id: 'apr_1',
        actionHash: HASH,
        actionType: 'native_transfer',
        action: { type: 'native_transfer' },
        status: 'pending',
        reasons: ['above threshold'],
        createdAt: clock.nowIso(),
        expiresAt: new Date(clock.now() + 60_000).toISOString(),
        summary: { actionType: 'native_transfer' },
      });
      expect((await store.findPendingApprovalByActionHash(HASH))?.id).toBe('apr_1');
      await store.updateApproval('apr_1', { status: 'approved', decidedBy: 'owner' });
      expect((await store.getApproval('apr_1'))?.status).toBe('approved');

      await store.upsertExecution({
        actionId: 'act_1',
        idempotencyKey: 'exec-1',
        actionHash: HASH,
        actionType: 'native_transfer',
        status: 'confirmed',
        createdAt: clock.nowIso(),
        updatedAt: clock.nowIso(),
        audit: {},
      });
      expect((await store.findExecutionByIdempotencyKey('exec-1'))?.actionId).toBe('act_1');

      await store.createX402Payment({
        id: 'x402_1',
        idempotencyKey: 'pay-1',
        actionHash: HASH,
        endpoint: 'https://example.com/paid',
        network: 'eip155:14',
        token: '0xe7cd86e13AC4309349F30B3435a9d337750fC82D',
        amount: '1000',
        payTo: '0x0A617D605a1010a74B8dA756E48D75bCef110ef4',
        nonce: `0x${'aa'.repeat(32)}`,
        validUntil: 1_800_000_000,
        status: 'signed',
        createdAt: clock.nowIso(),
        updatedAt: clock.nowIso(),
        meta: {},
      });
      expect((await store.findX402PaymentByNonce(`0x${'aa'.repeat(32)}`))?.id).toBe('x402_1');
      await store.updateX402Payment('x402_1', { status: 'settled', receiptId: 'rcpt-1' });
      expect((await store.getX402Payment('x402_1'))?.receiptId).toBe('rcpt-1');

      await store.createWorkflow({
        id: 'wfl_1',
        kind: 'fxrp-mint',
        status: 'pending',
        createdAt: clock.nowIso(),
        updatedAt: clock.nowIso(),
        context: { lots: '1' },
        steps: [{ index: 0, name: 'xrpl_payment', status: 'pending' }],
      });
      await store.updateWorkflow('wfl_1', { status: 'running' });
      expect((await store.getWorkflow('wfl_1'))?.status).toBe('running');

      await store.appendAudit({
        id: 'aud_1',
        actionId: 'act_1',
        createdAt: clock.nowIso(),
        record: { status: 'confirmed' },
      });
      expect(await store.listAudit()).toHaveLength(1);

      await store.close();
    });
  });
}

describeStore('memory', (clock) => new MemoryStore({ clock }));
describeStore('sqlite', (clock) => new SqliteStore(tempDb(), { clock }));

describe('store: sqlite durability', () => {
  it('keeps cumulative limits in force across a restart', async () => {
    const path = tempDb();
    const clock = new FixedClock();

    const first = new SqliteStore(path, { clock });
    await first.init();
    for (let index = 0; index < 10; index += 1) {
      expect((await first.reserveSpend(request({ idempotencyKey: `p${index}` }))).status).toBe(
        'reserved',
      );
    }
    await first.close();

    // A restart must not hand the agent a fresh daily budget.
    const second = new SqliteStore(path, { clock });
    await second.init();
    const outcome = await second.reserveSpend(request({ idempotencyKey: 'after-restart' }));
    expect(outcome.status).toBe('limit_exceeded');
    await second.close();
  });

  it('remembers a signed payment across a restart so it is not repeated', async () => {
    const path = tempDb();
    const clock = new FixedClock();
    const nonce = `0x${'bb'.repeat(32)}`;

    const first = new SqliteStore(path, { clock });
    await first.init();
    await first.createX402Payment({
      id: 'x402_restart',
      idempotencyKey: 'fx-lookup-1',
      actionHash: HASH,
      endpoint: 'https://app.proofrails.com/v1/x402/premium/fx-lookup',
      network: 'eip155:14',
      token: '0xe7cd86e13AC4309349F30B3435a9d337750fC82D',
      amount: '1000',
      payTo: '0x0A617D605a1010a74B8dA756E48D75bCef110ef4',
      nonce,
      validUntil: 1_800_000_000,
      status: 'unknown',
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
      meta: {},
    });
    await first.close();

    const second = new SqliteStore(path, { clock });
    await second.init();
    const recovered = await second.findX402PaymentByIdempotencyKey('fx-lookup-1');
    expect(recovered?.status).toBe('unknown');
    expect(recovered?.nonce).toBe(nonce);
    await second.close();
  });
});

describe('store: opening under contention (battle test F1)', () => {
  it('waits for a lock and then throws, never falling back to memory', async () => {
    const path = tempDb();
    // Rollback-journal mode with an exclusive lock blocks other connections
    // from reading, which is the contention a starting worker can meet.
    const holder = new DatabaseSync(path);
    holder.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE hold (x);');
    const warnings: string[] = [];
    const logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (message: string) => void warnings.push(message),
      error: () => undefined,
      child: () => logger,
    };

    const started = Date.now();
    await expect(openStore({ kind: 'sqlite', path }, { logger })).rejects.toThrow(/locked/);
    // busy_timeout applied to the very first statement, so it waited.
    expect(Date.now() - started).toBeGreaterThanOrEqual(4500);
    expect(warnings).toEqual([]);

    holder.exec('ROLLBACK');
    holder.close();
    const store = await openStore({ kind: 'sqlite', path }, { logger });
    expect(store.kind).toBe('sqlite');
    await store.close();
  }, 20_000);
});

describe('store: in-memory selection (battle test F2)', () => {
  it('warns that limits hold only within this process', async () => {
    const warnings: string[] = [];
    const logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (message: string) => void warnings.push(message),
      error: () => undefined,
      child: () => logger,
    };
    const store = await openStore({ kind: 'memory' }, { logger });
    expect(store.kind).toBe('memory');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('only within this process');
    await store.close();
  });
});
