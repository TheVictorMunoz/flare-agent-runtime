/**
 * FAssets / FXRP.
 *
 * The runtime can discover the AssetManager, read minting parameters, choose an
 * agent, prepare a collateral reservation, derive the XRPL payment the minter
 * must make, and prepare a redemption. Each step is a normalized action that
 * goes through the same policy engine as anything else.
 *
 * The standard way to mint is `prepareDirectMintingPayment`: one XRP payment
 * to the Core Vault whose memo names the recipient (see ./direct-minting.ts).
 *
 * The legacy reservation path is kept. Its three minting steps are all here:
 * `prepareReserveCollateral` (reserve on Flare), `prepareMintingPayment`
 * (pay the agent on XRPL), and then nothing, because the agent's executor
 * submits the FDC proof and calls `executeMinting` itself.
 *
 * What this SDK does not do, and does not claim to do: act as the FAssets agent,
 * act as the executor that calls `executeDirectMinting`, or produce FDC proofs.
 * Those are separate infrastructure roles. `prepareExecuteMinting` builds the
 * self-execution call for the case where no executor completes the mint, and
 * that call alone needs a payment proof obtained from FDC.
 *
 * A one-lot mint was completed end to end on Coston2 and the XRPL testnet on
 * 2026-10-04 through this module (`tests/live/fassets-mint.test.ts`). See the
 * I2 entry in `docs/reviews/pre-trust-review.md`.
 */

import {
  encodeFunctionData,
  toFunctionSelector,
  toFunctionSignature,
  type PublicClient,
} from 'viem';
import type { FAssetAction, XrplPaymentAction } from '../actions/types.js';
import { NotFoundError, UnsupportedActionError } from '../core/errors.js';
import type { Address, Hex } from '../core/types.js';
import { chainIdFor, type FlareNetworkName } from '../flare/chains.js';
import type { ContractRegistry } from '../flare/registry.js';
import { ASSET_MANAGER_ABI } from './abi.js';
import { ASSET_MANAGER_BUILDER_ABI } from '../flare/protocol-abi.js';
import { encodeDirectMintingMemo } from './direct-minting.js';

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

/**
 * `CollateralReservationInfo.status` for a reservation that is still payable.
 * The other values (successful, defaulted, expired) all mean the payment window
 * is over, so paying then only loses the XRP.
 */
const CR_STATUS_ACTIVE = 0;

/** XRPL drops carry 6 decimals. */
const XRPL_DROP_DECIMALS = 6;

/**
 * Convert FAsset base units to XRPL drops.
 *
 * For FXRP these are both 6 decimals and the conversion is the identity, which
 * is why it is easy to skip. It is written out so a deployment with different
 * minting decimals converts rather than silently paying the wrong amount, and
 * so a conversion that cannot be exact fails instead of truncating.
 */
function ubaToDrops(uba: bigint, assetMintingDecimals: number): bigint {
  if (assetMintingDecimals === XRPL_DROP_DECIMALS) return uba;
  if (assetMintingDecimals < XRPL_DROP_DECIMALS) {
    return uba * 10n ** BigInt(XRPL_DROP_DECIMALS - assetMintingDecimals);
  }
  const divisor = 10n ** BigInt(assetMintingDecimals - XRPL_DROP_DECIMALS);
  if (uba % divisor !== 0n) {
    throw new UnsupportedActionError(
      `minting amount ${uba} base units cannot be expressed exactly in XRPL drops ` +
        `at ${assetMintingDecimals} minting decimals`,
    );
  }
  return uba / divisor;
}

/** The XRPL network that pairs with a given Flare network. */
function xrplNetworkFor(network: FlareNetworkName): 'mainnet' | 'testnet' | 'devnet' {
  return network === 'flare' || network === 'songbird' ? 'mainnet' : 'testnet';
}

/** Reservation context carried on a minting payment, for callers and audit. */
export interface FAssetsMintingPaymentContext {
  collateralReservationId: string;
  agentVault: Address;
  valueUBA: string;
  mintingFeeUBA: string;
  paymentReference: Hex;
  /** The payment must be included at or before this underlying block. */
  lastUnderlyingBlock: string;
  /** And at or before this underlying timestamp. */
  lastUnderlyingTimestamp: string;
  /** Zero address when no executor was nominated at reservation time. */
  executor: Address;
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
  // The canonical form expands tuples into their component types. Joining
  // `input.type` wrote `executeMinting(tuple,uint256)`, whose selector is not
  // the one the calldata starts with, so authorize() refused every
  // self-executed mint once it began binding the two (T8).
  const signature = toFunctionSignature(fragment);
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

/**
 * Core Vault (direct-minting payment) addresses read from each AssetManager on
 * 2026-12-02. Used only when the live read fails and nothing was read earlier
 * in this process, so that an RPC outage cannot make a Core Vault payment look
 * like an ordinary one. The live value always wins when it can be read.
 */
export const KNOWN_CORE_VAULT_ADDRESSES: Readonly<Record<FlareNetworkName, string>> = {
  flare: 'rfkXSaCZKTg1EZzec2rLDyrWHxRVJdtVXj',
  songbird: 'rpWpGbeMQSQLhitEHVtfTrArByj3xh5Rt1',
  coston2: 'rDhpmiPq4BVBDWMVdSrmkgt8thKyRzGV1p',
  coston: 'rLKM1Sr8CMThK18AxtbDo4r4y59pYq8Xzo',
};

export class FAssets {
  private assetManager: Address | undefined;
  private settingsCache: FAssetSettings | undefined;
  private lastCoreVault: string | undefined;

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
      }) as Promise<bigint>,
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
    return (await this.coreVaultAddress()).live;
  }

  /**
   * The Core Vault address for policy checks.
   *
   * `live` is the value read now, undefined when the read failed. `address` is
   * the best known value: the live one, else the last one read in this
   * process, else the pinned value for this network. Policy treats a failed
   * live read as uncertainty (it refuses tagged payments) while still applying
   * every Core Vault rule to payments sent to the best known address.
   */
  async coreVaultAddress(): Promise<{ address: string | undefined; live: string | undefined }> {
    let live: string | undefined;
    try {
      const assetManager = await this.assetManagerAddress();
      const value = (await this.client.readContract({
        address: assetManager,
        abi: ASSET_MANAGER_ABI,
        functionName: 'directMintingPaymentAddress',
      })) as string;
      live = typeof value === 'string' && value.length > 0 ? value : undefined;
    } catch {
      live = undefined;
    }
    if (live) this.lastCoreVault = live;
    return {
      live,
      address: live ?? this.lastCoreVault ?? KNOWN_CORE_VAULT_ADDRESSES[this.network],
    };
  }

  /**
   * Refuse to start a Core Vault (direct) mint while the AssetManager cannot
   * complete it.
   *
   * In the FAssets contracts (DirectMintingFacet), `executeDirectMinting` is
   * guarded by `notEmergencyPaused`, so any emergency pause level makes it
   * revert with `EmergencyPauseActive()`. `mintingPaused()` does not reflect
   * that pause, and it does not stop direct minting at all: it only guards the
   * legacy collateral-reservation path (`prepareReserveCollateral` checks it).
   * Observed on Coston2 on 2026-11-26: emergency pause FULL, `mintingPaused()`
   * false, and XRP paid to the Core Vault sat there unminted. This check runs
   * before any XRP leaves, the only point where the caller can still wait.
   */
  async assertMintingOpen(): Promise<void> {
    const assetManager = await this.assetManagerAddress();
    const [paused, until] = await Promise.all([
      this.client.readContract({
        address: assetManager,
        abi: ASSET_MANAGER_BUILDER_ABI,
        functionName: 'emergencyPaused',
      }) as Promise<boolean>,
      this.client.readContract({
        address: assetManager,
        abi: ASSET_MANAGER_BUILDER_ABI,
        functionName: 'emergencyPausedUntil',
      }) as Promise<bigint>,
    ]);
    if (paused) {
      const when = new Date(Number(until) * 1000).toISOString();
      throw new UnsupportedActionError(
        `FAssets is under an emergency pause until ${when}; a mint started now could not be executed until it lifts, so no XRP is sent`,
        { emergencyPausedUntil: when },
      );
    }
  }

  /** The MintingTagManager behind XRPL destination-tag minting. */
  async mintingTagManagerAddress(): Promise<Address> {
    const assetManager = await this.assetManagerAddress();
    return (await this.client.readContract({
      address: assetManager,
      abi: ASSET_MANAGER_BUILDER_ABI,
      functionName: 'getMintingTagManager',
    })) as Address;
  }

  /**
   * Mint FXRP through the Core Vault: the standard path.
   *
   * One XRP payment to the Core Vault address with a memo naming the Flare
   * recipient; an executor finalizes it on Flare. Unlike the reservation path
   * there is no agent to choose, no reservation fee and no payment deadline.
   *
   * `amountDrops` is the gross amount sent, fees included. Minting and executor
   * fees are deducted from it on Flare, so the recipient receives less. To plan
   * from a net amount, use the Flare MCP server's
   * `fassets_prepare_minting_payment`, which quotes the live fees, and pass its
   * `payment` to `runtime.actionFromXrplPayment()`.
   */
  async prepareDirectMintingPayment(options: {
    /** The minter's own XRPL account, which funds the payment. */
    account: string;
    /** Gross drops to send, fees included. */
    amountDrops: string | bigint;
    /** Flare address that receives the FXRP. */
    recipient: Address;
    /** Restrict finalization to this executor (48-byte memo). */
    executor?: Address;
    xrplNetwork?: 'mainnet' | 'testnet' | 'devnet';
    taskId?: string;
    idempotencyKey?: string;
  }): Promise<XrplPaymentAction> {
    await this.assertMintingOpen();
    const coreVault = await this.directMintingPaymentAddress();
    if (!coreVault) {
      throw new NotFoundError('This FAssets deployment has no Core Vault direct-minting address');
    }
    const amountDrops =
      typeof options.amountDrops === 'bigint'
        ? options.amountDrops.toString()
        : options.amountDrops;
    if (!/^[1-9]\d*$/.test(amountDrops)) {
      throw new UnsupportedActionError('amountDrops must be a positive integer', {
        field: 'amountDrops',
      });
    }
    return {
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: options.xrplNetwork ?? xrplNetworkFor(this.network),
      account: options.account,
      destination: coreVault,
      amountDrops,
      memos: [{ data: encodeDirectMintingMemo(options.recipient, options.executor) }],
      directMinting: {
        recipient: options.recipient,
        ...(options.executor ? { executor: options.executor } : {}),
      },
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };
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
      ...(options.executor ? { executor: options.executor } : {}),
      value: fee,
      ...encoded,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };
  }

  /**
   * Step 2 of minting: the XRPL payment that pays a live reservation.
   *
   * This is the step that turns a reservation into a mint. The agent's executor
   * watches for this payment, obtains the FDC proof and calls `executeMinting`
   * itself, so a minter completing the ordinary flow never needs an FDC proof
   * and never needs `prepareExecuteMinting`.
   *
   * Three details are load-bearing and each is taken from the deployed system
   * rather than assumed:
   *
   * - **Amount** is `valueUBA + mintingFeeUBA`, the lot value plus the agent's
   *   fee. Paying only `valueUBA` leaves the reservation unpaid.
   * - **Memo** carries `paymentReference` as bare hex with no `0x` prefix, with
   *   `MemoType` `text/plain`. Without a matching reference the agent cannot
   *   attribute the payment and the reservation expires with the fee lost.
   * - **Deadline**: the payment must be included before both
   *   `lastUnderlyingBlock` and `lastUnderlyingTimestamp`. Those are returned on
   *   the action so a caller can refuse to sign a payment that cannot land in
   *   time.
   *
   * Throws if the reservation is not still active, so a caller cannot pay a
   * reservation that already succeeded, defaulted or expired.
   */
  async prepareMintingPayment(options: {
    collateralReservationId: bigint;
    /** The minter's own XRPL account, which funds the payment. */
    account: string;
    xrplNetwork?: 'mainnet' | 'testnet' | 'devnet';
    taskId?: string;
    idempotencyKey?: string;
  }): Promise<XrplPaymentAction & { fassetsMinting: FAssetsMintingPaymentContext }> {
    const info = await this.collateralReservationInfo(options.collateralReservationId);

    if (info.status !== CR_STATUS_ACTIVE) {
      throw new UnsupportedActionError(
        `collateral reservation ${info.collateralReservationId} is not active (status ${info.status}); ` +
          'only an active reservation can be paid',
      );
    }

    const settings = await this.getSettings();
    const amountDrops = ubaToDrops(
      BigInt(info.valueUBA) + BigInt(info.mintingFeeUBA),
      settings.assetMintingDecimals,
    );

    const paymentReferenceHex = info.paymentReference.replace(/^0x/i, '').toUpperCase();
    if (!/^[0-9A-F]+$/.test(paymentReferenceHex)) {
      throw new UnsupportedActionError(
        `payment reference for reservation ${info.collateralReservationId} is not hex`,
      );
    }

    return {
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: options.xrplNetwork ?? xrplNetworkFor(this.network),
      account: options.account,
      destination: info.paymentAddress,
      amountDrops: amountDrops.toString(),
      memos: [{ type: 'text/plain', data: paymentReferenceHex }],
      fassetsMinting: {
        collateralReservationId: info.collateralReservationId,
        agentVault: info.agentVault,
        valueUBA: info.valueUBA,
        mintingFeeUBA: info.mintingFeeUBA,
        paymentReference: info.paymentReference,
        lastUnderlyingBlock: info.lastUnderlyingBlock,
        lastUnderlyingTimestamp: info.lastUnderlyingTimestamp,
        executor: info.executor,
      },
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };
  }

  /**
   * Step 3 of minting, and only needed when no executor completes the mint.
   *
   * The ordinary flow does not reach here: the agent's executor submits the FDC
   * proof and calls `executeMinting` once it sees the payment from
   * `prepareMintingPayment`. This exists for the case where the minter must
   * self-execute, and then `payment` is an FDC `Payment` attestation response
   * whose round trip this runtime does not perform on the caller's behalf.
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
      ...(options.executor ? { executor: options.executor } : {}),
      ...encoded,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };
  }
}
