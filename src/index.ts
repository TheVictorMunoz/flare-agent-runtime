/**
 * Flare Agent Runtime.
 *
 * Spending policy for AI agents on Flare, XRPL and x402 paid APIs, enforced in
 * code outside the model.
 */

export { createFlareAgentRuntime, FlareAgentRuntime } from './runtime.js';
export type {
  CreateRuntimeOptions,
  ExecuteOptions,
  ExecuteResult,
  PrepareResult,
  ReconcileOutcome,
} from './runtime.js';

export * from './actions/types.js';
export { actionHash, sameAction } from './actions/hash.js';
export {
  normalizeAction,
  normalizeNativeTransfer,
  normalizeTokenTransfer,
  normalizeTokenApprove,
  normalizeContractCall,
  selectorFor,
  tryDecodeCalldata,
  ERC20_ABI,
  ERC4626_ABI,
} from './actions/normalize.js';
export type {
  ActionInput,
  ContractCallInput,
  NativeTransferInput,
  TokenApproveInput,
  TokenTransferInput,
} from './actions/normalize.js';

export * from './core/errors.js';
export * from './core/types.js';
export { createLogger, silentLogger } from './core/logger.js';
export type { Logger, LogLevel } from './core/logger.js';
export { systemClock, FixedClock } from './core/clock.js';
export type { Clock } from './core/clock.js';
export { redact, redactString } from './core/redact.js';
export { AuditLog } from './core/audit.js';
export type { AuditEntry } from './core/audit.js';

export { PolicyEngine, valueOf } from './policy/engine.js';
export type { Evaluation, EvaluationContext, SimulationSummary } from './policy/engine.js';
export { policySchema, parsePolicy } from './policy/schema.js';
export type { Policy, PolicyInput } from './policy/schema.js';
export { loadPolicy, defaultDryRunPolicy } from './policy/load.js';
export type { PolicySource } from './policy/load.js';
export type { PreconditionReader } from './policy/preconditions.js';
export { ApprovalManager, summarizeAction } from './policy/approvals.js';
export {
  NullPriceResolver,
  StaticPriceResolver,
  FtsoPriceResolver,
  ChainedPriceResolver,
  assetKeyFor,
  computeUsd,
  DEFAULT_STABLECOIN_PRICES,
} from './policy/price.js';
export type { PriceResolver, PriceRequest } from './policy/price.js';

export { openStore, MemoryStore } from './persistence/index.js';
export type {
  Store,
  StoreConfig,
  SpendRecord,
  ApprovalRecord,
  ExecutionRecord,
  X402PaymentRecord,
  WorkflowRecord,
  WorkflowStepRecord,
  AuditRecord,
} from './persistence/index.js';
export { usdToMicros, microsToUsd, evaluateReservation } from './persistence/accounting.js';

export { AgentWallet } from './wallet/agent-wallet.js';
export type { AuthorizationGrant, AuthorizeOptions, SettleOutcome } from './wallet/agent-wallet.js';

export { DevEvmSigner } from './signers/evm-dev.js';
export { DevXrplSigner } from './signers/xrpl-dev.js';
export { TurnkeyEvmSigner } from './signers/turnkey.js';
export type {
  EvmSigner,
  XrplSigner,
  ExternalChainSigner,
  EvmTransactionRequest,
  TypedDataRequest,
  XrplSignedTransaction,
  XrplTransactionRequest,
} from './signers/types.js';

export {
  FLARE_NETWORKS,
  FLARE_CONTRACT_REGISTRY,
  networkConfig,
  chainIdFor,
  networkForChainId,
  networkForCaip2,
  isFlareNetworkName,
} from './flare/chains.js';
export type { FlareNetworkName, FlareNetworkConfig } from './flare/chains.js';
export { FlareClient } from './flare/client.js';
export type { BalanceResult, NetworkInfo, TokenMetadata } from './flare/client.js';
export { ContractRegistry } from './flare/registry.js';
export { FtsoReader, feedId, DEFAULT_FTSO_FEEDS } from './flare/ftso.js';
export type { FeedValue } from './flare/ftso.js';
export {
  FlareExecutor,
  encodeEvmAction,
  describeRevert,
  summarizeReceipt,
} from './flare/executor.js';

export { X402Client } from './x402/client.js';
export type {
  X402FetchInit,
  X402FetchResult,
  X402InspectResult,
  X402PaymentSummary,
} from './x402/client.js';
export {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
  encodeBase64Json,
} from './x402/headers.js';
export { normalizeChallenge, selectPaymentOption, validateRequirements } from './x402/challenge.js';
export * from './x402/types.js';

export { ProofRailsClient, PROOFRAILS_DEFAULT_BASE_URL } from './proofrails/client.js';
export {
  EvidenceVerifier,
  EVIDENCE_ANCHOR_ABI,
  EVIDENCE_ANCHOR_ADDRESS,
  EVIDENCE_ANCHOR_CHAIN_ID,
} from './proofrails/verify.js';
export { readZip, listZipEntries } from './proofrails/zip.js';
export * from './proofrails/types.js';

export { XrplClient, XRPL_ENDPOINTS, toMemoHex, bytesToMemoHex } from './xrpl/client.js';
export type { XrplNetwork, XrplAccountInfo, PreparedXrplPayment } from './xrpl/client.js';

export {
  SmartAccounts,
  MEMO_OPCODE,
  MASTER_ACCOUNT_CONTROLLER_ABI,
  PERSONAL_ACCOUNT_ABI,
  decodePackedUserOperation,
  decodeUserOperationCalls,
  encodeInstructionMemo,
  encodePackedUserOperation,
  userOperationHash,
} from './smart-accounts/index.js';
export type { SmartAccountState, PackedUserOperation, MemoOpcode } from './smart-accounts/index.js';
export {
  parseUserOperationJson,
  userOperationInputSchema,
} from './smart-accounts/user-operation-input.js';

export { Delegations } from './delegation/index.js';
export type {
  AuthorizationInput,
  DelegatedOperationInput,
  ExecutionInput,
  PreparedAuthorization,
  UserTransaction,
} from './delegation/index.js';
export { LOOP_EXECUTE_SIGNATURE, VAULT_DEPOSIT_SIGNATURE } from './delegation/mechanism.js';
export type {
  DelegatedExecutionArgs,
  DelegatedOperation,
  DelegationMechanism,
  DelegationMechanismId,
  DelegationState,
} from './delegation/mechanism.js';
export {
  LOOP_DELEGATION_ABI,
  LOOP_DELEGATION_ADDRESS,
  LOOP_DELEGATION_BYTECODE,
  LOOP_DELEGATION_CODE_HASH,
  LOOP_DELEGATION_DEPLOYER,
  LOOP_DELEGATION_DEPLOY_DATA,
} from './delegation/loop-artifact.js';

export { FAssets, ASSET_MANAGER_ABI, KNOWN_CORE_VAULT_ADDRESSES } from './fassets/index.js';
export type {
  FAssetSettings,
  AvailableAgent,
  CollateralReservationInfo,
  FAssetsMintingPaymentContext,
} from './fassets/index.js';

// FCC is paused and no longer part of the supported surface. It moved to
// `flare-agent-runtime/experimental` on 2026-09-29. See `src/experimental.ts`
// for why, and the I3 entry in `docs/reviews/pre-trust-review.md` for the live probe
// that showed its route table was guessed wrong.

export { ToolRegistry, movesValueByRisk } from './tools/registry.js';
export type { RegisteredTool, ToolContext } from './tools/registry.js';

export { WorkflowEngine, stepIdempotencyKey } from './workflow/engine.js';
export type {
  WorkflowDefinition,
  WorkflowStepDefinition,
  WorkflowRunResult,
} from './workflow/engine.js';
