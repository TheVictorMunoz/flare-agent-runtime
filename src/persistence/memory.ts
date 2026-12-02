/**
 * In-memory store.
 *
 * Intended for unit tests and dry runs. `reserveSpend` is serialised through a
 * promise-chain mutex so concurrent callers cannot interleave a read of the
 * current total with a write of a new reservation: the same race the durable
 * adapter closes with a write transaction.
 */

import { randomUUID } from 'node:crypto';
import { systemClock, type Clock } from '../core/clock.js';
import type { Hex, SpendState } from '../core/types.js';
import { evaluateReservation, spendTransitionRefusal } from './accounting.js';
import type {
  ApprovalRecord,
  AuditRecord,
  ExecutionRecord,
  ReserveSpendOutcome,
  ReserveSpendRequest,
  SpendRecord,
  SpendStateUpdate,
  Store,
  WorkflowRecord,
  X402PaymentRecord,
} from './types.js';

/** Serialises async sections. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(fn, fn);
    // Keep the chain alive even when a section rejects.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class MemoryStore implements Store {
  readonly kind = 'memory' as const;

  private readonly spend = new Map<string, SpendRecord>();
  private readonly approvals = new Map<string, ApprovalRecord>();
  private readonly executions = new Map<string, ExecutionRecord>();
  private readonly payments = new Map<string, X402PaymentRecord>();
  private readonly workflows = new Map<string, WorkflowRecord>();
  private readonly audit: AuditRecord[] = [];
  private readonly mutex = new Mutex();
  private readonly clock: Clock;

  constructor(options: { clock?: Clock } = {}) {
    this.clock = options.clock ?? systemClock;
  }

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  async reserveSpend(request: ReserveSpendRequest): Promise<ReserveSpendOutcome> {
    return this.mutex.run(() => {
      const existingByKey = [...this.spend.values()].find(
        (record) =>
          record.idempotencyKey === request.idempotencyKey &&
          record.state !== 'released' &&
          record.state !== 'failed',
      );
      if (existingByKey) {
        return {
          status: 'duplicate',
          record: clone(existingByKey),
          match: 'idempotency_key',
        } satisfies ReserveSpendOutcome;
      }

      // Same rule as the SQLite adapter: an unsettled earlier copy of this
      // exact action blocks a new one, whatever key it carries. x402 excluded.
      const sameAction = [...this.spend.values()].find(
        (record) =>
          record.actionHash === request.actionHash &&
          record.actionType === request.actionType &&
          !record.actionType.startsWith('x402') &&
          (record.state === 'reserved' || record.state === 'submitted'),
      );
      if (sameAction) {
        return {
          status: 'duplicate',
          record: clone(sameAction),
          match: 'same_action',
        } satisfies ReserveSpendOutcome;
      }

      const reasons = evaluateReservation([...this.spend.values()], request, this.clock.now());
      if (reasons.length > 0) {
        return { status: 'limit_exceeded', reasons, record: null } satisfies ReserveSpendOutcome;
      }

      const now = this.clock.nowIso();
      const record: SpendRecord = {
        id: `spend_${randomUUID()}`,
        idempotencyKey: request.idempotencyKey,
        actionHash: request.actionHash,
        actionType: request.actionType,
        state: 'reserved',
        assetKey: request.assetKey,
        assetAmount: request.assetAmount,
        usdAmount: request.usdAmount,
        createdAt: now,
        updatedAt: now,
        approvalId: request.approvalId,
        meta: request.meta ?? {},
      };
      this.spend.set(record.id, record);
      return { status: 'reserved', record: clone(record) } satisfies ReserveSpendOutcome;
    });
  }

  async updateSpendState(
    id: string,
    state: SpendState,
    patch: SpendStateUpdate = {},
  ): Promise<boolean> {
    return this.mutex.run(() => {
      const record = this.spend.get(id);
      if (!record) return false;
      if (spendTransitionRefusal(record, state, patch.expect) !== undefined) return false;
      const correctedFrom =
        record.state !== state && record.state !== 'reserved' && record.state !== 'submitted'
          ? record.state
          : undefined;
      record.state = state;
      record.updatedAt = this.clock.nowIso();
      if (patch.txHash !== undefined) record.txHash = patch.txHash;
      if (patch.meta) record.meta = { ...record.meta, ...patch.meta };
      if (correctedFrom) record.meta = { ...record.meta, correctedFrom };
      return true;
    });
  }

  async getSpend(id: string): Promise<SpendRecord | undefined> {
    const record = this.spend.get(id);
    return record ? clone(record) : undefined;
  }

  async findSpendByIdempotencyKey(key: string): Promise<SpendRecord | undefined> {
    const record = [...this.spend.values()].find((entry) => entry.idempotencyKey === key);
    return record ? clone(record) : undefined;
  }

  async listSpend(
    filter: { since?: string; states?: readonly SpendState[] } = {},
  ): Promise<SpendRecord[]> {
    const since = filter.since ? Date.parse(filter.since) : Number.NEGATIVE_INFINITY;
    return [...this.spend.values()]
      .filter((record) => Date.parse(record.createdAt) >= since)
      .filter((record) => !filter.states || filter.states.includes(record.state))
      .map(clone)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async createApproval(record: ApprovalRecord): Promise<void> {
    this.approvals.set(record.id, clone(record));
  }

  async getApproval(id: string): Promise<ApprovalRecord | undefined> {
    const record = this.approvals.get(id);
    return record ? clone(record) : undefined;
  }

  async updateApproval(id: string, patch: Partial<ApprovalRecord>): Promise<void> {
    const record = this.approvals.get(id);
    if (!record) return;
    this.approvals.set(id, { ...record, ...clone(patch) });
  }

  async consumeApproval(id: string, consumedAt: string): Promise<boolean> {
    // Synchronous check-and-set: no await between the status read and the write.
    const record = this.approvals.get(id);
    if (!record || record.status !== 'approved') return false;
    this.approvals.set(id, { ...record, status: 'consumed', consumedAt });
    return true;
  }

  async listApprovals(
    filter: { status?: ApprovalRecord['status'] } = {},
  ): Promise<ApprovalRecord[]> {
    return [...this.approvals.values()]
      .filter((record) => !filter.status || record.status === filter.status)
      .map(clone)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async findPendingApprovalByActionHash(actionHash: Hex): Promise<ApprovalRecord | undefined> {
    const record = [...this.approvals.values()].find(
      (entry) => entry.actionHash === actionHash && entry.status === 'pending',
    );
    return record ? clone(record) : undefined;
  }

  async upsertExecution(record: ExecutionRecord): Promise<void> {
    this.executions.set(record.actionId, clone(record));
  }

  async getExecution(actionId: string): Promise<ExecutionRecord | undefined> {
    const record = this.executions.get(actionId);
    return record ? clone(record) : undefined;
  }

  async findExecutionByIdempotencyKey(key: string): Promise<ExecutionRecord | undefined> {
    const record = [...this.executions.values()].find((entry) => entry.idempotencyKey === key);
    return record ? clone(record) : undefined;
  }

  async listExecutions(limit = 50): Promise<ExecutionRecord[]> {
    return [...this.executions.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(clone);
  }

  async createX402Payment(record: X402PaymentRecord): Promise<void> {
    this.payments.set(record.id, clone(record));
  }

  async updateX402Payment(id: string, patch: Partial<X402PaymentRecord>): Promise<void> {
    const record = this.payments.get(id);
    if (!record) return;
    this.payments.set(id, {
      ...record,
      ...clone(patch),
      updatedAt: this.clock.nowIso(),
    });
  }

  async getX402Payment(id: string): Promise<X402PaymentRecord | undefined> {
    const record = this.payments.get(id);
    return record ? clone(record) : undefined;
  }

  async findX402PaymentByNonce(nonce: string): Promise<X402PaymentRecord | undefined> {
    const record = [...this.payments.values()].find((entry) => entry.nonce === nonce);
    return record ? clone(record) : undefined;
  }

  async findX402PaymentByIdempotencyKey(key: string): Promise<X402PaymentRecord | undefined> {
    const record = [...this.payments.values()].find((entry) => entry.idempotencyKey === key);
    return record ? clone(record) : undefined;
  }

  async listX402Payments(limit = 50): Promise<X402PaymentRecord[]> {
    return [...this.payments.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(clone);
  }

  async createWorkflow(record: WorkflowRecord): Promise<void> {
    this.workflows.set(record.id, clone(record));
  }

  async updateWorkflow(id: string, patch: Partial<WorkflowRecord>): Promise<void> {
    const record = this.workflows.get(id);
    if (!record) return;
    this.workflows.set(id, {
      ...record,
      ...clone(patch),
      updatedAt: this.clock.nowIso(),
    });
  }

  async getWorkflow(id: string): Promise<WorkflowRecord | undefined> {
    const record = this.workflows.get(id);
    return record ? clone(record) : undefined;
  }

  async listWorkflows(
    filter: { status?: WorkflowRecord['status'] } = {},
  ): Promise<WorkflowRecord[]> {
    return [...this.workflows.values()]
      .filter((record) => !filter.status || record.status === filter.status)
      .map(clone)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async appendAudit(record: AuditRecord): Promise<void> {
    this.audit.push(clone(record));
  }

  async listAudit(limit = 100): Promise<AuditRecord[]> {
    return this.audit.slice(-limit).reverse().map(clone);
  }
}
