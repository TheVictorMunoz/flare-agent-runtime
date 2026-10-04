/**
 * USD price resolution.
 *
 * USD-denominated policy is only meaningful if the price behind it is real, so
 * this is an explicit abstraction with an FTSO-backed implementation. When a
 * price cannot be resolved confidently — no feed, stale feed, unknown asset —
 * the resolver returns `null` and the accounting layer denies any window that
 * declared a USD limit. Deterministic unit limits remain available for owners
 * who do not want an oracle in the path at all.
 */

import type { Logger } from '../core/logger.js';
import { silentLogger } from '../core/logger.js';
import type { Address } from '../core/types.js';

export interface PriceRequest {
  /** `<network>:native` or `<network>:<token address lowercased>`. */
  assetKey: string;
  /** Symbol when known, e.g. `FLR`, `USDT0`, `FXRP`. */
  symbol?: string | undefined;
  decimals: number;
  /** Base units. */
  amount: string;
}

export interface PriceResolver {
  readonly name: string;
  /** USD value as a decimal string, or null when it cannot be established. */
  resolveUsd(request: PriceRequest): Promise<string | null>;
}

/** Multiply base units by a unit price, both as integers, to a USD decimal string. */
export function computeUsd(
  amountBaseUnits: string,
  decimals: number,
  unitPriceScaled: bigint,
  priceScale: number,
): string {
  const amount = BigInt(amountBaseUnits);
  // value = amount * price / (10^decimals * 10^priceScale)
  const numerator = amount * unitPriceScaled;
  const denominator = 10n ** BigInt(decimals) * 10n ** BigInt(priceScale);
  // Render with 6 decimal places, rounding up. Every consumer compares this
  // against a ceiling, so a value must never be reported below what it is:
  // truncating let $1.0000004 pass a $1 cap and any non-zero value pass a $0
  // cap (T2-10).
  const scaled = numerator * 1_000_000n;
  const micros = (scaled + denominator - 1n) / denominator;
  const whole = micros / 1_000_000n;
  const fraction = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

/** Resolves nothing. USD limits configured against this resolver fail closed. */
export class NullPriceResolver implements PriceResolver {
  readonly name = 'null';
  async resolveUsd(): Promise<string | null> {
    return null;
  }
}

export interface StaticPriceEntry {
  /** USD per whole unit, decimal string, e.g. `"0.0212"`. */
  usd: string;
}

/**
 * Fixed prices from configuration.
 *
 * Suitable for stablecoins whose price the owner is content to pin, and for
 * tests. Keys may be an asset key, a lowercase token address or a symbol.
 */
export class StaticPriceResolver implements PriceResolver {
  readonly name = 'static';
  private readonly prices: Map<string, StaticPriceEntry>;

  constructor(prices: Record<string, string | StaticPriceEntry>) {
    this.prices = new Map(
      Object.entries(prices).map(([key, value]) => [
        key.toLowerCase(),
        typeof value === 'string' ? { usd: value } : value,
      ]),
    );
  }

  async resolveUsd(request: PriceRequest): Promise<string | null> {
    const candidates = [
      request.assetKey.toLowerCase(),
      request.symbol?.toLowerCase(),
      request.assetKey.split(':')[1]?.toLowerCase(),
    ].filter((entry): entry is string => Boolean(entry));

    for (const candidate of candidates) {
      const entry = this.prices.get(candidate);
      if (!entry) continue;
      // Represent the configured decimal price as an integer scaled by 1e18.
      const [whole = '0', fraction = ''] = entry.usd.split('.');
      const scaled = BigInt(whole + fraction.padEnd(18, '0').slice(0, 18));
      return computeUsd(request.amount, request.decimals, scaled, 18);
    }
    return null;
  }
}

export interface FtsoPriceResolverOptions {
  /** Reads a feed. Supplied by the Flare client so this module stays RPC-free. */
  readFeed(
    feedName: string,
  ): Promise<{ value: bigint; decimals: number; timestamp: number } | null>;
  /** Map an asset key or symbol to an FTSO feed name such as `FLR/USD`. */
  feeds: Record<string, string>;
  /** Reject a feed older than this. Defaults to 5 minutes. */
  maxAgeSeconds?: number;
  now?: () => number;
  logger?: Logger;
}

/**
 * FTSO-backed prices.
 *
 * A feed older than `maxAgeSeconds` is treated as unresolvable rather than
 * trusted, so an oracle outage tightens policy instead of loosening it.
 */
export class FtsoPriceResolver implements PriceResolver {
  readonly name = 'ftso';
  private readonly feeds: Map<string, string>;
  private readonly maxAgeSeconds: number;
  private readonly now: () => number;
  private readonly logger: Logger;

  constructor(private readonly options: FtsoPriceResolverOptions) {
    this.feeds = new Map(
      Object.entries(options.feeds).map(([key, value]) => [key.toLowerCase(), value]),
    );
    this.maxAgeSeconds = options.maxAgeSeconds ?? 300;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.logger = options.logger ?? silentLogger;
  }

  private feedNameFor(request: PriceRequest): string | undefined {
    const candidates = [
      request.assetKey.toLowerCase(),
      request.symbol?.toLowerCase(),
      request.assetKey.split(':')[1]?.toLowerCase(),
    ].filter((entry): entry is string => Boolean(entry));
    for (const candidate of candidates) {
      const feed = this.feeds.get(candidate);
      if (feed) return feed;
    }
    return undefined;
  }

  async resolveUsd(request: PriceRequest): Promise<string | null> {
    const feedName = this.feedNameFor(request);
    if (!feedName) return null;

    let feed: { value: bigint; decimals: number; timestamp: number } | null;
    try {
      feed = await this.options.readFeed(feedName);
    } catch (error) {
      this.logger.warn('FTSO feed read failed; treating price as unresolved', {
        feedName,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    if (!feed) return null;

    const age = this.now() - feed.timestamp;
    if (age > this.maxAgeSeconds) {
      this.logger.warn('FTSO feed is stale; treating price as unresolved', {
        feedName,
        ageSeconds: age,
        maxAgeSeconds: this.maxAgeSeconds,
      });
      return null;
    }

    return computeUsd(request.amount, request.decimals, feed.value, feed.decimals);
  }
}

/**
 * Try each resolver in order and take the first confident answer.
 * Useful for pinning stablecoins statically while pricing volatile assets
 * through FTSO.
 */
export class ChainedPriceResolver implements PriceResolver {
  readonly name = 'chained';
  constructor(private readonly resolvers: readonly PriceResolver[]) {}

  async resolveUsd(request: PriceRequest): Promise<string | null> {
    for (const resolver of this.resolvers) {
      const result = await resolver.resolveUsd(request);
      if (result !== null) return result;
    }
    return null;
  }
}

/** Build the asset key used by the spend ledger and per-asset limits. */
export function assetKeyFor(network: string, token?: Address | 'native'): string {
  if (!token || token === 'native') return `${network}:native`;
  return `${network}:${token.toLowerCase()}`;
}

/**
 * USD pins for stablecoins the runtime can identify by contract address.
 *
 * Keyed by address, never by a name the counterparty supplied. A 402 challenge
 * carries an EIP-712 domain name such as `USD₮0`, and trusting that string to
 * price the payment would let a server pass off a worthless token as a dollar.
 * An address the owner has not pinned stays unpriced, and any USD limit over it
 * fails closed.
 *
 * Addresses below are live-verified: USD₮0 on Flare mainnet from the ProofRails
 * contract registry (docs.proofrails.com/contracts.json, 2026-08-10).
 */
export const DEFAULT_STABLECOIN_PRICES: Record<string, string> = {
  usdt0: '1',
  usdt: '1',
  usdc: '1',
  'usdc.e': '1',
  // USD₮0, Flare mainnet, 6 decimals.
  '0xe7cd86e13ac4309349f30b3435a9d337750fc82d': '1',
  'flare:0xe7cd86e13ac4309349f30b3435a9d337750fc82d': '1',
};
