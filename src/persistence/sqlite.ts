/**
 * Durable store backed by `node:sqlite`.
 *
 * `reserveSpend` runs inside a `BEGIN IMMEDIATE` transaction. That takes the
 * database write lock before reading, so two processes racing five payments
 * against a $100 daily cap serialise instead of all seeing "$0 spent". Because
 * `node:sqlite` is synchronous, the read-check-insert sequence is also
 * uninterruptible within a process.
 *
 * `node:sqlite` loads without a flag from Node 22.13 (22.5 to 22.12 need
 * `--experimental-sqlite`) and is still flagged
 * experimental upstream; `openStore` falls back to the in-memory adapter with a
 * loud warning if it cannot be loaded.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { systemClock, type Clock } from '../core/clock.js';
import { safeStringify } from '../core/json.js';
import type { Hex, JsonObject, SpendState } from '../core/types.js';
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

// busy_timeout comes first: until it is set, any statement that meets another
// process's lock fails immediately instead of waiting (F1).
const SCHEMA = `
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS spend (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  action_type TEXT NOT NULL,
  state TEXT NOT NULL,
  asset_key TEXT NOT NULL,
  asset_amount TEXT NOT NULL,
  usd_amount TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  tx_hash TEXT,
  approval_id TEXT,
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS spend_idem ON spend(idempotency_key);
CREATE INDEX IF NOT EXISTS spend_state_created ON spend(state, created_at);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  action_hash TEXT NOT NULL,
  action_type TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  reasons TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  consumed_at TEXT,
  summary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approvals_hash_status ON approvals(action_hash, status);

CREATE TABLE IF NOT EXISTS executions (
  action_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  action_type TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  tx_hash TEXT,
  workflow_id TEXT,
  audit TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS executions_idem ON executions(idempotency_key);

CREATE TABLE IF NOT EXISTS x402_payments (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  network TEXT NOT NULL,
  token TEXT NOT NULL,
  amount TEXT NOT NULL,
  pay_to TEXT NOT NULL,
  facilitator TEXT,
  nonce TEXT NOT NULL UNIQUE,
  valid_until INTEGER NOT NULL,
  status TEXT NOT NULL,
  transaction_hash TEXT,
  payer TEXT,
  receipt_id TEXT,
  receipt_url TEXT,
  verifier_url TEXT,
  receipt_status TEXT,
  business_reference TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  authorizer TEXT,
  spend_id TEXT
);
CREATE INDEX IF NOT EXISTS x402_idem ON x402_payments(idempotency_key);

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  context TEXT NOT NULL,
  steps TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id TEXT PRIMARY KEY,
  action_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_created ON audit(created_at);
`;

type Row = Record<string, string | number | bigint | null | Uint8Array>;

function text(row: Row, key: string): string {
  const value = row[key];
  return value === null || value === undefined ? '' : String(value);
}

function optionalText(row: Row, key: string): string | undefined {
  const value = row[key];
  return value === null || value === undefined ? undefined : String(value);
}

function json<T>(row: Row, key: string, fallback: T): T {
  const value = optionalText(row, key);
  if (!value) return fallback;
  return JSON.parse(value) as T;
}

export class SqliteStore implements Store {
  readonly kind = 'sqlite' as const;

  private readonly db: DatabaseSync;
  private readonly clock: Clock;

  constructor(path: string, options: { clock?: Clock } = {}) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.clock = options.clock ?? systemClock;
  }

  async init(): Promise<void> {
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /**
   * Additive migrations for databases created by an earlier version.
   *
   * `CREATE TABLE IF NOT EXISTS` leaves an existing table as it was, so a
   * column added to SCHEMA is added here too. Only nullable columns are ever
   * added; nothing is dropped or rewritten.
   */
  private migrate(): void {
    // Under a write lock, so two processes opening the same old database at
    // once cannot both try to add a column. A "duplicate column" error from a
    // process that migrated in between is the outcome we wanted, not a failure.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns = new Set(
        (this.db.prepare(`PRAGMA table_info(x402_payments)`).all() as Row[]).map((row) =>
          text(row, 'name'),
        ),
      );
      for (const [column, type] of [
        ['authorizer', 'TEXT'],
        ['spend_id', 'TEXT'],
      ] as const) {
        if (columns.has(column)) continue;
        try {
          this.db.exec(`ALTER TABLE x402_payments ADD COLUMN ${column} ${type}`);
        } catch (error) {
          if (!/duplicate column/i.test(error instanceof Error ? error.message : String(error))) {
            throw error;
          }
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }

  /** Run `fn` with the write lock held for its whole duration. */
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // A rollback failure must not mask the original error.
      }
      throw error;
    }
  }

  private rowToSpend(row: Row): SpendRecord {
    return {
      id: text(row, 'id'),
      idempotencyKey: text(row, 'idempotency_key'),
      actionHash: text(row, 'action_hash') as Hex,
      actionType: text(row, 'action_type'),
      state: text(row, 'state') as SpendState,
      assetKey: text(row, 'asset_key'),
      assetAmount: text(row, 'asset_amount'),
      usdAmount: optionalText(row, 'usd_amount') ?? null,
      createdAt: text(row, 'created_at'),
      updatedAt: text(row, 'updated_at'),
      txHash: optionalText(row, 'tx_hash'),
      approvalId: optionalText(row, 'approval_id'),
      meta: json<JsonObject>(row, 'meta', {}),
    };
  }

  async reserveSpend(request: ReserveSpendRequest): Promise<ReserveSpendOutcome> {
    return this.transaction<ReserveSpendOutcome>(() => {
      const duplicate = this.db
        .prepare(
          `SELECT * FROM spend WHERE idempotency_key = ? AND state NOT IN ('released','failed') LIMIT 1`,
        )
        .get(request.idempotencyKey) as Row | undefined;
      if (duplicate) {
        return {
          status: 'duplicate',
          record: this.rowToSpend(duplicate),
          match: 'idempotency_key',
        };
      }

      // The same action under a different key while an earlier copy is still
      // unsettled. After a crash the caller cannot tell whether the first one
      // went out, and a fresh key would otherwise sign it a second time.
      // x402 is excluded: its payments are bound to a signed nonce and have their
      // own reconciliation (`x402.reconcile()`), and an x402 action carries no
      // per-request field, so this rule would block every repeat of a paid call.
      const sameAction = this.db
        .prepare(
          `SELECT * FROM spend WHERE action_hash = ? AND action_type = ? AND action_type NOT LIKE 'x402%' AND state IN ('reserved','submitted') LIMIT 1`,
        )
        .get(request.actionHash, request.actionType) as Row | undefined;
      if (sameAction) {
        return { status: 'duplicate', record: this.rowToSpend(sameAction), match: 'same_action' };
      }

      // The engine needs every consuming record; windows are applied in memory
      // against this snapshot, which is consistent because we hold the write lock.
      const rows = this.db
        .prepare(`SELECT * FROM spend WHERE state IN ('reserved','submitted','confirmed')`)
        .all() as Row[];
      const existing = rows.map((row) => this.rowToSpend(row));

      const reasons = evaluateReservation(existing, request, this.clock.now());
      if (reasons.length > 0) {
        return { status: 'limit_exceeded', reasons, record: null };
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

      this.db
        .prepare(
          `INSERT INTO spend (id, idempotency_key, action_hash, action_type, state, asset_key,
             asset_amount, usd_amount, created_at, updated_at, tx_hash, approval_id, meta)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          record.id,
          record.idempotencyKey,
          record.actionHash,
          record.actionType,
          record.state,
          record.assetKey,
          record.assetAmount,
          record.usdAmount,
          record.createdAt,
          record.updatedAt,
          record.txHash ?? null,
          record.approvalId ?? null,
          safeStringify(record.meta),
        );

      return { status: 'reserved', record };
    });
  }

  async updateSpendState(
    id: string,
    state: SpendState,
    patch: SpendStateUpdate = {},
  ): Promise<boolean> {
    // BEGIN IMMEDIATE holds the write lock from the read to the write, so the
    // guard is checked against the row that is actually updated, even when
    // another process shares the file (D1).
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT * FROM spend WHERE id = ?`).get(id) as Row | undefined;
      if (!row) return false;
      const current = this.rowToSpend(row);
      if (spendTransitionRefusal(current, state, patch.expect) !== undefined) return false;
      const correctedFrom =
        current.state !== state && current.state !== 'reserved' && current.state !== 'submitted'
          ? current.state
          : undefined;
      const meta = {
        ...current.meta,
        ...(patch.meta ?? {}),
        ...(correctedFrom ? { correctedFrom } : {}),
      };
      const result = this.db
        .prepare(
          `UPDATE spend SET state = ?, updated_at = ?, tx_hash = ?, meta = ? WHERE id = ? AND state = ?`,
        )
        .run(
          state,
          this.clock.nowIso(),
          patch.txHash ?? current.txHash ?? null,
          safeStringify(meta),
          id,
          current.state,
        );
      return Number(result.changes) === 1;
    });
  }

  async getSpend(id: string): Promise<SpendRecord | undefined> {
    const row = this.db.prepare(`SELECT * FROM spend WHERE id = ?`).get(id) as Row | undefined;
    return row ? this.rowToSpend(row) : undefined;
  }

  async findSpendByIdempotencyKey(key: string): Promise<SpendRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM spend WHERE idempotency_key = ? ORDER BY created_at DESC LIMIT 1`)
      .get(key) as Row | undefined;
    return row ? this.rowToSpend(row) : undefined;
  }

  async listSpend(
    filter: { since?: string; states?: readonly SpendState[] } = {},
  ): Promise<SpendRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM spend WHERE created_at >= ? ORDER BY created_at ASC`)
      .all(filter.since ?? '') as Row[];
    return rows
      .map((row) => this.rowToSpend(row))
      .filter((record) => !filter.states || filter.states.includes(record.state));
  }

  private rowToApproval(row: Row): ApprovalRecord {
    return {
      id: text(row, 'id'),
      actionHash: text(row, 'action_hash') as Hex,
      actionType: text(row, 'action_type'),
      action: json<JsonObject>(row, 'action', {}),
      status: text(row, 'status') as ApprovalRecord['status'],
      reasons: json<string[]>(row, 'reasons', []),
      createdAt: text(row, 'created_at'),
      expiresAt: text(row, 'expires_at'),
      decidedAt: optionalText(row, 'decided_at'),
      decidedBy: optionalText(row, 'decided_by'),
      consumedAt: optionalText(row, 'consumed_at'),
      summary: json<JsonObject>(row, 'summary', {}),
    };
  }

  async createApproval(record: ApprovalRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO approvals (id, action_hash, action_type, action, status, reasons,
           created_at, expires_at, decided_at, decided_by, consumed_at, summary)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        record.id,
        record.actionHash,
        record.actionType,
        safeStringify(record.action),
        record.status,
        safeStringify(record.reasons),
        record.createdAt,
        record.expiresAt,
        record.decidedAt ?? null,
        record.decidedBy ?? null,
        record.consumedAt ?? null,
        safeStringify(record.summary),
      );
  }

  async getApproval(id: string): Promise<ApprovalRecord | undefined> {
    const row = this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as Row | undefined;
    return row ? this.rowToApproval(row) : undefined;
  }

  async updateApproval(id: string, patch: Partial<ApprovalRecord>): Promise<void> {
    this.transaction(() => {
      const row = this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as
        Row | undefined;
      if (!row) return;
      const merged = { ...this.rowToApproval(row), ...patch };
      this.db
        .prepare(
          `UPDATE approvals SET status = ?, reasons = ?, decided_at = ?, decided_by = ?,
             consumed_at = ?, summary = ? WHERE id = ?`,
        )
        .run(
          merged.status,
          safeStringify(merged.reasons),
          merged.decidedAt ?? null,
          merged.decidedBy ?? null,
          merged.consumedAt ?? null,
          safeStringify(merged.summary),
          id,
        );
    });
  }

  async consumeApproval(id: string, consumedAt: string): Promise<boolean> {
    // One conditional statement, so the status test and the write are atomic
    // across processes sharing the database file.
    const result = this.db
      .prepare(
        `UPDATE approvals SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'approved'`,
      )
      .run(consumedAt, id);
    return Number(result.changes) === 1;
  }

  async listApprovals(
    filter: { status?: ApprovalRecord['status'] } = {},
  ): Promise<ApprovalRecord[]> {
    const rows = filter.status
      ? (this.db
          .prepare(`SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC`)
          .all(filter.status) as Row[])
      : (this.db.prepare(`SELECT * FROM approvals ORDER BY created_at DESC`).all() as Row[]);
    return rows.map((row) => this.rowToApproval(row));
  }

  async findPendingApprovalByActionHash(actionHash: Hex): Promise<ApprovalRecord | undefined> {
    const row = this.db
      .prepare(
        `SELECT * FROM approvals WHERE action_hash = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1`,
      )
      .get(actionHash) as Row | undefined;
    return row ? this.rowToApproval(row) : undefined;
  }

  private rowToExecution(row: Row): ExecutionRecord {
    return {
      actionId: text(row, 'action_id'),
      idempotencyKey: text(row, 'idempotency_key'),
      actionHash: text(row, 'action_hash') as Hex,
      actionType: text(row, 'action_type'),
      status: text(row, 'status'),
      createdAt: text(row, 'created_at'),
      updatedAt: text(row, 'updated_at'),
      txHash: optionalText(row, 'tx_hash'),
      workflowId: optionalText(row, 'workflow_id'),
      audit: json<JsonObject>(row, 'audit', {}),
    };
  }

  async upsertExecution(record: ExecutionRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO executions (action_id, idempotency_key, action_hash, action_type, status,
           created_at, updated_at, tx_hash, workflow_id, audit)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(action_id) DO UPDATE SET
           status = excluded.status, updated_at = excluded.updated_at,
           tx_hash = excluded.tx_hash, workflow_id = excluded.workflow_id, audit = excluded.audit`,
      )
      .run(
        record.actionId,
        record.idempotencyKey,
        record.actionHash,
        record.actionType,
        record.status,
        record.createdAt,
        record.updatedAt,
        record.txHash ?? null,
        record.workflowId ?? null,
        safeStringify(record.audit),
      );
  }

  async getExecution(actionId: string): Promise<ExecutionRecord | undefined> {
    const row = this.db.prepare(`SELECT * FROM executions WHERE action_id = ?`).get(actionId) as
      Row | undefined;
    return row ? this.rowToExecution(row) : undefined;
  }

  async findExecutionByIdempotencyKey(key: string): Promise<ExecutionRecord | undefined> {
    const row = this.db
      .prepare(
        `SELECT * FROM executions WHERE idempotency_key = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(key) as Row | undefined;
    return row ? this.rowToExecution(row) : undefined;
  }

  async listExecutions(limit = 50): Promise<ExecutionRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM executions ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Row[];
    return rows.map((row) => this.rowToExecution(row));
  }

  private rowToPayment(row: Row): X402PaymentRecord {
    return {
      id: text(row, 'id'),
      idempotencyKey: text(row, 'idempotency_key'),
      actionHash: text(row, 'action_hash') as Hex,
      endpoint: text(row, 'endpoint'),
      network: text(row, 'network'),
      token: text(row, 'token'),
      amount: text(row, 'amount'),
      payTo: text(row, 'pay_to'),
      facilitator: optionalText(row, 'facilitator'),
      nonce: text(row, 'nonce'),
      validUntil: Number(row['valid_until'] ?? 0),
      status: text(row, 'status') as X402PaymentRecord['status'],
      transactionHash: optionalText(row, 'transaction_hash'),
      payer: optionalText(row, 'payer'),
      authorizer: optionalText(row, 'authorizer'),
      spendId: optionalText(row, 'spend_id'),
      receiptId: optionalText(row, 'receipt_id'),
      receiptUrl: optionalText(row, 'receipt_url'),
      verifierUrl: optionalText(row, 'verifier_url'),
      receiptStatus: optionalText(row, 'receipt_status'),
      businessReference: optionalText(row, 'business_reference'),
      createdAt: text(row, 'created_at'),
      updatedAt: text(row, 'updated_at'),
      meta: json<JsonObject>(row, 'meta', {}),
    };
  }

  async createX402Payment(record: X402PaymentRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO x402_payments (id, idempotency_key, action_hash, endpoint, network, token,
           amount, pay_to, facilitator, nonce, valid_until, status, transaction_hash, payer,
           receipt_id, receipt_url, verifier_url, receipt_status, business_reference,
           created_at, updated_at, meta, authorizer, spend_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        record.id,
        record.idempotencyKey,
        record.actionHash,
        record.endpoint,
        record.network,
        record.token,
        record.amount,
        record.payTo,
        record.facilitator ?? null,
        record.nonce,
        record.validUntil,
        record.status,
        record.transactionHash ?? null,
        record.payer ?? null,
        record.receiptId ?? null,
        record.receiptUrl ?? null,
        record.verifierUrl ?? null,
        record.receiptStatus ?? null,
        record.businessReference ?? null,
        record.createdAt,
        record.updatedAt,
        safeStringify(record.meta),
        record.authorizer ?? null,
        record.spendId ?? null,
      );
  }

  async updateX402Payment(id: string, patch: Partial<X402PaymentRecord>): Promise<void> {
    this.transaction(() => {
      const row = this.db.prepare(`SELECT * FROM x402_payments WHERE id = ?`).get(id) as
        Row | undefined;
      if (!row) return;
      const merged = { ...this.rowToPayment(row), ...patch, updatedAt: this.clock.nowIso() };
      this.db
        .prepare(
          `UPDATE x402_payments SET status = ?, transaction_hash = ?, payer = ?, receipt_id = ?,
             receipt_url = ?, verifier_url = ?, receipt_status = ?, business_reference = ?,
             updated_at = ?, meta = ? WHERE id = ?`,
        )
        .run(
          merged.status,
          merged.transactionHash ?? null,
          merged.payer ?? null,
          merged.receiptId ?? null,
          merged.receiptUrl ?? null,
          merged.verifierUrl ?? null,
          merged.receiptStatus ?? null,
          merged.businessReference ?? null,
          merged.updatedAt,
          safeStringify(merged.meta),
          id,
        );
    });
  }

  async getX402Payment(id: string): Promise<X402PaymentRecord | undefined> {
    const row = this.db.prepare(`SELECT * FROM x402_payments WHERE id = ?`).get(id) as
      Row | undefined;
    return row ? this.rowToPayment(row) : undefined;
  }

  async findX402PaymentByNonce(nonce: string): Promise<X402PaymentRecord | undefined> {
    const row = this.db.prepare(`SELECT * FROM x402_payments WHERE nonce = ?`).get(nonce) as
      Row | undefined;
    return row ? this.rowToPayment(row) : undefined;
  }

  async findX402PaymentByIdempotencyKey(key: string): Promise<X402PaymentRecord | undefined> {
    const row = this.db
      .prepare(
        `SELECT * FROM x402_payments WHERE idempotency_key = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(key) as Row | undefined;
    return row ? this.rowToPayment(row) : undefined;
  }

  async listX402Payments(limit = 50): Promise<X402PaymentRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM x402_payments ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Row[];
    return rows.map((row) => this.rowToPayment(row));
  }

  private rowToWorkflow(row: Row): WorkflowRecord {
    return {
      id: text(row, 'id'),
      kind: text(row, 'kind'),
      status: text(row, 'status') as WorkflowRecord['status'],
      createdAt: text(row, 'created_at'),
      updatedAt: text(row, 'updated_at'),
      context: json<JsonObject>(row, 'context', {}),
      steps: json<WorkflowRecord['steps']>(row, 'steps', []),
    };
  }

  async createWorkflow(record: WorkflowRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO workflows (id, kind, status, created_at, updated_at, context, steps)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        record.id,
        record.kind,
        record.status,
        record.createdAt,
        record.updatedAt,
        safeStringify(record.context),
        safeStringify(record.steps),
      );
  }

  async updateWorkflow(id: string, patch: Partial<WorkflowRecord>): Promise<void> {
    this.transaction(() => {
      const row = this.db.prepare(`SELECT * FROM workflows WHERE id = ?`).get(id) as
        Row | undefined;
      if (!row) return;
      const merged = { ...this.rowToWorkflow(row), ...patch, updatedAt: this.clock.nowIso() };
      this.db
        .prepare(
          `UPDATE workflows SET status = ?, updated_at = ?, context = ?, steps = ? WHERE id = ?`,
        )
        .run(
          merged.status,
          merged.updatedAt,
          safeStringify(merged.context),
          safeStringify(merged.steps),
          id,
        );
    });
  }

  async getWorkflow(id: string): Promise<WorkflowRecord | undefined> {
    const row = this.db.prepare(`SELECT * FROM workflows WHERE id = ?`).get(id) as Row | undefined;
    return row ? this.rowToWorkflow(row) : undefined;
  }

  async listWorkflows(
    filter: { status?: WorkflowRecord['status'] } = {},
  ): Promise<WorkflowRecord[]> {
    const rows = filter.status
      ? (this.db
          .prepare(`SELECT * FROM workflows WHERE status = ? ORDER BY created_at DESC`)
          .all(filter.status) as Row[])
      : (this.db.prepare(`SELECT * FROM workflows ORDER BY created_at DESC`).all() as Row[]);
    return rows.map((row) => this.rowToWorkflow(row));
  }

  async appendAudit(record: AuditRecord): Promise<void> {
    this.db
      .prepare(`INSERT INTO audit (id, action_id, created_at, record) VALUES (?,?,?,?)`)
      .run(record.id, record.actionId, record.createdAt, safeStringify(record.record));
  }

  async listAudit(limit = 100): Promise<AuditRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM audit ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Row[];
    return rows.map((row) => ({
      id: text(row, 'id'),
      actionId: text(row, 'action_id'),
      createdAt: text(row, 'created_at'),
      record: json<JsonObject>(row, 'record', {}),
    }));
  }
}
