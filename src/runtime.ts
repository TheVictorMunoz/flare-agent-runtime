/**
 * Runtime assembly.
 *
 * `createFlareAgentRuntime` wires the pieces together and exposes two clearly
 * separated surfaces:
 *
 *   runtime.*        capabilities an agent may use
 *   runtime.owner.*  capabilities only the owner may use (approve, reject)
 *
 * The MCP server exposes the first and never the second.
 */

import { ERC20_ABI, ERC4626_ABI, normalizeAction, type ActionInput } from './actions/normalize.js';
import { assertActionConsistent, fassetExecutorOf } from './actions/verify.js';
import { parseUnsignedTransaction, parseXrplPaymentPlan } from './actions/prepared.js';
import { actionHash } from './actions/hash.js';
import {
  type FAssetAction,
  isEvmAction,
  movesValue,
  type AgentAction,
  type EvmAction,
  type VaultAction,
} from './actions/types.js';
import { readRedeemerUnderlyingAddress } from './fassets/underlying-address.js';
import { AuditLog } from './core/audit.js';
import { systemClock, type Clock } from './core/clock.js';
import { redactString, registerSensitiveEndpoint } from './core/redact.js';
import {
  ConfigurationError,
  SignerUnavailableError,
  UnsupportedActionError,
} from './core/errors.js';
import { createLogger, silentLogger, type Logger } from './core/logger.js';
import type { Address, Hex, JsonObject } from './core/types.js';
import { Delegations } from './delegation/index.js';
import {
  DELEGATED_EXECUTION_SELECTORS,
  type DelegationState,
  type TrustedDelegationContract,
} from './delegation/mechanism.js';
import { FAssets } from './fassets/index.js';
import { ASSET_MANAGER_ABI } from './fassets/abi.js';
import { decodeDirectMintingMemo } from './fassets/direct-minting.js';
import { ASSET_MANAGER_BUILDER_ABI } from './flare/protocol-abi.js';
import { FccAdapter, createFccTool, type FccAdapterOptions } from './fcc/adapter.js';
import {
  createPublicClient,
  decodeFunctionData,
  getAddress,
  http,
  parseAbi,
  toFunctionSelector,
  toFunctionSignature,
  type Abi,
} from 'viem';
import {
  FLARE_NETWORKS,
  chainIdFor,
  isFlareNetworkName,
  networkConfig,
  resolveRpcUrl,
  type FlareNetworkName,
} from './flare/chains.js';
import { FlareClient } from './flare/client.js';
import { FlareExecutor, type EvmExecutionResult } from './flare/executor.js';
import { DEFAULT_FTSO_FEEDS } from './flare/ftso.js';
import { openStore, type Store, type StoreConfig } from './persistence/index.js';
import type { SpendRecord } from './persistence/types.js';
import { ApprovalManager } from './policy/approvals.js';
import {
  PolicyEngine,
  type Evaluation,
  type EvaluationContext,
  type SimulationSummary,
} from './policy/engine.js';
import { loadPolicy, type PolicySource } from './policy/load.js';
import type { PreconditionReader } from './policy/preconditions.js';
import { resolveRegistryRules } from './policy/registry-rules.js';
import {
  ChainedPriceResolver,
  DEFAULT_STABLECOIN_PRICES,
  FtsoPriceResolver,
  NullPriceResolver,
  StaticPriceResolver,
  type PriceResolver,
} from './policy/price.js';
import type { Policy } from './policy/schema.js';
import { ProofRailsClient } from './proofrails/client.js';
import { EvidenceVerifier } from './proofrails/verify.js';
import type { EvidenceVerification, VerifyReceiptOptions } from './proofrails/types.js';
import { DevEvmSigner } from './signers/evm-dev.js';
import { DevXrplSigner } from './signers/xrpl-dev.js';
import type { EvmSigner, XrplSigner } from './signers/types.js';
import { SmartAccounts } from './smart-accounts/index.js';
import {
  ToolRegistry,
  movesValueByRisk,
  type RegisteredTool,
  type ToolContext,
} from './tools/registry.js';
import { AgentWallet, type AuthorizationGrant } from './wallet/agent-wallet.js';
import { WorkflowEngine } from './workflow/engine.js';
import { X402Client } from './x402/client.js';
import { XrplClient, type XrplNetwork } from './xrpl/client.js';

/** EIP-3009 view: true once `(authorizer, nonce)` has been used on chain. */
const ERC20_METADATA_ABI = parseAbi([
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);

const EIP3009_STATE_ABI = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
]);

/** What `runtime.reconcile()` did with one open spend record. */
export interface ReconcileOutcome {
  spendId: string;
  idempotencyKey: string;
  /**
   * `in_progress`: the record never reached the signer (or, for XRPL,
   * submission) but is younger than the lease, so an execution may still be
   * running. It is left open; run reconcile again after the lease.
   */
  outcome: 'confirmed' | 'released' | 'rebroadcast' | 'unknown' | 'in_progress';
  transactionHash?: string;
  detail: string;
}

/**
 * How long `reconcile()` treats a reservation that has not reached the signer
 * as possibly still in flight. An execution waits on nonce, fee and autofill
 * RPCs between `authorize()` and signing; releasing its hold during that wait
 * let a second action spend the same budget (D1).
 */
export const DEFAULT_RECONCILE_LEASE_MS = 10 * 60_000;

export interface ReconcileOptions {
  /**
   * Leave never-signed reservations younger than this open, reported as
   * `in_progress`. Defaults to {@link DEFAULT_RECONCILE_LEASE_MS}. Lower it only
   * when no execution can be running against the same store.
   */
  inFlightLeaseMs?: number;
}

export interface CreateRuntimeOptions {
  /** Flare network for EVM operations. Defaults to `coston2`. */
  network?: FlareNetworkName;
  rpcUrl?: string;
  /** Policy file path or literal policy object. Required. */
  policy: PolicySource;
  evmSigner?: EvmSigner;
  xrplSigner?: XrplSigner;
  /** Persistence. Defaults to a SQLite file under `.flare-agent/`. */
  store?: StoreConfig;
  /** Price resolution. Defaults to FTSO plus a USD-stablecoin pin. */
  priceResolver?: PriceResolver;
  /** Static USD prices merged into the default resolver chain. */
  staticPrices?: Record<string, string>;
  delegation?: {
    /**
     * Delegation contracts to accept, instead of the LoopDelegation build shipped
     * with this package at its fixed address. List one only if you know both its
     * source and the transaction that created it.
     */
    trustedContracts?: readonly TrustedDelegationContract[];
  };
  /**
   * Decimals of x402 tokens the runtime cannot read on chain, keyed by address.
   * A payment whose decimals are unknown is unpriced, so USD caps deny it.
   */
  tokenDecimals?: Record<string, number>;
  proofrails?: {
    enabled?: boolean;
    baseUrl?: string;
    apiKey?: string;
  };
  xrpl?: {
    network?: XrplNetwork;
    endpoint?: string;
  };
  logger?: Logger;
  logLevel?: 'debug' | 'info' | 'warn' | 'error' | 'silent';
  clock?: Clock;
  fetchImpl?: typeof fetch;
}

export interface ExecuteOptions extends EvaluationContext {
  idempotencyKey?: string;
  approvalId?: string;
  taskId?: string;
  waitForReceipt?: boolean;
  timeoutMs?: number;
  /** Skip simulation. Only honoured when policy allows it. */
  skipSimulation?: boolean;
}

export interface ExecuteResult {
  actionId: string;
  actionHash: Hex;
  decision: Evaluation['decision'];
  transactionHash?: string;
  status: string;
  explorerUrl?: string;
  simulation?: SimulationSummary;
  receipt?: JsonObject;
  usdValue?: string | null;
}

export interface PrepareResult {
  action: AgentAction;
  actionHash: Hex;
  /** The transaction that would be sent, for EVM actions. */
  transaction?: { to: Address; data: Hex; value: string; chainId: number; from: Address };
}

/** Everything the runtime exposes. */
export class FlareAgentRuntime {
  readonly network: FlareNetworkName;
  readonly flare: FlareClient;
  readonly executor: FlareExecutor;
  readonly wallet: AgentWallet;
  readonly policyEngine: PolicyEngine;
  readonly store: Store;
  readonly audit: AuditLog;
  readonly tools: ToolRegistry;
  readonly workflows: WorkflowEngine;
  readonly x402: X402Client;
  readonly smartAccounts: SmartAccounts;
  readonly fassets: FAssets;
  /** Execution under a user's on-chain delegation. */
  readonly delegations: Delegations;
  readonly logger: Logger;
  readonly clock: Clock;

  /** Present only when ProofRails is enabled. */
  readonly proofrails: ProofRailsClient | undefined;
  private readonly evidenceVerifier: EvidenceVerifier | undefined;

  private readonly approvalManager: ApprovalManager;
  private readonly policy: Policy;
  private readonly xrplOptions: { network: XrplNetwork; endpoint?: string };
  private xrplClientInstance: XrplClient | undefined;
  private readonly fccAdapters = new Map<string, FccAdapter>();
  /** Threaded into adapters created later, so a test transport covers them too. */
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(parts: {
    network: FlareNetworkName;
    flare: FlareClient;
    executor: FlareExecutor;
    wallet: AgentWallet;
    policyEngine: PolicyEngine;
    approvalManager: ApprovalManager;
    policy: Policy;
    store: Store;
    audit: AuditLog;
    tools: ToolRegistry;
    workflows: WorkflowEngine;
    x402: X402Client;
    smartAccounts: SmartAccounts;
    fassets: FAssets;
    delegations: Delegations;
    proofrails: ProofRailsClient | undefined;
    evidenceVerifier: EvidenceVerifier | undefined;
    xrplOptions: { network: XrplNetwork; endpoint?: string };
    logger: Logger;
    clock: Clock;
    fetchImpl?: typeof fetch | undefined;
  }) {
    this.network = parts.network;
    this.flare = parts.flare;
    this.executor = parts.executor;
    this.wallet = parts.wallet;
    this.policyEngine = parts.policyEngine;
    this.approvalManager = parts.approvalManager;
    this.policy = parts.policy;
    this.store = parts.store;
    this.audit = parts.audit;
    this.tools = parts.tools;
    this.workflows = parts.workflows;
    this.x402 = parts.x402;
    this.smartAccounts = parts.smartAccounts;
    this.fassets = parts.fassets;
    this.delegations = parts.delegations;
    this.proofrails = parts.proofrails;
    this.evidenceVerifier = parts.evidenceVerifier;
    this.xrplOptions = parts.xrplOptions;
    this.logger = parts.logger;
    this.clock = parts.clock;
    this.fetchImpl = parts.fetchImpl;
  }

  /** Owner-only surface. Never exposed through the agent MCP server. */
  get owner(): {
    approvals: {
      list: ApprovalManager['list'];
      get: ApprovalManager['get'];
      approve: ApprovalManager['approve'];
      reject: ApprovalManager['reject'];
    };
    policy: () => Policy;
  } {
    return {
      approvals: {
        list: this.approvalManager.list.bind(this.approvalManager),
        get: this.approvalManager.get.bind(this.approvalManager),
        approve: this.approvalManager.approve.bind(this.approvalManager),
        reject: this.approvalManager.reject.bind(this.approvalManager),
      },
      policy: () => this.policy,
    };
  }

  /** Read-only approval visibility, safe for an agent. */
  get approvals(): { list: ApprovalManager['list']; get: ApprovalManager['get'] } {
    return {
      list: this.approvalManager.list.bind(this.approvalManager),
      get: this.approvalManager.get.bind(this.approvalManager),
    };
  }

  /** Owner-visible limits. Read-only; an agent cannot change these. */
  effectiveLimits(): Record<string, unknown> {
    return this.policyEngine.effectiveLimits();
  }

  /** The XRPL network this runtime targets. Config only; no RPC read. */
  get xrplNetwork(): XrplNetwork {
    return this.xrplOptions.network;
  }

  async status(): Promise<JsonObject> {
    const info = await this.flare.networkInfo();
    const evmAddress = await this.wallet.evmAddress();
    const xrplAddress = await this.wallet.xrplAddress();
    return {
      network: info as unknown as JsonObject,
      signers: this.wallet.signerInfo() as unknown as JsonObject,
      evmAddress: evmAddress ?? null,
      xrplAddress: xrplAddress ?? null,
      store: this.store.kind,
      proofrails: this.proofrails ? this.proofrails.baseUrl : null,
      xrplNetwork: this.xrplOptions.network,
      tools: this.tools.size,
      policyAgent: this.policy.agent.name,
      policyExpiresAt: this.policy.agent.expiresAt ?? null,
      // Writes that reached the ledger of record but never settled, for example
      // after a crash. An agent reads this before deciding to retry.
      openActions: (await this.wallet.outstandingSignedActions()).map((record) => ({
        idempotencyKey: record.idempotencyKey,
        actionType: record.actionType,
        state: record.state,
        transactionHash: record.txHash ?? null,
        createdAt: record.createdAt,
      })),
    };
  }

  /** Normalize input into an action without touching the network. */
  prepare(input: ActionInput | AgentAction): AgentAction {
    if ('domain' in input) return input;
    return normalizeAction(input);
  }

  /**
   * Normalize, then establish token decimals and symbol from the chain.
   *
   * Policy values an ERC-20 movement from its decimals, and an agent cannot be
   * trusted to state them: the MCP surface does not even accept them. Before
   * T2-02 a missing value was assumed to be 18, which priced a 6-decimal
   * stablecoin 10^12 too low and let it past every USD limit. The chain is
   * authoritative and overrides anything the caller supplied. A token on
   * another network, or one whose decimals() cannot be read, is left without
   * decimals and the engine treats it as unpriced.
   */
  async prepareForPolicy(input: ActionInput | AgentAction): Promise<AgentAction> {
    let action = this.prepare(input);
    if (action.type === 'contract_call') {
      action = this.vaultActionFromCall(action) ?? action;
    }
    if (
      action.type === 'vault_deposit' ||
      action.type === 'vault_withdraw' ||
      action.type === 'vault_redeem'
    ) {
      return this.withVaultMetadata(action);
    }
    if (
      action.type === 'fasset_reserve_collateral' ||
      action.type === 'fasset_execute_minting' ||
      action.type === 'fasset_redeem'
    ) {
      return this.withFAssetSettings(action);
    }
    if (
      action.type !== 'token_transfer' &&
      action.type !== 'token_approve' &&
      action.type !== 'delegated_execute'
    ) {
      return action;
    }
    // Whatever the caller stated goes first, so a failed read leaves the token
    // unpriced and unnamed instead of as the caller described it.
    const { decimals: _decimals, symbol: _symbol, ...stripped } = action;
    if (action.network !== this.network) return stripped;
    const metadata = await this.flare.readTokenPolicyMetadata(action.token);
    if (!metadata) return stripped;
    return {
      ...stripped,
      decimals: metadata.decimals,
      ...(metadata.symbol ? { symbol: metadata.symbol } : {}),
    };
  }

  /**
   * `prepareForPolicy`, then refuse what could not be signed anyway, so that
   * `evaluate` never answers ALLOW to it.
   *
   * An EVM action for another network is refused: every fact policy relies on is
   * read from this runtime's network, and a signature for the other one would
   * still be valid there.
   */
  private async checkedAction(input: ActionInput | AgentAction): Promise<AgentAction> {
    const action = await this.prepareForPolicy(input);
    if (action.domain === 'evm' && action.network !== this.network) {
      throw new UnsupportedActionError(
        `this runtime is connected to ${this.network}, not ${action.network}; create a runtime for ${action.network}`,
        { network: action.network },
      );
    }
    if (action.type === 'smart_account_execute') {
      const controller = await this.smartAccounts.controllerAddress();
      if (action.masterAccountController.toLowerCase() !== controller.toLowerCase()) {
        throw new UnsupportedActionError(
          `${action.masterAccountController} is not the MasterAccountController of ${this.network} (${controller})`,
        );
      }
    }
    assertActionConsistent(action);
    return action;
  }

  /**
   * FXRP, the AssetManager and the lot size come from chain. The calldata of a
   * lot-based call carries lots only, so a stated `amount` could otherwise be
   * smaller than what the lots are worth, under every FXRP limit.
   */
  private async withFAssetSettings(action: FAssetAction): Promise<FAssetAction> {
    if (action.network !== this.network) return action;
    const settings = await this.fassets.getSettings();
    if (action.assetManager.toLowerCase() !== settings.assetManager.toLowerCase()) {
      throw new UnsupportedActionError(
        `${action.assetManager} is not the FXRP AssetManager of ${this.network} (${settings.assetManager})`,
      );
    }
    const byLots =
      action.type !== 'fasset_execute_minting' &&
      action.selector.toLowerCase() !== REDEEM_AMOUNT_SELECTOR;
    return {
      ...action,
      fAsset: settings.fAsset,
      ...(byLots ? { amount: (BigInt(action.lots) * BigInt(settings.lotSizeUBA)).toString() } : {}),
    };
  }

  /**
   * Raw ERC-4626 calldata on a vault the owner listed in `contracts.allow`
   * becomes a typed vault action, which policy can price from the vault's
   * asset (C3). On any other contract it stays a `contract_call`: the engine
   * still checks its receiver and owner, but treats its value as unpriced, so
   * USD limits fail closed. Only listed vaults are trusted to report their own
   * asset. `mint` stays a contract call; it is denominated in shares.
   */
  private vaultActionFromCall(
    action: Extract<AgentAction, { type: 'contract_call' }>,
  ): VaultAction | undefined {
    if (action.network !== this.network || action.value !== '0') return undefined;
    const listed = this.policy.contracts.allow.some(
      (rule) => rule.address?.toLowerCase() === action.contract.toLowerCase(),
    );
    if (!listed) return undefined;
    const selector = action.selector.toLowerCase();
    const kind = VAULT_SELECTORS.get(selector);
    if (!kind) return undefined;
    let decoded: { functionName: string; args: readonly unknown[] };
    try {
      decoded = decodeFunctionData({ abi: ERC4626_ABI, data: action.data }) as typeof decoded;
    } catch {
      return undefined;
    }
    const [amount, receiver, owner] = decoded.args as [bigint, Address, Address | undefined];
    return {
      type: kind,
      domain: 'evm',
      network: action.network,
      chainId: action.chainId,
      vault: action.contract,
      amount: amount.toString(),
      receiver,
      ...(kind !== 'vault_deposit' && owner ? { owner } : {}),
      signature: action.signature,
      selector: action.selector,
      data: action.data,
      ...(action.from ? { from: action.from } : {}),
      ...(action.taskId ? { taskId: action.taskId } : {}),
      ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
    };
  }

  /**
   * The vault's asset and that asset's decimals, read from chain and
   * overriding anything the caller stated. Unreadable means unpriced.
   */
  private async withVaultMetadata(action: VaultAction): Promise<VaultAction> {
    const { asset: _asset, decimals: _decimals, ...rest } = action;
    if (action.network !== this.network) return rest;
    let asset: Address;
    try {
      asset = (await this.flare.publicClient.readContract({
        address: action.vault,
        abi: ERC4626_ABI,
        functionName: 'asset',
      })) as Address;
    } catch {
      return rest;
    }
    const metadata = await this.flare.readTokenPolicyMetadata(asset).catch(() => undefined);
    return {
      ...rest,
      asset,
      ...(metadata && action.type !== 'vault_redeem' ? { decimals: metadata.decimals } : {}),
    };
  }

  /** Normalize, and for EVM actions also report the transaction that would be sent. */
  async prepareDetailed(input: ActionInput | AgentAction): Promise<PrepareResult> {
    const action = await this.prepareForPolicy(input);
    if (!isEvmAction(action)) {
      return { action, actionHash: actionHash(action) };
    }
    const from = await this.requireEvmAddress(action);
    const prepared = await this.executor.prepare(action, from);
    return {
      action,
      actionHash: actionHash(action),
      transaction: {
        to: prepared.to,
        data: prepared.data,
        value: prepared.value.toString(),
        chainId: prepared.chainId,
        from: prepared.from,
      },
    };
  }

  /** Static-call an EVM action. Never signs. */
  async simulate(input: ActionInput | AgentAction): Promise<SimulationSummary> {
    const action = this.prepare(input);
    if (!isEvmAction(action)) {
      throw new UnsupportedActionError(
        `simulate() applies to EVM actions; ${action.type} settles on ${action.domain}`,
        { actionType: action.type },
      );
    }
    const from = await this.requireEvmAddress(action);
    return this.executor.simulate(action, from);
  }

  /** Evaluate policy without reserving, signing or sending. */
  async evaluate(
    input: ActionInput | AgentAction,
    context: EvaluationContext = {},
  ): Promise<Evaluation> {
    const action = await this.checkedAction(input);
    let simulation = context.simulation;
    if (!simulation && isEvmAction(action) && this.policy.simulation.requireForEvmWrites) {
      const from = await this.evmAddressOrZero(action);
      simulation = await this.executor.simulate(action, from);
    }
    return this.wallet.evaluate(action, {
      ...context,
      ...(simulation ? { simulation } : {}),
      ...(await this.smartAccountContext(action)),
      ...(await this.receiverContext(action)),
    });
  }

  /**
   * The full path: prepare -> simulate -> policy -> approval -> reserve -> sign
   * -> broadcast -> wait -> settle -> audit.
   */
  async execute(
    input: ActionInput | AgentAction,
    options: ExecuteOptions = {},
  ): Promise<ExecuteResult> {
    const action = await this.checkedAction(input);

    if (action.domain === 'xrpl') {
      return this.executeXrpl(action, options);
    }
    if (!isEvmAction(action)) {
      throw new UnsupportedActionError(
        `execute() handles EVM and XRPL actions. Use runtime.x402.fetch() for x402 payments and the FCC tools for confidential compute.`,
        { actionType: action.type },
      );
    }

    const from = await this.requireEvmAddress(action);

    let simulation: SimulationSummary | undefined = options.simulation;
    if (!simulation && !options.skipSimulation) {
      simulation = await this.executor.simulate(action, from);
    }

    const grant = await this.wallet.authorize(action, {
      ...options,
      ...(simulation ? { simulation } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options.approvalId ? { approvalId: options.approvalId } : {}),
      // Last, so a caller-supplied option cannot name itself as "self".
      ...(await this.receiverContext(action)),
    });

    try {
      // Encode from the frozen copy policy evaluated, never from the caller's
      // object, which may have changed while authorize() was awaiting (T8-1).
      const result: EvmExecutionResult = await this.executor.execute(
        grant,
        grant.action as EvmAction,
        from,
        simulation ?? { ok: true },
        {
          ...(options.waitForReceipt !== undefined
            ? { waitForReceipt: options.waitForReceipt }
            : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        },
      );

      await this.wallet.settle(grant, {
        status:
          result.status === 'confirmed'
            ? 'confirmed'
            : result.status === 'failed'
              ? 'failed'
              : 'submitted',
        transactionHash: result.transactionHash,
        receipt: result.receipt,
      });

      return {
        actionId: grant.actionId,
        actionHash: grant.actionHash,
        decision: grant.evaluation.decision,
        transactionHash: result.transactionHash,
        status: result.status,
        explorerUrl: result.explorerUrl,
        simulation: result.simulation,
        ...(result.receipt ? { receipt: result.receipt } : {}),
        usdValue: grant.evaluation.usdAmount,
      };
    } catch (error) {
      // Signed: its fate is unknown, so the hold stays as needs_reconciliation.
      // Not signed: nothing left the process, so the hold is released.
      await this.wallet.closeAfterFailure(grant, error).catch(() => {});
      throw error;
    }
  }

  /** Sign and submit an XRPL payment that has passed policy. */
  private async executeXrpl(
    action: Extract<AgentAction, { domain: 'xrpl' }>,
    options: ExecuteOptions,
  ): Promise<ExecuteResult> {
    if (!this.wallet.hasXrplSigner()) {
      throw new SignerUnavailableError(
        'No XRPL signer is configured. Use runtime.xrpl.preparePayment() for prepare-only mode.',
      );
    }
    const client = this.xrplClient();
    const prepared = await client.preparePayment(action);

    const grant = await this.wallet.authorize(action, {
      ...options,
      ...(await this.smartAccountContext(action)),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options.approvalId ? { approvalId: options.approvalId } : {}),
      ...(await this.receiverContext(action)),
    });

    try {
      const submitted = await client.signAndSubmit(this.wallet, grant, prepared);
      await this.wallet.settle(grant, {
        status: submitted.accepted && submitted.validated ? 'confirmed' : 'submitted',
        transactionHash: submitted.hash,
        receipt: submitted.raw,
      });
      return {
        actionId: grant.actionId,
        actionHash: grant.actionHash,
        decision: grant.evaluation.decision,
        transactionHash: submitted.hash,
        status: submitted.accepted ? 'confirmed' : 'submitted',
        receipt: submitted.raw,
        usdValue: grant.evaluation.usdAmount,
      };
    } catch (error) {
      await this.wallet.closeAfterFailure(grant, error).catch(() => {});
      throw error;
    }
  }

  /** Wait for an EVM transaction receipt. */
  async waitForReceipt(hash: Hex, options: { timeoutMs?: number } = {}): Promise<JsonObject> {
    const receipt = await this.flare.waitForReceipt(hash, options);
    return {
      transactionHash: receipt.transactionHash,
      status: receipt.status,
      blockNumber: receipt.blockNumber.toString(),
      gasUsed: receipt.gasUsed.toString(),
      explorerUrl: this.flare.explorerTxUrl(hash),
    };
  }

  /** XRPL client for the configured network. Lazily connected. */
  xrplClient(): XrplClient {
    this.xrplClientInstance ??= new XrplClient({
      network: this.xrplOptions.network,
      ...(this.xrplOptions.endpoint ? { endpoint: this.xrplOptions.endpoint } : {}),
      logger: this.logger,
    });
    return this.xrplClientInstance;
  }

  /**
   * Prepare-only XRPL flow.
   *
   * Evaluates the payment against policy and returns the unsigned transaction.
   * Works with no XRPL signer at all, which is the path for "agent prepares,
   * human signs".
   */
  async prepareXrplPayment(action: Extract<AgentAction, { domain: 'xrpl' }>): Promise<{
    evaluation: Evaluation;
    transaction: Record<string, unknown>;
    fee: string;
    actionHash: Hex;
    /** False when the sending account could not be autofilled, e.g. unfunded. */
    autofilled: boolean;
    autofillError?: string | undefined;
  }> {
    const client = this.xrplClient();
    const prepared = await client.preparePayment(action);
    const evaluation = await this.wallet.evaluate(action, {
      ...(await this.smartAccountContext(action)),
      ...(await this.receiverContext(action)),
    });
    return {
      evaluation,
      transaction: prepared.transaction as unknown as Record<string, unknown>,
      fee: prepared.fee,
      actionHash: actionHash(action),
      autofilled: prepared.autofilled,
      autofillError: prepared.autofillError,
    };
  }

  /**
   * Turn an unsigned EVM transaction into a normalized action.
   *
   * Built for the Flare MCP server, whose `*_build_*` tools return
   * `{ transaction: { chainId, to, data, value } }` and leave signing to the
   * caller. Pass that object, or the whole tool result. Nothing in it is
   * trusted: the chain id must be this runtime's, and the bytes are attributed
   * to what they do so the matching policy applies:
   *
   * - empty calldata is a native transfer to `to`;
   * - ERC-20 `transfer` / `approve` become token actions, so asset, recipient
   *   and spending limits apply (FXRP transfers from `fassets_build_transfer`);
   * - `reserveCollateral`, `redeem` and `redeemAmount` on the FXRP AssetManager
   *   become FAssets actions, so FXRP is accounted and the redemption payout
   *   address is checked;
   * - an execution under a user's delegation becomes a `delegated_execute`
   *   action, so the grant, the token and its recipient are checked;
   * - anything else is a contract call, decoded against Flare protocol ABIs
   *   and allowed only by `contracts.allow`.
   *
   * `target` names the contract when FlareContractRegistry knows it, for display
   * and audit. Policy never relies on it.
   */
  async actionFromTransaction(
    input: unknown,
    options: { taskId?: string; idempotencyKey?: string } = {},
  ): Promise<{ action: AgentAction; target: string | null }> {
    const tx = parseUnsignedTransaction(input);
    const chainId = Number(tx.chainId);
    const ownChainId = chainIdFor(this.network);
    if (chainId !== ownChainId) {
      throw new UnsupportedActionError(
        `transaction was built for chain ${chainId}, but this runtime signs on ${this.network} (chain ${ownChainId}); rebuild it with network=${this.network}`,
        { chainId: String(chainId), network: this.network },
      );
    }
    const to = getAddress(tx.to);
    const data = (tx.data ?? '0x') as Hex;
    const value = tx.value ?? '0';
    const base = {
      network: this.network,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };
    const target = await this.describeTarget(to);

    if (data === '0x') {
      return {
        action: this.prepare({ type: 'native_transfer', ...base, recipient: to, amount: value }),
        target,
      };
    }

    const selector = data.slice(0, 10).toLowerCase();
    if (selector === ERC20_TRANSFER || selector === ERC20_APPROVE) {
      const tagManager = await this.fassets.mintingTagManagerAddress().catch(() => undefined);
      if (tagManager && tagManager.toLowerCase() === to.toLowerCase()) {
        throw new UnsupportedActionError(
          'Transferring a minting tag is not supported: MintingTagManager.transfer has the same selector as an ERC-20 transfer, so policy could not tell what moves',
        );
      }
      if (value !== '0') {
        throw new UnsupportedActionError(
          'an ERC-20 transfer or approve must not attach native value',
        );
      }
      let decoded: { functionName: string; args: readonly unknown[] };
      try {
        decoded = decodeFunctionData({ abi: ERC20_ABI, data }) as typeof decoded;
      } catch {
        throw new UnsupportedActionError(
          'calldata has an ERC-20 selector but does not decode as one',
        );
      }
      const [who, amount] = decoded.args as [string, bigint];
      return {
        action: this.prepare(
          decoded.functionName === 'transfer'
            ? { type: 'token_transfer', ...base, token: to, recipient: who, amount }
            : { type: 'token_approve', ...base, token: to, spender: who, amount },
        ),
        target,
      };
    }

    if (DELEGATED_EXECUTION_SELECTORS.has(selector)) {
      if (value !== '0') {
        throw new UnsupportedActionError('a delegated execution must not attach native value');
      }
      return { action: await this.delegations.actionFromCalldata(to, data, base), target };
    }

    const assetManager = await this.fassets.assetManagerAddress().catch(() => undefined);
    if (assetManager && assetManager.toLowerCase() === to.toLowerCase()) {
      const fassetAction = await this.fassetActionFromCalldata(data, value, base);
      if (fassetAction) return { action: fassetAction, target };
    }

    return {
      action: this.prepare({ type: 'contract_call', ...base, contract: to, data, value }),
      target,
    };
  }

  /**
   * Turn an XRP payment plan into a normalized action.
   *
   * Accepts the `payment` from the Flare MCP server's
   * `fassets_prepare_minting_payment` (Core Vault minting) or any
   * `{ destination, amountDrops, memoData?, destinationTag? }`. A direct-minting
   * memo is decoded so policy can check who receives the FXRP. A payment to the
   * Core Vault is refused here unless it carries a direct-minting memo and no
   * destination tag, and while FAssets is paused. Smart Account instructions do
   * not go through this path: they need the full user operation, which the
   * Smart Account tools take, `smartAccounts.allowInstructions`, and owner
   * approval of the decoded calls.
   */
  async actionFromXrplPayment(
    input: unknown,
    options: { account?: string; taskId?: string; idempotencyKey?: string } = {},
  ): Promise<Extract<AgentAction, { type: 'xrpl_payment' }>> {
    const plan = parseXrplPaymentPlan(input);
    const account = options.account ?? (await this.wallet.xrplAddress());
    if (!account) {
      throw new SignerUnavailableError(
        'No XRPL signer is configured. Pass `account` to evaluate a payment without one.',
      );
    }
    const memo = plan.memoData ? plan.memoData.replace(/^0x/i, '').toUpperCase() : undefined;
    const directMinting = memo ? decodeDirectMintingMemo(memo) : undefined;
    const coreVault = (
      await this.fassets.coreVaultAddress().catch(() => ({ address: undefined, live: undefined }))
    ).address;
    const toCoreVault = coreVault !== undefined && plan.destination === coreVault;
    if (toCoreVault && plan.destinationTag !== undefined) {
      // DirectMintingFacet reads the tag before the memo: a tag with a
      // registered recipient mints to that recipient and a donation tag gives
      // the XRP to the Core Vault. Either way the memo is ignored (C1).
      throw new UnsupportedActionError(
        'A payment to the Core Vault must not carry a destination tag: FAssets would mint to the tag’s registered recipient (or keep the XRP as a donation) and ignore the memo.',
      );
    }
    if (directMinting || toCoreVault) {
      // XRP sent to the Core Vault while FAssets is paused cannot be minted
      // until the pause lifts, so refuse before anything is signed.
      await this.fassets.assertMintingOpen();
    }
    if (toCoreVault && !directMinting) {
      throw new UnsupportedActionError(
        memo
          ? 'This memo to the Core Vault is not a direct-minting reference. Smart Account instructions go through smart_account_prepare_instruction / smart_account_execute_instruction, which need the full user operation, smartAccounts.allowInstructions and owner approval.'
          : 'A payment to the Core Vault needs a direct-minting memo naming the FXRP recipient; without one FAssets mints to an account policy did not check.',
      );
    }
    return {
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: this.xrplOptions.network,
      account,
      destination: plan.destination,
      amountDrops: plan.amountDrops,
      ...(plan.destinationTag !== undefined ? { destinationTag: plan.destinationTag } : {}),
      ...(memo ? { memos: [{ data: memo }] } : {}),
      ...(directMinting ? { directMinting } : {}),
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };
  }

  /** FAssets action for value-moving AssetManager calldata, or undefined. */
  private async fassetActionFromCalldata(
    data: Hex,
    value: string,
    base: { network: FlareNetworkName; taskId?: string; idempotencyKey?: string },
  ): Promise<AgentAction | undefined> {
    const abi = [...ASSET_MANAGER_ABI, ...ASSET_MANAGER_BUILDER_ABI] as Abi;
    let decoded: { functionName: string; args: readonly unknown[] };
    try {
      decoded = decodeFunctionData({ abi, data }) as typeof decoded;
    } catch {
      return undefined;
    }
    if (!['reserveCollateral', 'redeem', 'redeemAmount'].includes(decoded.functionName)) {
      return undefined;
    }
    const fragment = abi.find(
      (item) => item.type === 'function' && item.name === decoded.functionName,
    );
    if (!fragment || fragment.type !== 'function') return undefined;
    const settings = await this.fassets.getSettings();
    const lotSize = BigInt(settings.lotSizeUBA);
    const executor = fassetExecutorOf(
      decoded as { functionName: string; args: readonly unknown[] },
    );
    const common = {
      ...(executor ? { executor } : {}),
      domain: 'evm' as const,
      network: base.network,
      chainId: chainIdFor(base.network),
      assetManager: settings.assetManager,
      fAsset: settings.fAsset,
      signature: toFunctionSignature(fragment),
      selector: data.slice(0, 10) as Hex,
      data,
      value,
      ...(base.taskId ? { taskId: base.taskId } : {}),
      ...(base.idempotencyKey ? { idempotencyKey: base.idempotencyKey } : {}),
    };
    if (decoded.functionName === 'reserveCollateral') {
      const [agentVault, lots] = decoded.args as [Address, bigint];
      return {
        type: 'fasset_reserve_collateral',
        ...common,
        lots: lots.toString(),
        amount: (lots * lotSize).toString(),
        agentVault,
      };
    }
    // The payout address exactly as signed: viem's decoding strips a leading
    // byte-order mark, which made an invalid address read as this agent's (C6).
    // Throws unless it is a valid classic XRPL address.
    const redeemer = readRedeemerUnderlyingAddress(data, 1);
    if (decoded.functionName === 'redeem') {
      const [lots] = decoded.args as [bigint];
      return {
        type: 'fasset_redeem',
        ...common,
        lots: lots.toString(),
        amount: (lots * lotSize).toString(),
        redeemerUnderlyingAddress: redeemer,
      };
    }
    const [amountUBA] = decoded.args as [bigint];
    return {
      type: 'fasset_redeem',
      ...common,
      lots: (amountUBA / lotSize).toString(),
      amount: amountUBA.toString(),
      redeemerUnderlyingAddress: redeemer,
    };
  }

  /** Registry name of a contract, for display. Best effort, never authority. */
  private async describeTarget(address: Address): Promise<string | null> {
    try {
      const lowered = address.toLowerCase();
      const all = await this.flare.registry.all();
      const index = all.addresses.findIndex((entry) => entry.toLowerCase() === lowered);
      if (index >= 0) return all.names[index] ?? null;
      const settings = await this.fassets.getSettings();
      if (settings.fAsset.toLowerCase() === lowered) return 'FAsset token';
      const tagManager = await this.fassets.mintingTagManagerAddress().catch(() => undefined);
      if (tagManager?.toLowerCase() === lowered) return 'MintingTagManager';
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Who "self" is, for receivers named inside calldata or memos, and where the
   * Core Vault is. Read from the signers and the chain, never from the caller.
   */
  private async receiverContext(action: AgentAction): Promise<EvaluationContext> {
    const needsEvm =
      (action.type === 'contract_call' &&
        (action.beneficiaries !== undefined || action.owners !== undefined)) ||
      action.type === 'vault_deposit' ||
      action.type === 'vault_withdraw' ||
      action.type === 'vault_redeem' ||
      action.type === 'delegated_execute' ||
      action.type === 'fasset_reserve_collateral' ||
      action.type === 'fasset_redeem' ||
      action.type === 'xrpl_payment';
    const needsXrpl = action.type === 'fasset_redeem';
    // Every XRPL payment: a tag-only payment to the Core Vault mints FXRP too (C1).
    const needsCoreVault = action.type === 'xrpl_payment';
    const [selfEvmAddress, selfXrplAccount, coreVault] = await Promise.all([
      needsEvm ? this.wallet.evmAddress().catch(() => undefined) : undefined,
      needsXrpl ? this.wallet.xrplAddress().catch(() => undefined) : undefined,
      needsCoreVault
        ? this.fassets.coreVaultAddress().catch(() => ({ address: undefined, live: undefined }))
        : undefined,
    ]);
    const directMintingPaymentAddress = coreVault?.address;
    let directMintingOpen: boolean | undefined;
    let smartAccountPersonalAccount: string | undefined;
    if (action.type === 'xrpl_payment') {
      if (directMintingPaymentAddress && action.destination === directMintingPaymentAddress) {
        directMintingOpen = await this.fassets.assertMintingOpen().then(
          () => true,
          (error: unknown) =>
            // A pause is a definite "no"; a failed read stays unknown, and the
            // engine refuses both.
            error instanceof UnsupportedActionError ? false : undefined,
        );
      }
      const carriesInstruction = (action.memos ?? []).some((memo) =>
        /^(0x)?f[ef]/i.test(memo.data),
      );
      if (carriesInstruction) {
        smartAccountPersonalAccount = await this.smartAccounts
          .getPersonalAccount(action.account)
          .catch(() => undefined);
      }
    }
    let delegation: DelegationState | undefined;
    let delegationFailure: string | undefined;
    if (action.type === 'delegated_execute') {
      if (action.network !== this.network) {
        delegationFailure = `this runtime reads ${this.network}, not ${action.network}`;
      } else {
        // Read again here even though the builder just did: an action can be
        // minutes old, and only the grant as it is now says what is allowed.
        await this.delegations.readGrant(action.contract, action.grantId).then(
          (state) => (delegation = state),
          (error: unknown) =>
            (delegationFailure = redactString(
              error instanceof Error ? error.message : String(error),
            )),
        );
      }
    }
    // Every key is present, undefined when unknown, so a caller's option of the
    // same name spread earlier can never stand in for what the chain said.
    return {
      selfEvmAddress,
      selfXrplAccount,
      directMintingPaymentAddress,
      directMintingOpen,
      smartAccountPersonalAccount,
      delegation,
      delegationFailure,
      coreVaultUnknown: needsCoreVault && !coreVault?.live,
    };
  }

  /** Register an FCC extension and expose it as a tool. */
  registerFccExtension(
    options: Omit<FccAdapterOptions, 'clock' | 'logger' | 'x402'> & {
      toolName: string;
      description: string;
      inputSchema: JsonObject;
      method?: string;
    },
  ): FccAdapter {
    const adapter = new FccAdapter({
      ...options,
      clock: this.clock,
      logger: this.logger,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      ...(options.paid ? { x402: this.x402 } : {}),
    });
    this.fccAdapters.set(options.extension, adapter);
    this.tools.register(
      createFccTool({
        name: options.toolName,
        description: options.description,
        adapter,
        inputSchema: options.inputSchema,
        ...(options.method ? { method: options.method } : {}),
      }),
    );
    return adapter;
  }

  fcc(extension: string): FccAdapter | undefined {
    return this.fccAdapters.get(extension);
  }

  /** Register any tool. */
  registerTool<TInput, TOutput>(tool: RegisteredTool<TInput, TOutput>): void {
    this.tools.register(tool);
  }

  /**
   * Invoke a registered tool.
   *
   * A tool classified as value-moving must produce a normalized action, and that
   * action is authorised before the tool body runs. A tool cannot opt out.
   */
  async callTool(name: string, input: JsonObject, context: ToolContext = {}): Promise<unknown> {
    const tool = this.tools.get(name);

    if (!movesValueByRisk(tool.risk)) {
      return tool.execute(input as never, context);
    }

    const toAction = tool.toAction;
    if (!toAction) {
      throw new ConfigurationError(
        `Tool ${name} is classified as ${tool.risk} but produced no action to evaluate`,
        { name },
      );
    }

    // Through the same preparation and chain context as evaluate()/execute():
    // without it the receiver and Core Vault rules have nothing to compare
    // against and are skipped.
    const action = await this.checkedAction(await toAction(input as never, context));
    const chainContext = {
      ...(await this.smartAccountContext(action)),
      ...(await this.receiverContext(action)),
    };
    if (!movesValue(action)) {
      // The tool declared value movement but produced a free action. Evaluate
      // anyway so the declaration is not simply trusted.
      await this.wallet.evaluate(action, chainContext);
      return tool.execute(input as never, context);
    }

    const grant = await this.wallet.authorize(action, {
      ...chainContext,
      requireSigner: false,
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
    });
    try {
      const result = await tool.execute(input as never, context);
      await this.wallet.settle(grant, { status: 'confirmed' });
      return result;
    } catch (error) {
      await this.wallet
        .settle(grant, {
          status: 'failed',
          error: { message: error instanceof Error ? error.message : String(error) },
        })
        .catch(() => {});
      throw error;
    }
  }

  /** Verify a ProofRails receipt and report every check performed. */
  async verifyEvidence(
    receiptId: string,
    options: VerifyReceiptOptions = {},
  ): Promise<EvidenceVerification> {
    if (!this.evidenceVerifier) {
      throw new ConfigurationError(
        'ProofRails is not enabled on this runtime. Pass `proofrails: { enabled: true }` to createFlareAgentRuntime.',
      );
    }
    return this.evidenceVerifier.verifyReceipt(receiptId, options);
  }

  /**
   * Settle EVM spend records that an interrupted process left open.
   *
   * Each record is judged against the chain, never against memory:
   *
   * - a signed transaction with a receipt is `confirmed`, or `released` if it
   *   reverted;
   * - a signed transaction with no receipt whose nonce is spent is reported and
   *   left open: the RPC may simply not be returning its receipt, and releasing
   *   it would let a replay pay twice;
   * - a signed transaction with no receipt and its nonce still free is
   *   rebroadcast from the stored bytes. That is the same signature, so it can
   *   never become a second payment;
   * - a reservation that never reached the signer is `released` once it is
   *   older than the in-flight lease (`options.inFlightLeaseMs`, default 10
   *   minutes); before that it is reported as `in_progress` and kept, because
   *   an execution in another process may be waiting on a nonce or fee RPC
   *   between authorize and signing (D1). The release is a guarded store
   *   update, and an execution that reaches `markSigning` after it is refused
   *   and never signs;
   * - a reservation that reached the signer but has no stored signature is left
   *   as it is and reported, because only an operator can tell whether that
   *   signature escaped.
   *
   * XRPL payments are settled from the ledger: validated means confirmed or
   * released by its result code; a payment the server proves absent from every
   * ledger up to its LastLedgerSequence, now passed, is released. One with no
   * hash never reached submission and follows the same lease rule. Anything
   * else stays open. x402 records are settled by `x402.reconcile()`.
   */
  async reconcile(options: ReconcileOptions = {}): Promise<ReconcileOutcome[]> {
    const leaseMs = options.inFlightLeaseMs ?? DEFAULT_RECONCILE_LEASE_MS;
    const outcomes: ReconcileOutcome[] = [];
    const client = this.flare.publicClient;
    for (const record of await this.wallet.outstandingSignedActions()) {
      if (record.actionType.startsWith('x402')) continue;
      if (record.actionType === 'xrpl_payment') {
        const outcome = await this.reconcileXrpl(record, leaseMs);
        if (outcome) outcomes.push(outcome);
        continue;
      }
      const signed = record.meta['signedTransaction'] as
        { hash: Hex; raw: Hex; nonce: number; from: Address; chainId: number } | undefined;
      const base = { spendId: record.id, idempotencyKey: record.idempotencyKey };

      if (!signed) {
        if (record.meta['signingStartedAt']) {
          outcomes.push({
            ...base,
            outcome: 'unknown',
            detail: 'reached the signer but no signed transaction was stored',
          });
        } else if (record.state !== 'reserved' || record.txHash) {
          // A hash or a submitted state means something was sent, whatever
          // the missing marks say. Only an operator can settle that.
          outcomes.push({
            ...base,
            outcome: 'unknown',
            ...(record.txHash ? { transactionHash: record.txHash } : {}),
            detail: `${record.state} with no stored signature; check the chain before settling`,
          });
        } else {
          outcomes.push(
            await this.releaseIfStale(record, leaseMs, 'never reached the signer', {
              metaAbsent: ['signingStartedAt', 'signedTransaction'],
            }),
          );
        }
        continue;
      }
      if (signed.chainId !== this.flare.publicClient.chain?.id) continue;

      const receipt = await client
        .getTransactionReceipt({ hash: signed.hash })
        .catch(() => undefined);
      if (receipt) {
        const state = receipt.status === 'success' ? 'confirmed' : 'released';
        const applied = await this.store.updateSpendState(record.id, state, {
          txHash: signed.hash,
          meta: { reconciledAt: this.clock.nowIso(), reconciledStatus: receipt.status },
        });
        outcomes.push(
          applied
            ? {
                ...base,
                outcome: state,
                transactionHash: signed.hash,
                detail: `receipt ${receipt.status}`,
              }
            : await this.changedUnderneath(record, signed.hash),
        );
        continue;
      }

      const latest = await client.getTransactionCount({ address: signed.from, blockTag: 'latest' });
      if (latest > signed.nonce) {
        // The nonce is spent but this hash has no receipt. That is either a
        // different transaction at the same nonce or this one behind an RPC
        // that will not report it. Releasing would free the idempotency key
        // and let a replay pay a second time, so it stays open (T5).
        outcomes.push({
          ...base,
          outcome: 'unknown',
          transactionHash: signed.hash,
          detail: `nonce ${signed.nonce} is spent but ${signed.hash} has no receipt from this RPC; check another node before releasing`,
        });
        continue;
      }

      try {
        await client.sendRawTransaction({ serializedTransaction: signed.raw });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/already known|known transaction|nonce too low/i.test(message)) {
          outcomes.push({
            ...base,
            outcome: 'unknown',
            transactionHash: signed.hash,
            detail: `rebroadcast failed: ${message}`,
          });
          continue;
        }
      }
      const applied = await this.store.updateSpendState(record.id, 'submitted', {
        txHash: signed.hash,
        meta: { reconciledAt: this.clock.nowIso(), rebroadcast: true },
        expect: { states: ['reserved', 'submitted'] },
      });
      outcomes.push(
        applied
          ? {
              ...base,
              outcome: 'rebroadcast',
              transactionHash: signed.hash,
              detail: 'same signed bytes sent again',
            }
          : await this.changedUnderneath(record, signed.hash),
      );
    }
    return outcomes;
  }

  /**
   * Release a reservation that never reached the signer (EVM) or submission
   * (XRPL), but only once it is older than the lease, and only if it is still
   * exactly that: the store applies the guard atomically, so an execution that
   * marks the record between our read and our write wins, and one that marks
   * it after our write is refused by the store and aborts before signing (D1).
   */
  private async releaseIfStale(
    record: SpendRecord,
    leaseMs: number,
    reason: string,
    guard: { metaAbsent?: readonly string[] },
  ): Promise<ReconcileOutcome> {
    const base = { spendId: record.id, idempotencyKey: record.idempotencyKey };
    const lastTouched = Date.parse(record.updatedAt || record.createdAt);
    const ageMs = this.clock.now() - (Number.isFinite(lastTouched) ? lastTouched : 0);
    if (ageMs < leaseMs) {
      return {
        ...base,
        outcome: 'in_progress',
        detail: `${reason}, but reserved ${Math.max(0, Math.round(ageMs / 1000))}s ago, inside the ${Math.round(leaseMs / 1000)}s lease; an execution may still be running, so the hold stays. Run reconcile again after the lease.`,
      };
    }
    const released = await this.store.updateSpendState(record.id, 'released', {
      meta: { reconciledAt: this.clock.nowIso(), releaseReason: reason },
      expect: { states: ['reserved'], noTxHash: true, ...guard },
    });
    return released
      ? { ...base, outcome: 'released', detail: reason }
      : this.changedUnderneath(record);
  }

  /** The record moved while reconcile was deciding; report what it is now. */
  private async changedUnderneath(
    record: SpendRecord,
    transactionHash?: string,
  ): Promise<ReconcileOutcome> {
    const now = await this.store.getSpend(record.id);
    const hash = transactionHash ?? now?.txHash;
    return {
      spendId: record.id,
      idempotencyKey: record.idempotencyKey,
      outcome:
        now && (now.state === 'reserved' || now.state === 'submitted') ? 'in_progress' : 'unknown',
      ...(hash ? { transactionHash: hash } : {}),
      detail: `changed while reconciling; now ${now?.state ?? 'missing'}, left as it is`,
    };
  }

  private async reconcileXrpl(
    record: SpendRecord,
    leaseMs: number,
  ): Promise<ReconcileOutcome | undefined> {
    const base = { spendId: record.id, idempotencyKey: record.idempotencyKey };
    const submission = record.meta['xrplSubmission'] as
      | {
          network?: string;
          lastLedgerSequence?: number | null;
          ledgerIndexAtPrepare?: number | null;
        }
      | undefined;
    if (!record.txHash) {
      // Submission is recorded before the network call, so a payment with no
      // hash past the lease was never sent: the signed blob died with the
      // process. Inside the lease it may still be autofilling or signing.
      if (record.state !== 'reserved') {
        return {
          ...base,
          outcome: 'unknown',
          detail: `${record.state} with no transaction hash; check the ledger before settling`,
        };
      }
      return this.releaseIfStale(record, leaseMs, 'never submitted', {});
    }
    if (submission?.network && submission.network !== this.xrplOptions.network) return undefined;
    const final = await this.xrplClient().finalOutcome(
      record.txHash,
      submission?.ledgerIndexAtPrepare ?? undefined,
      submission?.lastLedgerSequence ?? undefined,
    );
    if (final.outcome === 'unknown') {
      return { ...base, outcome: 'unknown', transactionHash: record.txHash, detail: final.detail };
    }
    const state = final.outcome === 'success' ? 'confirmed' : 'released';
    const applied = await this.store.updateSpendState(record.id, state, {
      txHash: record.txHash,
      meta: { reconciledAt: this.clock.nowIso(), reconciledStatus: final.detail },
    });
    return applied
      ? { ...base, outcome: state, transactionHash: record.txHash, detail: final.detail }
      : this.changedUnderneath(record, record.txHash);
  }

  async close(): Promise<void> {
    await this.xrplClientInstance?.disconnect().catch(() => {});
    await this.store.close();
  }

  private async requireEvmAddress(action: EvmAction): Promise<Address> {
    if (action.from) return action.from;
    const address = (await this.wallet.evmAddress()) as Address | undefined;
    if (!address) {
      throw new SignerUnavailableError(
        'No EVM signer is configured, so there is no address to act from. Pass `from` explicitly for read-only preparation.',
      );
    }
    return address;
  }

  private async evmAddressOrZero(action: EvmAction): Promise<Address> {
    if (action.from) return action.from;
    const address = (await this.wallet.evmAddress()) as Address | undefined;
    return address ?? ('0x0000000000000000000000000000000000000000' as Address);
  }

  /**
   * Supply the Smart Account destination when an XRPL rule needs it: the
   * FAssets direct-minting address, the only instruction route Flare supports.
   * Legacy payment-reference provider wallets are not included.
   */
  private async smartAccountContext(action: AgentAction): Promise<EvaluationContext> {
    if (action.domain !== 'xrpl') return {};
    if (!this.policy.xrpl.requireSmartAccountDestination) return {};
    try {
      const directMinting = await this.fassets.directMintingPaymentAddress();
      return directMinting ? { smartAccountProviderWallets: [directMinting] } : {};
    } catch (error) {
      this.logger.warn(
        'could not read the FAssets direct-minting address; policy will fail closed',
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return {};
    }
  }
}

/** Build a runtime. */
export async function createFlareAgentRuntime(
  options: CreateRuntimeOptions,
): Promise<FlareAgentRuntime> {
  const network = options.network ?? 'coston2';
  if (!isFlareNetworkName(network)) {
    throw new ConfigurationError(`Unknown network ${network}`);
  }

  const logger =
    options.logger ??
    (options.logLevel === 'silent'
      ? silentLogger
      : createLogger({ level: options.logLevel ?? 'info' }));
  const clock = options.clock ?? systemClock;

  const policy = loadPolicy(options.policy);
  if (!policy.networks.includes(network)) {
    throw new ConfigurationError(
      `Runtime network ${network} is not in the policy's allowed networks (${policy.networks.join(', ')})`,
      { network },
    );
  }

  const store = await openStore(
    options.store ?? { kind: 'sqlite', path: '.flare-agent/runtime.db' },
    { clock, logger },
  );

  const flare = new FlareClient(network, options.rpcUrl ? { rpcUrl: options.rpcUrl } : {});
  // A custom XRPL endpoint may carry a key in its path or query; redaction
  // reduces it to its origin wherever it appears in output (D4).
  if (options.xrpl?.endpoint) registerSensitiveEndpoint(options.xrpl.endpoint);

  const priceResolver =
    options.priceResolver ??
    new ChainedPriceResolver([
      new StaticPriceResolver({
        // Stablecoins are pinned by contract address so a USD limit does not
        // depend on an oracle to price a dollar, and so a counterparty cannot
        // price its own token by naming it. Volatile assets go through FTSO.
        // Add the tokens your policy allows via `staticPrices`.
        ...DEFAULT_STABLECOIN_PRICES,
        ...(options.staticPrices ?? {}),
      }),
      new FtsoPriceResolver({
        feeds: DEFAULT_FTSO_FEEDS,
        readFeed: async (feedName) => {
          const feed = await flare.ftso.getFeed(feedName);
          return { value: feed.value, decimals: feed.decimals, timestamp: feed.timestamp };
        },
        now: () => clock.nowSeconds(),
        logger,
      }),
      new NullPriceResolver(),
    ]);

  const fassets = new FAssets(flare.publicClient, flare.registry, network);
  // `contracts.allow` rules that name a registry contract become addresses on
  // this network, once, before anything is evaluated.
  const effectivePolicy = await resolveRegistryRules(policy, {
    registry: flare.registry,
    mintingTagManager: () => fassets.mintingTagManagerAddress(),
  });

  // `preconditions` are read on this runtime's network, on every evaluation of
  // an action that moves value. A raw `eth_call`, not `publicClient.call`, so an
  // EIP-3668 OffchainLookup revert from the contract is a failed read and never
  // makes the runtime fetch a URL the contract names.
  const preconditionReader: PreconditionReader = {
    network,
    call: ({ to, data }) =>
      flare.publicClient.request({ method: 'eth_call', params: [{ to, data }, 'latest'] }),
  };
  const engine = new PolicyEngine(effectivePolicy, priceResolver, clock, preconditionReader);
  const audit = new AuditLog(store, clock, logger);
  const approvalManager = new ApprovalManager(store, clock, policy.approval.expiryMinutes);

  const evmSigner = options.evmSigner ?? DevEvmSigner.fromEnv();
  const xrplSigner = options.xrplSigner ?? DevXrplSigner.fromEnv();

  if (evmSigner?.developmentOnly && !networkConfig(network).isTestnet) {
    logger.warn(
      'A development signer is configured against a non-testnet network. It will refuse to sign unless FLARE_AGENT_ALLOW_MAINNET=true.',
      { network, signer: evmSigner.kind },
    );
  }

  const wallet = new AgentWallet({
    engine,
    approvals: approvalManager,
    store,
    audit,
    clock,
    logger,
    ...(evmSigner ? { evmSigner } : {}),
    ...(xrplSigner ? { xrplSigner } : {}),
  });

  const executor = new FlareExecutor(flare, wallet, logger);

  const readers = new Map<number, ReturnType<typeof createPublicClient>>();
  const readerFor = (chainId: number) => {
    if (chainId === flare.chainId) return flare.publicClient;
    const config = Object.values(FLARE_NETWORKS).find((n) => n.chainId === chainId);
    if (!config) return undefined;
    let reader = readers.get(chainId);
    if (!reader) {
      reader = createPublicClient({ chain: config.chain, transport: http(config.defaultRpcUrl) });
      readers.set(chainId, reader);
    }
    return reader;
  };

  const x402 = new X402Client({
    wallet,
    store,
    clock,
    logger,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    // The owner's `http` policy is what bounds an agent-chosen URL. Passing it
    // here is what makes the guard live on the real runtime and not only in
    // tests (FLARE-RT-003).
    urlPolicy: policy.http,
    readTokenBalance: async (chainId, token, owner) => {
      if (chainId !== flare.chainId) return undefined;
      const balance = await flare.getTokenBalance(token, owner);
      return { raw: balance.raw, decimals: balance.decimals, symbol: balance.symbol };
    },
    ...(options.tokenDecimals ? { tokenDecimals: options.tokenDecimals } : {}),
    // Decimals decide the USD value, so they are read on whichever Flare-family
    // chain the payment names. Elsewhere the payment stays unpriced (T2-12).
    readTokenMetadata: async (chainId, token) => {
      const reader = readerFor(chainId);
      if (!reader) return undefined;
      const [decimals, symbol] = await Promise.all([
        reader.readContract({ address: token, abi: ERC20_METADATA_ABI, functionName: 'decimals' }),
        reader
          .readContract({ address: token, abi: ERC20_METADATA_ABI, functionName: 'symbol' })
          .catch(() => ''),
      ]);
      return { decimals: Number(decimals), symbol: String(symbol) };
    },
    // Any Flare-family chain can be read, not only the runtime's own: an x402
    // payment on Flare mainnet must be reconcilable from a Coston2 runtime.
    readAuthorizationState: async (chainId, token, authorizer, nonce) => {
      const reader = readerFor(chainId);
      if (!reader) return undefined;
      return (await reader.readContract({
        address: token,
        abi: EIP3009_STATE_ABI,
        functionName: 'authorizationState',
        args: [authorizer, nonce],
      })) as boolean;
    },
    // The same read pinned to one block, with that block's timestamp, so x402
    // reconciliation decides expiry by chain time (2026-12 audit A4).
    readAuthorizationSnapshot: async (chainId, token, authorizer, nonce) => {
      const reader = readerFor(chainId);
      if (!reader) return undefined;
      const block = await reader.getBlock({ blockTag: 'latest' });
      const used = (await reader.readContract({
        address: token,
        abi: EIP3009_STATE_ABI,
        functionName: 'authorizationState',
        args: [authorizer, nonce],
        blockNumber: block.number,
      })) as boolean;
      return { used, blockNumber: block.number, blockTimestamp: Number(block.timestamp) };
    },
  });

  const proofrailsEnabled =
    options.proofrails?.enabled ??
    Boolean(options.proofrails?.apiKey ?? process.env['PROOFRAILS_API_KEY']);

  const proofrails = proofrailsEnabled
    ? new ProofRailsClient({
        clock,
        logger,
        store,
        ...(options.proofrails?.baseUrl ? { baseUrl: options.proofrails.baseUrl } : {}),
        ...((options.proofrails?.apiKey ?? process.env['PROOFRAILS_API_KEY'])
          ? { apiKey: options.proofrails?.apiKey ?? process.env['PROOFRAILS_API_KEY'] }
          : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
    : undefined;

  // The anchor lives on Flare mainnet whatever network the runtime runs on. Its
  // RPC URL (FLARE_FLARE_RPC_URL on other networks) may carry a provider key.
  const anchorRpcUrl = resolveRpcUrl('flare', network === 'flare' ? options.rpcUrl : undefined);
  if (proofrails) registerSensitiveEndpoint(anchorRpcUrl);
  const evidenceVerifier = proofrails
    ? new EvidenceVerifier(proofrails, {
        logger,
        anchorRpcUrl,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
    : undefined;

  const runtime = new FlareAgentRuntime({
    network,
    flare,
    executor,
    wallet,
    policyEngine: engine,
    approvalManager,
    policy: effectivePolicy,
    store,
    audit,
    tools: new ToolRegistry(),
    workflows: new WorkflowEngine(store, clock, logger),
    x402,
    smartAccounts: new SmartAccounts(flare.publicClient, flare.registry, () =>
      fassets.directMintingPaymentAddress(),
    ),
    fassets,
    delegations: new Delegations(flare.publicClient, network, options.delegation?.trustedContracts),
    proofrails,
    evidenceVerifier,
    xrplOptions: {
      network: options.xrpl?.network ?? (networkConfig(network).isTestnet ? 'testnet' : 'mainnet'),
      ...(options.xrpl?.endpoint ? { endpoint: options.xrpl.endpoint } : {}),
    },
    logger,
    clock,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  logger.info('flare-agent-runtime ready', {
    network,
    store: store.kind,
    proofrails: Boolean(proofrails),
    evmSigner: evmSigner?.kind ?? null,
    xrplSigner: xrplSigner?.kind ?? null,
  });

  return runtime;
}

export type { AuthorizationGrant };

const ERC20_TRANSFER = '0xa9059cbb';
const ERC20_APPROVE = '0x095ea7b3';

/** Carries an amount, where the other FAssets calls carry lots. */
const REDEEM_AMOUNT_SELECTOR = toFunctionSelector(
  'redeemAmount(uint256,string,address)',
).toLowerCase();

/** ERC-4626 selectors the runtime turns into typed vault actions. */
const VAULT_SELECTORS: ReadonlyMap<string, VaultAction['type']> = new Map([
  [toFunctionSelector('deposit(uint256,address)').toLowerCase(), 'vault_deposit'],
  [toFunctionSelector('withdraw(uint256,address,address)').toLowerCase(), 'vault_withdraw'],
  [toFunctionSelector('redeem(uint256,address,address)').toLowerCase(), 'vault_redeem'],
]);
