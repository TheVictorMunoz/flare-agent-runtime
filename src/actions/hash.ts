/**
 * Action hashing.
 *
 * An approval is bound to an action hash. If any field that matters to the
 * owner changes (amount, recipient, calldata, token, network, facilitator,
 * endpoint), the hash changes and the old approval no longer applies.
 *
 * `taskId` and `idempotencyKey` are deliberately excluded: they are bookkeeping,
 * not authority, and including them would let a caller invalidate an approval by
 * relabelling the same transfer.
 */

import { canonicalStringify } from '../core/json.js';
import { sha256Hex } from '../core/ids.js';
import type { Hex } from '../core/types.js';
import type { AgentAction } from './types.js';

/** Fields excluded from the hash because they carry no authority. */
const NON_BINDING_FIELDS = new Set(['taskId', 'idempotencyKey']);

/**
 * Lowercase every 0x-prefixed hex string (addresses, calldata, selectors,
 * hashes) so letter case cannot produce two different hashes for the same
 * bytes. Before C5 only address-shaped strings were folded, so the same
 * calldata in upper case passed the same-action guard as a different action.
 */
function normalizeForHash(value: unknown): unknown {
  if (typeof value === 'string') {
    return /^0x[0-9a-fA-F]*$/.test(value) ? value.toLowerCase() : value;
  }
  if (Array.isArray(value)) return value.map(normalizeForHash);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (NON_BINDING_FIELDS.has(key)) continue;
      if (entry === undefined) continue;
      out[key] = normalizeForHash(entry);
    }
    return out;
  }
  return value;
}

/** The binding hash for an action. */
export function actionHash(action: AgentAction): Hex {
  return sha256Hex(canonicalStringify(normalizeForHash(action)));
}

/** True when two actions are identical in every field that carries authority. */
export function sameAction(a: AgentAction, b: AgentAction): boolean {
  return actionHash(a) === actionHash(b);
}
