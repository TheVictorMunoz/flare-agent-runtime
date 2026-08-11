/**
 * Audit records.
 *
 * One record per action attempt, covering the full path from proposal to
 * settlement. Everything is passed through `redact` before it is written, and
 * signer material never enters the structure in the first place.
 */

import { randomUUID } from 'node:crypto';
import type { Store } from '../persistence/types.js';
import type { Clock } from './clock.js';
import type { Logger } from './logger.js';
import { redact } from './redact.js';
import type { ExecutionStatus, Hex, JsonObject, PolicyDecision } from './types.js';

export interface AuditEntry {
  actionId: string;
  taskId?: string | undefined;
  actionType: string;
  actionHash: Hex;
  createdAt: string;
  normalizedAction: JsonObject;
  policyDecision: PolicyDecision;
  policyReasons: string[];
  approvalId?: string | undefined;
  simulation?: JsonObject | undefined;
  /** Public address only. Never a key, handle or credential. */
  signerAddress?: string | undefined;
  transactionHash?: string | undefined;
  receipt?: JsonObject | undefined;
  x402?: JsonObject | undefined;
  proofrails?: JsonObject | undefined;
  workflowId?: string | undefined;
  spendId?: string | undefined;
  idempotencyKey?: string | undefined;
  status: ExecutionStatus;
  error?: JsonObject | undefined;
}

export class AuditLog {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  /** Persist one entry. Failures are logged, never thrown: losing an audit
   * line must not turn a settled payment into an exception. */
  async record(entry: AuditEntry): Promise<void> {
    const safe = redact(entry) as unknown as JsonObject;
    try {
      await this.store.appendAudit({
        id: `aud_${randomUUID()}`,
        actionId: entry.actionId,
        createdAt: this.clock.nowIso(),
        record: safe,
      });
    } catch (error) {
      this.logger.error('failed to persist audit record', {
        actionId: entry.actionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.logger.info('action', {
      actionId: entry.actionId,
      actionType: entry.actionType,
      status: entry.status,
      decision: entry.policyDecision,
      txHash: entry.transactionHash,
    });
  }

  list(limit = 100) {
    return this.store.listAudit(limit);
  }
}
