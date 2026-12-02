/**
 * Minimal ZIP reader.
 *
 * Evidence bundles need to be opened to check the manifest inventory, so the
 * runtime reads them itself rather than adding an archive dependency to a
 * security-sensitive package. Only what a ProofRails `evidence.zip` uses is
 * supported: stored (method 0) and deflate (method 8) entries, read from the
 * central directory.
 */

import { inflateRawSync } from 'node:zlib';

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_FILE_HEADER = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;

export interface ZipEntry {
  name: string;
  size: number;
  compressedSize: number;
  method: number;
  offset: number;
}

/**
 * Bounds on what an archive may expand to.
 *
 * An evidence bundle arrives from a URL on a receipt, so its contents are not
 * the runtime's to trust. Deflate reaches roughly 1000:1 on repetitive input,
 * which is what makes a few kilobytes of ZIP into gigabytes of resident memory:
 * the classic decompression bomb, and FLARE-RT-005. Every limit below is
 * checked from the central directory *before* any inflate runs, so a hostile
 * archive is refused rather than survived.
 *
 * The defaults are far above any real ProofRails bundle, which holds a manifest
 * and a handful of JSON documents.
 */
export interface ZipLimits {
  /** Entries in the central directory. */
  readonly maxEntries: number;
  /** Uncompressed bytes for a single entry. */
  readonly maxEntrySize: number;
  /** Uncompressed bytes across the whole archive. */
  readonly maxTotalSize: number;
  /**
   * Declared uncompressed:compressed ratio for a single entry.
   *
   * Set well above what ordinary content reaches. Evidence bundles are JSON and
   * XML, which are repetitive enough to compress one or two orders of magnitude
   * on their own, so a tight ratio would reject real bundles, and a limit that
   * fires on legitimate input is one an operator raises until it never fires.
   * The absolute byte caps above are the real bound; this is the cheap check
   * that avoids spending CPU inflating something obviously hostile.
   */
  readonly maxCompressionRatio: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 512,
  maxEntrySize: 32 * 1024 * 1024,
  maxTotalSize: 64 * 1024 * 1024,
  maxCompressionRatio: 1000,
};

/** Refused rather than survived: an archive outside the configured bounds. */
export class ZipLimitExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipLimitExceededError';
  }
}

/** Locate the end-of-central-directory record, tolerating a trailing comment. */
function findEndOfCentralDirectory(buffer: Buffer): number {
  const minimum = 22;
  const start = Math.max(0, buffer.length - 0xffff - minimum);
  for (let index = buffer.length - minimum; index >= start; index -= 1) {
    if (buffer.readUInt32LE(index) === END_OF_CENTRAL_DIRECTORY) return index;
  }
  throw new Error('Not a ZIP archive: end-of-central-directory record not found');
}

/**
 * Refuse an entry name that is ambiguous or unsafe.
 *
 * The reader returns a name-to-bytes map, so a name is the identity of a file:
 * an absolute path or a `..` segment would let a consumer that extracts the map
 * write outside its directory, and the manifest check compares names exactly.
 */
function assertSafeEntryName(name: string): void {
  if (name.length === 0) throw new Error('Corrupt ZIP: entry with an empty name');
  if (name.includes('\0')) throw new Error('Unsafe ZIP entry name: contains a NUL byte');
  if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`Unsafe ZIP entry name ${JSON.stringify(name)}: absolute path`);
  }
  if (name.split(/[\\/]/).some((segment) => segment === '..')) {
    throw new Error(`Unsafe ZIP entry name ${JSON.stringify(name)}: path traversal`);
  }
}

export function listZipEntries(buffer: Buffer, maxEntries = Number.POSITIVE_INFINITY): ZipEntry[] {
  const eocd = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  // Checked against the *declared* count before the directory is walked. The
  // limit existed to make a hostile archive cheap to reject, and applying it
  // only to the parsed result meant a header claiming 65535 entries was fully
  // parsed first.
  if (entryCount > maxEntries) {
    throw new ZipLimitExceededError(
      `ZIP declares ${entryCount} entries, above the ${maxEntries} entry limit`,
    );
  }
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  const seen = new Set<string>();

  for (let index = 0; index < entryCount; index += 1) {
    if (buffer.readUInt32LE(cursor) !== CENTRAL_FILE_HEADER) {
      throw new Error(`Corrupt ZIP: bad central directory header at offset ${cursor}`);
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const offset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    assertSafeEntryName(name);
    // With duplicates, which copy "the" file is depends on the reader: this one
    // kept the last, other tools keep the first. Two readers of the same
    // archive must never see different contents, so a duplicate is refused.
    if (seen.has(name)) {
      throw new Error(`Ambiguous ZIP: entry ${JSON.stringify(name)} appears more than once`);
    }
    seen.add(name);

    entries.push({ name, size, compressedSize, method, offset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

/**
 * Check one entry's declared sizes before anything is inflated.
 *
 * The declared size is what a bomb lies about, so it is not trusted on its own;
 * `readZipEntry` caps the actual inflate output as well. Checking it here is
 * what makes a hostile archive cheap to reject.
 */
function assertEntryWithinLimits(entry: ZipEntry, limits: ZipLimits): void {
  if (entry.size > limits.maxEntrySize) {
    throw new ZipLimitExceededError(
      `ZIP entry ${entry.name} declares ${entry.size} bytes, above the ${limits.maxEntrySize} byte entry limit`,
    );
  }
  if (entry.compressedSize > 0 && entry.size / entry.compressedSize > limits.maxCompressionRatio) {
    throw new ZipLimitExceededError(
      `ZIP entry ${entry.name} declares a compression ratio of ${Math.round(entry.size / entry.compressedSize)}:1, above the ${limits.maxCompressionRatio}:1 limit`,
    );
  }
}

export function readZipEntry(
  buffer: Buffer,
  entry: ZipEntry,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): Buffer {
  assertEntryWithinLimits(entry, limits);

  if (buffer.readUInt32LE(entry.offset) !== LOCAL_FILE_HEADER) {
    throw new Error(`Corrupt ZIP: bad local header for ${entry.name}`);
  }
  const nameLength = buffer.readUInt16LE(entry.offset + 26);
  const extraLength = buffer.readUInt16LE(entry.offset + 28);
  // The local header carries its own copy of the name. Readers that stream
  // local headers see that one, readers that use the central directory see the
  // other; if they differ, the archive means different things to each.
  const localName = buffer
    .subarray(entry.offset + 30, entry.offset + 30 + nameLength)
    .toString('utf8');
  if (localName !== entry.name) {
    throw new Error(
      `Ambiguous ZIP: local header names ${JSON.stringify(localName)} but the central directory names ${JSON.stringify(entry.name)}`,
    );
  }
  const dataStart = entry.offset + 30 + nameLength + extraLength;
  const raw = buffer.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) {
    // `maxOutputLength` makes zlib stop allocating at the ceiling instead of
    // inflating to completion and being checked afterwards. A header that
    // understates the real size cannot get past this.
    return inflateRawSync(raw, { maxOutputLength: limits.maxEntrySize });
  }
  throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
}

/** Read a whole archive into a name-to-bytes map, within `limits`. */
export function readZip(
  buffer: Buffer,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): Map<string, Buffer> {
  const entries = listZipEntries(buffer, limits.maxEntries);

  // Total declared size is checked up front so an archive of many
  // individually-legal entries cannot add up to an illegal whole.
  const declaredTotal = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (declaredTotal > limits.maxTotalSize) {
    throw new ZipLimitExceededError(
      `ZIP declares ${declaredTotal} uncompressed bytes, above the ${limits.maxTotalSize} byte archive limit`,
    );
  }

  const files = new Map<string, Buffer>();
  let total = 0;
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    const contents = readZipEntry(buffer, entry, limits);
    // Measured, not declared: this is the check that holds when the header lied.
    total += contents.length;
    if (total > limits.maxTotalSize) {
      throw new ZipLimitExceededError(
        `ZIP expanded past the ${limits.maxTotalSize} byte archive limit at entry ${entry.name}`,
      );
    }
    files.set(entry.name, contents);
  }
  return files;
}
