/**
 * Resolution of `contracts.allow` rules that name a Flare protocol contract by
 * its FlareContractRegistry name instead of an address.
 *
 * Flare protocol addresses differ per network and can be redeployed, which is
 * why the Flare MCP server resolves them on chain and never hardcodes them. A
 * policy should work the same way: `{ registry: WNat, methods: [deposit()] }`
 * means "the WNat contract this network's registry names", on Coston2 and on
 * mainnet alike.
 *
 * Resolution happens once, when the runtime starts. A name that does not
 * resolve is a configuration error and stops the runtime: an owner who allowed
 * `RewardManager` and silently got nothing would only find out when the agent
 * is refused mid-task, and an owner who mistyped it must not get a rule that
 * matches something else.
 */

import { ConfigurationError } from '../core/errors.js';
import type { Address } from '../core/types.js';
import type { ContractRegistry } from '../flare/registry.js';
import type { Policy } from './schema.js';

/** Pseudo-name resolved through the AssetManager, not the registry. */
export const MINTING_TAG_MANAGER = 'MintingTagManager';

export interface RegistryRuleResolver {
  registry: Pick<ContractRegistry, 'addressOfFirst'>;
  /** The FXRP AssetManager's MintingTagManager, for the `MintingTagManager` name. */
  mintingTagManager: () => Promise<Address>;
}

export function hasRegistryRules(policy: Policy): boolean {
  return policy.contracts.allow.some((rule) => rule.registry !== undefined);
}

/** Return a copy of the policy in which every registry rule carries its address. */
export async function resolveRegistryRules(
  policy: Policy,
  resolver: RegistryRuleResolver,
): Promise<Policy> {
  if (!hasRegistryRules(policy)) return policy;

  const allow = await Promise.all(
    policy.contracts.allow.map(async (rule) => {
      if (rule.registry === undefined) return rule;
      const names = Array.isArray(rule.registry) ? rule.registry : [rule.registry];
      try {
        if (names.includes(MINTING_TAG_MANAGER)) {
          return { ...rule, address: await resolver.mintingTagManager() };
        }
        const { address } = await resolver.registry.addressOfFirst(names);
        return { ...rule, address };
      } catch (error) {
        throw new ConfigurationError(
          `contracts.allow rule for registry name ${names.join(' | ')} could not be resolved on this network: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { registry: names.join(',') },
        );
      }
    }),
  );

  return { ...policy, contracts: { ...policy.contracts, allow } };
}
