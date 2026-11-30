/**
 * FAssets direct minting through the Core Vault.
 *
 * The standard way to mint FXRP: one XRP payment to the Core Vault XRPL address
 * (`AssetManager.directMintingPaymentAddress()`) whose memo names the Flare
 * recipient. An executor then proves the payment with FDC and calls
 * `executeDirectMinting`. No collateral reservation, no agent selection.
 *
 * Memo layout, from the Flare Developer Hub ("Mint FXRP", and IAssetManager
 * `executeDirectMinting`):
 *
 *   32 bytes, any executor may finalize:
 *     [0..7]   4642505266410018   DIRECT_MINTING prefix ("FBPRfA" + 0x0018)
 *     [8..11]  00000000           zero padding
 *     [12..31] recipient          20-byte Flare address
 *
 *   48 bytes, only the named executor may finalize:
 *     [0..7]   4642505266410021   DIRECT_MINTING_EX prefix ("FBPRfA" + 0x0021)
 *     [8..27]  recipient          20-byte Flare address
 *     [28..47] executor           20-byte Flare address
 *
 * The 48-byte layout was confirmed against the Flare MCP server's
 * `fassets_encode_minting_memo` on 2026-11-26.
 *
 * The recipient decides who receives the minted FXRP, so a memo is a value
 * transfer in its own right. Policy reads the decoded recipient, never a
 * caller's description of it.
 */

import { getAddress } from 'viem';
import { UnsupportedActionError } from '../core/errors.js';
import type { Address } from '../core/types.js';
import type { DirectMintingSummary } from '../actions/types.js';

export const DIRECT_MINTING_PREFIX = '4642505266410018';
export const DIRECT_MINTING_EX_PREFIX = '4642505266410021';

/** The `FBPRfA` tag shared by both layouts. */
const FAMILY = '464250526641';

function bareHex(memoData: string): string {
  const hex = memoData.replace(/^0x/i, '');
  if (!/^([0-9a-fA-F]{2})*$/.test(hex)) {
    throw new UnsupportedActionError('memoData must be whole-byte hex', { field: 'memoData' });
  }
  return hex.toLowerCase();
}

function addressAt(hex: string, start: number): Address {
  return getAddress(`0x${hex.slice(start, start + 40)}`);
}

/**
 * Decode a direct-minting memo.
 *
 * Returns undefined for a memo that is not a direct-minting reference. Throws for
 * one that carries a direct-minting prefix but does not match its layout
 * exactly, so a malformed mint cannot slip through as an ordinary payment.
 */
export function decodeDirectMintingMemo(memoData: string): DirectMintingSummary | undefined {
  const hex = bareHex(memoData);
  if (!hex.startsWith(FAMILY)) return undefined;

  if (hex.startsWith(DIRECT_MINTING_PREFIX)) {
    if (hex.length !== 64 || hex.slice(16, 24) !== '00000000') {
      throw new UnsupportedActionError(
        'direct-minting memo must be exactly 32 bytes: prefix, 4 zero bytes, recipient',
        { length: String(hex.length / 2) },
      );
    }
    return { recipient: addressAt(hex, 24) };
  }

  if (hex.startsWith(DIRECT_MINTING_EX_PREFIX)) {
    if (hex.length !== 96) {
      throw new UnsupportedActionError(
        'direct-minting memo with an executor must be exactly 48 bytes: prefix, recipient, executor',
        { length: String(hex.length / 2) },
      );
    }
    return { recipient: addressAt(hex, 16), executor: addressAt(hex, 56) };
  }

  // The same tag carries other FAssets payment references (legacy minting
  // 0x0001, redemption 0x0002, ...). Those are not direct mints: the legacy
  // minting path pays an agent with its reservation's reference, and policy
  // governs it as an ordinary XRPL payment.
  return undefined;
}

/** Encode a direct-minting memo as bare uppercase hex, ready for XRPL MemoData. */
export function encodeDirectMintingMemo(recipient: Address, executor?: Address): string {
  const to = getAddress(recipient).slice(2).toLowerCase();
  if (executor === undefined) {
    return `${DIRECT_MINTING_PREFIX}00000000${to}`.toUpperCase();
  }
  const by = getAddress(executor).slice(2).toLowerCase();
  return `${DIRECT_MINTING_EX_PREFIX}${to}${by}`.toUpperCase();
}
