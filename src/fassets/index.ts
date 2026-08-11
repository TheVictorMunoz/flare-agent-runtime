/**
 * FAssets / FXRP.
 *
 * The runtime can discover the AssetManager, read minting parameters, choose an
 * agent, prepare a collateral reservation, derive the XRPL payment the minter
 * must make, and prepare a redemption. Each step is a normalized action that
 * goes through the same policy engine as anything else.
 *
 * What this SDK does not do, and does not claim to do: act as the FAssets agent,
 * act as the executor that calls `executeDirectMinting`, or produce FDC proofs.
 * Those are separate infrastructure roles. `prepareExecuteMinting` builds the
 * call but needs a payment proof obtained from FDC.
 */

import { encodeFunctionData, toFunctionSelector, type PublicClient } from 'viem';
import type { FAssetAction } from '../actions/types.js';
import { NotFoundError, UnsupportedActionError } from '../core/errors.js';
import type { Address, Hex } from '../core/types.js';
import { chainIdFor, type FlareNetworkName } from '../flare/chains.js';
import type { ContractRegistry } from '../flare/registry.js';
import { ASSET_MANAGER_ABI } from './abi.js';

export { ASSET_MANAGER_ABI };

export interface FAssetSettings {
  assetManager: Address;
  fAsset: Address;
  /** Base units of FXRP in one lot. */
  lotSizeUBA: string;
  /** Whole lots as a decimal string, for display. */
  lotSizeFormatted: string;
  assetMintingDecimals: number;
  assetMintingGranularityUBA: string;
  mintingPaused: boolean;
}

export interface AvailableAgent {
  agentVault: Address;
  ownerManagementAddress: Address;
  /** Minting fee in basis points. */
  feeBIPS: string;
  mintingVaultCollateralRatioBIPS: string;
  mintingPoolCollateralRatioBIPS: string;
  /** Lots this agent can still back. */
  freeCollateralLots: string;
  status: number;
}

export interface CollateralReservationInfo {
  collateralReservationId: string;
  agentVault: Address;
  minter: Address;
  /** XRPL address the minter must pay. */
  paymentAddress: string;
  /** Must appear in the XRPL payment memo. */
  paymentReference: Hex;
  valueUBA: string;
  mintingFeeUBA: string;
  reservationFeeNatWei: string;
  firstUnderlyingBlock: string;
  lastUnderlyingBlock: string;
  lastUnderlyingTimestamp: string;
  executor: Address;
  executorFeeNatWei: string;
  status: number;
}

type AssetManagerFunction = Extract<
  (typeof ASSET_MANAGER_ABI)[number],
  { type: 'function' }
>['name'];

function selectorAndData(
  functionName: AssetManagerFunction,
  args: readonly unknown[],
): { signature: string; selector: Hex; data: Hex } {
  const fragment = ASSET_MANAGER_ABI.find(
    (entry) => entry.type === 'function' && entry.name === functionName,
  );
  if (!fragment || fragment.type !== 'function') {
    throw new UnsupportedActionError(`AssetManager ABI has no function ${functionName}`);
  }
  const signature = `${functionName}(${fragment.inputs.map((input) => input.type).join(',')})`;
  return {
    signature,
    selector: toFunctionSelector(signature),
    data: encodeFunctionData({
      abi: ASSET_MANAGER_ABI,
      functionName,
      args: args as never,
    }) as Hex,
  };
}

export class FAssets {
  private assetManager: Address | undefined;
  private settingsCache: FAssetSettings | undefined;

  constructor(
    private readonly client: PublicClient,
    private readonly registry: ContractRegistry,
    private readonly network: FlareNetworkName,
  ) {}

  /** AssetManagerFXRP, resolved through the contract registry. */
  async assetManagerAddress(): Promise<Address> {
    this.assetManager ??= (
      await this.registry.addressOfFirst(['AssetManagerFXRP', 'AssetManagerFTestXRP'])
    ).address;
    return this.assetManager;
  }

  /** Minting parameters an agent needs before deciding anything. */
  async getSettings(refresh = false): Promise<FAssetSettings> {
    if (this.settingsCache && !refresh) return this.settingsCache;
    const assetManager = await this.assetManagerAddress();

    const [lotSizeUBA, decimals, granularity, fAsset, mintingPaused] = await Promise.all([
      this.client.readContract({
        address: assetManager,
        abi: ASSET_MANAGER_ABI,
        functionName: 'lotSize',
      }) as Promise<bigint>,
      this.client.readContract({
        address: assetManager,
        abi: ASSET_MANAGER_ABI,
        functionName: 'assetMintingDecimals',
      }) as Promise<number>,
      this.client.readContract({
        address: assetManager,
        abi: ASSET_MANAGER_ABI,
        functionName: 'assetMintingGranularityUBA',
      }) as Promise<bigint>,
      this.client.readContract({
        address: assetManager,
        abi: ASSET_MANAGER_ABI,
        functionName: 'fAsset',
      }) as Promise<Address>,
      this.client
        .readContract({
          address: assetManager,
          abi: ASSET_MANAGER_ABI,
          functionName: 'mintingPaused',
        })
        .catch(() => false) as Promise<boolean>,
    ]);

    const divisor = 10n ** BigInt(decimals);
    this.settingsCache = {
      assetManager,
      fAsset,
      lotSizeUBA: lotSizeUBA.toString(),
      lotSizeFormatted: (lotSizeUBA / divisor).toString(),
      assetMintingDecimals: Number(decimals),
      assetMintingGranularityUBA: granularity.toString(),
      mintingPaused: Boolean(mintingPaused),
    };
    return this.settingsCache;
  }

  /** Native fee required to reserve collateral for `lots`. */
  async collateralReservationFee(lots: bigint): Promise<string> {
    const assetManager = await this.assetManagerAddress();
    const fee = (await this.client.readContract({
      address: assetManager,
      abi: ASSET_MANAGER_ABI,
      functionName: 'collateralReservationFee',
      args: [lots],
    })) as bigint;
    return fee.toString();
  }

  /** Agents currently accepting mints. */
  async availableAgents(start = 0n, end = 20n): Promise<AvailableAgent[]> {
    const assetManager = await this.assetManagerAddress();
    const [agents] = (await this.client.readContract({
      address: assetManager,
      abi: ASSET_MANAGER_ABI,
      functionName: 'getAvailableAgentsDetailedList',
      args: [start, end],
    })) as readonly [
      readonly {
        agentVault: Address;
        ownerManagementAddress: Address;
        feeBIPS: bigint;
        mintingVaultCollateralRatioBIPS: bigint;
        mintingPoolCollateralRatioBIPS: bigint;
        freeCollateralLots: bigint;
        status: number;
      }[],
      bigint,
    ];

    return agents.map((agent) => ({
      agentVault: agent.agentVault,
      ownerManagementAddress: agent.ownerManagementAddress,
      feeBIPS: agent.feeBIPS.toString(),
      mintingVaultCollateralRatioBIPS: agent.mintingVaultCollateralRatioBIPS.toString(),
      mintingPoolCollateralRatioBIPS: agent.mintingPoolCollateralRatioBIPS.toString(),
      freeCollateralLots: agent.freeCollateralLots.toString(),
      status: Number(agent.status),
    }));
  }

  /** Cheapest agent with enough free lots. */
  async selectAgent(lots: bigint): Promise<AvailableAgent> {
    const agents = await this.availableAgents();
    const usable = agents
      .filter((agent) => agent.status === 0 && BigInt(agent.freeCollateralLots) >= lots)
      .sort((a, b) => Number(BigInt(a.feeBIPS) - BigInt(b.feeBIPS)));
    const selected = usable[0];
    if (!selected) {
      throw new NotFoundError(`No available FAssets agent can back ${lots} lot(s) right now`, {
        lots: lots.toString(),
      });
    }
    return selected;
  }

  /** State of an in-flight collateral reservation, including the XRPL payment
   * address and the payment reference that must appear in the memo. */
  async collateralReservationInfo(reservationId: bigint): Promise<CollateralReservationInfo> {
    const assetManager = await this.assetManagerAddress();
    const info = (await this.client.readContract({
      address: assetManager,
      abi: ASSET_MANAGER_ABI,
      functionName: 'collateralReservationInfo',
      args: [reservationId],
    })) as {
      collateralReservationId: bigint;
      agentVault: Address;
      minter: Address;
      paymentAddress: string;
      paymentReference: Hex;
      valueUBA: bigint;
      mintingFeeUBA: bigint;
      reservationFeeNatWei: bigint;
      firstUnderlyingBlock: bigint;
      lastUnderlyingBlock: bigint;
      lastUnderlyingTimestamp: bigint;
      executor: Address;
      executorFeeNatWei: bigint;
      status: number;
    };

    return {
      collateralReservationId: info.collateralReservationId.toString(),
      agentVault: info.agentVault,
      minter: info.minter,
      paymentAddress: info.paymentAddress,
      paymentReference: info.paymentReference,
      valueUBA: info.valueUBA.toString(),
      mintingFeeUBA: info.mintingFeeUBA.toString(),
      reservationFeeNatWei: info.reservationFeeNatWei.toString(),
      firstUnderlyingBlock: info.firstUnderlyingBlock.toString(),
      lastUnderlyingBlock: info.lastUnderlyingBlock.toString(),
      lastUnderlyingTimestamp: info.lastUnderlyingTimestamp.toString(),
      executor: info.executor,
      executorFeeNatWei: info.executorFeeNatWei.toString(),
      status: Number(info.status),
    };
  }

  /** XRPL address used by the direct-minting flow, when the deployment has one. */
  async directMintingPaymentAddress(): Promise<string | undefined> {
    const assetManager = await this.assetManagerAddress();
    try {
      return (await this.client.readContract({
        address: assetManager,
        abi: ASSET_MANAGER_ABI,
        functionName: 'directMintingPaymentAddress',
      })) as string;
    } catch {
      return undefined;
    }
  }

  /**
   * Step 1 of minting: reserve collateral with an agent.
   *
   * The reservation fee is paid in native FLR and is attached as `value`.
   */
  async prepareReserveCollateral(options: {
    lots: bigint;
    agentVault?: Address;
    /** Basis points of minting fee the caller will tolerate. Defaults to the agent's own fee. */
    maxMintingFeeBIPS?: bigint;
    /** Executor that may complete the minting on the caller's behalf. */
    executor?: Address;
    taskId?: string;
    idempotencyKey?: string;
  }): Promise<FAssetAction> {
    const settings = await this.getSettings();
    if (settings.mintingPaused) {
      throw new UnsupportedActionError('FAssets minting is currently paused on this network');
    }

    const agent = options.agentVault
      ? {
          agentVault: options.agentVault,
          feeBIPS: (options.maxMintingFeeBIPS ?? 10_000n).toString(),
        }
      : await this.selectAgent(options.lots);

    const maxMintingFeeBIPS = options.maxMintingFeeBIPS ?? BigInt(agent.feeBIPS);
    const executor = options.executor ?? ('0x0000000000000000000000000000000000000000' as Address);
    const fee = await this.collateralReservationFee(options.lots);

    const encoded = selectorAndData('reserveCollateral', [
      agent.agentVault,
      options.lots,
      maxMintingFeeBIPS,
      executor,
    ]);

    return {
      type: 'fasset_reserve_collateral',
      domain: 'evm',
      network: this.network,
      chainId: chainIdFor(this.network),
      assetManager: settings.assetManager,
      fAsset: settings.fAsset,
      lots: options.lots.toString(),
      amount: (options.lots * BigInt(settings.lotSizeUBA)).toString(),
      agentVault: agent.agentVault,
      value: fee,
      ...encoded,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };
  }

  /**
   * Step 3 of minting: prove the XRPL payment and mint FXRP.
   *
   * `payment` is an FDC `Payment` attestation response. Obtaining it is an FDC
   * round-trip that this runtime does not perform on the caller's behalf.
   */
  async prepareExecuteMinting(options: {
    collateralReservationId: bigint;
    payment: unknown;
    lots: bigint;
    taskId?: string;
    idempotencyKey?: string;
  }): Promise<FAssetAction> {
    const settings = await this.getSettings();
    const encoded = selectorAndData('executeMinting', [
      options.payment,
      options.collateralReservationId,
    ]);

    return {
      type: 'fasset_execute_minting',
      domain: 'evm',
      network: this.network,
      chainId: chainIdFor(this.network),
      assetManager: settings.assetManager,
      fAsset: settings.fAsset,
      lots: options.lots.toString(),
      amount: (options.lots * BigInt(settings.lotSizeUBA)).toString(),
      value: '0',
      ...encoded,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };
  }

  /** Redeem FXRP back to XRP at the given XRPL address. */
  async prepareRedeem(options: {
    lots: bigint;
    redeemerUnderlyingAddress: string;
    executor?: Address;
    taskId?: string;
    idempotencyKey?: string;
  }): Promise<FAssetAction> {
    const settings = await this.getSettings();
    const executor = options.executor ?? ('0x0000000000000000000000000000000000000000' as Address);
    const encoded = selectorAndData('redeem', [
      options.lots,
      options.redeemerUnderlyingAddress,
      executor,
    ]);

    return {
      type: 'fasset_redeem',
      domain: 'evm',
      network: this.network,
      chainId: chainIdFor(this.network),
      assetManager: settings.assetManager,
      fAsset: settings.fAsset,
      lots: options.lots.toString(),
      amount: (options.lots * BigInt(settings.lotSizeUBA)).toString(),
      value: '0',
      redeemerUnderlyingAddress: options.redeemerUnderlyingAddress,
      ...encoded,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };
  }
}
