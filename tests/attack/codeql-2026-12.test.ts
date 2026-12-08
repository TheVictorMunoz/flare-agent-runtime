/**
 * Regressions for the first CodeQL scan (2026-12-08).
 */

import { describe, expect, it } from 'vitest';
import { trimTrailingSlashes } from '../../src/core/url-policy.js';
import { DevXrplSigner } from '../../src/signers/xrpl-dev.js';

describe('CodeQL 2026-12: base URL trimming', () => {
  it('drops trailing slashes only', () => {
    expect(trimTrailingSlashes('https://api.example/v1///')).toBe('https://api.example/v1');
    expect(trimTrailingSlashes('https://api.example/v1')).toBe('https://api.example/v1');
    expect(trimTrailingSlashes('///')).toBe('');
  });

  it('stays linear on a long run of slashes before another character', () => {
    const hostile = `https://a${'/'.repeat(200_000)}x`;
    const started = performance.now();
    expect(trimTrailingSlashes(hostile)).toBe(hostile);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe('CodeQL 2026-12: XRPL seed errors', () => {
  it('does not quote any part of a rejected seed', () => {
    const seed = 'sSECRET0markerSECRETmarker';
    let message = '';
    try {
      new DevXrplSigner({ seed });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Invalid XRPL seed');
    expect(message).not.toMatch(/SECRET|marker|"0"/);
  });
});
