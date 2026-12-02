/**
 * Shared spend-accounting arithmetic.
 *
 * Kept pure and adapter-independent so the memory and SQLite stores enforce
 * limits identically. All arithmetic is integer-based: USD amounts are handled
 * as micro-dollars (6 decimal places) so no floating point ever touches a limit
 * comparison.
 */

import type { SpendState } from '../core/types.js';
import {
  CONSUMING_STATES,
  TERMINAL_SPEND_STATES,
  type SpendLimitWindow,
  type SpendRecord,
  type SpendUpdateGuard,
} from './types.js';

export const USD_SCALE = 1_000_000n;

/**
 * Parse a decimal USD string into micro-dollars.
 * Throws on anything that is not a plain decimal, because a limit silently
 * evaluating to zero would be a security bug.
 */
export function usdToMicros(value: string): bigint {
  const text = value.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new TypeError(`Invalid USD amount: ${JSON.stringify(value)}`);
  }
  const [whole = '0', fraction = ''] = text.split('.');
  const padded = (fraction + '000000').slice(0, 6);
  return BigInt(whole) * USD_SCALE + BigInt(padded);
}

export function microsToUsd(micros: bigint): string {
  const negative = micros < 0n;
  const absolute = negative ? -micros : micros;
  const whole = absolute / USD_SCALE;
  const fraction = (absolute % USD_SCALE).toString().padStart(6, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function isConsuming(record: SpendRecord): boolean {
  return CONSUMING_STATES.includes(record.state);
}

/**
 * Why a spend update must not be applied, or undefined when it may.
 *
 * Shared by every store so the transition rules documented on
 * `Store.updateSpendState` hold identically everywhere. Stores call it inside
 * the same lock or transaction as the write.
 */
export function spendTransitionRefusal(
  current: Pick<SpendRecord, 'state' | 'txHash' | 'meta'>,
  next: SpendState,
  guard: SpendUpdateGuard = {},
): string | undefined {
  if (guard.states && !guard.states.includes(current.state)) {
    return `record is ${current.state}, expected ${guard.states.join(' or ')}`;
  }
  for (const key of guard.metaAbsent ?? []) {
    const value = current.meta[key];
    if (value !== undefined && value !== null) return `record already carries ${key}`;
  }
  if (guard.noTxHash && current.txHash) return 'record already carries a transaction hash';

  if (next === current.state) return undefined;
  if (TERMINAL_SPEND_STATES.includes(current.state)) {
    if (next === 'confirmed' && current.state !== 'confirmed') return undefined;
    return `record is ${current.state}, which is final`;
  }
  if (next === 'proposed') return `record cannot return to proposed`;
  if (current.state === 'submitted' && next === 'reserved') {
    return 'a submitted record cannot return to reserved';
  }
  return undefined;
}

/** Records inside the window, in a consuming state, optionally asset-scoped. */
export function selectWindowRecords(
  records: readonly SpendRecord[],
  window: SpendLimitWindow,
  now: number,
  assetKey?: string,
): SpendRecord[] {
  const cutoff = window.windowMs === null ? Number.NEGATIVE_INFINITY : now - window.windowMs;
  return records.filter((record) => {
    if (!isConsuming(record)) return false;
    if (assetKey !== undefined && record.assetKey !== assetKey) return false;
    return Date.parse(record.createdAt) >= cutoff;
  });
}

export interface WindowCheckInput {
  window: SpendLimitWindow;
  existing: readonly SpendRecord[];
  incomingUsd: string | null;
  incomingUnits: string;
  /** True when the window's `maxUsd` cannot be enforced because the incoming
   * action has no resolved price. Such a window fails closed. */
  requireUsdPrice: boolean;
}

/**
 * Evaluate one window. Returns a denial reason, or null when the window allows
 * the incoming action.
 */
export function checkWindow(input: WindowCheckInput): string | null {
  const { window, existing, incomingUsd, incomingUnits } = input;

  if (window.maxCount !== undefined && existing.length + 1 > window.maxCount) {
    return `${window.label}: rate limit exceeded (${existing.length + 1} > ${window.maxCount} actions)`;
  }

  if (window.maxUnits !== undefined) {
    const used = existing.reduce((sum, record) => sum + BigInt(record.assetAmount), 0n);
    const total = used + BigInt(incomingUnits);
    if (total > BigInt(window.maxUnits)) {
      return `${window.label}: unit limit exceeded (${total} > ${window.maxUnits} base units)`;
    }
  }

  if (window.maxUsd !== undefined) {
    if (incomingUsd === null) {
      // Fail closed: an unpriced action cannot be proven to fit a USD budget.
      return `${window.label}: USD limit configured but no price could be resolved for this action`;
    }
    const used = existing.reduce(
      (sum, record) => sum + (record.usdAmount === null ? 0n : usdToMicros(record.usdAmount)),
      0n,
    );
    const total = used + usdToMicros(incomingUsd);
    const limit = usdToMicros(window.maxUsd);
    if (total > limit) {
      return `${window.label}: USD limit exceeded ($${microsToUsd(total)} > $${window.maxUsd})`;
    }
  }

  return null;
}

/**
 * Evaluate every window for a candidate reservation.
 * Returns the full list of violated windows so the caller can report all of them.
 */
export function evaluateReservation(
  records: readonly SpendRecord[],
  request: {
    assetKey: string;
    assetAmount: string;
    usdAmount: string | null;
    windows: readonly SpendLimitWindow[];
    assetWindows?: readonly SpendLimitWindow[] | undefined;
  },
  now: number,
): string[] {
  const reasons: string[] = [];

  for (const window of request.windows) {
    const existing = selectWindowRecords(records, window, now);
    const reason = checkWindow({
      window,
      existing,
      incomingUsd: request.usdAmount,
      incomingUnits: request.assetAmount,
      requireUsdPrice: window.maxUsd !== undefined,
    });
    if (reason) reasons.push(reason);
  }

  for (const window of request.assetWindows ?? []) {
    const existing = selectWindowRecords(records, window, now, request.assetKey);
    const reason = checkWindow({
      window,
      existing,
      incomingUsd: request.usdAmount,
      incomingUnits: request.assetAmount,
      requireUsdPrice: window.maxUsd !== undefined,
    });
    if (reason) reasons.push(reason);
  }

  return reasons;
}
