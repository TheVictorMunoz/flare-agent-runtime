/**
 * ProofRails.
 *
 * The behaviours under test are the ones that keep an agent honest about what a
 * receipt means: pending is not failure, anchored is the only completion, a
 * polling timeout is never a reason to pay again, and verification reports the
 * exact checks it ran rather than a bare "verified: true".
 */

import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { encodeAbiParameters, encodeEventTopics, parseAbiItem, type PublicClient } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { FixedClock } from '../src/core/clock.js';
import { ProofRailsReceiptFailedError, ProofRailsTimeoutError } from '../src/core/errors.js';
import { silentLogger } from '../src/core/logger.js';
import { MemoryStore } from '../src/persistence/memory.js';
import { ProofRailsClient } from '../src/proofrails/client.js';
import { EvidenceVerifier, resolveArtifactUrl } from '../src/proofrails/verify.js';
import { readZip } from '../src/proofrails/zip.js';
import type { ProofRailsReceipt } from '../src/proofrails/types.js';

const RECEIPT_ID = 'dec5a106-3216-4543-bfb6-e669dc83f4d7';

function buildClient(fetchImpl: typeof fetch, apiKey?: string) {
  const clock = new FixedClock();
  const store = new MemoryStore({ clock });
  const client = new ProofRailsClient({
    clock,
    logger: silentLogger,
    store,
    fetchImpl,
    ...(apiKey ? { apiKey } : {}),
  });
  return { client, store, clock };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Build a minimal ZIP so the verifier has something real to open. */
function buildZip(files: Record<string, Buffer>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const compressed = deflateRawSync(content);
    const crc = crc32(content);

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    locals.push(local, compressed);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);

    offset += local.length + compressed.length;
  }

  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBuffer, eocd]);
}

function crc32(buffer: Buffer): number {
  let crc = -1;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ -1) >>> 0;
}

describe('proofrails: receipt lifecycle', () => {
  it('records a payment and persists the receipt identifiers', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      json({ receipt_id: RECEIPT_ID, status: 'pending' }),
    );
    const { client } = buildClient(fetchImpl as unknown as typeof fetch, 'pr_test_key');

    const result = await client.recordPayment({
      tip_tx_hash: '0xabc',
      chain: 'flare',
      amount: '0.001',
      currency: 'USD₮0',
      sender_wallet: '0x1111111111111111111111111111111111111111',
      receiver_wallet: '0x2222222222222222222222222222222222222222',
      reference: 'order-1842',
    });

    expect(result.receipt_id).toBe(RECEIPT_ID);
    expect(result.status).toBe('pending');
    const call = fetchImpl.mock.calls[0];
    expect(String(call?.[0])).toContain('/v1/iso/record-tip');
    expect((call?.[1]?.headers as Record<string, string>)['X-API-Key']).toBe('pr_test_key');
  });

  it('refuses a write route without a project key rather than failing silently', async () => {
    const fetchImpl = vi.fn(async () => json({}));
    const { client } = buildClient(fetchImpl as unknown as typeof fetch);

    await expect(
      client.recordPayment({
        tip_tx_hash: '0xabc',
        chain: 'flare',
        amount: '0.001',
        currency: 'USD₮0',
        sender_wallet: '0x1',
        receiver_wallet: '0x2',
        reference: 'order-1',
      }),
    ).rejects.toThrow(/API key/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('polls through pending and awaiting_anchor to anchored', async () => {
    const states: ProofRailsReceipt['status'][] = ['pending', 'awaiting_anchor', 'anchored'];
    let index = 0;
    const fetchImpl = vi.fn(async () =>
      json({
        id: RECEIPT_ID,
        status: states[Math.min(index++, states.length - 1)],
        bundle_hash: `0x${'11'.repeat(32)}`,
        flare_txid: `0x${'22'.repeat(32)}`,
      }),
    );

    const { client } = buildClient(fetchImpl as unknown as typeof fetch);
    const receipt = await client.waitForReceipt(RECEIPT_ID, {
      initialDelayMs: 1,
      maxDelayMs: 2,
      timeoutMs: 10_000,
    });

    expect(receipt.status).toBe('anchored');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('stops on the failed state', async () => {
    const fetchImpl = vi.fn(async () => json({ id: RECEIPT_ID, status: 'failed' }));
    const { client } = buildClient(fetchImpl as unknown as typeof fetch);

    await expect(
      client.waitForReceipt(RECEIPT_ID, { initialDelayMs: 1, timeoutMs: 5_000 }),
    ).rejects.toBeInstanceOf(ProofRailsReceiptFailedError);
  });

  it('treats a polling timeout as "wait", not as failure and not as a reason to repay', async () => {
    const fetchImpl = vi.fn(async () => json({ id: RECEIPT_ID, status: 'pending' }));
    const { client, store } = buildClient(fetchImpl as unknown as typeof fetch);

    const error = await client
      .waitForReceipt(RECEIPT_ID, { initialDelayMs: 1, maxDelayMs: 2, timeoutMs: 20 })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ProofRailsTimeoutError);
    expect((error as ProofRailsTimeoutError).recommendedNextAction).toBe('wait');
    expect((error as ProofRailsTimeoutError).message).toMatch(/never trigger another payment/i);
    // Nothing about a timeout created a payment.
    expect(await store.listX402Payments()).toHaveLength(0);
  });

  it('mirrors the receipt state onto the recorded payment', async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        id: RECEIPT_ID,
        status: 'anchored',
        bundle_hash: `0x${'11'.repeat(32)}`,
        flare_txid: `0x${'22'.repeat(32)}`,
        bundle_url: 'https://app.proofrails.com/files/x/evidence.zip',
      }),
    );
    const { client, store, clock } = buildClient(fetchImpl as unknown as typeof fetch);

    await store.createX402Payment({
      id: 'x402_test',
      idempotencyKey: 'k',
      actionHash: `0x${'00'.repeat(32)}`,
      endpoint: 'https://app.proofrails.com/v1/x402/premium/fx-lookup',
      network: 'eip155:14',
      token: '0xe7cd86e13AC4309349F30B3435a9d337750fC82D',
      amount: '1000',
      payTo: '0x0A617D605a1010a74B8dA756E48D75bCef110ef4',
      nonce: `0x${'aa'.repeat(32)}`,
      validUntil: 0,
      status: 'settled',
      receiptId: RECEIPT_ID,
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
      meta: {},
    });

    await client.waitForReceipt(RECEIPT_ID, { initialDelayMs: 1, timeoutMs: 5_000 });

    const payment = await store.getX402Payment('x402_test');
    expect(payment?.receiptStatus).toBe('anchored');
    expect(payment?.meta['bundleHash']).toBe(`0x${'11'.repeat(32)}`);
  });
});

describe('proofrails: zip reader', () => {
  it('reads deflated entries back out', () => {
    const zip = buildZip({
      'manifest.json': Buffer.from('{"files":[]}', 'utf8'),
      'receipt.json': Buffer.from('{"id":"x"}', 'utf8'),
    });
    const files = readZip(zip);
    expect(files.get('manifest.json')?.toString('utf8')).toBe('{"files":[]}');
    expect(files.get('receipt.json')?.toString('utf8')).toBe('{"id":"x"}');
  });
});

describe('proofrails: evidence verification reports what it checked', () => {
  function buildSignedBundle(
    options: { keyFormat?: 'spki' | 'proofrails-raw'; tamperSignature?: boolean } = {},
  ): { zip: Buffer; hash: string } {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const receiptJson = Buffer.from(JSON.stringify({ id: RECEIPT_ID }), 'utf8');
    const manifest = Buffer.from(
      JSON.stringify({
        files: [
          {
            name: 'receipt.json',
            sha256: `0x${createHash('sha256').update(receiptJson).digest('hex')}`,
            size: receiptJson.length,
          },
        ],
      }),
      'utf8',
    );
    const signature = cryptoSign(null, manifest, privateKey);
    if (options.tamperSignature) signature[0] = (signature[0] ?? 0) ^ 0xff;
    // The hosted service writes the bare 32-byte key under its own label
    // (proofrails/middleware app/bundle.py `_to_pem`), observed 2026-11-03.
    const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
    const pem =
      options.keyFormat === 'proofrails-raw'
        ? `-----BEGIN ED25519 PUBLIC KEY-----\n${spkiDer.subarray(-32).toString('base64')}\n-----END ED25519 PUBLIC KEY-----\n`
        : publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const zip = buildZip({
      'manifest.json': manifest,
      'manifest.sig': signature,
      'public_key.pem': Buffer.from(pem, 'utf8'),
      'receipt.json': receiptJson,
    });
    return { zip, hash: `0x${createHash('sha256').update(zip).digest('hex')}` };
  }

  it('passes every local check and skips the on-chain step when asked', async () => {
    const { zip, hash } = buildSignedBundle();

    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes('/v1/iso/receipts/')) {
        return json({
          id: RECEIPT_ID,
          status: 'anchored',
          bundle_hash: hash,
          flare_txid: `0x${'22'.repeat(32)}`,
          bundle_url: 'https://app.proofrails.com/files/x/evidence.zip',
        });
      }
      return new Response(zip, { status: 200 });
    });

    const { client } = buildClient(fetchImpl as unknown as typeof fetch);
    const verifier = new EvidenceVerifier(client, {
      skipOnchain: true,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const byName = new Map(result.checks.map((check) => [check.name, check]));

    expect(byName.get('receipt_anchored')?.result).toBe('pass');
    expect(byName.get('bundle_hash_matches_receipt')?.result).toBe('pass');
    expect(byName.get('manifest_inventory')?.result).toBe('pass');
    expect(byName.get('manifest_signature')?.result).toBe('pass');
    expect(byName.get('onchain_anchor')?.result).toBe('skipped');

    // A skipped on-chain check must not yield an overall pass.
    expect(result.verified).toBe(false);
    expect(result.scope).toMatch(/does not establish/i);
  });

  it.each([
    ['another host', 'http://169.254.169.254/latest/meta-data'],
    ['a different port', 'https://app.proofrails.com:8443/files/x/evidence.zip'],
    ['plain http', 'http://app.proofrails.com/files/x/evidence.zip'],
  ])('refuses a bundle_url on %s and never fetches it', async (_label, bundleUrl) => {
    const { zip, hash } = buildSignedBundle();
    const fetchImpl = vi.fn(async (url: string) =>
      String(url).includes('/v1/iso/receipts/')
        ? json({ id: RECEIPT_ID, status: 'anchored', bundle_hash: hash, bundle_url: bundleUrl })
        : new Response(zip, { status: 200 }),
    );
    const { client } = buildClient(fetchImpl as unknown as typeof fetch);
    const verifier = new EvidenceVerifier(client, {
      skipOnchain: true,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const download = result.checks.find((check) => check.name === 'bundle_downloaded');

    expect(download?.result).toBe('fail');
    expect(download?.detail).toMatch(/not on the ProofRails API origin/);
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).not.toContain(bundleUrl);
    expect(result.verified).toBe(false);
  });

  describe('public_key.pem as the hosted service writes it', () => {
    async function signatureCheck(options: Parameters<typeof buildSignedBundle>[0]) {
      const { zip, hash } = buildSignedBundle(options);
      const fetchImpl = vi.fn(async (url: string) =>
        String(url).includes('/v1/iso/receipts/')
          ? json({
              id: RECEIPT_ID,
              status: 'anchored',
              bundle_hash: hash,
              bundle_url: 'https://app.proofrails.com/files/x/evidence.zip',
            })
          : new Response(zip, { status: 200 }),
      );
      const { client } = buildClient(fetchImpl as unknown as typeof fetch);
      const verifier = new EvidenceVerifier(client, {
        skipOnchain: true,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      const result = await verifier.verifyReceipt(RECEIPT_ID);
      return result.checks.find((check) => check.name === 'manifest_signature');
    }

    it('verifies a signature under a bare 32-byte ED25519 PUBLIC KEY block', async () => {
      expect((await signatureCheck({ keyFormat: 'proofrails-raw' }))?.result).toBe('pass');
    });

    it('still fails a bad signature under that key format', async () => {
      const check = await signatureCheck({ keyFormat: 'proofrails-raw', tamperSignature: true });
      expect(check?.result).toBe('fail');
    });
  });

  describe('flare_txid as the hosted service sends it', () => {
    const ANCHOR = '0x235f83a74fc9D759D648eC533d2c06712F3Ca5EA';
    const EVENT = parseAbiItem(
      'event EvidenceAnchored(bytes32 bundleHash, address indexed sender, uint256 ts)',
    );

    function setup(flareTxId: string) {
      const { zip, hash } = buildSignedBundle();
      const fetchImpl = vi.fn(async (url: string) => {
        if (String(url).includes('/v1/iso/receipts/')) {
          return json({
            id: RECEIPT_ID,
            status: 'anchored',
            bundle_hash: hash,
            // Observed on Flare mainnet 2026-11-03: no 0x prefix.
            flare_txid: flareTxId,
            bundle_url: 'https://app.proofrails.com/files/x/evidence.zip',
          });
        }
        if (String(url).includes('contracts.json')) return new Response('', { status: 404 });
        return new Response(zip, { status: 200 });
      });
      const requested: string[] = [];
      const publicClient = {
        getChainId: vi.fn(async () => 14),
        getTransactionReceipt: vi.fn(async ({ hash: txHash }: { hash: string }) => {
          requested.push(txHash);
          return {
            status: 'success',
            logs: [
              {
                address: ANCHOR.toLowerCase(),
                topics: encodeEventTopics({
                  abi: [EVENT],
                  eventName: 'EvidenceAnchored',
                  args: { sender: '0x0A617D605a1010a74B8dA756E48D75bCef110ef4' },
                }),
                data: encodeAbiParameters(
                  [{ type: 'bytes32' }, { type: 'uint256' }],
                  [hash as `0x${string}`, 1n],
                ),
              },
            ],
          };
        }),
      };
      const { client } = buildClient(fetchImpl as unknown as typeof fetch);
      const verifier = new EvidenceVerifier(client, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        publicClient: publicClient as unknown as PublicClient,
      });
      return { verifier, requested };
    }

    it('accepts a transaction hash without the 0x prefix', async () => {
      const raw = '09fc62817140e4cf769acd53b42eebf8a7396d555bd6518d0b2bdcafed6918ce';
      const { verifier, requested } = setup(raw);

      const result = await verifier.verifyReceipt(RECEIPT_ID);

      expect(requested).toEqual([`0x${raw}`]);
      expect(result.checks.find((c) => c.name === 'onchain_anchor')?.result).toBe('pass');
      expect(result.verified).toBe(true);
    });

    it('fails, without calling the chain, on a flare_txid that is not a hash', async () => {
      const { verifier, requested } = setup('not-a-hash');

      const result = await verifier.verifyReceipt(RECEIPT_ID);

      expect(requested).toEqual([]);
      expect(result.checks.find((c) => c.name === 'onchain_anchor')?.result).toBe('fail');
      expect(result.verified).toBe(false);
    });
  });

  it('fails the hash check when the served bundle does not match the receipt', async () => {
    const { zip } = buildSignedBundle();
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes('/v1/iso/receipts/')) {
        return json({
          id: RECEIPT_ID,
          status: 'anchored',
          bundle_hash: `0x${'99'.repeat(32)}`,
          bundle_url: 'https://app.proofrails.com/files/x/evidence.zip',
        });
      }
      return new Response(zip, { status: 200 });
    });

    const { client } = buildClient(fetchImpl as unknown as typeof fetch);
    const verifier = new EvidenceVerifier(client, {
      skipOnchain: true,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const check = result.checks.find((entry) => entry.name === 'bundle_hash_matches_receipt');
    expect(check?.result).toBe('fail');
    expect(result.verified).toBe(false);
  });

  it('fails the manifest check when a listed file was tampered with', async () => {
    const receiptJson = Buffer.from(JSON.stringify({ id: RECEIPT_ID }), 'utf8');
    const manifest = Buffer.from(
      JSON.stringify({
        files: [{ name: 'receipt.json', sha256: `0x${'00'.repeat(32)}`, size: receiptJson.length }],
      }),
      'utf8',
    );
    const zip = buildZip({ 'manifest.json': manifest, 'receipt.json': receiptJson });
    const hash = `0x${createHash('sha256').update(zip).digest('hex')}`;

    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes('/v1/iso/receipts/')) {
        return json({
          id: RECEIPT_ID,
          status: 'anchored',
          bundle_hash: hash,
          bundle_url: 'https://app.proofrails.com/files/x/evidence.zip',
        });
      }
      return new Response(zip, { status: 200 });
    });

    const { client } = buildClient(fetchImpl as unknown as typeof fetch);
    const verifier = new EvidenceVerifier(client, {
      skipOnchain: true,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const check = result.checks.find((entry) => entry.name === 'manifest_inventory');
    expect(check?.result).toBe('fail');
    expect(check?.detail).toMatch(/does not match its declared SHA-256/);
  });

  it('reports a non-anchored receipt as incomplete rather than verified', async () => {
    const fetchImpl = vi.fn(async () => json({ id: RECEIPT_ID, status: 'awaiting_anchor' }));
    const { client } = buildClient(fetchImpl as unknown as typeof fetch);
    const verifier = new EvidenceVerifier(client, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await verifier.verifyReceipt(RECEIPT_ID);
    expect(result.verified).toBe(false);
    const check = result.checks.find((entry) => entry.name === 'receipt_anchored');
    expect(check?.result).toBe('fail');
    expect(check?.detail).toMatch(/complete only at "anchored"/);
  });
});

describe('proofrails: artifact URL resolution', () => {
  it('resolves the relative artifact paths the deployed API returns', () => {
    // Observed live on 2026-08-10: bundle_url comes back as a path, not a URL.
    expect(resolveArtifactUrl('/files/abc/evidence.zip', 'https://app.proofrails.com')).toBe(
      'https://app.proofrails.com/files/abc/evidence.zip',
    );
  });

  it('leaves an absolute URL untouched', () => {
    expect(
      resolveArtifactUrl(
        'https://cdn.example/files/abc/evidence.zip',
        'https://app.proofrails.com',
      ),
    ).toBe('https://cdn.example/files/abc/evidence.zip');
  });

  it('tolerates a base URL with a trailing slash', () => {
    expect(resolveArtifactUrl('/files/a.zip', 'https://app.proofrails.com/')).toBe(
      'https://app.proofrails.com/files/a.zip',
    );
  });
});
