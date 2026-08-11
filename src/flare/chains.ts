/**
 * Flare network definitions.
 *
 * Only the chain endpoints are declared here. Protocol contract addresses are
 * never hardcoded: they are resolved at runtime through FlareContractRegistry,
 * which is deployed at the same address on every Flare network.
 */

import { defineChain, type Chain } from 'viem';
import { ConfigurationError } from '../core/errors.js';
import type { Address } from '../core/types.js';

export type FlareNetworkName = 'flare' | 'coston2' | 'songbird' | 'coston';

/**
 * FlareContractRegistry. Identical address across Flare, Coston2, Songbird and
 * Coston. Verified live on Flare and Coston2 on 2026-08-10.
 */
export const FLARE_CONTRACT_REGISTRY: Address = '0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019';

export interface FlareNetworkConfig {
  readonly name: FlareNetworkName;
  readonly chainId: number;
  readonly caip2: `eip155:${number}`;
  readonly displayName: string;
  readonly nativeSymbol: string;
  readonly defaultRpcUrl: string;
  readonly explorerUrl: string;
  /** True for networks whose coins have no market value. */
  readonly isTestnet: boolean;
  readonly chain: Chain;
}

function chainFor(id: number, name: string, symbol: string, rpc: string, explorer: string): Chain {
  return defineChain({
    id,
    name,
    nativeCurrency: { name: symbol, symbol, decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    blockExplorers: { default: { name: `${name} Explorer`, url: explorer } },
    testnet: symbol.startsWith('C'),
  });
}

export const FLARE_NETWORKS: Record<FlareNetworkName, FlareNetworkConfig> = {
  flare: {
    name: 'flare',
    chainId: 14,
    caip2: 'eip155:14',
    displayName: 'Flare Mainnet',
    nativeSymbol: 'FLR',
    defaultRpcUrl: 'https://flare-api.flare.network/ext/C/rpc',
    explorerUrl: 'https://flare-explorer.flare.network',
    isTestnet: false,
    chain: chainFor(
      14,
      'Flare',
      'FLR',
      'https://flare-api.flare.network/ext/C/rpc',
      'https://flare-explorer.flare.network',
    ),
  },
  coston2: {
    name: 'coston2',
    chainId: 114,
    caip2: 'eip155:114',
    displayName: 'Flare Testnet Coston2',
    nativeSymbol: 'C2FLR',
    defaultRpcUrl: 'https://coston2-api.flare.network/ext/C/rpc',
    explorerUrl: 'https://coston2-explorer.flare.network',
    isTestnet: true,
    chain: chainFor(
      114,
      'Coston2',
      'C2FLR',
      'https://coston2-api.flare.network/ext/C/rpc',
      'https://coston2-explorer.flare.network',
    ),
  },
  songbird: {
    name: 'songbird',
    chainId: 19,
    caip2: 'eip155:19',
    displayName: 'Songbird Canary Network',
    nativeSymbol: 'SGB',
    defaultRpcUrl: 'https://songbird-api.flare.network/ext/C/rpc',
    explorerUrl: 'https://songbird-explorer.flare.network',
    isTestnet: false,
    chain: chainFor(
      19,
      'Songbird',
      'SGB',
      'https://songbird-api.flare.network/ext/C/rpc',
      'https://songbird-explorer.flare.network',
    ),
  },
  coston: {
    name: 'coston',
    chainId: 16,
    caip2: 'eip155:16',
    displayName: 'Songbird Testnet Coston',
    nativeSymbol: 'CFLR',
    defaultRpcUrl: 'https://coston-api.flare.network/ext/C/rpc',
    explorerUrl: 'https://coston-explorer.flare.network',
    isTestnet: true,
    chain: chainFor(
      16,
      'Coston',
      'CFLR',
      'https://coston-api.flare.network/ext/C/rpc',
      'https://coston-explorer.flare.network',
    ),
  },
};

const BY_CHAIN_ID = new Map<number, FlareNetworkConfig>(
  Object.values(FLARE_NETWORKS).map((config) => [config.chainId, config]),
);

export function isFlareNetworkName(value: string): value is FlareNetworkName {
  return value in FLARE_NETWORKS;
}

export function networkConfig(name: FlareNetworkName): FlareNetworkConfig {
  const config = FLARE_NETWORKS[name];
  if (!config) {
    throw new ConfigurationError(`Unknown Flare network ${name}`, { network: name });
  }
  return config;
}

export function chainIdFor(name: FlareNetworkName): number {
  return networkConfig(name).chainId;
}

export function networkForChainId(chainId: number): FlareNetworkConfig | undefined {
  return BY_CHAIN_ID.get(chainId);
}

/** Parse `eip155:14` into a known Flare network, if it is one. */
export function networkForCaip2(caip2: string): FlareNetworkConfig | undefined {
  const [namespace, reference] = caip2.split(':');
  if (namespace !== 'eip155' || !reference) return undefined;
  const chainId = Number.parseInt(reference, 10);
  return Number.isNaN(chainId) ? undefined : networkForChainId(chainId);
}

/** RPC URL for a network, honouring per-network environment overrides. */
export function resolveRpcUrl(name: FlareNetworkName, override?: string): string {
  if (override) return override;
  const envKey = `FLARE_${name.toUpperCase()}_RPC_URL`;
  return process.env[envKey] ?? networkConfig(name).defaultRpcUrl;
}
