/**
 * Adversarial pass over the FLARE-RT remediations themselves.
 *
 * The audit's findings were fixed and each got a regression. That proves the
 * recorded proof of concept stops working; it does not prove the fix has no
 * hole of its own. The B3 history in `docs/reviews/b3-findings.md` is the argument for
 * writing this file: FLARE-RT-002 was *introduced* by the fix for B3-01, and
 * FLARE-RT-001 sat in the same method B3-04 had already been repaired in.
 *
 * These tests were written by attacking the remediations, not by restating
 * them. Three of them failed when first written and are marked below.
 */

import { describe, expect, it } from 'vitest';
import { PolicyDeniedError } from '../../src/core/errors.js';
import { redactString } from '../../src/core/redact.js';
import { DEFAULT_URL_POLICY, assertUrlAllowed } from '../../src/core/url-policy.js';
import { readZip } from '../../src/proofrails/zip.js';
import { basePolicy, buildHarness } from '../helpers.js';

const XRPL_ACCOUNT = 'rEhh6f9rj5UUBhFzGGaxS5zYU2CCqKFXBC';
const XRPL_DESTINATION = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';

const xrplPolicy = basePolicy({
  xrpl: {
    enabled: true,
    maxAmountXrp: '100',
    allowedDestinations: [XRPL_DESTINATION],
    blockedDestinations: [],
    requireSmartAccountDestination: false,
    allowedNetworks: ['testnet'],
  },
});

const action = {
  type: 'xrpl_payment' as const,
  domain: 'xrpl' as const,
  xrplNetwork: 'testnet' as const,
  account: XRPL_ACCOUNT,
  destination: XRPL_DESTINATION,
  amountDrops: '1000000',
};

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    TransactionType: 'Payment',
    Account: XRPL_ACCOUNT,
    Destination: XRPL_DESTINATION,
    Amount: '1000000',
    Fee: '12',
    Sequence: 42,
    LastLedgerSequence: 5_000_020,
    ...overrides,
  };
}

describe('attacking the FLARE-RT-001 envelope binding', () => {
  // The fee ceiling compares BigInt values, so anything that reaches BigInt by
  // a different route than the string check is worth probing.
  it.each([
    ['exponent notation as a number', { Fee: 1e21 }],
    ['exponent notation as a string', { Fee: '1e21' }],
    ['hex', { Fee: '0x3b9aca00' }],
    ['leading plus', { Fee: '+1000000000' }],
    ['whitespace padding', { Fee: ' 1000000000 ' }],
    ['unicode digits', { Fee: '１０００００００００' }],
    ['a BigInt-like object', { Fee: { toString: () => '10' } }],
    ['an array', { Fee: ['12'] }],
    ['null', { Fee: null }],
    ['boolean', { Fee: true }],
  ])('refuses a fee expressed as %s', async (_label, override) => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy);
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, { transaction: envelope(override) }),
    ).rejects.toThrow(/outside the owner's policy/);
    expect(xrplSigner.signCallCount).toBe(0);
  });

  // Flags is checked with Number(), which has surprising coercions.
  it.each([
    ['a string flag', { Flags: '131072' }],
    ['an array holding a flag', { Flags: [131072] }],
    ['a hex string', { Flags: '0x20000' }],
    ['a float', { Flags: 0.5 }],
  ])('refuses %s', async (_label, override) => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy);
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, { transaction: envelope(override) }),
    ).rejects.toThrow();
    expect(xrplSigner.signCallCount).toBe(0);
  });

  // Number([]) is 0 and Number(['0']) is 0. An allowlisted field whose value is
  // an empty array must not read as "flags absent".
  it('refuses an empty array in Flags rather than coercing it to zero', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy);
    const grant = await wallet.authorize(action);

    await expect(
      wallet.signXrplTransaction(grant, { transaction: envelope({ Flags: [] }) }),
    ).rejects.toThrow();
    expect(xrplSigner.signCallCount).toBe(0);
  });

  // The allowlist is a Set of own keys, so inherited properties are the obvious
  // way to smuggle a field past Object.keys.
  it('is not confused by a prototype-carried field', async () => {
    const { wallet, xrplSigner } = buildHarness(xrplPolicy);
    const grant = await wallet.authorize(action);

    const hostile = Object.create({ SendMax: '999999999' }) as Record<string, unknown>;
    Object.assign(hostile, envelope());

    // Object.keys ignores the inherited SendMax, so this signs. That is
    // correct: xrpl.js serializes own enumerable fields too, so an inherited
    // property never reaches the wire.
    await wallet.signXrplTransaction(grant, { transaction: hostile });
    expect(xrplSigner.signCallCount).toBe(1);
    expect(Object.keys(xrplSigner.calls[0]!.transaction)).not.toContain('SendMax');
  });
});

describe('attacking the FLARE-RT-003 URL guard', () => {
  // Written on the theory that a numeric host reaches the resolver as a name,
  // where Windows getaddrinfo returns ENOTFOUND but glibc parses it as IPv4,
  // which would mean the same input was denied on a developer machine and
  // allowed on the Linux CI runner. The theory was wrong, and the case below
  // records why. These stay as regressions because the property they assert is
  // the one that matters regardless of which layer provides it.
  it.each([
    ['decimal', 'https://2130706433/'],
    ['hex', 'https://0x7f000001/'],
    ['octal', 'https://0177.0.0.1/'],
    ['short form', 'https://127.1/'],
    ['two-part', 'https://10.1/'],
  ])('rejects the %s form of an internal address', async (_label, url) => {
    // A resolver that behaves like glibc: it parses the numeric form.
    const glibcLike = async (): Promise<string[]> => ['127.0.0.1'];
    await expect(assertUrlAllowed(url, DEFAULT_URL_POLICY, glibcLike)).rejects.toBeInstanceOf(
      PolicyDeniedError,
    );
  });

  it('still allows an ordinary dotted-quad public address', async () => {
    await expect(assertUrlAllowed('https://93.184.216.34/x')).resolves.toBeDefined();
  });

  // Written expecting a bypass and finding none. The WHATWG URL parser
  // canonicalises every numeric host form to dotted-quad before the guard runs,
  // so the resolver never sees the obfuscated spelling and cannot disagree with
  // it. Recorded because the reasoning is not obvious from the guard's code:
  // note that 010.010.010.010 is octal for the *public* address 8.8.8.8.
  it.each([
    ['https://2130706433/', '127.0.0.1'],
    ['https://0x7f000001/', '127.0.0.1'],
    ['https://0177.0.0.1/', '127.0.0.1'],
    ['https://127.1/', '127.0.0.1'],
    ['https://10.1/', '10.0.0.1'],
    ['https://010.010.010.010/', '8.8.8.8'],
  ])('canonicalises %s to %s before the guard sees it', (url, expected) => {
    expect(new URL(url).hostname).toBe(expected);
  });

  // A trailing dot is a distinct hostname to a resolver but the same host.
  it('applies the allowlist to a fully qualified trailing-dot host', async () => {
    const dns = async (): Promise<string[]> => ['93.184.216.34'];
    await expect(
      assertUrlAllowed(
        'https://evil.example./x',
        { ...DEFAULT_URL_POLICY, allowedHosts: ['pay.example'] },
        dns,
      ),
    ).rejects.toThrow(/allowlist/);
  });

  it('does not treat a suffix pattern as a substring match', async () => {
    const dns = async (): Promise<string[]> => ['93.184.216.34'];
    await expect(
      assertUrlAllowed(
        'https://evilpay.example/x',
        { ...DEFAULT_URL_POLICY, allowedHosts: ['.pay.example'] },
        dns,
      ),
    ).rejects.toThrow(/allowlist/);
  });
});

describe('attacking the FLARE-RT-004 redaction', () => {
  // FAILED WHEN WRITTEN. OAuth implicit flow and several SSO providers return
  // the token in the fragment, not the query. redactUrl only touched
  // searchParams, so the most common place a real access token appears in a
  // URL was the one place left untouched.
  it.each([
    'https://pay.example/cb#access_token=ya29.SECRETVALUE123456&state=x',
    'https://pay.example/cb#id_token=SECRETVALUE123456',
    'https://pay.example/cb#token=SECRETVALUE123456',
  ])('redacts a credential carried in the fragment of %s', (url) => {
    expect(redactString(url)).not.toContain('SECRETVALUE123456');
  });

  it('keeps a fragment that carries no credential', () => {
    const url = 'https://pay.example/docs#installation';
    expect(redactString(url)).toBe(url);
  });

  // Redaction runs on persisted records, so it must not be a denial of service
  // of its own on a large field.
  it('handles a large input without pathological backtracking', () => {
    const input = `${'a'.repeat(50_000)} Bearer ${'b'.repeat(5_000)}`;
    const started = process.hrtime.bigint();
    const output = redactString(input);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

    expect(output).not.toContain('b'.repeat(5_000));
    expect(elapsedMs).toBeLessThan(1_000);
  });
});

describe('attacking the FLARE-RT-005 archive bounds', () => {
  // FAILED WHEN WRITTEN. The entry-count limit was applied to the parsed
  // entries, so a directory claiming 65535 entries was fully parsed before
  // being rejected. Cheap to send, and the check exists to be cheap.
  it('rejects an inflated entry count before parsing the directory', () => {
    // A valid single-entry archive whose EOCD lies about holding 65535.
    const name = Buffer.from('a.txt', 'utf8');
    const payload = Buffer.from('x');
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(payload.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(payload.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0, 42);
    name.copy(central, 46);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(central.length, 12);
    eocd.writeUInt32LE(local.length + payload.length, 16);

    const zip = Buffer.concat([local, payload, central, eocd]);
    expect(() => readZip(zip, { ...DEFAULT_LIMITS, maxEntries: 4 })).toThrow(/entry limit/);
  });
});

const DEFAULT_LIMITS = {
  maxEntries: 512,
  maxEntrySize: 32 * 1024 * 1024,
  maxTotalSize: 64 * 1024 * 1024,
  maxCompressionRatio: 1000,
};
