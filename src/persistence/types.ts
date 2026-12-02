/**
 * Persistence contracts.
 *
 * Cumulative spending limits are only meaningful if they survive a restart and
 * hold under concurrency, so they live behind this interface rather than in a
 * process-local counter. Adapters must implement `reserveSpend` as a single
 * atomic check-and-insert; everything else is ordinary CRUD.
 */

import type { Hex, JsonObject, SpendState } from '../core/types.js';

export interface SpendRecord {
  id: string;
  /** Two calls with the same key are the same intent. */
  idempotencyKey: string;
  actionHash: Hex;
  actionType: string;
  state: SpendState;
  /**
   * Asset identity used for per-asset limits.
   * `"<network>:native"` or `"<network>:<token address lowercased>"`.
   */
  assetKey: string;
  /** Base units of `assetKey`. */
  assetAmount: string;
  /** Decimal USD string when a price could be resolved, else null. */
  usdAmount: string | null;
  createdAt: string;
  updatedAt: string;
  txHash?: string | undefined;
  approvalId?: string | undefined;
  meta: JsonObject;
}

/** States that consume the owner's budget. */
export const CONSUMING_STATES: readonly SpendState[] = ['reserved', 'submitted', 'confirmed'];

/**
 * States a spend record never leaves, except by the one correction described
 * on {@link Store.updateSpendState}.
 */
export const TERMINAL_SPEND_STATES: readonly SpendState[] = ['confirmed', 'failed', 'released'];

/**
 * Preconditions for a spend update. The store checks them and writes in one
 * atomic step, so a reader that decided on an older copy of the record cannot
 * overwrite a newer one.
 */
export interface SpendUpdateGuard {
  /** Apply only when the record is currently in one of these states. */
  states?: readonly SpendState[];
  /** Apply only when none of these `meta` keys is set on the record. */
  metaAbsent?: readonly string[];
  /** Apply only when the record carries no transaction hash. */
  noTxHash?: boolean;
}

export interface SpendStateUpdate {
  txHash?: string;
  meta?: JsonObject;
  expect?: SpendUpdateGuard;
}

export interface SpendLimitWindow {
  /** Window length in milliseconds. `null` means "since the beginning". */
  windowMs: number | null;
  /** Maximum cumulative USD in the window. */
  maxUsd?: string | undefined;
  /** Maximum cumulative base units for `assetKey` in the window. */
  maxUnits?: string | undefined;
  /** Maximum number of consuming actions in the window. */
  maxCount?: number | undefined;
  /** Label used in denial reasons. */
  label: string;
}

export interface ReserveSpendRequest {
  idempotencyKey: string;
  actionHash: Hex;
  actionType: string;
  assetKey: string;
  assetAmount: string;
  usdAmount: string | null;
  approvalId?: string | undefined;
  meta?: JsonObject;
  /** Windows to enforce atomically at insert time. */
  windows: readonly SpendLimitWindow[];
  /**
   * Windows scoped to `assetKey`. Evaluated against records with the same
   * asset only.
   */
  assetWindows?: readonly SpendLimitWindow[];
}

export type ReserveSpendOutcome =
  | { status: 'reserved'; record: SpendRecord }
  /**
   * An earlier reservation is still live: one with this idempotency key, or an
   * unsettled one (reserved or submitted) for the same action under any key.
   */
  | { status: 'duplicate'; record: SpendRecord; match: 'idempotency_key' | 'same_action' }
  | { status: 'limit_exceeded'; reasons: string[]; record: null };

export interface ApprovalRecord {
  id: string;
  actionHash: Hex;
  actionType: string;
  /** Redacted, display-safe snapshot of the action. */
  action: JsonObject;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed';
  reasons: string[];
  createdAt: string;
  expiresAt: string;
  decidedAt?: string | undefined;
  decidedBy?: string | undefined;
  consumedAt?: string | undefined;
  /** Human-readable summary the CLI prints. */
  summary: JsonObject;
}

export interface ExecutionRecord {
  actionId: string;
  idempotencyKey: string;
  actionHash: Hex;
  actionType: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  txHash?: string | undefined;
  workflowId?: string | undefined;
  audit: JsonObject;
}

/** An x402 payment authorization the runtime signed. Persisted before the
 * signature leaves the process so a lost response can be reconciled. */
export interface X402PaymentRecord {
  id: string;
  idempotencyKey: string;
  actionHash: Hex;
  endpoint: string;
  network: string;
  token: string;
  amount: string;
  payTo: string;
  facilitator?: string | undefined;
  /** EIP-3009 authorization nonce. The replay-protection key. */
  nonce: string;
  validUntil: number;
  status: 'signed' | 'submitted' | 'settled' | 'failed' | 'unknown';
  transactionHash?: string | undefined;
  /** The payer the service reported in PAYMENT-RESPONSE. A claim, not a fact. */
  payer?: string | undefined;
  /**
   * The address that signed the authorization (`authorization.from`),
   * recorded before signing. Reconciliation reads the chain for this address.
   * Absent on rows written before it existed.
   */
  authorizer?: string | undefined;
  /** The spend reservation this payment holds, recorded before signing. */
  spendId?: string | undefined;
  receiptId?: string | undefined;
  receiptUrl?: string | undefined;
  verifierUrl?: string | undefined;
  receiptStatus?: string | undefined;
  businessReference?: string | undefined;
  createdAt: string;
  updatedAt: string;
  meta: JsonObject;
}

export interface WorkflowStepRecord {
  index: number;
  name: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  /** Set once for a value-moving step, so a restart cannot repeat it. */
  idempotencyKey?: string | undefined;
  result?: JsonObject | undefined;
  error?: JsonObject | undefined;
  startedAt?: string | undefined;
  finishedAt?: string | undefined;
}

export interface WorkflowRecord {
  id: string;
  kind: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'needs_reconciliation';
  createdAt: string;
  updatedAt: string;
  context: JsonObject;
  steps: WorkflowStepRecord[];
}

export interface AuditRecord {
  id: string;
  actionId: string;
  createdAt: string;
  record: JsonObject;
}

export interface Store {
  readonly kind: 'memory' | 'sqlite';

  init(): Promise<void>;
  close(): Promise<void>;

  /** Atomic check-and-insert against every supplied window. */
  reserveSpend(request: ReserveSpendRequest): Promise<ReserveSpendOutcome>;
  /**
   * Move a spend record to `state`, atomically with the checks below.
   *
   * Returns false, and writes nothing, when the record does not exist, when a
   * guard in `patch.expect` does not hold, or when the transition is not
   * allowed. Allowed transitions:
   *
   * - from `reserved`: to any state except `proposed`;
   * - from `submitted`: to `submitted`, `confirmed`, `failed` or `released`
   *   (never back to `reserved`);
   * - from a terminal state (`confirmed`, `failed`, `released`): only to the
   *   same state (a bookkeeping patch), or from `failed`/`released` to
   *   `confirmed`. That one correction exists for when the chain proves that an
   *   action whose hold was given up did land; it only ever adds to consumed
   *   budget, never frees it, and is recorded as `meta.correctedFrom`.
   *
   * Without these rules a late `markSigning` or `markSubmitted` could flip a
   * record that `reconcile()` had released back to `reserved`, after its amount
   * had already been handed to another action (D1).
   */
  updateSpendState(id: string, state: SpendState, patch?: SpendStateUpdate): Promise<boolean>;
  getSpend(id: string): Promise<SpendRecord | undefined>;
  findSpendByIdempotencyKey(key: string): Promise<SpendRecord | undefined>;
  listSpend(filter?: { since?: string; states?: readonly SpendState[] }): Promise<SpendRecord[]>;

  createApproval(record: ApprovalRecord): Promise<void>;
  getApproval(id: string): Promise<ApprovalRecord | undefined>;
  updateApproval(id: string, patch: Partial<ApprovalRecord>): Promise<void>;
  /**
   * Atomically move an approval from `approved` to `consumed`.
   *
   * Returns false when the record is not currently `approved`, so of two
   * concurrent redemptions exactly one succeeds. A read followed by an
   * unconditional update let both succeed (T8-4).
   */
  consumeApproval(id: string, consumedAt: string): Promise<boolean>;
  listApprovals(filter?: { status?: ApprovalRecord['status'] }): Promise<ApprovalRecord[]>;
  findPendingApprovalByActionHash(actionHash: Hex): Promise<ApprovalRecord | undefined>;

  upsertExecution(record: ExecutionRecord): Promise<void>;
  getExecution(actionId: string): Promise<ExecutionRecord | undefined>;
  findExecutionByIdempotencyKey(key: string): Promise<ExecutionRecord | undefined>;
  listExecutions(limit?: number): Promise<ExecutionRecord[]>;

  createX402Payment(record: X402PaymentRecord): Promise<void>;
  updateX402Payment(id: string, patch: Partial<X402PaymentRecord>): Promise<void>;
  getX402Payment(id: string): Promise<X402PaymentRecord | undefined>;
  findX402PaymentByNonce(nonce: string): Promise<X402PaymentRecord | undefined>;
  findX402PaymentByIdempotencyKey(key: string): Promise<X402PaymentRecord | undefined>;
  listX402Payments(limit?: number): Promise<X402PaymentRecord[]>;

  createWorkflow(record: WorkflowRecord): Promise<void>;
  updateWorkflow(id: string, patch: Partial<WorkflowRecord>): Promise<void>;
  getWorkflow(id: string): Promise<WorkflowRecord | undefined>;
  listWorkflows(filter?: { status?: WorkflowRecord['status'] }): Promise<WorkflowRecord[]>;

  appendAudit(record: AuditRecord): Promise<void>;
  listAudit(limit?: number): Promise<AuditRecord[]>;
}
