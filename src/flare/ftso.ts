/**
 * FTSOv2 feed reads.
 *
 * The FtsoV2 address is resolved through FlareContractRegistry, never hardcoded.
 * Feed IDs are derived from the feed name rather than copied from a table:
 * category byte `0x01` (crypto) followed by the ASCII name, right-padded to 21
 * bytes. Verified live on Coston2 on 2026-08-10.
 */

import { padHex, parseAbi, stringToHex, type PublicClient } from 'viem';
import { RpcError } from '../core/errors.js';
import type { Address, Hex } from '../core/types.js';
import type { ContractRegistry } from './registry.js';

export const FTSO_V2_ABI = parseAbi([
  'function getFeedById(bytes21 _feedId) payable returns (uint256 _value, int8 _decimals, uint64 _timestamp)',
  'function getFeedByIdInWei(bytes21 _feedId) payable returns (uint256 _value, uint64 _timestamp)',
]);

export type FeedCategory = 'crypto' | 'forex' | 'commodity' | 'stock';

const CATEGORY_BYTE: Record<FeedCategory, string> = {
  crypto: '01',
  forex: '02',
  commodity: '03',
  stock: '04',
};

/** Encode an FTSO feed name such as `FLR/USD` into its 21-byte feed ID. */
export function feedId(name: string, category: FeedCategory = 'crypto'): Hex {
  const encoded = stringToHex(name).slice(2);
  return padHex(`0x${CATEGORY_BYTE[category]}${encoded}`, { size: 21, dir: 'right' });
}

export interface FeedValue {
  feed: string;
  feedId: Hex;
  /** Raw integer value. */
  value: bigint;
  /** Decimal places applied to `value`. */
  decimals: number;
  /** Unix seconds of the voting round the value came from. */
  timestamp: number;
  /** Convenience decimal rendering. */
  price: string;
}

function renderPrice(value: bigint, decimals: number): string {
  if (decimals <= 0) return (value * 10n ** BigInt(-decimals)).toString();
  const divisor = 10n ** BigInt(decimals);
  const whole = value / divisor;
  const fraction = (value % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

export class FtsoReader {
  private address: Address | undefined;

  constructor(
    private readonly client: PublicClient,
    private readonly registry: ContractRegistry,
  ) {}

  async contractAddress(): Promise<Address> {
    this.address ??= await this.registry.address('FtsoV2');
    return this.address;
  }

  /**
   * Read one feed.
   *
   * `getFeedById` is declared payable upstream because some feeds can carry a
   * fee; a zero-value static call is used, which is correct for the free feeds
   * and surfaces a clear revert for any that are not.
   */
  async getFeed(name: string, category: FeedCategory = 'crypto'): Promise<FeedValue> {
    const address = await this.contractAddress();
    const id = feedId(name, category);
    try {
      const result = (await this.client.readContract({
        address,
        abi: FTSO_V2_ABI,
        functionName: 'getFeedById',
        args: [id],
      })) as readonly [bigint, number, bigint];
      const [value, decimals, timestamp] = result;
      return {
        feed: name,
        feedId: id,
        value,
        decimals,
        timestamp: Number(timestamp),
        price: renderPrice(value, decimals),
      };
    } catch (error) {
      throw new RpcError(
        `Failed to read FTSO feed ${name}: ${error instanceof Error ? error.message : String(error)}`,
        { feed: name, feedId: id },
      );
    }
  }

  async getFeeds(names: readonly string[]): Promise<FeedValue[]> {
    return Promise.all(names.map((name) => this.getFeed(name)));
  }
}

/**
 * Default asset-to-feed mapping for the FTSO price resolver.
 * Keys are matched against asset keys, symbols and token addresses.
 */
export const DEFAULT_FTSO_FEEDS: Record<string, string> = {
  flr: 'FLR/USD',
  'flare:native': 'FLR/USD',
  c2flr: 'FLR/USD',
  'coston2:native': 'FLR/USD',
  wflr: 'FLR/USD',
  sgb: 'SGB/USD',
  'songbird:native': 'SGB/USD',
  xrp: 'XRP/USD',
  'xrpl:xrp': 'XRP/USD',
  fxrp: 'XRP/USD',
  usdt: 'USDT/USD',
  usdt0: 'USDT/USD',
  usdc: 'USDC/USD',
  'usdc.e': 'USDC/USD',
  eth: 'ETH/USD',
  weth: 'ETH/USD',
  btc: 'BTC/USD',
};
