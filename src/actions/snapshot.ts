/**
 * Action snapshots.
 *
 * `AgentWallet.authorize()` evaluates an action and the grant it mints carries
 * that action to the signing check. If the grant held the caller's own object,
 * the caller could change it after evaluation and the signing check would
 * compare the request against the changed copy (T8, finding 1). The wallet
 * therefore works on a private, deeply frozen copy taken before evaluation.
 *
 * Only plain data is accepted. An accessor can answer differently on each read,
 * a non-enumerable or inherited property is invisible to the action hash yet
 * visible to the encoder, and a Proxy or a function cannot be cloned. Each of
 * those is refused rather than normalised, so what is evaluated, hashed and
 * signed is one fixed value.
 */

import { UnsupportedActionError } from '../core/errors.js';
import type { AgentAction } from './types.js';

function assertPlainData(value: unknown, path: string): void {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol') {
      throw new UnsupportedActionError(`Action field ${path} is not plain data`, { field: path });
    }
    return;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  const isArray = Array.isArray(value);
  if (!isArray && proto !== Object.prototype && proto !== null) {
    throw new UnsupportedActionError(`Action field ${path} must be a plain object`, {
      field: path,
    });
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') {
      throw new UnsupportedActionError(`Action field ${path} carries a symbol key`, {
        field: path,
      });
    }
    if (isArray && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      throw new UnsupportedActionError(`Action field ${path}.${key} is an accessor`, {
        field: `${path}.${key}`,
      });
    }
    if (!descriptor.enumerable) {
      throw new UnsupportedActionError(`Action field ${path}.${key} is not enumerable`, {
        field: `${path}.${key}`,
      });
    }
    assertPlainData(descriptor.value, `${path}.${key}`);
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

/** A private, deeply frozen copy of `action` that later caller writes cannot reach. */
export function snapshotAction<T extends AgentAction>(action: T): T {
  assertPlainData(action, 'action');
  let copy: T;
  try {
    copy = structuredClone(action);
  } catch (error) {
    throw new UnsupportedActionError(
      `Action could not be copied as plain data: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return deepFreeze(copy);
}
