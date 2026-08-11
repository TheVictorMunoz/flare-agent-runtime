/**
 * Canonical JSON serialisation.
 *
 * Action hashes are the binding between an approval and the thing that gets
 * signed, so the encoding has to be stable: key order must not depend on how
 * the object literal was written, and bigints must round-trip.
 */

import type { JsonValue } from './types.js';

/** Recursively sort object keys and normalise bigints to decimal strings. */
export function canonicalize(value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Cannot canonicalize a non-finite number');
    }
    return value;
  }
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry === undefined) continue;
      out[key] = canonicalize(entry);
    }
    return out;
  }
  throw new TypeError(`Cannot canonicalize value of type ${typeof value}`);
}

/** Deterministic JSON string for hashing and comparison. */
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** JSON.stringify that survives bigints, for logs and audit payloads. */
export function safeStringify(value: unknown, space?: number): string {
  return JSON.stringify(
    value,
    (_key, val: unknown) => (typeof val === 'bigint' ? val.toString() : val),
    space,
  );
}
