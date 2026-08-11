/** Identifier helpers. */

import { randomUUID, createHash, randomBytes } from 'node:crypto';
import type { Hex } from './types.js';

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

export function newActionId(): string {
  return newId('act');
}

export function newApprovalId(): string {
  return newId('apr');
}

export function newWorkflowId(): string {
  return newId('wfl');
}

export function newTaskId(): string {
  return newId('tsk');
}

/**
 * Default idempotency key.
 *
 * Callers should pass their own where a retry must map to the same key; this
 * is the fallback for one-shot calls.
 */
export function newIdempotencyKey(): string {
  return `idem_${randomUUID()}`;
}

/** 32 random bytes as 0x-hex. Used for EIP-3009 authorization nonces. */
export function random32(): Hex {
  return `0x${randomBytes(32).toString('hex')}` as Hex;
}

/** SHA-256 of a UTF-8 string, 0x-prefixed. */
export function sha256Hex(input: string | Uint8Array): Hex {
  const hash = createHash('sha256');
  hash.update(typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input));
  return `0x${hash.digest('hex')}` as Hex;
}
