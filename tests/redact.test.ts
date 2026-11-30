/**
 * Regression tests for FLARE-RT-004.
 *
 * `redact()` scrubbed private-key, seed and mnemonic *shapes* and dropped
 * values under secret-looking object keys. It did not look inside URLs, so an
 * endpoint recorded on an audit row kept its `?api_key=` value verbatim, and it
 * did not recognise `Authorization: Bearer …` because a bearer token has no
 * distinguishing shape at all.
 *
 * Audit rows persist endpoints and x402 records, so those were the paths that
 * retained the secret. The assertion style below reflects that: `collectStrings`
 * walks the whole persisted structure and the test fails if the secret survives
 * anywhere in it, rather than checking one field the fix happened to cover.
 */

import { describe, expect, it } from 'vitest';
import { REDACTED, redact, redactString } from '../src/core/redact.js';
import { collectStrings } from './helpers.js';

// Synthetic and shaped like a live API key. Assembled at runtime so secret
// scanners (GitHub push protection) do not flag this file as a leak.
const SECRET = ['sk', 'live', '51H8xQ2KZvR7bNmP9wTyU3aFgHjKlZxCvBnMqWeRt'].join('_');

describe('FLARE-RT-004: credentials in URLs are redacted', () => {
  it.each([
    ['api_key', `https://pay.example/r?api_key=${SECRET}`],
    ['apiKey', `https://pay.example/r?apiKey=${SECRET}`],
    ['api-key', `https://pay.example/r?api-key=${SECRET}`],
    ['token', `https://pay.example/r?token=${SECRET}`],
    ['access_token', `https://pay.example/r?access_token=${SECRET}`],
    ['secret', `https://pay.example/r?secret=${SECRET}`],
    ['password', `https://pay.example/r?password=${SECRET}`],
    ['sig', `https://pay.example/r?sig=${SECRET}`],
    ['signature', `https://pay.example/r?signature=${SECRET}`],
    ['key', `https://pay.example/r?key=${SECRET}`],
    ['X-Api-Key', `https://pay.example/r?X-Api-Key=${SECRET}`],
    ['second parameter', `https://pay.example/r?page=2&api_key=${SECRET}`],
    ['among several', `https://pay.example/r?a=1&token=${SECRET}&b=2`],
  ])('removes the %s query value', (_label, url) => {
    const output = redactString(url);
    expect(output).not.toContain(SECRET);
    expect(output).toContain(REDACTED);
  });

  // An audit record that cannot say which endpoint was called is not an audit
  // record, so redaction has to be surgical rather than wholesale.
  it('keeps the origin, path and non-secret parameters intact', () => {
    const output = redactString(
      `https://pay.example/v1/resource?page=2&api_key=${SECRET}&sort=asc`,
    );
    expect(output).toContain('https://pay.example/v1/resource');
    expect(output).toContain('page=2');
    expect(output).toContain('sort=asc');
    expect(output).not.toContain(SECRET);
  });

  it('removes credentials embedded in the authority component', () => {
    const output = redactString(`https://admin:${SECRET}@pay.example/resource`);
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain('admin');
    expect(output).toContain('pay.example/resource');
  });

  it('redacts a URL embedded in surrounding prose without eating the sentence', () => {
    const output = redactString(
      `Request to https://pay.example/r?api_key=${SECRET} failed with status 500.`,
    );
    expect(output).not.toContain(SECRET);
    expect(output).toContain('failed with status 500.');
  });

  it('leaves a URL with no credentials alone', () => {
    const url = 'https://pay.example/v1/resource?page=2&sort=asc';
    expect(redactString(url)).toBe(url);
  });
});

describe('FLARE-RT-004: bearer and API-key forms are redacted', () => {
  it.each([
    ['Bearer', `Bearer ${SECRET}`],
    ['bearer lowercase', `bearer ${SECRET}`],
    ['Basic', 'Basic dXNlcjpwYXNzd29yZA=='],
    ['Token', `Token ${SECRET}`],
    ['ApiKey', `ApiKey ${SECRET}`],
  ])('removes a %s credential', (_label, value) => {
    const output = redactString(value);
    expect(output).toContain(REDACTED);
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain('dXNlcjpwYXNzd29yZA==');
  });

  it('keeps the scheme so the record still says what kind of auth was used', () => {
    expect(redactString(`Bearer ${SECRET}`)).toBe(`Bearer ${REDACTED}`);
  });

  it('redacts a bearer token inside a longer message', () => {
    const output = redactString(`curl -H 'Authorization: Bearer ${SECRET}' https://pay.example/r`);
    expect(output).not.toContain(SECRET);
  });

  it.each([
    `api_key=${SECRET}`,
    `token: ${SECRET}`,
    `secret="${SECRET}"`,
    `password = '${SECRET}'`,
  ])('removes the inline assignment %s', (text) => {
    expect(redactString(text)).not.toContain(SECRET);
  });
});

describe('FLARE-RT-004: nested records retain no secret value', () => {
  it('redacts a secret wherever it sits in an audit-shaped record', () => {
    const record = {
      actionId: 'act_1',
      endpoint: `https://pay.example/r?api_key=${SECRET}`,
      request: {
        headers: { authorization: `Bearer ${SECRET}`, 'x-api-key': SECRET },
        body: { note: `use ${SECRET} to authenticate` },
      },
      x402: {
        facilitator: `https://facilitator.example/settle?token=${SECRET}`,
        attempts: [
          { url: `https://pay.example/r?api_key=${SECRET}`, status: 402 },
          { error: { name: 'Error', message: `401 for Bearer ${SECRET}` } },
        ],
      },
    };

    const redacted = redact(record);
    const strings = collectStrings(redacted);
    expect(strings.some((value) => value.includes(SECRET))).toBe(false);
    // And the record is still useful.
    expect(strings.some((value) => value.includes('pay.example'))).toBe(true);
  });

  it('drops values under secret-named keys as before', () => {
    const redacted = redact({ privateKey: `0x${'11'.repeat(32)}`, apiKey: SECRET });
    expect(collectStrings(redacted).some((value) => value.includes(SECRET))).toBe(false);
  });

  it('still redacts a private key, XRPL seed and mnemonic', () => {
    const strings = collectStrings(
      redact({
        a: `0x${'ab'.repeat(32)}`,
        b: 'snoPBrXtMeMyMHUVTgbuqAfg1SUTb',
        c: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
      }),
    );
    expect(strings.every((value) => value === REDACTED)).toBe(true);
  });

  // Redaction that destroys ordinary identifiers makes operators turn it off.
  it.each([
    ['an EVM address', '0x2222222222222222222222222222222222222222'],
    ['an XRPL account', 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC'],
    ['a transaction hash reference', 'tx 0xdeadbeef'],
    ['an idempotency key name', 'idempotencyKey'],
    ['a plain endpoint', 'https://pay.example/v1/resource'],
  ])('leaves %s untouched', (_label, value) => {
    expect(redactString(value)).toBe(value);
  });
});

describe('redact: public 32-byte hashes survive (T6)', () => {
  const HASH = `0x${'ab'.repeat(32)}`;

  it('keeps a transaction hash, action hash, nonce and payment reference under their own names', () => {
    const out = redact({
      transactionHash: HASH,
      actionHash: HASH,
      nonce: HASH,
      paymentReference: HASH,
      receipt: { blockHash: HASH, hash: HASH },
    });
    expect(out).toEqual({
      transactionHash: HASH,
      actionHash: HASH,
      nonce: HASH,
      paymentReference: HASH,
      receipt: { blockHash: HASH, hash: HASH },
    });
  });

  it('still redacts the same shape under any other name, and in free text', () => {
    const out = redact({ value: HASH, note: `key ${HASH}`, privateKey: HASH });
    expect(out).toEqual({
      value: REDACTED,
      note: `key ${REDACTED}`,
      privateKey: REDACTED,
    });
  });
});
