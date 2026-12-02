/**
 * The XRPL address a redemption pays out to, read exactly as it is signed.
 *
 * `redeem` / `redeemAmount` take the payout address as an ABI `string`. viem
 * decodes ABI strings with a default `TextDecoder`, which silently drops a
 * leading UTF-8 byte-order mark. A payout string of BOM + the agent's own
 * address therefore decoded to the agent's address, passed the "pays to self"
 * check, and was rejected by the FAssets agent as an invalid address, after
 * the FXRP had already been burned (C6).
 *
 * Here the string is sliced from the calldata by hand and decoded with a
 * strict decoder that keeps a BOM (`ignoreBOM: true` means "do not strip it")
 * and throws on invalid UTF-8, and the result must be a valid classic XRPL
 * address: base58 alphabet only, `r` prefix, correct checksum.
 */

import { isValidClassicAddress } from 'xrpl';
import { UnsupportedActionError } from '../core/errors.js';

const XRPL_CLASSIC_ADDRESS = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

/** True only for a checksummed classic XRPL address with nothing around it. */
export function isStrictXrplClassicAddress(value: string): boolean {
  return XRPL_CLASSIC_ADDRESS.test(value) && isValidClassicAddress(value);
}

function word(body: string, byteOffset: number): bigint {
  const slice = body.slice(byteOffset * 2, byteOffset * 2 + 64);
  if (slice.length !== 64) throw new Error('calldata ends inside a word');
  return BigInt(`0x${slice}`);
}

/**
 * The raw ABI `string` argument at head position `index` of `data`, decoded as
 * strict UTF-8 with any byte-order mark preserved. Throws when the calldata
 * does not carry a well-formed string there.
 */
export function readAbiStringArgument(data: string, index: number): string {
  const body = data.replace(/^0x/i, '').slice(8);
  if (!/^([0-9a-fA-F]{2})*$/.test(body)) {
    throw new UnsupportedActionError('calldata is not whole-byte hex');
  }
  const totalBytes = body.length / 2;
  try {
    const offset = word(body, 32 * index);
    if (offset + 32n > BigInt(totalBytes)) throw new Error('string offset out of range');
    const start = Number(offset);
    const length = word(body, start);
    if (BigInt(start) + 32n + length > BigInt(totalBytes)) {
      throw new Error('string length out of range');
    }
    const hex = body.slice((start + 32) * 2, (start + 32 + Number(length)) * 2);
    const bytes = Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new UnsupportedActionError(
      `could not read the redemption payout address from the calldata: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * The redemption payout address at head position `index`, exactly as signed.
 * Throws unless it is a valid classic XRPL address.
 */
export function readRedeemerUnderlyingAddress(data: string, index: number): string {
  const address = readAbiStringArgument(data, index);
  if (!isStrictXrplClassicAddress(address)) {
    throw new UnsupportedActionError(
      `redemption payout address ${JSON.stringify(address)} is not a valid classic XRPL address`,
    );
  }
  return address;
}
