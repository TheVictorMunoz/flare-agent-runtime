/**
 * Regression tests for FLARE-RT-005.
 *
 * `readZip` inflated every entry with no bound on entry count, entry size,
 * total size or compression ratio, and `verifyReceipt` downloaded the bundle
 * with `arrayBuffer()`, which buffers whatever the server sends. The URL comes
 * off a receipt, so neither the archive nor the response is the runtime's to
 * trust: a few kilobytes of deflate expands to gigabytes of resident memory and
 * takes the verifier down with it.
 *
 * The archives here are built rather than fixtured, so the bomb is visible in
 * the test instead of being an opaque binary blob.
 */

import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ZIP_LIMITS,
  ZipLimitExceededError,
  listZipEntries,
  readZip,
} from '../src/proofrails/zip.js';

/**
 * Build a ZIP.
 *
 * `declaredSize` exists so a test can lie in the central directory the way a
 * real bomb does, and prove the reader does not simply believe it.
 */
function buildZip(
  files: { name: string; contents: Buffer; deflate?: boolean; declaredSize?: number }[],
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const method = file.deflate ? 8 : 0;
    const payload = file.deflate ? deflateRawSync(file.contents) : file.contents;
    const size = file.declaredSize ?? file.contents.length;

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);

    offset += local.length + payload.length;
  }

  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, directory, eocd]);
}

const small = { maxEntries: 4, maxEntrySize: 4096, maxTotalSize: 8192, maxCompressionRatio: 20 };

describe('FLARE-RT-005: an evidence archive is bounded before it is inflated', () => {
  it('reads an ordinary bundle unchanged', () => {
    const zip = buildZip([
      { name: 'manifest.json', contents: Buffer.from('{"files":[]}') },
      { name: 'receipt.json', contents: Buffer.from('{"id":"r_1"}'), deflate: true },
    ]);

    const files = readZip(zip);
    expect(files.get('manifest.json')?.toString()).toBe('{"files":[]}');
    expect(files.get('receipt.json')?.toString()).toBe('{"id":"r_1"}');
  });

  it('rejects an archive with too many entries', () => {
    const zip = buildZip(
      Array.from({ length: 10 }, (_, index) => ({
        name: `f${index}.json`,
        contents: Buffer.from('{}'),
      })),
    );

    expect(() => readZip(zip, small)).toThrow(ZipLimitExceededError);
    expect(() => readZip(zip, small)).toThrow(/entry limit/);
  });

  it('rejects a single entry above the entry-size limit', () => {
    const zip = buildZip([{ name: 'big.bin', contents: Buffer.alloc(9000, 0x41) }]);
    // Roomy archive total, so the per-entry cap is what trips.
    expect(() => readZip(zip, { ...small, maxTotalSize: 1_000_000 })).toThrow(/byte entry limit/);
  });

  // The bomb itself: highly repetitive input, so deflate is extremely effective.
  it('rejects a high-ratio entry without inflating it', () => {
    const zip = buildZip([
      { name: 'bomb.bin', contents: Buffer.alloc(1_000_000, 0), deflate: true },
    ]);
    // Roomy byte caps, so the ratio check is what trips.
    expect(() =>
      readZip(zip, { ...small, maxEntrySize: 4_000_000, maxTotalSize: 4_000_000 }),
    ).toThrow(/compression ratio/);
  });

  it('rejects entries that are individually legal but illegal in total', () => {
    const zip = buildZip(
      Array.from({ length: 4 }, (_, index) => ({
        name: `part${index}.bin`,
        contents: Buffer.alloc(3000, 0x41),
      })),
    );

    expect(() => readZip(zip, small)).toThrow(/archive limit/);
  });

  // A real bomb understates its size in the directory, so the declared-size
  // check alone is not a defence.
  it('does not trust an entry that understates its size', () => {
    const zip = buildZip([
      { name: 'liar.bin', contents: Buffer.alloc(500_000, 0), deflate: true, declaredSize: 10 },
    ]);

    // The declared ratio looks harmless, so the pre-check passes ...
    expect(listZipEntries(zip)[0]?.size).toBe(10);
    // ... and the inflate ceiling is what actually stops it.
    expect(() => readZip(zip, small)).toThrow();
  });

  it('caps inflate output at the entry limit rather than after the fact', () => {
    const zip = buildZip([
      { name: 'liar.bin', contents: Buffer.alloc(200_000, 0), deflate: true, declaredSize: 100 },
    ]);
    expect(() => readZip(zip, { ...small, maxEntrySize: 1024 })).toThrow();
  });

  // A limit that fires on legitimate input is one an operator raises until it
  // never fires, so the defaults have to pass a realistic bundle.
  it('applies defaults that a real, well-compressing bundle passes', () => {
    const rows = Array.from(
      { length: 2000 },
      (_, i) => `<entry id="${i}"><amount>1000</amount></entry>`,
    );
    const xml = Buffer.from(rows.join('\n'));
    const zip = buildZip([
      { name: 'manifest.json', contents: Buffer.from('{"files":[]}') },
      { name: 'evidence.xml', contents: xml, deflate: true },
      { name: 'receipt.json', contents: Buffer.alloc(50_000, 0x20), deflate: true },
    ]);

    expect(DEFAULT_ZIP_LIMITS.maxEntries).toBeGreaterThan(1);
    expect(() => readZip(zip)).not.toThrow();
    expect(readZip(zip).get('evidence.xml')?.length).toBe(xml.length);
  });

  it('still rejects an unsupported compression method', () => {
    const zip = buildZip([{ name: 'x.bin', contents: Buffer.from('abc') }]);
    expect(listZipEntries(zip)).toHaveLength(1);
    // Patch the central directory to claim method 12 (bzip2).
    const nameLength = Buffer.from('x.bin', 'utf8').length;
    zip.writeUInt16LE(12, zip.length - 22 - (46 + nameLength) + 10);
    expect(() => readZip(zip)).toThrow(/compression method/);
  });
});
