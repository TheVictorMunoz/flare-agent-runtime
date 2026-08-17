/**
 * The human-in-the-loop gate.
 *
 * An approval is the control that stands between an agent and an action the
 * owner said they wanted to see first. Its branches were the least covered in
 * the security core, and every one of them is a way for that gate to be walked
 * through: an approval consumed twice, an approval for action A redeemed for
 * action B, an expired approval still honoured, a rejected one still usable.
 *
 * Each test names the bypass it forbids rather than the method it calls.
 */

import { describe, expect, it } from 'vitest';
import { normalizeAction } from '../src/actions/normalize.js';
import {
  ApprovalExpiredError,
  ApprovalMismatchError,
  ApprovalNotFoundError,
} from '../src/core/errors.js';
import { BOB, MALLORY, basePolicy, buildHarness } from './helpers.js';

const transfer = (recipient = BOB, amount = '1') =>
  normalizeAction({ type: 'native_transfer', network: 'coston2', recipient, amount });

/** A harness whose policy sends everything to the owner for approval. */
function harness(expiryMinutes = 30) {
  return buildHarness(
    basePolicy({
      approval: {
        requireForActionTypes: ['native_transfer'],
        requiredAboveUnits: {},
        expiryMinutes,
        requireWhenUnpriced: false,
      },
    }),
  );
}

async function pendingApproval(h: ReturnType<typeof harness>, amount = '1') {
  const action = transfer(BOB, amount);
  const evaluation = await h.engine.evaluate(action);
  return { action, record: await h.approvals.create(action, evaluation) };
}

describe('an approval authorises exactly one action', () => {
  it('cannot be consumed twice', async () => {
    const h = harness();
    const { action, record } = await pendingApproval(h);
    await h.approvals.approve(record.id);

    await h.approvals.consume(record.id, action);
    await expect(h.approvals.consume(record.id, action)).rejects.toBeInstanceOf(
      ApprovalMismatchError,
    );
    await expect(h.approvals.consume(record.id, action)).rejects.toThrow(/already been used/);
  });

  // The whole point of binding the action hash: an approval for a 1 unit
  // transfer to Bob must not authorise anything else.
  it.each([
    ['a different recipient', () => transfer(MALLORY, '1')],
    ['a different amount', () => transfer(BOB, '1000000')],
  ])('cannot be redeemed for %s', async (_label, build) => {
    const h = harness();
    const { record } = await pendingApproval(h);
    await h.approvals.approve(record.id);

    await expect(h.approvals.consume(record.id, build())).rejects.toBeInstanceOf(
      ApprovalMismatchError,
    );
    await expect(h.approvals.consume(record.id, build())).rejects.toThrow(/different action/);
  });

  it('is consumed only after the owner approves it', async () => {
    const h = harness();
    const { action, record } = await pendingApproval(h);

    await expect(h.approvals.consume(record.id, action)).rejects.toThrow(/must be approved/);
  });

  it('cannot be consumed after rejection', async () => {
    const h = harness();
    const { action, record } = await pendingApproval(h);
    await h.approvals.reject(record.id);

    await expect(h.approvals.consume(record.id, action)).rejects.toThrow(/rejected by the owner/);
  });

  it('reports an unknown id rather than failing open', async () => {
    const h = harness();
    await expect(h.approvals.consume('apr_missing', transfer())).rejects.toBeInstanceOf(
      ApprovalNotFoundError,
    );
  });
});

describe('an approval expires', () => {
  it('cannot be consumed once its window has passed', async () => {
    const h = harness(30);
    const { action, record } = await pendingApproval(h);
    await h.approvals.approve(record.id);

    h.clock.advance(31 * 60 * 1000);

    await expect(h.approvals.consume(record.id, action)).rejects.toBeInstanceOf(
      ApprovalExpiredError,
    );
  });

  it('is recorded as expired so the state is not misleading later', async () => {
    const h = harness(30);
    const { action, record } = await pendingApproval(h);
    await h.approvals.approve(record.id);
    h.clock.advance(31 * 60 * 1000);

    await expect(h.approvals.consume(record.id, action)).rejects.toThrow();
    expect((await h.approvals.get(record.id))?.status).toBe('expired');
  });

  it('is still usable one moment before it expires', async () => {
    const h = harness(30);
    const { action, record } = await pendingApproval(h);
    await h.approvals.approve(record.id);

    h.clock.advance(29 * 60 * 1000);
    await expect(h.approvals.consume(record.id, action)).resolves.toMatchObject({
      status: 'consumed',
    });
  });

  it('presents an expired pending record as expired rather than pending', async () => {
    const h = harness(30);
    const { record } = await pendingApproval(h);
    h.clock.advance(31 * 60 * 1000);

    expect((await h.approvals.get(record.id))?.status).toBe('expired');
  });

  it('cannot be approved after it has expired', async () => {
    const h = harness(30);
    const { record } = await pendingApproval(h);
    h.clock.advance(31 * 60 * 1000);

    await expect(h.approvals.approve(record.id)).rejects.toThrow(/expired/);
  });
});

describe('a decision is final', () => {
  it.each([
    ['approve then approve', 'approve', 'approve'],
    ['approve then reject', 'approve', 'reject'],
    ['reject then approve', 'reject', 'approve'],
    ['reject then reject', 'reject', 'reject'],
  ] as const)('refuses %s', async (_label, first, second) => {
    const h = harness();
    const { record } = await pendingApproval(h);

    await h.approvals[first](record.id);
    await expect(h.approvals[second](record.id)).rejects.toBeInstanceOf(ApprovalMismatchError);
  });

  it('records who decided and when', async () => {
    const h = harness();
    const { record } = await pendingApproval(h);

    const approved = await h.approvals.approve(record.id, 'victor');
    expect(approved.decidedBy).toBe('victor');
    expect(approved.decidedAt).toBeTruthy();
  });

  it('reports an unknown id on approve and reject', async () => {
    const h = harness();
    await expect(h.approvals.approve('apr_missing')).rejects.toBeInstanceOf(ApprovalNotFoundError);
    await expect(h.approvals.reject('apr_missing')).rejects.toBeInstanceOf(ApprovalNotFoundError);
  });
});

describe('listing approvals', () => {
  // Distinct amounts, because an approval is keyed by action hash and asking
  // twice for the identical action deliberately returns the same record rather
  // than a second one to sign with.
  it('filters by status', async () => {
    const h = harness();
    const first = await pendingApproval(h, '1');
    const second = await pendingApproval(h, '2');
    await h.approvals.approve(second.record.id);

    const pending = await h.approvals.list('pending');
    const approved = await h.approvals.list('approved');

    expect(pending.map((r) => r.id)).toContain(first.record.id);
    expect(pending.map((r) => r.id)).not.toContain(second.record.id);
    expect(approved.map((r) => r.id)).toContain(second.record.id);
  });

  it('returns everything when no status is given', async () => {
    const h = harness();
    await pendingApproval(h, '1');
    await pendingApproval(h, '2');
    expect((await h.approvals.list()).length).toBe(2);
  });

  // The dedupe is a security property, not a cache: two requests for the same
  // action must not yield two independently redeemable approvals.
  it('returns the same record for an identical action rather than a second one', async () => {
    const h = harness();
    const first = await pendingApproval(h, '1');
    const second = await pendingApproval(h, '1');
    expect(second.record.id).toBe(first.record.id);
    expect(await h.approvals.list('pending')).toHaveLength(1);
  });
});
