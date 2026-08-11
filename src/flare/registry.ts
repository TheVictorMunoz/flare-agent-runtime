/**
 * FlareContractRegistry resolution.
 *
 * Protocol addresses are read from chain rather than baked into this package, so
 * a redeployment upstream does not turn into a stale constant here. The registry
 * itself is the one fixed address, and it is the same on every Flare network.
 *
 * Names observed live on 2026-08-10 include `FtsoV2`, `FdcHub`, `FdcVerification`,
 * `AssetManagerFXRP`, `AssetManagerController`, `MasterAccountController` and `WNat`.
 */

import { parseAbi, type PublicClient } from 'viem';
import { NotFoundError, RpcError } from '../core/errors.js';
import type { Address } from '../core/types.js';
import { FLARE_CONTRACT_REGISTRY } from './chains.js';

export const REGISTRY_ABI = parseAbi([
  'function getContractAddressByName(string _name) view returns (address)',
  'function getAllContracts() view returns (string[] _names, address[] _addresses)',
]);

const ZERO: Address = '0x0000000000000000000000000000000000000000';

export class ContractRegistry {
  private cache = new Map<string, Address>();
  private allCache: { names: string[]; addresses: Address[] } | undefined;

  constructor(private readonly client: PublicClient) {}

  /** Resolve one contract by its registry name. */
  async address(name: string): Promise<Address> {
    const cached = this.cache.get(name);
    if (cached) return cached;

    let resolved: Address;
    try {
      resolved = (await this.client.readContract({
        address: FLARE_CONTRACT_REGISTRY,
        abi: REGISTRY_ABI,
        functionName: 'getContractAddressByName',
        args: [name],
      })) as Address;
    } catch (error) {
      throw new RpcError(
        `Failed to read FlareContractRegistry for ${name}: ${error instanceof Error ? error.message : String(error)}`,
        { name },
      );
    }

    if (resolved === ZERO) {
      throw new NotFoundError(`FlareContractRegistry has no entry named ${name} on this network`, {
        name,
      });
    }
    this.cache.set(name, resolved);
    return resolved;
  }

  /** Resolve the first name that exists, for contracts whose registry key
   * differs between networks. */
  async addressOfFirst(names: readonly string[]): Promise<{ name: string; address: Address }> {
    const all = await this.all();
    for (const name of names) {
      const index = all.names.indexOf(name);
      const address = index >= 0 ? all.addresses[index] : undefined;
      if (address && address !== ZERO) {
        this.cache.set(name, address);
        return { name, address };
      }
    }
    throw new NotFoundError(
      `None of the registry names ${names.join(', ')} are present on this network`,
      { names: names.join(',') },
    );
  }

  /** Optional lookup that returns undefined instead of throwing. */
  async tryAddress(name: string): Promise<Address | undefined> {
    try {
      return await this.address(name);
    } catch {
      return undefined;
    }
  }

  /** Every registered name and address. */
  async all(): Promise<{ names: string[]; addresses: Address[] }> {
    if (this.allCache) return this.allCache;
    try {
      const [names, addresses] = (await this.client.readContract({
        address: FLARE_CONTRACT_REGISTRY,
        abi: REGISTRY_ABI,
        functionName: 'getAllContracts',
      })) as readonly [readonly string[], readonly Address[]];
      this.allCache = { names: [...names], addresses: [...addresses] };
      for (const [index, name] of this.allCache.names.entries()) {
        const address = this.allCache.addresses[index];
        if (address && address !== ZERO) this.cache.set(name, address);
      }
      return this.allCache;
    } catch (error) {
      throw new RpcError(
        `Failed to enumerate FlareContractRegistry: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
