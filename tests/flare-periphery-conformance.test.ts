/**
 * ABI conformance with Flare's official periphery package.
 *
 * Our FAssets, Smart Accounts, registry and FTSO ABIs are hand-extracted
 * subsets. Each function the runtime calls is checked here against
 * @flarenetwork/flare-wagmi-periphery-package (snapshot in
 * tests/fixtures/flare-periphery-abis.json, made by
 * scripts/sync-flare-periphery-abis.mjs from an integrity-pinned tarball) on
 * both Coston2 and Flare mainnet. A selector, output shape or mutability that
 * drifts from upstream fails here, not as a reverted or misdecoded call.
 */

import { readFileSync } from 'node:fs';
import type { Abi, AbiFunction, AbiParameter } from 'viem';
import { describe, expect, it } from 'vitest';
import { ASSET_MANAGER_ABI } from '../src/fassets/abi.js';
import { FTSO_V2_ABI } from '../src/flare/ftso.js';
import { REGISTRY_ABI } from '../src/flare/registry.js';
import { MASTER_ACCOUNT_CONTROLLER_ABI } from '../src/smart-accounts/abi.js';
import {
  ASSET_MANAGER_BUILDER_ABI,
  FAST_UPDATE_INCENTIVE_MANAGER_ABI,
  FDC_HUB_ABI,
  MINTING_TAG_MANAGER_ABI,
  REWARD_MANAGER_ABI,
  VP_TOKEN_ABI,
  WNAT_ABI,
} from '../src/flare/protocol-abi.js';

interface Snapshot {
  package: string;
  version: string;
  networks: Record<string, Record<string, string[]>>;
}

const snapshot = JSON.parse(
  readFileSync(new URL('./fixtures/flare-periphery-abis.json', import.meta.url), 'utf8'),
) as Snapshot;

/** Must match canonType/functionSignature in scripts/sync-flare-periphery-abis.mjs. */
function canonType(p: AbiParameter): string {
  if (p.type.startsWith('tuple')) {
    const components = (p as { components: readonly AbiParameter[] }).components;
    return `(${components.map(canonType).join(',')})${p.type.slice(5)}`;
  }
  return p.type;
}

function functionSignature(item: AbiFunction): string {
  const ins = item.inputs.map(canonType).join(',');
  const outs = item.outputs.map(canonType).join(',');
  return `${item.name}(${ins})->(${outs})|${item.stateMutability}`;
}

const OURS: readonly { label: string; upstream: string; abi: Abi }[] = [
  { label: 'ASSET_MANAGER_ABI', upstream: 'IAssetManager', abi: ASSET_MANAGER_ABI as Abi },
  {
    label: 'MASTER_ACCOUNT_CONTROLLER_ABI',
    upstream: 'IMasterAccountController',
    abi: MASTER_ACCOUNT_CONTROLLER_ABI as Abi,
  },
  { label: 'REGISTRY_ABI', upstream: 'IFlareContractRegistry', abi: REGISTRY_ABI as Abi },
  { label: 'FTSO_V2_ABI', upstream: 'FtsoV2Interface', abi: FTSO_V2_ABI as Abi },
  // Targets of the Flare MCP server's transaction builders.
  { label: 'WNAT_ABI', upstream: 'IWNat', abi: WNAT_ABI as Abi },
  { label: 'VP_TOKEN_ABI', upstream: 'IVPToken', abi: VP_TOKEN_ABI as Abi },
  { label: 'REWARD_MANAGER_ABI', upstream: 'IRewardManager', abi: REWARD_MANAGER_ABI as Abi },
  { label: 'FDC_HUB_ABI', upstream: 'IFdcHub', abi: FDC_HUB_ABI as Abi },
  {
    label: 'FAST_UPDATE_INCENTIVE_MANAGER_ABI',
    upstream: 'IFastUpdateIncentiveManager',
    abi: FAST_UPDATE_INCENTIVE_MANAGER_ABI as Abi,
  },
  {
    label: 'MINTING_TAG_MANAGER_ABI',
    upstream: 'IMintingTagManager',
    abi: MINTING_TAG_MANAGER_ABI as Abi,
  },
  {
    label: 'ASSET_MANAGER_BUILDER_ABI',
    upstream: 'IAssetManager',
    abi: ASSET_MANAGER_BUILDER_ABI as Abi,
  },
];

describe(`ABI conformance with ${snapshot.package}@${snapshot.version}`, () => {
  for (const network of ['coston2', 'flare']) {
    for (const { label, upstream, abi } of OURS) {
      it(`${label} matches ${upstream} on ${network}`, () => {
        const official = new Set(snapshot.networks[network]?.[upstream] ?? []);
        expect(official.size).toBeGreaterThan(0);
        const functions = abi.filter((x): x is AbiFunction => x.type === 'function');
        expect(functions.length).toBeGreaterThan(0);
        const drifted = functions.map(functionSignature).filter((s) => !official.has(s));
        expect(drifted).toEqual([]);
      });
    }
  }
});
