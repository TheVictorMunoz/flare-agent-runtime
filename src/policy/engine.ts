/**
 * The policy engine.
 *
 * Deterministic in its decision logic and completely independent of any
 * language model. It reads a normalized action and the owner's policy, plus
 * what its injected price resolver and precondition reader return, and
 * returns exactly one of ALLOW, DENY or REQUIRE_APPROVAL, plus the spend
 * windows the caller must reserve against before signing.
 *
 * The engine never signs, never broadcasts and never mutates policy.
 */

import { keccak256, toFunctionSelector } from 'viem';
import { actionHash } from '../actions/hash.js';
import { receiversOf, tryDecodeCalldata } from '../actions/normalize.js';
import { ERC4626_VALUE_SELECTORS } from '../flare/protocol-abi.js';
import { isStrictXrplClassicAddress } from '../fassets/underlying-address.js';
import {
  decodePackedUserOperation,
  decodeUserOperationCalls,
  describeUserOperationCalls,
  type PackedUserOperation,
  type UserOperationCall,
} from '../smart-accounts/index.js';
import { movesValue, riskClassOf, type AgentAction } from '../actions/types.js';
import type { Clock } from '../core/clock.js';
import type { Hex, PolicyDecision, RiskClass } from '../core/types.js';
import type { SpendLimitWindow } from '../persistence/types.js';
import { usdToMicros } from '../persistence/accounting.js';
import { networkConfig } from '../flare/chains.js';
import {
  DELEGATED_EXECUTION_SELECTORS,
  TRANSFER_FROM_SIGNATURE,
  type DelegationState,
} from '../delegation/mechanism.js';
import { decodeDirectMintingMemo } from '../fassets/direct-minting.js';
import {
  checkPrecondition,
  compilePreconditions,
  type CompiledPrecondition,
  type PreconditionReader,
} from './preconditions.js';
import { assetKeyFor, type PriceResolver } from './price.js';
import type { Policy } from './schema.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * ERC-20 entry points that move or grant tokens.
 *
 * A `contract_call` is valued by the native coin it attaches, so the same
 * calldata sent as a raw call would move tokens with no asset, recipient or
 * spending rule applied (T2-01). These must go through `token_transfer` and
 * `token_approve`, which value the token itself.
 */
/**
 * FAssets AssetManager entry points that burn or reserve FXRP.
 *
 * Same reasoning as ERC20_VALUE_SELECTORS: as a raw `contract_call` a
 * redemption would burn FXRP with no FXRP accounting and no check of the XRPL
 * address it pays out to. `runtime.actionFromTransaction()` turns the ones it
 * understands into FAssets actions; the rest are refused.
 */
const FASSET_VALUE_SELECTORS: ReadonlyMap<string, string> = new Map(
  [
    'redeem(uint256,string,address)',
    'redeemAmount(uint256,string,address)',
    'redeemWithTag(uint256,string,address,uint256)',
    'redeemFromCoreVault(uint256,string)',
    'reserveCollateral(address,uint256,uint256,address)',
  ].map((signature) => [toFunctionSelector(signature).toLowerCase(), signature]),
);

const ERC20_VALUE_SELECTORS: ReadonlyMap<string, string> = new Map([
  ['0xa9059cbb', 'transfer(address,uint256)'],
  ['0x095ea7b3', 'approve(address,uint256)'],
  ['0x23b872dd', 'transferFrom(address,address,uint256)'],
  ['0x39509351', 'increaseAllowance(address,uint256)'],
]);

export interface SimulationSummary {
  ok: boolean;
  gasEstimate?: string;
  effectiveFeeWei?: string;
  revertReason?: string;
  error?: string;
}

export interface EvaluationContext {
  /** XRPL addresses that count as Smart Account destinations, read from chain:
   * the FAssets direct-minting address. Used when
   * `xrpl.requireSmartAccountDestination` is set. (The name predates Flare's
   * removal of payment-reference provider wallets.) */
  smartAccountProviderWallets?: readonly string[];
  /** Simulation result, when the caller already ran one. */
  simulation?: SimulationSummary;
  /** Caller explicitly asked to execute despite a failed simulation. */
  overrideSimulationFailure?: boolean;
  /**
   * The agent's own EVM address. A receiver named inside calldata or a minting
   * memo passes when it is this address or on `recipients.allow`. Supplied by
   * the runtime from its signer, never by the agent.
   */
  selfEvmAddress?: string;
  /** The agent's own XRPL account, the default payout address for a redemption. */
  selfXrplAccount?: string;
  /** The FAssets Core Vault XRPL address, read from the AssetManager. */
  directMintingPaymentAddress?: string;
  /**
   * Whether FAssets direct minting can complete now (no emergency pause), read
   * from the AssetManager. A payment to the Core Vault is denied unless this is
   * `true`.
   */
  directMintingOpen?: boolean;
  /**
   * Set by the runtime when it could not read the Core Vault address for an
   * XRPL payment. A tagged payment is then refused: if the destination were the
   * Core Vault, FAssets would mint to the tag's registered recipient, and that
   * can no longer be ruled out.
   */
  coreVaultUnknown?: boolean;
  /**
   * The Flare personal account of the paying XRPL account, read from
   * MasterAccountController. A Smart Account instruction runs its calls from
   * here, so it counts as "self" for their receivers. Supplied by the runtime.
   */
  smartAccountPersonalAccount?: string;
  /**
   * The grant behind a `delegated_execute` action, read from chain by the
   * runtime. Absent means it could not be verified, and the action is denied.
   */
  delegation?: DelegationState;
  /** Why `delegation` is absent, for the denial reason. */
  delegationFailure?: string;
}

export interface Evaluation {
  decision: PolicyDecision;
  /** Why the action was denied. Empty unless `decision === 'DENY'`. */
  reasons: string[];
  /** Why a human is needed. Empty unless `decision === 'REQUIRE_APPROVAL'`. */
  approvalReasons: string[];
  actionHash: Hex;
  riskClass: RiskClass;
  /** Ledger key for the value this action moves. */
  assetKey: string;
  /** Base units moved, for the ledger. */
  assetAmount: string;
  /** Decimals of the moved asset, when known. Used to show the owner a readable amount. */
  assetDecimals?: number;
  /** Symbol of the moved asset, when known. Display only; policy matches on `assetKey`. */
  assetSymbol?: string;
  /** USD value, or null when no price could be resolved. */
  usdAmount: string | null;
  /** Cumulative windows the caller must reserve against. */
  windows: SpendLimitWindow[];
  /** Cumulative windows scoped to `assetKey`. */
  assetWindows: SpendLimitWindow[];
  /** True when this action needs a spend reservation before signing. */
  requiresReservation: boolean;
  /**
   * Native value attached alongside the primary asset, in wei.
   *
   * FAssets collateral reservation moves FXRP units *and* attaches a native fee.
   * Before B3-05 only the FXRP units were reserved, so a reservation could
   * record zero units while the signer accepted a material native amount.
   */
  nativeAmount: string;
  /** USD value of `nativeAmount`, or null when no price resolved. */
  nativeUsdAmount: string | null;
}

interface ValueSummary {
  assetKey: string;
  amount: string;
  /**
   * Decimals of the moved asset. Undefined when the caller did not establish
   * them, in which case the value is unpriced and USD limits fail closed.
   */
  decimals: number | undefined;
  symbol?: string | undefined;
  /** Extra native value attached alongside the primary asset. */
  nativeValue?: string;
}

/** An asset list entry that is neither an asset key nor an address: a symbol. */
function isSymbolEntry(entry: string): boolean {
  return !entry.includes(':') && !/^0x[0-9a-fA-F]{40}$/.test(entry);
}

function movesToken(action: AgentAction): boolean {
  return (
    action.type === 'token_transfer' ||
    action.type === 'token_approve' ||
    action.type === 'x402_payment' ||
    action.type === 'delegated_execute'
  );
}

/**
 * Whole XRP, as the policy's decimal string, to drops, rounding down.
 *
 * Exact integer arithmetic. Before T2-11 this went through a float and
 * Math.round, so a cap of 0.0000015 XRP admitted 2 drops, and a large cap
 * could round up past what the owner wrote. Rounding down is exact for the
 * comparison it feeds: an integer number of drops is at most a cap if and only
 * if it is at most the cap's floor.
 */
export function xrpToDrops(xrp: string): bigint {
  const [whole = '0', fraction = ''] = xrp.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0').slice(0, 6));
}

function lower(value: string | undefined): string {
  return (value ?? '').toLowerCase();
}

function matchesList(value: string, list: readonly string[]): boolean {
  const needle = value.toLowerCase();
  return list.some((entry) => entry.toLowerCase() === needle);
}

/** Host suffix matching so `proofrails.com` covers `app.proofrails.com`. */
function matchesDomain(host: string, allowed: readonly string[]): boolean {
  const needle = host.toLowerCase();
  return allowed.some((entry) => {
    const candidate = entry.toLowerCase().replace(/^\*\./, '');
    return needle === candidate || needle.endsWith(`.${candidate}`);
  });
}

/**
 * The native coin, named by its symbol as well as its asset key, so that an
 * owner who writes `assets.blocked: [FLR]` blocks FLR (T2-06).
 */
function nativeValueOf(network: Parameters<typeof networkConfig>[0], amount: string): ValueSummary {
  return {
    assetKey: assetKeyFor(network),
    amount,
    decimals: 18,
    symbol: networkConfig(network).nativeSymbol,
  };
}

/** Value an action moves, for accounting and per-asset limits. */
export function valueOf(action: AgentAction): ValueSummary {
  switch (action.type) {
    case 'native_transfer':
      return nativeValueOf(action.network, action.amount);
    case 'token_transfer':
    case 'token_approve':
    case 'delegated_execute':
      // No default: assuming 18 priced a 6-decimal stablecoin 10^12 too low (T2-02).
      return {
        assetKey: assetKeyFor(action.network, action.token),
        amount: action.amount,
        decimals: action.decimals,
        symbol: action.symbol,
      };
    case 'contract_call': {
      // Raw ERC-4626 calldata moves vault assets or shares, not just the native
      // value attached. Its unit is not known here, so it is unpriced and USD
      // limits fail closed (C3). The runtime turns calls on owner-listed vaults
      // into typed vault actions, which it can price.
      const vaultAmount = erc4626AmountOf(action.data);
      if (vaultAmount !== undefined) {
        return {
          assetKey: assetKeyFor(action.network, action.contract),
          amount: vaultAmount,
          decimals: undefined,
          ...(BigInt(action.value) > 0n ? { nativeValue: action.value } : {}),
        };
      }
      return nativeValueOf(action.network, action.value);
    }
    case 'vault_deposit':
    case 'vault_withdraw':
      // Amounts in asset units, priced by the asset's decimals as read from
      // chain. Before C3 this assumed 18, which priced a 6-decimal asset 10^12
      // too low. No asset or no decimals means unpriced.
      return {
        assetKey: assetKeyFor(action.network, action.asset ?? action.vault),
        amount: action.amount,
        decimals: action.asset ? action.decimals : undefined,
      };
    case 'vault_redeem':
      // Shares, not assets: unpriced unless converted, so USD limits fail closed.
      return {
        assetKey: assetKeyFor(action.network, action.vault),
        amount: action.amount,
        decimals: undefined,
      };
    case 'x402_payment':
      return {
        assetKey: assetKeyFor(action.network, action.token),
        amount: action.amount,
        // No assumed default: valuing an unknown token at 6 decimals
        // undervalued a priced token with fewer (T2-12). Unknown means unpriced.
        decimals: action.decimals,
        symbol: action.symbol,
      };
    case 'xrpl_payment':
      return { assetKey: 'xrpl:XRP', amount: action.amountDrops, decimals: 6, symbol: 'XRP' };
    case 'fasset_reserve_collateral':
    case 'fasset_execute_minting':
    case 'fasset_redeem':
      return {
        assetKey: assetKeyFor(action.network, action.fAsset),
        amount: action.amount,
        decimals: 6,
        symbol: 'FXRP',
        nativeValue: action.value,
      };
    case 'smart_account_execute':
      return nativeValueOf(action.network, action.value);
    case 'fcc_invoke':
      return { assetKey: 'fcc:none', amount: '0', decimals: 0 };
    default: {
      // Exhaustiveness guard: an unmodelled action must not silently price at zero.
      const exhaustive: never = action;
      throw new Error(`Unhandled action type in valueOf: ${JSON.stringify(exhaustive)}`);
    }
  }
}

export class PolicyEngine {
  private readonly preconditions: readonly CompiledPrecondition[];

  /**
   * `preconditionReader` is required when the policy has `preconditions`, and
   * must read the network they name. Either mismatch throws here, so a
   * runtime that cannot check a precondition does not start.
   */
  constructor(
    private readonly policy: Policy,
    private readonly priceResolver: PriceResolver,
    private readonly clock: Clock,
    private readonly preconditionReader?: PreconditionReader,
  ) {
    this.preconditions = compilePreconditions(policy, preconditionReader);
  }

  get currentPolicy(): Policy {
    return this.policy;
  }

  /** Owner-visible summary. Safe to expose read-only to an agent. */
  effectiveLimits(): Record<string, unknown> {
    return {
      agent: this.policy.agent,
      networks: this.policy.networks,
      assets: this.policy.assets,
      spending: this.policy.spending,
      recipients: this.policy.recipients,
      contracts: {
        default: this.policy.contracts.default,
        allowUndecodable: this.policy.contracts.allowUndecodable,
        allow: this.policy.contracts.allow,
        block: this.policy.contracts.block,
      },
      rateLimits: this.policy.rateLimits,
      preconditions: this.policy.preconditions,
      gas: this.policy.gas,
      x402: this.policy.x402,
      xrpl: this.policy.xrpl,
      smartAccounts: this.policy.smartAccounts,
      fcc: this.policy.fcc,
      approval: this.policy.approval,
      simulation: this.policy.simulation,
      priceResolver: this.priceResolver.name,
    };
  }

  async evaluate(action: AgentAction, context: EvaluationContext = {}): Promise<Evaluation> {
    const reasons: string[] = [];
    const approvalReasons: string[] = [];
    const value = valueOf(action);

    this.checkExpiry(reasons);
    this.checkNetwork(action, reasons);
    this.checkAsset(action, value, reasons);
    this.checkRecipient(action, reasons);
    this.checkContract(action, reasons);
    this.checkGas(context, reasons);
    this.checkSimulation(action, context, reasons);
    this.checkX402(action, reasons);
    this.checkXrpl(action, context, reasons);
    this.checkProtocolReceivers(action, context, reasons);
    this.checkCoreVaultPayment(action, context, reasons);
    this.checkSmartAccountInstructions(action, context, reasons, approvalReasons);
    this.checkDelegation(action, context, reasons);
    this.checkFcc(action, reasons);
    await this.checkPreconditions(action, reasons);

    const usdAmount = await this.resolvePrice(action, value);
    const nativeAmount = value.nativeValue ?? '0';
    const nativeUsdAmount =
      BigInt(nativeAmount) > 0n
        ? await this.priceResolver.resolveUsd({
            assetKey: assetKeyFor('network' in action ? String(action.network) : 'flare'),
            decimals: 18,
            amount: nativeAmount,
          })
        : '0';

    this.checkPerTransactionLimits(value, usdAmount, reasons);
    this.checkNativeValueLimits(action, nativeAmount, nativeUsdAmount, reasons);
    this.checkX402PerPaymentUsd(action, usdAmount, reasons);
    this.collectApprovalReasons(action, value, usdAmount, approvalReasons);

    const windows = this.buildWindows(action);
    const assetWindows = this.buildAssetWindows(value.assetKey);

    let decision: PolicyDecision = 'ALLOW';
    if (reasons.length > 0) decision = 'DENY';
    else if (approvalReasons.length > 0) decision = 'REQUIRE_APPROVAL';

    return {
      decision,
      reasons,
      approvalReasons: decision === 'REQUIRE_APPROVAL' ? approvalReasons : [],
      actionHash: actionHash(action),
      riskClass: riskClassOf(action),
      assetKey: value.assetKey,
      assetAmount: value.amount,
      ...(value.decimals !== undefined ? { assetDecimals: value.decimals } : {}),
      ...(value.symbol !== undefined ? { assetSymbol: value.symbol } : {}),
      usdAmount,
      windows,
      assetWindows,
      requiresReservation: movesValue(action),
      nativeAmount,
      nativeUsdAmount,
    };
  }

  private checkExpiry(reasons: string[]): void {
    const expiresAt = this.policy.agent.expiresAt;
    if (!expiresAt) return;
    if (this.clock.now() >= Date.parse(expiresAt)) {
      reasons.push(`agent authority expired at ${expiresAt}`);
    }
  }

  private checkNetwork(action: AgentAction, reasons: string[]): void {
    if (action.domain === 'evm') {
      if (!this.policy.networks.includes(action.network)) {
        reasons.push(`network ${action.network} is not in the allowed networks list`);
      }
      return;
    }
    if (action.type === 'x402_payment') {
      const allowed = this.policy.x402.allowedNetworks;
      if (allowed.length > 0 && !matchesList(action.caip2, allowed)) {
        reasons.push(`x402 network ${action.caip2} is not in x402.allowedNetworks`);
      } else if (action.network === 'unknown' && !matchesList(action.caip2, allowed)) {
        // `networks` is the set the agent may touch at all, and it can only name
        // Flare chains. A chain outside it needs the owner to list it by CAIP-2
        // in x402.allowedNetworks; an empty list is not that opt-in (T2-04).
        reasons.push(
          `x402 network ${action.caip2} is not a policy network; list it in x402.allowedNetworks to allow it`,
        );
      }
      // When the challenge lands on a known Flare chain, the global network
      // allowlist applies too.
      if (action.network !== 'unknown' && !this.policy.networks.includes(action.network)) {
        reasons.push(`x402 network ${action.network} is not in the allowed networks list`);
      }
      // A chain that is not a known Flare network is outside the global
      // allowlist, so it can only be paid when the owner named it explicitly.
      // Previously an empty x402.allowedNetworks let it through (T8-3).
      if (action.network === 'unknown' && allowed.length === 0) {
        reasons.push(
          `x402 network ${action.caip2} is not a known Flare network and x402.allowedNetworks does not name it`,
        );
      }
      return;
    }
    if (action.type === 'xrpl_payment') {
      if (!this.policy.xrpl.allowedNetworks.includes(action.xrplNetwork)) {
        reasons.push(`XRPL network ${action.xrplNetwork} is not in xrpl.allowedNetworks`);
      }
    }
  }

  private checkAsset(action: AgentAction, value: ValueSummary, reasons: string[]): void {
    const identifiers = [value.assetKey, value.symbol, value.assetKey.split(':')[1]].filter(
      (entry): entry is string => Boolean(entry),
    );

    for (const blocked of this.policy.assets.blocked) {
      if (identifiers.some((entry) => entry.toLowerCase() === blocked.toLowerCase())) {
        reasons.push(`asset ${blocked} is blocked`);
        return;
      }
    }

    // A blocklist that names assets by symbol cannot be checked against a token
    // whose symbol was not established: the MCP surface never supplies one, so
    // before T2-06 `blocked: [WFLR]` did not stop a WFLR transfer. Fail closed.
    const symbolEntries = this.policy.assets.blocked.filter(isSymbolEntry);
    if (symbolEntries.length > 0 && !value.symbol && movesToken(action)) {
      reasons.push(
        `assets.blocked names ${symbolEntries.join(', ')} by symbol and this token's symbol could not be established`,
      );
      return;
    }

    // Absent means no restriction by asset. A listed allowlist, even an empty
    // one, is the complete set: before T2-07 `allowed: []` meant "anything".
    const allowed = this.policy.assets.allowed;
    if (!allowed) return;
    // Actions that move no asset are not subject to the asset allowlist.
    if (action.type === 'fcc_invoke') return;
    if (BigInt(value.amount) === 0n && !value.nativeValue) return;

    const permitted = identifiers.some((entry) =>
      allowed.some((candidate) => candidate.toLowerCase() === entry.toLowerCase()),
    );
    if (!permitted) {
      reasons.push(
        `asset ${value.symbol ?? value.assetKey} is not in the allowed assets list (${allowed.join(', ')})`,
      );
    }
  }

  private checkRecipient(action: AgentAction, reasons: string[]): void {
    const recipients: string[] = [];
    switch (action.type) {
      case 'native_transfer':
      case 'token_transfer':
        recipients.push(action.recipient);
        break;
      case 'token_approve':
        recipients.push(action.spender);
        break;
      case 'delegated_execute':
        // Value returning to the user it belongs to needs no listing, but an
        // address the owner blocked is blocked in either role.
        if (matchesList(action.grantor, this.policy.recipients.block)) {
          reasons.push(`grantor ${action.grantor} is on the blocked recipients list`);
        }
        if (lower(action.operation.beneficiary) === lower(action.grantor)) return;
        recipients.push(action.operation.beneficiary);
        break;
      case 'xrpl_payment':
        // XRPL destinations are governed by the dedicated xrpl block.
        return;
      case 'x402_payment':
        // x402 recipients are governed by the dedicated x402 block.
        return;
      default:
        return;
    }

    const { block, allow, default: fallback } = this.policy.recipients;
    for (const recipient of recipients) {
      if (matchesList(recipient, block)) {
        reasons.push(`recipient ${recipient} is on the blocked recipients list`);
        continue;
      }
      if (fallback === 'deny' && !matchesList(recipient, allow)) {
        reasons.push(
          `recipient ${recipient} is not on the allowed recipients list and recipients.default is deny`,
        );
      }
    }
  }

  private checkContract(action: AgentAction, reasons: string[]): void {
    let contract: string | undefined;
    let signature: string | undefined;
    let selector: string | undefined;
    let undecodable = false;

    switch (action.type) {
      case 'contract_call':
        contract = action.contract;
        signature = action.signature;
        selector = action.selector;
        undecodable = action.undecodable === true;
        {
          const erc20 = ERC20_VALUE_SELECTORS.get(lower(action.selector));
          if (erc20) {
            reasons.push(
              `contract_call carries ERC-20 ${erc20} calldata; send it as token_transfer or token_approve so asset, recipient and spending limits apply`,
            );
          }
          if (DELEGATED_EXECUTION_SELECTORS.has(lower(action.selector))) {
            reasons.push(
              'contract_call carries a delegated execution; build it with runtime.delegations (actionFromTransaction does this) so the grant, token, recipient and spending limits are checked',
            );
          }
          const fasset = FASSET_VALUE_SELECTORS.get(lower(action.selector));
          if (fasset) {
            reasons.push(
              `contract_call carries FAssets ${fasset} calldata; send it as an FAssets action (actionFromTransaction does this for redeem, redeemAmount and reserveCollateral) so FXRP and the payout address are checked`,
            );
          }
        }
        break;
      case 'vault_deposit':
      case 'vault_withdraw':
      case 'vault_redeem':
        contract = action.vault;
        signature = action.signature;
        selector = action.selector;
        break;
      case 'token_transfer':
      case 'token_approve':
        // ERC-20 movements are governed by the asset and recipient rules; the
        // token contract itself is not a generic call target, so
        // contracts.default does not apply. An address the owner put on
        // contracts.block is still never called (T2-08).
        if (matchesList(action.token, this.policy.contracts.block)) {
          reasons.push(`contract ${action.token} is on the blocked contracts list`);
        }
        return;
      case 'fasset_reserve_collateral':
      case 'fasset_execute_minting':
      case 'fasset_redeem':
        contract = action.assetManager;
        signature = action.signature;
        selector = action.selector;
        break;
      case 'delegated_execute':
        this.checkDelegatedContracts(action, reasons);
        return;
      case 'smart_account_execute':
        contract = action.masterAccountController;
        signature = action.signature;
        selector = action.selector;
        break;
      default:
        return;
    }

    if (!contract) return;

    if (undecodable && !this.policy.contracts.allowUndecodable) {
      reasons.push(
        `calldata could not be decoded to a known function and contracts.allowUndecodable is false`,
      );
    }

    this.checkMethodAllowed(contract, signature, selector, reasons);
  }

  /**
   * `contracts.block`, then `contracts.allow` by contract and method. `prefix`
   * labels the reason, for calls nested inside a Smart Account instruction.
   */
  private checkMethodAllowed(
    contract: string,
    signature: string | undefined,
    selector: string | undefined,
    reasons: string[],
    prefix = '',
  ): void {
    if (matchesList(contract, this.policy.contracts.block)) {
      reasons.push(`${prefix}contract ${contract} is on the blocked contracts list`);
      return;
    }

    if (this.policy.contracts.default === 'allow') return;

    // A `registry` rule only matches once the runtime has resolved it to an
    // address (see resolveRegistryRules); unresolved, it matches nothing.
    const rule = this.policy.contracts.allow.find(
      (entry) =>
        entry.address !== undefined && entry.address.toLowerCase() === contract.toLowerCase(),
    );
    if (!rule) {
      reasons.push(
        `${prefix}contract ${contract} is not in contracts.allow and contracts.default is deny`,
      );
      return;
    }

    const methodAllowed = rule.methods.some((method) => {
      if (method === '*') return true;
      // Solidity names are case-sensitive: `Deposit(uint256)` is a different
      // function with a different selector from `deposit(uint256)`. Before T2-09
      // this compared case-insensitively, so listing one admitted the other.
      if (signature !== undefined && method === signature) return true;
      // Allow listing by raw selector too. Hex, so case does not matter.
      return /^0x[0-9a-fA-F]{8}$/.test(method) && method.toLowerCase() === lower(selector);
    });

    if (!methodAllowed) {
      reasons.push(
        `${prefix}method ${signature ?? selector} is not allowed on contract ${contract} (allowed: ${rule.methods.join(', ')})`,
      );
    }
  }

  private checkGas(context: EvaluationContext, reasons: string[]): void {
    const { gas } = this.policy;
    const simulation = context.simulation;
    if (!simulation) return;

    if (gas.maxGasLimit && simulation.gasEstimate) {
      if (BigInt(simulation.gasEstimate) > BigInt(gas.maxGasLimit)) {
        reasons.push(
          `estimated gas ${simulation.gasEstimate} exceeds gas.maxGasLimit ${gas.maxGasLimit}`,
        );
      }
    }
    if (gas.maxTransactionFeeWei && simulation.effectiveFeeWei) {
      if (BigInt(simulation.effectiveFeeWei) > BigInt(gas.maxTransactionFeeWei)) {
        reasons.push(
          `estimated fee ${simulation.effectiveFeeWei} wei exceeds gas.maxTransactionFeeWei ${gas.maxTransactionFeeWei}`,
        );
      }
    }
  }

  private checkSimulation(
    action: AgentAction,
    context: EvaluationContext,
    reasons: string[],
  ): void {
    if (action.domain !== 'evm') return;
    if (!this.policy.simulation.requireForEvmWrites) return;
    const simulation = context.simulation;
    if (!simulation) {
      reasons.push('simulation is required for EVM writes but no simulation result was supplied');
      return;
    }
    if (simulation.ok) return;

    if (context.overrideSimulationFailure && this.policy.simulation.allowFailureOverride) {
      // The override is itself policy-controlled; record it rather than hiding it.
      return;
    }
    reasons.push(
      `simulation failed: ${simulation.revertReason ?? simulation.error ?? 'unknown reason'}`,
    );
  }

  private checkX402(action: AgentAction, reasons: string[]): void {
    if (action.type !== 'x402_payment') return;
    const rules = this.policy.x402;

    if (!rules.enabled) {
      reasons.push('x402 payments are disabled by policy');
      return;
    }

    if (
      rules.allowedDomains.length > 0 &&
      !matchesDomain(action.domainName, rules.allowedDomains)
    ) {
      reasons.push(
        `x402 endpoint host ${action.domainName} is not in x402.allowedDomains (${rules.allowedDomains.join(', ')})`,
      );
    }
    if (rules.allowedRecipients.length > 0 && !matchesList(action.payTo, rules.allowedRecipients)) {
      reasons.push(`x402 recipient ${action.payTo} is not in x402.allowedRecipients`);
    }
    if (rules.allowedTokens.length > 0 && !matchesList(action.token, rules.allowedTokens)) {
      reasons.push(`x402 token ${action.token} is not in x402.allowedTokens`);
    }
    if (rules.requireFacilitator && !action.facilitator) {
      reasons.push('x402 challenge does not declare a facilitator and policy requires one');
    }
    if (
      rules.allowedFacilitators.length > 0 &&
      (!action.facilitator || !matchesList(action.facilitator, rules.allowedFacilitators))
    ) {
      reasons.push(
        `x402 facilitator ${action.facilitator ?? '(none)'} is not in x402.allowedFacilitators`,
      );
    }

    const now = this.clock.nowSeconds();
    if (action.validUntil <= now) {
      reasons.push(`x402 authorization validity window already expired at ${action.validUntil}`);
    } else if (action.validUntil - now > rules.maxValiditySeconds) {
      reasons.push(
        `x402 validity window of ${action.validUntil - now}s exceeds x402.maxValiditySeconds ${rules.maxValiditySeconds}`,
      );
    }

    const unitCap = rules.maxPaymentUnits[action.token.toLowerCase()];
    if (unitCap && BigInt(action.amount) > BigInt(unitCap)) {
      reasons.push(
        `x402 amount ${action.amount} exceeds x402.maxPaymentUnits for ${action.token} (${unitCap})`,
      );
    }
  }

  private checkXrpl(action: AgentAction, context: EvaluationContext, reasons: string[]): void {
    if (action.type !== 'xrpl_payment') return;
    const rules = this.policy.xrpl;

    if (!rules.enabled) {
      reasons.push('XRPL payments are disabled by policy');
      return;
    }
    if (matchesList(action.destination, rules.blockedDestinations)) {
      reasons.push(`XRPL destination ${action.destination} is blocked`);
    }
    if (
      rules.allowedDestinations.length > 0 &&
      !matchesList(action.destination, rules.allowedDestinations)
    ) {
      reasons.push(`XRPL destination ${action.destination} is not in xrpl.allowedDestinations`);
    }
    if (rules.requireSmartAccountDestination) {
      const providers = context.smartAccountProviderWallets;
      if (!providers || providers.length === 0) {
        reasons.push(
          'xrpl.requireSmartAccountDestination is set but the Smart Account destination (FAssets direct-minting address) is unavailable',
        );
      } else if (!matchesList(action.destination, providers)) {
        reasons.push(
          `XRPL destination ${action.destination} is not the Smart Account destination (FAssets direct-minting address)`,
        );
      }
    }
    this.checkExecutorFees(action, rules.maxExecutorFeeDrops, reasons);
    if (rules.maxAmountXrp) {
      const maxDrops = xrpToDrops(rules.maxAmountXrp);
      if (BigInt(action.amountDrops) > maxDrops) {
        reasons.push(
          `XRPL amount ${action.amountDrops} drops exceeds xrpl.maxAmountXrp ${rules.maxAmountXrp} XRP`,
        );
      }
    }
  }

  /**
   * Bound the executor fee in every Smart Account custom-instruction memo.
   *
   * The header is `opcode | walletId (1) | executorFeeUBA (8, big endian)`. The
   * fee is decoded from the memo bytes that will be signed, so a summary that
   * understates it cannot get it past policy, and a mismatch between the two is
   * itself a denial.
   */
  private checkExecutorFees(
    action: Extract<AgentAction, { type: 'xrpl_payment' }>,
    maxFeeDrops: string,
    reasons: string[],
  ): void {
    const fees: bigint[] = [];
    for (const memo of action.memos ?? []) {
      if (memo.type !== undefined) continue;
      const data = memo.data.replace(/^0x/i, '');
      const opcode = data.slice(0, 2).toUpperCase();
      if (opcode !== 'FE' && opcode !== 'FF') continue;
      if (!/^[0-9a-fA-F]+$/.test(data) || data.length < 20) {
        reasons.push(`Smart Account ${opcode} memo is too short to carry its 10-byte header`);
        continue;
      }
      if (opcode === 'FE' && data.length !== 84) {
        reasons.push(`Smart Account FE memo is ${data.length / 2} bytes; it must be 42`);
      }
      fees.push(BigInt(`0x${data.slice(4, 20)}`));
    }

    const declared = action.smartAccountInstruction?.executorFeeUBA;
    if (declared !== undefined && !fees.some((fee) => fee.toString() === declared)) {
      reasons.push(
        `Smart Account summary declares executor fee ${declared} but no memo carries that fee`,
      );
    }
    for (const fee of fees) {
      if (fee > BigInt(maxFeeDrops)) {
        reasons.push(
          `Smart Account executor fee ${fee} drops exceeds xrpl.maxExecutorFeeDrops ${maxFeeDrops}`,
        );
      }
      if (fee > BigInt(action.amountDrops)) {
        reasons.push(
          `Smart Account executor fee ${fee} drops exceeds the payment amount ${action.amountDrops}`,
        );
      }
    }
  }

  /**
   * Receivers that a protocol call names indirectly.
   *
   * A plain transfer shows its recipient as a field the owner's recipient rules
   * read. Three Flare flows hide the receiver instead: an argument inside
   * calldata (`RewardManager.claim`'s `_recipient`, `WNat.depositTo`), the
   * recipient inside a direct-minting memo, and the XRPL address a redemption
   * pays out to. An agent following a builder's output may never surface them,
   * so they get a stricter rule than `recipients.default`: the receiver must be
   * the agent's own wallet or an address the owner listed. Each receiver is
   * re-derived from the signed bytes here, so a summary cannot understate it.
   */
  private checkProtocolReceivers(
    action: AgentAction,
    context: EvaluationContext,
    reasons: string[],
  ): void {
    const evmReceivers: string[] = [];
    /** Addresses whose holdings the action spends; each must be this agent. */
    const owners: string[] = [];

    if (action.type === 'contract_call') {
      if (action.beneficiaries) evmReceivers.push(...action.beneficiaries);
      if (action.owners) owners.push(...action.owners);
    }

    // ERC-4626: the receiver gets the shares or assets; the owner's are spent.
    // Before C3 a typed vault action never checked either.
    if (
      action.type === 'vault_deposit' ||
      action.type === 'vault_withdraw' ||
      action.type === 'vault_redeem'
    ) {
      evmReceivers.push(action.receiver);
      if (action.type !== 'vault_deposit') {
        if (action.owner === undefined) {
          reasons.push(`${action.type} does not name the owner whose shares it spends`);
        } else {
          owners.push(action.owner);
        }
      }
    }

    // Whoever is nominated to finish an FAssets operation can collect what is
    // attached for it.
    if (
      (action.type === 'fasset_reserve_collateral' || action.type === 'fasset_redeem') &&
      action.executor !== undefined
    ) {
      evmReceivers.push(action.executor);
    }

    if (action.type === 'xrpl_payment') {
      for (const memo of action.memos ?? []) {
        let minting: ReturnType<typeof decodeDirectMintingMemo>;
        try {
          minting = decodeDirectMintingMemo(memo.data);
        } catch (error) {
          reasons.push(error instanceof Error ? error.message : String(error));
          continue;
        }
        if (!minting) continue;
        evmReceivers.push(minting.recipient);
        const declared = action.directMinting?.recipient;
        if (declared !== undefined && declared.toLowerCase() !== minting.recipient.toLowerCase()) {
          reasons.push(
            `direct-minting summary names ${declared} but the memo mints to ${minting.recipient}`,
          );
        }
        const coreVault = context.directMintingPaymentAddress;
        // A fallback address (last read, or pinned) is good enough to apply the
        // Core Vault rules but not to send XRP to: if the vault moved, the XRP
        // would go to an address that no longer mints.
        if (!coreVault || context.coreVaultUnknown === true) {
          reasons.push(
            'payment carries a direct-minting memo but the Core Vault address could not be read; refusing rather than guessing',
          );
        } else if (action.destination !== coreVault) {
          reasons.push(
            `payment carries a direct-minting memo but goes to ${action.destination}, not the Core Vault ${coreVault}`,
          );
        }
      }
      if (action.directMinting && !(action.memos ?? []).some((m) => isDirectMintingMemo(m.data))) {
        reasons.push('direct-minting summary is present but no memo carries a minting reference');
      }
    }

    const self = context.selfEvmAddress?.toLowerCase();
    const { allow, block } = this.policy.recipients;
    for (const receiver of evmReceivers) {
      if (matchesList(receiver, block)) {
        reasons.push(`receiver ${receiver} is on the blocked recipients list`);
        continue;
      }
      if (receiver.toLowerCase() === self) continue;
      if (matchesList(receiver, allow)) continue;
      reasons.push(
        `value would go to ${receiver}, which is neither this agent's wallet nor on recipients.allow`,
      );
    }
    for (const owner of owners) {
      if (self === undefined || owner.toLowerCase() !== self) {
        reasons.push(
          `the call spends the vault shares of ${owner}, which is not this agent's wallet${self === undefined ? ' (this agent’s address is unknown)' : ''}`,
        );
      }
    }

    if (action.type === 'fasset_redeem' && action.redeemerUnderlyingAddress !== undefined) {
      const payout = action.redeemerUnderlyingAddress;
      const rules = this.policy.xrpl;
      if (!isStrictXrplClassicAddress(payout)) {
        // A byte-order mark, a stray character or a bad checksum makes the
        // redemption fail on the XRPL side after the FXRP is burned (C6).
        reasons.push(
          `redemption payout address ${JSON.stringify(payout)} is not a valid classic XRPL address`,
        );
      } else if (matchesList(payout, rules.blockedDestinations)) {
        reasons.push(`redemption payout address ${payout} is blocked`);
      } else if (
        payout !== context.selfXrplAccount &&
        !matchesList(payout, rules.allowedDestinations)
      ) {
        reasons.push(
          `redemption pays out to ${payout}, which is neither this agent's XRPL account nor in xrpl.allowedDestinations`,
        );
      }
    }
  }

  /**
   * Rules for every XRPL payment to the FAssets Core Vault (direct-minting)
   * address, whatever it carries (C1).
   *
   * `DirectMintingFacet._decodeTarget` reads the destination tag before the
   * memo: a tag with a registered minting recipient mints to that recipient and
   * ignores the memo, and a donation tag hands the XRP to the Core Vault. Before
   * C1 a tag with no memo skipped every receiver check and the pause check. Now
   * a tag is refused, minting must be known to be open, and the payment must
   * carry exactly one memo that policy reads: a direct-minting reference, or a
   * Smart Account instruction (governed by `smartAccounts`).
   */
  private checkCoreVaultPayment(
    action: AgentAction,
    context: EvaluationContext,
    reasons: string[],
  ): void {
    if (action.type !== 'xrpl_payment') return;
    const coreVault = context.directMintingPaymentAddress;
    if (context.coreVaultUnknown === true && action.destinationTag !== undefined) {
      reasons.push(
        'the FAssets Core Vault address could not be read, so this tagged payment cannot be ruled out as a Core Vault payment (a tag there mints to the registered recipient of the tag); refusing rather than guessing. Retry when the Flare RPC is reachable',
      );
      return;
    }
    if (!coreVault || action.destination !== coreVault) return;

    if (action.destinationTag !== undefined) {
      reasons.push(
        `payment to the Core Vault ${coreVault} carries destination tag ${action.destinationTag}; FAssets mints to the tag's registered recipient (or keeps the XRP as a donation) and ignores the memo, so a tag to the Core Vault is refused`,
      );
    }
    if (context.directMintingOpen === false) {
      reasons.push(
        'FAssets is under an emergency pause; XRP sent to the Core Vault now could not be minted until it lifts',
      );
    } else if (context.directMintingOpen !== true) {
      reasons.push(
        'payment goes to the Core Vault but whether FAssets minting is open could not be established; refusing rather than guessing',
      );
    }
    const memos = action.memos ?? [];
    const readable =
      memos.length === 1 &&
      memos[0] !== undefined &&
      (isDirectMintingMemo(memos[0].data) || instructionOpcodeOf(memos[0].data) !== undefined);
    if (!readable) {
      reasons.push(
        'a payment to the Core Vault must carry exactly one memo, a direct-minting reference or a Smart Account instruction; without one FAssets mints to an account policy did not check',
      );
    }
  }

  /**
   * Smart Account `0xFE` / `0xFF` memo instructions (C2).
   *
   * An instruction makes the payer's personal account on Flare run arbitrary
   * calls. Before C2 only the XRP amount, destination and executor fee were
   * checked, a bare `0xFE` hash was accepted, and `targets` was never read, so
   * a 1 XRP payment could authorize a call that drains the personal account.
   *
   * Now: denied unless `smartAccounts.allowInstructions`. When allowed, the full
   * operation must be on the action (inline in a `0xFF` memo, or alongside a
   * `0xFE` memo whose hash it must match); its `callData` must decode as
   * `executeUserOp(Call[])`; every call is checked like a contract call from
   * the personal account; and even a clean instruction needs the owner's
   * approval, with the decoded calls in the approval reasons.
   */
  private checkSmartAccountInstructions(
    action: AgentAction,
    context: EvaluationContext,
    reasons: string[],
    approvalReasons: string[],
  ): void {
    if (action.type !== 'xrpl_payment') return;
    const memos = (action.memos ?? []).filter(
      (memo) => instructionOpcodeOf(memo.data) !== undefined,
    );
    if (memos.length === 0) return;
    if (!this.policy.smartAccounts.allowInstructions) {
      reasons.push(
        'payment carries a Smart Account 0xFE/0xFF instruction memo and smartAccounts.allowInstructions is false',
      );
      return;
    }
    const memo = memos[0];
    if (memos.length !== 1 || memo === undefined) {
      reasons.push('payment carries more than one Smart Account instruction memo');
      return;
    }
    const data = memo.data.replace(/^0x/i, '').toLowerCase();
    if (!/^([0-9a-f]{2})+$/.test(data) || data.length < 20) {
      // Also reported by checkExecutorFees for untyped memos; a typed memo is
      // skipped there, so the denial must not depend on it.
      reasons.push('Smart Account instruction memo is not whole-byte hex with a 10-byte header');
      return;
    }
    const opcode = data.slice(0, 2);
    const summary = action.smartAccountInstruction;

    let encoded: Hex;
    if (opcode === 'ff') {
      encoded = `0x${data.slice(20)}`;
      if (summary?.userOperation !== undefined && lower(summary.userOperation) !== encoded) {
        reasons.push('Smart Account summary carries a different user operation from the 0xFF memo');
        return;
      }
    } else {
      if (summary?.userOperation === undefined) {
        reasons.push(
          'Smart Account 0xFE memo commits to a user operation policy cannot see; a bare hash is refused, supply the full userOperation',
        );
        return;
      }
      encoded = lower(summary.userOperation) as Hex;
      if (!/^0x([0-9a-f]{2})*$/.test(encoded) || keccak256(encoded) !== `0x${data.slice(20)}`) {
        reasons.push('the 0xFE memo hash is not the hash of the supplied user operation');
        return;
      }
    }

    let operation: PackedUserOperation;
    let calls: UserOperationCall[];
    try {
      operation = decodePackedUserOperation(encoded);
      calls = decodeUserOperationCalls(operation.callData);
    } catch (error) {
      reasons.push(
        `Smart Account instruction cannot be decoded: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    if (operation.initCode !== '0x') {
      reasons.push('Smart Account user operation carries initCode, which policy cannot evaluate');
    }

    const personal = context.smartAccountPersonalAccount;
    if (!personal) {
      reasons.push(
        "the payer's Smart Account personal account could not be read; refusing rather than guessing who the calls act for",
      );
      return;
    }
    if (
      summary?.personalAccount !== undefined &&
      lower(summary.personalAccount) !== lower(personal)
    ) {
      reasons.push(
        `Smart Account summary names personal account ${summary.personalAccount}, but the payer's is ${personal}`,
      );
    }
    if (lower(operation.sender) !== lower(personal)) {
      reasons.push(
        `user operation sender ${operation.sender} is not the payer's personal account ${personal}`,
      );
    }

    const selves = [personal, context.selfEvmAddress]
      .filter((entry): entry is string => Boolean(entry))
      .map((entry) => entry.toLowerCase());
    calls.forEach((call, index) => this.checkInstructionCall(call, index, selves, reasons));

    const described = describeUserOperationCalls(calls);
    if (summary?.calls !== undefined && !sameJson(summary.calls, described)) {
      reasons.push('Smart Account summary lists different calls from the user operation');
    }
    if (
      summary?.targets !== undefined &&
      !sameJson(
        summary.targets.map((target) => target.toLowerCase()),
        calls.map((call) => call.target.toLowerCase()),
      )
    ) {
      reasons.push('Smart Account summary lists different targets from the user operation');
    }

    const listing =
      described.length === 0
        ? 'no calls'
        : described
            .map(
              (call, index) =>
                `#${index + 1} ${call.target} ${call.function} args [${call.args.join(', ')}] value ${call.value} wei`,
            )
            .join('; ');
    approvalReasons.push(
      `Smart Account instruction: personal account ${personal} would run ${described.length} call(s), always shown to the owner: ${listing}`,
    );
  }

  /** One call inside a Smart Account instruction, made by the personal account. */
  private checkInstructionCall(
    call: UserOperationCall,
    index: number,
    selves: readonly string[],
    reasons: string[],
  ): void {
    const prefix = `instruction call #${index + 1} to ${call.target}: `;
    const { allow, block } = this.policy.recipients;
    const receiver = (address: string, role: string) => {
      if (matchesList(address, block)) {
        reasons.push(`${prefix}${role} ${address} is on the blocked recipients list`);
      } else if (!selves.includes(address.toLowerCase()) && !matchesList(address, allow)) {
        reasons.push(
          `${prefix}${role} ${address} is neither this agent's wallet, its personal account, nor on recipients.allow`,
        );
      }
    };

    if (call.data === '0x') {
      if (matchesList(call.target, this.policy.contracts.block)) {
        reasons.push(`${prefix}contract ${call.target} is on the blocked contracts list`);
      }
      receiver(call.target, 'native value goes to');
      return;
    }
    const decoded = call.data.length >= 10 ? tryDecodeCalldata(call.data) : null;
    if (!decoded) {
      reasons.push(
        `${prefix}calldata could not be decoded to a known function; undecodable calls inside an instruction are always refused`,
      );
      return;
    }
    const selector = call.data.slice(0, 10).toLowerCase();
    this.checkMethodAllowed(call.target, decoded.signature, selector, reasons, prefix);

    const fasset = FASSET_VALUE_SELECTORS.get(selector);
    if (fasset) {
      reasons.push(`${prefix}FAssets ${fasset} is not supported inside an instruction`);
    }
    if (ERC20_VALUE_SELECTORS.has(selector)) {
      const index = selector === '0x23b872dd' ? 1 : 0; // transferFrom(from, to, amount)
      const to = decoded.args[index];
      if (to === undefined) {
        reasons.push(`${prefix}could not read the ERC-20 recipient`);
      } else {
        receiver(to, `${decoded.signature} sends to`);
      }
    }
    let named: ReturnType<typeof receiversOf>;
    try {
      named = receiversOf(call.data);
    } catch (error) {
      reasons.push(`${prefix}${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const beneficiary of named?.beneficiaries ?? []) {
      receiver(beneficiary, 'value goes to');
    }
    for (const owner of named?.owners ?? []) {
      if (!selves.includes(owner.toLowerCase())) {
        reasons.push(`${prefix}spends the vault shares of ${owner}, which is not this agent`);
      }
    }
  }

  /**
   * The delegation contract and the contract it calls, against the same
   * `contracts` rules as a direct call.
   *
   * The delegation contract must be listed even under `contracts.default:
   * allow`: it decides what this signature does with somebody else's tokens, so
   * naming it is the owner's decision, never the agent's. An ERC-20 transfer is
   * governed by the asset and recipient rules, as a `token_transfer` is.
   */
  private checkDelegatedContracts(
    action: Extract<AgentAction, { type: 'delegated_execute' }>,
    reasons: string[],
  ): void {
    const listed = this.policy.contracts.allow.some(
      (rule) => rule.address !== undefined && lower(rule.address) === lower(action.contract),
    );
    if (!listed) {
      reasons.push(
        `delegation contract ${action.contract} is not in contracts.allow; it must be listed even when contracts.default is allow`,
      );
    }
    this.checkMethodAllowed(action.contract, action.signature, action.selector, reasons);
    const { target, signature, selector } = action.operation;
    if (matchesList(action.token, this.policy.contracts.block)) {
      reasons.push(`contract ${action.token} is on the blocked contracts list`);
    }
    if (signature !== TRANSFER_FROM_SIGNATURE) {
      this.checkMethodAllowed(target, signature, selector, reasons, 'delegated operation: ');
    }
  }

  /**
   * The on-chain grant behind a delegated execution.
   *
   * The contract enforces all of this itself; that is what protects the user
   * from this runtime. Checking it here means a signature is never produced for
   * an execution the grant does not cover, and that the fields the other rules
   * just read (token, recipient, target) are the chain's and not the caller's.
   * Runs whatever `simulation.requireForEvmWrites` says.
   */
  private checkDelegation(
    action: AgentAction,
    context: EvaluationContext,
    reasons: string[],
  ): void {
    if (action.type !== 'delegated_execute') return;
    const grant = context.delegation;
    if (!grant) {
      reasons.push(
        `the on-chain grant could not be verified${context.delegationFailure ? `: ${context.delegationFailure}` : ''}; refusing rather than guessing`,
      );
      return;
    }
    const operation = grant.operations[action.operationIndex];
    const same =
      grant.mechanism === action.mechanism &&
      lower(grant.contract) === lower(action.contract) &&
      lower(grant.grantId) === lower(action.grantId) &&
      lower(grant.grantor) === lower(action.grantor) &&
      lower(grant.token) === lower(action.token) &&
      operation !== undefined &&
      lower(operation.target) === lower(action.operation.target) &&
      lower(operation.selector) === lower(action.operation.selector) &&
      operation.signature === action.operation.signature &&
      lower(operation.beneficiary) === lower(action.operation.beneficiary) &&
      operation.minSharesPerAsset === action.operation.minSharesPerAsset;
    if (!same) {
      reasons.push('the action does not describe the grant and operation stored on chain');
      return;
    }

    const self = context.selfEvmAddress;
    if (self === undefined || lower(grant.executor) !== lower(self)) {
      reasons.push(
        `the grant names executor ${grant.executor}, not this agent's wallet${self === undefined ? ' (unknown)' : ` ${self}`}`,
      );
    }
    if (grant.revoked) reasons.push('the user revoked this grant');
    if (grant.blockTimestamp >= grant.expiresAt) {
      reasons.push(`the grant expired at ${grant.expiresAt}`);
    } else if (grant.blockTimestamp < grant.nextExecutionAt) {
      reasons.push(
        `the grant accepts its next execution at ${grant.nextExecutionAt}, and chain time is ${grant.blockTimestamp}`,
      );
    }
    if (action.nonce !== grant.nonce) {
      reasons.push(`grant nonce ${action.nonce} is not current (expected ${grant.nonce})`);
    }
    const amount = BigInt(action.amount);
    if (amount === 0n) reasons.push('a delegated execution must move a non-zero amount');
    if (amount > BigInt(grant.maxPerExecution)) {
      reasons.push(
        `amount ${amount} exceeds the grant's per-execution limit ${grant.maxPerExecution}`,
      );
    }
    if (amount > BigInt(grant.remaining)) {
      reasons.push(`amount ${amount} exceeds the grant's remaining budget ${grant.remaining}`);
    }
  }

  private checkFcc(action: AgentAction, reasons: string[]): void {
    if (action.type !== 'fcc_invoke') return;
    const rules = this.policy.fcc;
    if (!rules.enabled) {
      reasons.push('FCC invocations are disabled by policy');
      return;
    }
    if (
      rules.allowedExtensions.length > 0 &&
      !matchesList(action.extension, rules.allowedExtensions)
    ) {
      reasons.push(`FCC extension ${action.extension} is not in fcc.allowedExtensions`);
    }
    if (
      rules.allowedDomains.length > 0 &&
      !matchesDomain(action.domainName, rules.allowedDomains)
    ) {
      reasons.push(`FCC endpoint host ${action.domainName} is not in fcc.allowedDomains`);
    }
  }

  /**
   * Read every precondition, for every value-moving action, on every call.
   * Nothing is cached: an approval granted while a precondition held is
   * evaluated again when it is used, and denied if the condition has lapsed.
   */
  private async checkPreconditions(action: AgentAction, reasons: string[]): Promise<void> {
    if (this.preconditions.length === 0 || !movesValue(action)) return;
    const reader = this.preconditionReader;
    if (reader === undefined) {
      // The constructor refuses this state; deny rather than rely on that alone.
      reasons.push('preconditions are configured but no chain reader is available');
      return;
    }
    const results = await Promise.all(
      this.preconditions.map((precondition) => checkPrecondition(precondition, reader)),
    );
    for (const reason of results) {
      if (reason !== undefined) reasons.push(reason);
    }
  }

  private async resolvePrice(action: AgentAction, value: ValueSummary): Promise<string | null> {
    if (action.type === 'fcc_invoke') return '0';
    if (BigInt(value.amount) === 0n) return '0';
    // A token whose decimals were not established cannot be valued.
    if (value.decimals === undefined) return null;
    return this.priceResolver.resolveUsd({
      assetKey: value.assetKey,
      symbol: value.symbol,
      decimals: value.decimals,
      amount: value.amount,
    });
  }

  /**
   * Apply the per-transaction ceiling to native value attached to an action
   * whose primary asset is something else (B3-05).
   */
  private checkNativeValueLimits(
    action: AgentAction,
    nativeAmount: string,
    nativeUsdAmount: string | null,
    reasons: string[],
  ): void {
    if (BigInt(nativeAmount) === 0n) return;
    const perTransactionUsd = this.policy.spending.perTransactionUsd;
    if (!perTransactionUsd) return;

    if (nativeUsdAmount === null) {
      reasons.push(
        'spending.perTransactionUsd is configured but no USD price could be resolved for the native collateral attached to this action',
      );
      return;
    }
    if (usdToMicros(nativeUsdAmount) > usdToMicros(perTransactionUsd)) {
      reasons.push(
        `attached native value $${nativeUsdAmount} exceeds spending.perTransactionUsd $${perTransactionUsd}`,
      );
    }
    void action;
  }

  private checkPerTransactionLimits(
    value: ValueSummary,
    usdAmount: string | null,
    reasons: string[],
  ): void {
    const perTransactionUsd = this.policy.spending.perTransactionUsd;
    if (perTransactionUsd && BigInt(value.amount) > 0n) {
      if (usdAmount === null) {
        reasons.push(
          `spending.perTransactionUsd is configured but no USD price could be resolved for ${value.symbol ?? value.assetKey}`,
        );
      } else if (usdToMicros(usdAmount) > usdToMicros(perTransactionUsd)) {
        reasons.push(
          `transaction value $${usdAmount} exceeds spending.perTransactionUsd $${perTransactionUsd}`,
        );
      }
    }

    // Policy keys are folded to lowercase at parse time (T2-03).
    const assetLimits = this.policy.spending.perAsset[value.assetKey.toLowerCase()];
    if (assetLimits?.perTransactionUnits) {
      if (BigInt(value.amount) > BigInt(assetLimits.perTransactionUnits)) {
        reasons.push(
          `amount ${value.amount} exceeds spending.perAsset["${value.assetKey}"].perTransactionUnits ${assetLimits.perTransactionUnits}`,
        );
      }
    }
  }

  /** x402-specific per-transaction USD cap, applied on top of the global one. */
  private checkX402PerPaymentUsd(
    action: AgentAction,
    usdAmount: string | null,
    reasons: string[],
  ): void {
    if (action.type !== 'x402_payment') return;
    const cap = this.policy.x402.maxPaymentUsd;
    if (!cap) return;
    if (usdAmount === null) {
      reasons.push(
        'x402.maxPaymentUsd is configured but no USD price could be resolved for the payment token',
      );
      return;
    }
    if (usdToMicros(usdAmount) > usdToMicros(cap)) {
      reasons.push(`x402 payment $${usdAmount} exceeds x402.maxPaymentUsd $${cap}`);
    }
  }

  private collectApprovalReasons(
    action: AgentAction,
    value: ValueSummary,
    usdAmount: string | null,
    approvalReasons: string[],
  ): void {
    const rules = this.policy.approval;

    if (matchesList(action.type, rules.requireForActionTypes)) {
      approvalReasons.push(`action type ${action.type} always requires owner approval`);
    }

    if (rules.requiredAboveUsd && BigInt(value.amount) > 0n) {
      if (usdAmount === null) {
        if (rules.requireWhenUnpriced) {
          approvalReasons.push(
            `no USD price could be resolved for ${value.symbol ?? value.assetKey}; approval.requireWhenUnpriced is set`,
          );
        }
      } else if (usdToMicros(usdAmount) > usdToMicros(rules.requiredAboveUsd)) {
        approvalReasons.push(
          `value $${usdAmount} is above the approval threshold of $${rules.requiredAboveUsd}`,
        );
      }
    }

    const unitThreshold = rules.requiredAboveUnits[value.assetKey.toLowerCase()];
    if (unitThreshold && BigInt(value.amount) > BigInt(unitThreshold)) {
      approvalReasons.push(
        `amount ${value.amount} is above the approval threshold of ${unitThreshold} base units for ${value.assetKey}`,
      );
    }
  }

  private buildWindows(action: AgentAction): SpendLimitWindow[] {
    const windows: SpendLimitWindow[] = [];
    const { spending, rateLimits } = this.policy;

    if (spending.dailyUsd) {
      windows.push({ windowMs: DAY_MS, maxUsd: spending.dailyUsd, label: 'spending.dailyUsd' });
    }
    if (spending.totalUsd) {
      windows.push({ windowMs: null, maxUsd: spending.totalUsd, label: 'spending.totalUsd' });
    }
    for (const limit of rateLimits) {
      windows.push({
        windowMs: limit.windowMinutes * 60 * 1000,
        maxCount: limit.maxActions,
        maxUsd: limit.maxUsd,
        label: `rateLimit(${limit.windowMinutes}m)`,
      });
    }
    if (action.type === 'x402_payment' && this.policy.x402.dailyUsd) {
      windows.push({
        windowMs: DAY_MS,
        maxUsd: this.policy.x402.dailyUsd,
        label: 'x402.dailyUsd',
      });
    }
    return windows;
  }

  /** Asset windows for a network's native coin, for attached-value reservations. */
  nativeAssetWindows(network: string): SpendLimitWindow[] {
    return this.buildAssetWindows(assetKeyFor(network));
  }

  private buildAssetWindows(assetKey: string): SpendLimitWindow[] {
    const windows: SpendLimitWindow[] = [];
    const limits = this.policy.spending.perAsset[assetKey.toLowerCase()];
    if (limits?.dailyUnits) {
      windows.push({
        windowMs: DAY_MS,
        maxUnits: limits.dailyUnits,
        label: `spending.perAsset["${assetKey}"].dailyUnits`,
      });
    }
    if (limits?.totalUnits) {
      windows.push({
        windowMs: null,
        maxUnits: limits.totalUnits,
        label: `spending.perAsset["${assetKey}"].totalUnits`,
      });
    }
    if (assetKey === 'xrpl:XRP' && this.policy.xrpl.dailyAmountXrp) {
      windows.push({
        windowMs: DAY_MS,
        maxUnits: xrpToDrops(this.policy.xrpl.dailyAmountXrp).toString(),
        label: 'xrpl.dailyAmountXrp',
      });
    }
    return windows;
  }
}

/** `fe` or `ff` when the memo payload is a Smart Account custom instruction. */
function instructionOpcodeOf(data: string): 'fe' | 'ff' | undefined {
  const opcode = data.replace(/^0x/i, '').slice(0, 2).toLowerCase();
  return opcode === 'fe' || opcode === 'ff' ? opcode : undefined;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The amount argument of raw ERC-4626 `deposit` / `mint` / `withdraw` /
 * `redeem` calldata, decided by selector and decoded with the built-in ABI.
 */
function erc4626AmountOf(data: Hex): string | undefined {
  const selector = data.slice(0, 10).toLowerCase();
  if (!ERC4626_VALUE_SELECTORS.has(selector)) return undefined;
  const decoded = tryDecodeCalldata(data);
  // Undecodable: the zero placeholder keeps it unpriced; the call is refused
  // elsewhere (receiversOf throws for malformed receiver calldata).
  return decoded?.args[0] ?? '0';
}

function isDirectMintingMemo(data: string): boolean {
  try {
    return decodeDirectMintingMemo(data) !== undefined;
  } catch {
    return false;
  }
}
