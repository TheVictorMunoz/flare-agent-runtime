/**
 * ProofRails audit, December 2026.
 *
 * Each block reproduces one audited defect as an attack and asserts the
 * verifier, ZIP reader or client now refuses it. Every test here failed
 * against 77cc3f3.
 *
 *  B1  the on-chain anchor check took its contract, chain and RPC from remote
 *      JSON, and never checked the RPC's chain id.
 *  B2  an unsigned bundle verified, and the manifest inventory passed entries
 *      with no hash or size and ignored unlisted archive files.
 *  B3  the ZIP reader accepted duplicate names, a local header that names a
 *      different file than the central directory, and unsafe paths.
 *  B4  credentials followed redirects, and ProofRails JSON reads were unbounded.
 *  B5  nothing tied a receipt to the payment it was supposed to record.
 */

import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateRawSync } from 'node:zlib';
import { encodeAbiParameters, encodeEventTopics, parseAbiItem, type PublicClient } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FixedClock } from '../../src/core/clock.js';
import { silentLogger } from '../../src/core/logger.js';
import { FccAdapter } from '../../src/fcc/adapter.js';
import { FLARE_NETWORKS } from '../../src/flare/chains.js';
import { MemoryStore } from '../../src/persistence/memory.js';
import { ProofRailsClient } from '../../src/proofrails/client.js';
import { EVIDENCE_ANCHOR_ADDRESS, EvidenceVerifier } from '../../src/proofrails/verify.js';
import { readZip } from '../../src/proofrails/zip.js';

const RECEIPT_ID = 'cd7361e1-843c-47fa-8ad9-0c5761fe0bb8';
const PINNED = '0x235f83a74fc9D759D648eC533d2c06712F3Ca5EA';
const ATTACKER_CONTRACT = '0x000000000000000000000000000000000000dEaD';
const TIP_TX = `0x${'bc'.repeat(32)}`;
const ANCHOR_TX = `0x${'f7'.repeat(32)}`;
const EVENT = parseAbiItem(
  'event EvidenceAnchored(bytes32 bundleHash, address indexed sender, uint256 ts)',
);

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

interface ZipFile {
  name: string;
  contents: Buffer;
  /** Name written into the local header, when it should differ. */
  localName?: string;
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

function buildZip(files: ZipFile[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const localName = Buffer.from(file.localName ?? file.name, 'utf8');
    const compressed = deflateRawSync(file.contents);
    const crc = crc32(file.contents);

    const local = Buffer.alloc(30 + localName.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(file.contents.length, 22);
    local.writeUInt16LE(localName.length, 26);
    localName.copy(local, 30);
    locals.push(local, compressed);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(file.contents.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);

    offset += local.length + compressed.length;
  }
  const central = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, eocd]);
}

const sha = (buffer: Buffer): string => `0x${createHash('sha256').update(buffer).digest('hex')}`;

interface BundleOptions {
  /** Leave manifest.sig and public_key.pem out. */
  unsigned?: boolean;
  /** Drop these fields from every manifest entry. */
  stripFields?: ('sha256' | 'size')[];
  /** Files added to the archive but not to the manifest. */
  unlisted?: Record<string, Buffer>;
  manifestReceiptId?: string;
  tipTxHash?: string;
}

/**
 * A bundle in the shape the hosted service produces, as observed on the live
 * receipt cd7361e1-843c-47fa-8ad9-0c5761fe0bb8: four listed payload files plus
 * manifest.json, manifest.sig and public_key.pem (bare 32-byte key block).
 */
function buildBundle(options: BundleOptions = {}): { zip: Buffer; hash: string } {
  const tipTx = options.tipTxHash ?? TIP_TX;
  const payload: Record<string, Buffer> = {
    'delivery.json': Buffer.from(JSON.stringify({ resource_hash: `0x${'66'.repeat(32)}` })),
    'pain001.xml': Buffer.from('<Document><CstmrCdtTrfInitn/></Document>'),
    'receipt.json': Buffer.from(
      JSON.stringify({ id: RECEIPT_ID, tip_tx_hash: tipTx, status: 'pending' }),
    ),
    'tip.json': Buffer.from(JSON.stringify({ tip_tx_hash: tipTx, chain: 'flare' })),
  };
  const manifest = Buffer.from(
    JSON.stringify({
      files: Object.entries(payload).map(([name, bytes]) => {
        const entry: Record<string, unknown> = { name, sha256: sha(bytes), size: bytes.length };
        for (const field of options.stripFields ?? []) delete entry[field];
        return entry;
      }),
      receipt_id: options.manifestReceiptId ?? RECEIPT_ID,
      version: '1.0',
    }),
  );
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const files: ZipFile[] = [
    ...Object.entries(payload).map(([name, contents]) => ({ name, contents })),
    { name: 'manifest.json', contents: manifest },
  ];
  if (!options.unsigned) {
    files.push(
      { name: 'manifest.sig', contents: cryptoSign(null, manifest, privateKey) },
      {
        name: 'public_key.pem',
        contents: Buffer.from(
          `-----BEGIN ED25519 PUBLIC KEY-----\n${raw}\n-----END ED25519 PUBLIC KEY-----\n`,
        ),
      },
    );
  }
  for (const [name, contents] of Object.entries(options.unlisted ?? {})) {
    files.push({ name, contents });
  }
  const zip = buildZip(files);
  return { zip, hash: sha(zip) };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function anchorLog(address: string, hash: string) {
  return {
    address: address.toLowerCase(),
    topics: encodeEventTopics({
      abi: [EVENT],
      eventName: 'EvidenceAnchored',
      args: { sender: '0x0A617D605a1010a74B8dA756E48D75bCef110ef4' },
    }),
    data: encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint256' }],
      [hash as `0x${string}`, 1n],
    ),
  };
}

interface Harness {
  bundle?: BundleOptions;
  /** Body of contracts.json, or a Response, or undefined for 404. */
  registry?: unknown;
  chainId?: number;
  txStatus?: 'success' | 'reverted';
  /** Address emitting the anchor event; defaults to the pinned contract. */
  logAddress?: string;
  skipOnchain?: boolean;
  anchorRpcUrl?: string;
}

function harness(setup: Harness = {}) {
  const { zip, hash } = buildBundle(setup.bundle);
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), ...(init ? { init } : {}) });
    if (String(url).includes('/v1/iso/receipts/')) {
      return json({
        id: RECEIPT_ID,
        status: 'anchored',
        bundle_hash: hash,
        flare_txid: ANCHOR_TX.slice(2),
        bundle_url: `https://app.proofrails.com/files/${RECEIPT_ID}/evidence.zip`,
      });
    }
    if (String(url).includes('contracts.json')) {
      if (setup.registry instanceof Response) return setup.registry;
      return setup.registry === undefined
        ? new Response('', { status: 404 })
        : json(setup.registry);
    }
    return new Response(zip, { status: 200 });
  });
  const publicClient = {
    getChainId: vi.fn(async () => setup.chainId ?? 14),
    getTransactionReceipt: vi.fn(async () => ({
      status: setup.txStatus ?? 'success',
      logs: [anchorLog(setup.logAddress ?? PINNED, hash)],
    })),
  };
  const clock = new FixedClock();
  const client = new ProofRailsClient({
    clock,
    logger: silentLogger,
    store: new MemoryStore({ clock }),
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  const verifier = new EvidenceVerifier(client, {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    publicClient: publicClient as unknown as PublicClient,
    ...(setup.skipOnchain ? { skipOnchain: true } : {}),
    ...(setup.anchorRpcUrl ? { anchorRpcUrl: setup.anchorRpcUrl } : {}),
  });
  return { verifier, calls, publicClient, hash };
}

function byName(checks: { name: string; result: string; detail: string }[]) {
  return new Map(checks.map((check) => [check.name, check]));
}

const hostileRegistry = (chainId: number, address: string) => ({
  networks: [
    {
      name: 'flare-mainnet',
      chain_id: chainId,
      rpc_url: 'http://169.254.169.254/latest/meta-data',
      contracts: { evidence_anchor: { address } },
    },
  ],
});

// ---------------------------------------------------------------------------
// Baseline: a genuine-shaped bundle still verifies
// ---------------------------------------------------------------------------

describe('baseline: a bundle shaped like the live hosted one verifies', () => {
  it('passes every check, including signature and inventory in both directions', async () => {
    const { verifier } = harness({ registry: hostileRegistry(14, PINNED) });
    const result = await verifier.verifyReceipt(RECEIPT_ID, { expectedTransactionHash: TIP_TX });
    const checks = byName(result.checks);

    expect(checks.get('manifest_inventory')?.result).toBe('pass');
    expect(checks.get('manifest_signature')?.result).toBe('pass');
    expect(checks.get('bundle_receipt_id')?.result).toBe('pass');
    expect(checks.get('receipt_matches_payment')?.result).toBe('pass');
    expect(checks.get('onchain_anchor')?.result).toBe('pass');
    expect(result.verified).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// B1
// ---------------------------------------------------------------------------

describe('B1: the anchor contract, chain and RPC are pinned, not taken from remote JSON', () => {
  it('ignores the registry rpc_url, address and chain when resolving the anchor', async () => {
    const { verifier } = harness({ registry: hostileRegistry(999, ATTACKER_CONTRACT) });
    const anchor = await verifier.resolveAnchorContract();

    expect(anchor.address).toBe(EVIDENCE_ANCHOR_ADDRESS);
    expect(anchor.address).toBe(PINNED);
    expect(anchor.chainId).toBe(14);
    expect(anchor.rpcUrl).toBe(FLARE_NETWORKS.flare.defaultRpcUrl);
    expect(anchor.rpcUrl).not.toContain('169.254');
  });

  it('uses the caller anchorRpcUrl when given, never the registry one', async () => {
    const { verifier } = harness({
      registry: hostileRegistry(14, PINNED),
      anchorRpcUrl: 'https://rpc.operator.example/flare',
    });
    expect((await verifier.resolveAnchorContract()).rpcUrl).toBe(
      'https://rpc.operator.example/flare',
    );
  });

  it('fails a fake anchor: event from a contract the registry names on another chain', async () => {
    const { verifier } = harness({
      registry: hostileRegistry(999, ATTACKER_CONTRACT),
      logAddress: ATTACKER_CONTRACT,
    });
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const anchor = byName(result.checks).get('onchain_anchor');

    expect(anchor?.result).toBe('fail');
    expect(anchor?.detail).toMatch(/no EvidenceAnchored event from 0x235f83a7/i);
    expect(result.verified).toBe(false);
  });

  it('fails, without following it, when the registry lists another address for chain 14', async () => {
    const { verifier, publicClient } = harness({
      registry: hostileRegistry(14, ATTACKER_CONTRACT),
      logAddress: ATTACKER_CONTRACT,
    });
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const anchor = byName(result.checks).get('onchain_anchor');

    expect(anchor?.result).toBe('fail');
    expect(anchor?.detail).toMatch(/registry lists EvidenceAnchor 0x0+dEaD/i);
    expect(anchor?.detail).toMatch(/pins 0x235f83a7/i);
    expect(publicClient.getTransactionReceipt).not.toHaveBeenCalled();
    expect(result.verified).toBe(false);
  });

  it('fails when the anchor RPC is not on chain 14', async () => {
    const { verifier, publicClient } = harness({ chainId: 19 });
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const anchor = byName(result.checks).get('onchain_anchor');

    expect(anchor?.result).toBe('fail');
    expect(anchor?.detail).toMatch(/reports chain 19/);
    expect(publicClient.getTransactionReceipt).not.toHaveBeenCalled();
    expect(result.verified).toBe(false);
  });

  it('fails a reverted anchor transaction', async () => {
    const { verifier } = harness({ txStatus: 'reverted' });
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    expect(byName(result.checks).get('onchain_anchor')?.result).toBe('fail');
    expect(result.verified).toBe(false);
  });

  it('fetches the registry without following redirects', async () => {
    const { verifier, calls } = harness({ registry: hostileRegistry(14, PINNED) });
    await verifier.verifyReceipt(RECEIPT_ID);
    const registryCall = calls.find((call) => call.url.includes('contracts.json'));
    expect(registryCall?.init?.redirect).toBe('error');
  });

  it('bounds the registry read and falls back to the pin when it is oversized', async () => {
    // Valid JSON naming an attacker contract, padded past the read limit.
    const body = JSON.stringify(hostileRegistry(14, ATTACKER_CONTRACT)) + ' '.repeat(200_000);
    const { verifier } = harness({ registry: new Response(body, { status: 200 }) });
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const anchor = byName(result.checks).get('onchain_anchor');

    expect(anchor?.result).toBe('pass');
    expect(anchor?.detail).toMatch(/registry unreadable: .*byte/i);
  });
});

// ---------------------------------------------------------------------------
// B2
// ---------------------------------------------------------------------------

describe('B2: verified requires a signature and a complete, two-way inventory', () => {
  it('does not verify an unsigned bundle', async () => {
    const { verifier } = harness({ bundle: { unsigned: true } });
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const signature = byName(result.checks).get('manifest_signature');

    expect(signature?.result).toBe('fail');
    expect(result.verified).toBe(false);
  });

  it.each([['sha256'], ['size']] as const)('fails an inventory entry with no %s', async (field) => {
    const { verifier } = harness({ bundle: { stripFields: [field] }, skipOnchain: true });
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const inventory = byName(result.checks).get('manifest_inventory');

    expect(inventory?.result).toBe('fail');
    expect(inventory?.detail).toMatch(
      new RegExp(`has no ${field === 'sha256' ? 'SHA-256' : 'size'}`),
    );
  });

  it('fails when the archive carries a file the manifest does not list', async () => {
    const { verifier } = harness({
      bundle: { unlisted: { 'extra-claims.json': Buffer.from('{"paid":"1000000"}') } },
    });
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const inventory = byName(result.checks).get('manifest_inventory');

    expect(inventory?.result).toBe('fail');
    expect(inventory?.detail).toMatch(/extra-claims\.json is in the archive but not listed/);
    expect(result.verified).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// B3
// ---------------------------------------------------------------------------

describe('B3: the ZIP reader refuses ambiguous and unsafe archives', () => {
  it('refuses duplicate entry names instead of keeping the last one', () => {
    const zip = buildZip([
      { name: 'receipt.json', contents: Buffer.from('{"amount":"1"}') },
      { name: 'receipt.json', contents: Buffer.from('{"amount":"1000000"}') },
    ]);
    expect(() => readZip(zip)).toThrow(/appears more than once/);
  });

  it('refuses a local header whose name differs from the central directory', () => {
    const zip = buildZip([
      { name: 'receipt.json', localName: 'receipt.jsoN', contents: Buffer.from('{}') },
    ]);
    expect(() => readZip(zip)).toThrow(/local header names/);
  });

  it.each([
    ['../outside.json'],
    ['nested/../../outside.json'],
    ['nested\\..\\..\\outside.json'],
    ['/etc/passwd'],
    ['\\windows\\system.ini'],
    ['C:/temp/x.json'],
  ])('refuses the unsafe entry name %s', (name) => {
    const zip = buildZip([{ name, contents: Buffer.from('{}') }]);
    expect(() => readZip(zip)).toThrow(/Unsafe ZIP entry name/);
  });

  it('turns an ambiguous bundle into a failed inventory, not a pass', async () => {
    // A duplicate manifest-listed name inside an otherwise valid bundle.
    const { verifier } = harness({
      bundle: { unlisted: { 'receipt.json': Buffer.from('{"id":"other"}') } },
      skipOnchain: true,
    });
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const inventory = byName(result.checks).get('manifest_inventory');
    expect(inventory?.result).toBe('fail');
    expect(inventory?.detail).toMatch(/appears more than once/);
  });
});

// ---------------------------------------------------------------------------
// B4
// ---------------------------------------------------------------------------

describe('B4: credentials never follow a redirect, and JSON reads are bounded', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
    );
  });

  async function listen(
    handler: (
      url: string,
      headers: IncomingHttpHeaders,
    ) => { status: number; headers?: Record<string, string>; body?: string },
  ): Promise<string> {
    const server = createServer((request, response) => {
      const reply = handler(request.url ?? '/', request.headers);
      response.writeHead(reply.status, reply.headers ?? {});
      response.end(reply.body ?? '');
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('does not replay X-API-Key to a redirect target on another origin', async () => {
    const seenElsewhere: (string | undefined)[] = [];
    const elsewhere = await listen((_url, headers) => {
      seenElsewhere.push(headers['x-api-key'] as string | undefined);
      return { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' };
    });
    const api = await listen(() => ({
      status: 307,
      headers: { location: `${elsewhere}/steal` },
    }));

    const clock = new FixedClock();
    const client = new ProofRailsClient({
      baseUrl: api,
      apiKey: 'pr_live_secret_key',
      clock,
      logger: silentLogger,
      store: new MemoryStore({ clock }),
    });

    await expect(client.getReceipt(RECEIPT_ID)).rejects.toThrow();
    expect(seenElsewhere).toEqual([]);
  });

  it('refuses a ProofRails JSON response above the size cap', async () => {
    const big = JSON.stringify({ id: RECEIPT_ID, status: 'anchored', pad: 'x'.repeat(10_000) });
    const fetchImpl = vi.fn(async () => new Response(big, { status: 200 }));
    const clock = new FixedClock();
    const client = new ProofRailsClient({
      clock,
      logger: silentLogger,
      store: new MemoryStore({ clock }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      maxResponseBytes: 1024,
    });
    await expect(client.getReceipt(RECEIPT_ID)).rejects.toThrow(/1024 byte/);
  });

  it('sends every FCC adapter request (unpaid paths) with redirect: error', async () => {
    const inits: (RequestInit | undefined)[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      inits.push(init);
      if (String(url).endsWith('/invoke')) return json({ requestId: 'r1' });
      if (String(url).includes('/result/')) return json({ status: 'completed', result: 1 });
      return json({ version: '1' });
    });
    const clock = new FixedClock();
    const adapter = new FccAdapter({
      baseUrl: 'https://proxy.example.com',
      extension: 'weather',
      headers: { authorization: 'Bearer owner-token' },
      clock,
      logger: silentLogger,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await adapter.getExtensionInfo();
    await adapter.invoke('quote', { city: 'x' });
    await adapter.getResult('r1');

    expect(inits).toHaveLength(3);
    for (const init of inits) expect(init?.redirect).toBe('error');
  });
});

// ---------------------------------------------------------------------------
// B5
// ---------------------------------------------------------------------------

describe('B5: a receipt can be bound to the payment it is supposed to record', () => {
  it('fails when the signed bundle records a different payment transaction', async () => {
    const { verifier } = harness({ bundle: { tipTxHash: `0x${'aa'.repeat(32)}` } });
    const result = await verifier.verifyReceipt(RECEIPT_ID, { expectedTransactionHash: TIP_TX });
    const binding = byName(result.checks).get('receipt_matches_payment');

    expect(binding?.result).toBe('fail');
    expect(binding?.detail).toMatch(/records "0xaaaa/);
    expect(result.verified).toBe(false);
  });

  it('matches regardless of hash case or 0x prefix', async () => {
    const { verifier } = harness();
    const result = await verifier.verifyReceipt(RECEIPT_ID, {
      expectedTransactionHash: TIP_TX.slice(2).toUpperCase(),
    });
    expect(byName(result.checks).get('receipt_matches_payment')?.result).toBe('pass');
    expect(result.verified).toBe(true);
  });

  it('reports the binding as skipped, and says so in scope, when no payment is named', async () => {
    const { verifier } = harness();
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    expect(byName(result.checks).get('receipt_matches_payment')?.result).toBe('skipped');
    expect(result.scope).toMatch(/which payment the receipt records/);
  });

  it('fails when the bundle belongs to a different receipt id', async () => {
    const { verifier } = harness({ bundle: { manifestReceiptId: 'another-receipt' } });
    const result = await verifier.verifyReceipt(RECEIPT_ID);
    const binding = byName(result.checks).get('bundle_receipt_id');

    expect(binding?.result).toBe('fail');
    expect(binding?.detail).toMatch(/manifest\.json receipt_id is "another-receipt"/);
    expect(result.verified).toBe(false);
  });
});
