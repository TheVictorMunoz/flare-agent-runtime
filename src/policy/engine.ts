/**
 * The policy engine.
 *
 * Deterministic, synchronous in its decision logic, and completely independent
 * of any language model. It reads a normalized action and the owner's policy and
 * returns exactly one of ALLOW, DENY or REQUIRE_APPROVAL, plus the spend windows
 * the caller must reserve against before signing.
 *
 * The engine never signs, never broadcasts and never mutates policy.
 */

import { actionHash } from '../actions/hash.js';
import { movesValue, riskClassOf, type AgentAction } from '../actions/types.js';
import type { Clock } from '../core/clock.js';
import type { Hex, PolicyDecision, RiskClass } from '../core/types.js';
import type { SpendLimitWindow } from '../persistence/types.js';
import { usdToMicros } from '../persistence/accounting.js';
import { assetKeyFor, type PriceResolver } from './price.js';
import type { Policy } from './schema.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SimulationSummary {
  ok: boolean;
  gasEstimate?: string;
  effectiveFeeWei?: string;
  revertReason?: string;
  error?: string;
}

export interface EvaluationContext {
  /** Registered Smart Account XRPL provider wallets, read from chain. Used when
   * `xrpl.requireSmartAccountDestination` is set. */
  smartAccountProviderWallets?: readonly string[];
  /** Simulation result, when the caller already ran one. */
  simulation?: SimulationSummary;
  /** Caller explicitly asked to execute despite a failed simulation. */
  overrideSimulationFailure?: boolean;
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
  decimals: number;
  symbol?: string | undefined;
  /** Extra native value attached alongside the primary asset. */
  nativeValue?: string;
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

/** Value an action moves, for accounting and per-asset limits. */
export function valueOf(action: AgentAction): ValueSummary {
  switch (action.type) {
    case 'native_transfer':
      return { assetKey: assetKeyFor(action.network), amount: action.amount, decimals: 18 };
    case 'token_transfer':
    case 'token_approve':
      return {
        assetKey: assetKeyFor(action.network, action.token),
        amount: action.amount,
        decimals: action.decimals ?? 18,
        symbol: action.symbol,
      };
    case 'contract_call':
      return { assetKey: assetKeyFor(action.network), amount: action.value, decimals: 18 };
    case 'vault_deposit':
    case 'vault_withdraw':
    case 'vault_redeem':
      return {
        assetKey: assetKeyFor(action.network, action.asset ?? action.vault),
        amount: action.amount,
        decimals: 18,
      };
    case 'x402_payment':
      return {
        assetKey: assetKeyFor(action.network, action.token),
        amount: action.amount,
        decimals: action.decimals ?? 6,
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
      return { assetKey: assetKeyFor(action.network), amount: action.value, decimals: 18 };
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
  constructor(
    private readonly policy: Policy,
    private readonly priceResolver: PriceResolver,
    private readonly clock: Clock,
  ) {}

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
      gas: this.policy.gas,
      x402: this.policy.x402,
      xrpl: this.policy.xrpl,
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
    this.checkFcc(action, reasons);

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

    const allowed = this.policy.assets.allowed;
    if (!allowed || allowed.length === 0) return;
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
        // token contract itself is not a generic call target.
        return;
      case 'fasset_reserve_collateral':
      case 'fasset_execute_minting':
      case 'fasset_redeem':
        contract = action.assetManager;
        signature = action.signature;
        selector = action.selector;
        break;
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

    if (matchesList(contract, this.policy.contracts.block)) {
      reasons.push(`contract ${contract} is on the blocked contracts list`);
      return;
    }

    if (this.policy.contracts.default === 'allow') return;

    const rule = this.policy.contracts.allow.find(
      (entry) => entry.address.toLowerCase() === contract.toLowerCase(),
    );
    if (!rule) {
      reasons.push(`contract ${contract} is not in contracts.allow and contracts.default is deny`);
      return;
    }

    const methodAllowed = rule.methods.some((method) => {
      if (method === '*') return true;
      if (method.toLowerCase() === lower(signature)) return true;
      // Allow listing by raw selector too.
      return method.toLowerCase() === lower(selector);
    });

    if (!methodAllowed) {
      reasons.push(
        `method ${signature ?? selector} is not allowed on contract ${contract} (allowed: ${rule.methods.join(', ')})`,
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
          'xrpl.requireSmartAccountDestination is set but the registered provider wallet list is unavailable',
        );
      } else if (!matchesList(action.destination, providers)) {
        reasons.push(
          `XRPL destination ${action.destination} is not a registered Smart Account provider wallet`,
        );
      }
    }
    this.checkExecutorFees(action, rules.maxExecutorFeeDrops, reasons);
    if (rules.maxAmountXrp) {
      const maxDrops = BigInt(Math.round(Number(rules.maxAmountXrp) * 1_000_000));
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

  private async resolvePrice(action: AgentAction, value: ValueSummary): Promise<string | null> {
    if (action.type === 'fcc_invoke') return '0';
    if (BigInt(value.amount) === 0n) return '0';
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

    const assetLimits = this.policy.spending.perAsset[value.assetKey];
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

    const unitThreshold = rules.requiredAboveUnits[value.assetKey];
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
    const limits = this.policy.spending.perAsset[assetKey];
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
        maxUnits: BigInt(
          Math.round(Number(this.policy.xrpl.dailyAmountXrp) * 1_000_000),
        ).toString(),
        label: 'xrpl.dailyAmountXrp',
      });
    }
    return windows;
  }
}
