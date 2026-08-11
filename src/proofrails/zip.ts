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

/** Locate the end-of-central-directory record, tolerating a trailing comment. */
function findEndOfCentralDirectory(buffer: Buffer): number {
  const minimum = 22;
  const start = Math.max(0, buffer.length - 0xffff - minimum);
  for (let index = buffer.length - minimum; index >= start; index -= 1) {
    if (buffer.readUInt32LE(index) === END_OF_CENTRAL_DIRECTORY) return index;
  }
  throw new Error('Not a ZIP archive: end-of-central-directory record not found');
}

export function listZipEntries(buffer: Buffer): ZipEntry[] {
  const eocd = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];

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

    entries.push({ name, size, compressedSize, method, offset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

export function readZipEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  if (buffer.readUInt32LE(entry.offset) !== LOCAL_FILE_HEADER) {
    throw new Error(`Corrupt ZIP: bad local header for ${entry.name}`);
  }
  const nameLength = buffer.readUInt16LE(entry.offset + 26);
  const extraLength = buffer.readUInt16LE(entry.offset + 28);
  const dataStart = entry.offset + 30 + nameLength + extraLength;
  const raw = buffer.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) return inflateRawSync(raw);
  throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
}

/** Read a whole archive into a name-to-bytes map. */
export function readZip(buffer: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const entry of listZipEntries(buffer)) {
    if (entry.name.endsWith('/')) continue;
    files.set(entry.name, readZipEntry(buffer, entry));
  }
  return files;
}
