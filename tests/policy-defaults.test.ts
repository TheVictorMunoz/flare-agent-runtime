/**
 * Section defaults.
 *
 * zod 4 changed `.default(value)` to return `value` as-is instead of parsing
 * it. Every policy section is an object with its own field defaults, so under
 * `.default` an omitted section would come back without them: `xrpl` would
 * lose `maxExecutorFeeDrops` (unbounded executor fee) and any field missing
 * from the literal would read as undefined. The schema uses `.prefault`, which
 * parses the fallback. These tests fail if that is ever reverted.
 */

import { describe, expect, it } from 'vitest';
import { parsePolicy, policySchema } from '../src/policy/schema.js';

// Object-valued sections only; `networks`, `rateLimits` and `preconditions` are arrays.
const ARRAY_SECTIONS = new Set(['networks', 'rateLimits', 'preconditions']);
const SECTIONS = Object.keys(policySchema.shape).filter((key) => !ARRAY_SECTIONS.has(key));

describe('policy section defaults', () => {
  const omitted = parsePolicy({ networks: ['coston2'] });

  it('an omitted section parses the same as an empty one', () => {
    const empty = parsePolicy({
      networks: ['coston2'],
      ...Object.fromEntries(SECTIONS.map((key) => [key, {}])),
    });
    expect(omitted).toEqual(empty);
  });

  it('keeps the fail-closed and bounding defaults when sections are omitted', () => {
    expect(omitted.contracts.default).toBe('deny');
    expect(omitted.contracts.allowUndecodable).toBe(false);
    expect(omitted.gas.maxTransactionFeeWei).toBe('10000000000000000000');
    expect(omitted.xrpl.maxExecutorFeeDrops).toBe('1000000');
    expect(omitted.approval.requireWhenUnpriced).toBe(true);
    expect(omitted.simulation.requireForEvmWrites).toBe(true);
    expect(omitted.http.allowPrivateNetworks).toBe(false);
    expect(omitted.http.allowedSchemes).toEqual(['https:']);
  });
});
