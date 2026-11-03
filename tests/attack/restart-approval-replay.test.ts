/**
 * Approval replay across a restart.
 *
 * An approval is single-use. The release adversarial review reported that a
 * restart lets one approval sign twice. These cases rebuild the wallet on the
 * same SQLite file, as a real restart would, and try to redeem the approval
 * again after it has already signed.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeAction } from '../../src/actions/normalize.js';
import { AuditLog } from '../../src/core/audit.js';
import { FixedClock } from '../../src/core/clock.js';
import { ApprovalMismatchError, ApprovalRequiredError } from '../../src/core/errors.js';
import { silentLogger } from '../../src/core/logger.js';
import { SqliteStore } from '../../src/persistence/sqlite.js';
import { ApprovalManager } from '../../src/policy/approvals.js';
import { PolicyEngine } from '../../src/policy/engine.js';
import { StaticPriceResolver } from '../../src/policy/price.js';
import { parsePolicy } from '../../src/policy/schema.js';
import { AgentWallet } from '../../src/wallet/agent-wallet.js';
import { BOB, DEFAULT_PRICES, RecordingEvmSigner, basePolicy } from '../helpers.js';

const policy = parsePolicy(
  basePolicy({
    approval: {
      requireForActionTypes: ['native_transfer'],
      requiredAboveUnits: {},
      expiryMinutes: 30,
      requireWhenUnpriced: false,
    },
  }),
);
const transfer = () =>
  normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' });
const request = {
  to: BOB,
  value: 1n,
  chainId: 114,
  gas: 21_000n,
  maxFeePerGas: 50_000_000_000n,
} as const;

const dirs: string[] = [];
const open: SqliteStore[] = [];
afterEach(async () => {
  for (const store of open.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One process lifetime: a fresh store, engine and wallet over the same file. */
async function boot(path: string, clock: FixedClock, signer: RecordingEvmSigner) {
  const store = new SqliteStore(path, { clock });
  await store.init();
  open.push(store);
  const approvals = new ApprovalManager(store, clock, policy.approval.expiryMinutes);
  const wallet = new AgentWallet({
    engine: new PolicyEngine(policy, new StaticPriceResolver(DEFAULT_PRICES), clock),
    approvals,
    store,
    audit: new AuditLog(store, clock, silentLogger),
    clock,
    logger: silentLogger,
    evmSigner: signer,
  });
  return { store, approvals, wallet };
}

describe('attack: replaying an approval after a restart', () => {
  it.each([
    ['the same idempotency key', 'idem-1'],
    ['a fresh idempotency key', 'idem-2'],
  ])('cannot sign a second time with %s', async (_label, secondKey) => {
    const dir = mkdtempSync(join(tmpdir(), 'restart-replay-'));
    dirs.push(dir);
    const path = join(dir, 'state.db');
    const clock = new FixedClock(Date.parse('2026-08-10T12:00:00Z'));
    const signer = new RecordingEvmSigner();

    // Process 1: request, owner approves, agent signs, process dies unsettled.
    const first = await boot(path, clock, signer);
    const pending = await first.wallet.authorize(transfer()).catch((error: unknown) => error);
    const approvalId = (pending as { approvalId: string }).approvalId;
    expect(pending, String(pending)).toBeInstanceOf(ApprovalRequiredError);
    await first.approvals.approve(approvalId);
    const grant = await first.wallet.authorize(transfer(), {
      approvalId,
      idempotencyKey: 'idem-1',
    });
    await first.wallet.signEvmTransaction(grant, request);
    expect(signer.signCallCount).toBe(1);

    // Process 2: same database file, same approval id.
    const second = await boot(path, clock, signer);
    await expect(
      second.wallet.authorize(transfer(), { approvalId, idempotencyKey: secondKey }),
    ).rejects.toBeInstanceOf(ApprovalMismatchError);
    expect(signer.signCallCount).toBe(1);
  });
});
