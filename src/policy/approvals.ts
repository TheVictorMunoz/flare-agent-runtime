/**
 * Approvals.
 *
 * A REQUIRE_APPROVAL decision stops the pipeline dead. Nothing is signed, no
 * limit is reserved and no request leaves the process. The action is recorded
 * with its binding hash and the run ends.
 *
 * Redeeming an approval revalidates: the record must exist, be approved, be
 * unexpired, be unconsumed, and hash-match the action being executed. Any change
 * to amount, recipient, calldata, token, network, facilitator or endpoint
 * changes the hash and invalidates the approval.
 *
 * `approve` and `reject` are owner operations. They are exposed through the CLI
 * and the owner-scoped API, never through the agent MCP surface.
 */

import { actionHash } from '../actions/hash.js';
import type { AgentAction, UserOperationCallSummary } from '../actions/types.js';
import type { Clock } from '../core/clock.js';
import {
  ApprovalExpiredError,
  ApprovalMismatchError,
  ApprovalNotFoundError,
} from '../core/errors.js';
import { newApprovalId } from '../core/ids.js';
import { redact } from '../core/redact.js';
import type { Hex, JsonObject } from '../core/types.js';
import type { ApprovalRecord, Store } from '../persistence/types.js';
import type { Evaluation } from './engine.js';

export interface ApprovalSummaryFields {
  actionType: string;
  network?: string;
  amount?: string;
  asset?: string;
  /** Decimals of `asset`, so the owner sees `1.5 FLR` rather than base units. */
  decimals?: number;
  /** Symbol of `asset`, display only. */
  symbol?: string;
  destination?: string;
  contract?: string;
  functionName?: string;
  endpoint?: string;
  facilitator?: string;
  usdValue?: string | null;
  /** Calls a Smart Account instruction makes, decoded from its user operation. */
  calls?: readonly UserOperationCallSummary[];
}

/**
 * The endpoint as the owner should see it: the WHATWG serialization, which
 * percent-encodes control characters, spaces and non-ASCII in the path, query
 * and fragment and punycodes the host. A schema's `url()` check accepts input
 * that still carries raw ESC or newline characters, because the parser strips
 * or encodes them only in its own copy (D2). Input that does not parse is
 * percent-encoded whole.
 */
export function normalizeEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).href;
  } catch {
    try {
      return encodeURI(endpoint);
    } catch {
      return '[unparseable endpoint]';
    }
  }
}

/** Owner-facing summary of what is being approved. */
export function summarizeAction(
  action: AgentAction,
  evaluation: Evaluation,
): ApprovalSummaryFields {
  const summary: ApprovalSummaryFields = {
    actionType: action.type,
    usdValue: evaluation.usdAmount,
    amount: evaluation.assetAmount,
    asset: evaluation.assetKey,
    ...(evaluation.assetDecimals !== undefined ? { decimals: evaluation.assetDecimals } : {}),
    ...(evaluation.assetSymbol !== undefined ? { symbol: evaluation.assetSymbol } : {}),
  };

  switch (action.type) {
    case 'native_transfer':
    case 'token_transfer':
      return { ...summary, network: action.network, destination: action.recipient };
    case 'token_approve':
      return { ...summary, network: action.network, destination: action.spender };
    case 'contract_call':
      return {
        ...summary,
        network: action.network,
        contract: action.contract,
        functionName: action.signature,
      };
    case 'vault_deposit':
    case 'vault_withdraw':
    case 'vault_redeem':
      return {
        ...summary,
        network: action.network,
        contract: action.vault,
        functionName: action.signature,
      };
    case 'x402_payment':
      return {
        ...summary,
        network: action.caip2,
        destination: action.payTo,
        endpoint: normalizeEndpoint(action.endpoint),
        facilitator: action.facilitator,
      };
    case 'xrpl_payment':
      return {
        ...summary,
        network: `xrpl:${action.xrplNetwork}`,
        destination: action.destination,
        ...(action.smartAccountInstruction?.calls
          ? { calls: action.smartAccountInstruction.calls }
          : {}),
      };
    case 'fasset_reserve_collateral':
    case 'fasset_execute_minting':
    case 'fasset_redeem':
      return {
        ...summary,
        network: action.network,
        contract: action.assetManager,
        functionName: action.executor
          ? `${action.signature} with executor ${action.executor}`
          : action.signature,
      };
    case 'smart_account_execute':
      return {
        ...summary,
        network: action.network,
        contract: action.masterAccountController,
        functionName: action.signature,
        destination: action.xrplAccount,
      };
    case 'delegated_execute':
      return {
        ...summary,
        network: action.network,
        contract: action.contract,
        functionName: `${action.operation.signature} on ${action.operation.target} for ${action.grantor}`,
        destination: action.operation.beneficiary,
      };
    case 'fcc_invoke':
      return {
        ...summary,
        endpoint: normalizeEndpoint(action.endpoint),
        functionName: action.method,
      };
    default:
      return summary;
  }
}

export class ApprovalManager {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly expiryMinutes: number,
  ) {}

  /** Record a pending approval request. Never signs anything. */
  async create(action: AgentAction, evaluation: Evaluation): Promise<ApprovalRecord> {
    const existing = await this.store.findPendingApprovalByActionHash(evaluation.actionHash);
    if (existing && Date.parse(existing.expiresAt) > this.clock.now()) {
      // Re-proposing the identical action reuses the open request rather than
      // flooding the owner with duplicates.
      return existing;
    }

    const now = this.clock.now();
    const record: ApprovalRecord = {
      id: newApprovalId(),
      actionHash: evaluation.actionHash,
      actionType: action.type,
      action: redact(action) as unknown as JsonObject,
      status: 'pending',
      reasons: evaluation.approvalReasons,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.expiryMinutes * 60_000).toISOString(),
      summary: summarizeAction(action, evaluation) as unknown as JsonObject,
    };
    await this.store.createApproval(record);
    return record;
  }

  async get(id: string): Promise<ApprovalRecord | undefined> {
    const record = await this.store.getApproval(id);
    if (!record) return undefined;
    return this.withExpiry(record);
  }

  async list(status?: ApprovalRecord['status']): Promise<ApprovalRecord[]> {
    const records = await this.store.listApprovals(status ? { status } : {});
    return records.map((record) => this.withExpiry(record));
  }

  /** Owner operation. */
  async approve(id: string, by = 'owner'): Promise<ApprovalRecord> {
    const record = await this.requirePending(id);
    const patch: Partial<ApprovalRecord> = {
      status: 'approved',
      decidedAt: this.clock.nowIso(),
      decidedBy: by,
    };
    await this.store.updateApproval(id, patch);
    return { ...record, ...patch };
  }

  /** Owner operation. */
  async reject(id: string, by = 'owner'): Promise<ApprovalRecord> {
    const record = await this.requirePending(id);
    const patch: Partial<ApprovalRecord> = {
      status: 'rejected',
      decidedAt: this.clock.nowIso(),
      decidedBy: by,
    };
    await this.store.updateApproval(id, patch);
    return { ...record, ...patch };
  }

  /**
   * Validate and consume an approval for a specific action.
   *
   * Marks the record consumed before the caller signs, so a single approval can
   * authorise exactly one execution.
   */
  async consume(id: string, action: AgentAction): Promise<ApprovalRecord> {
    const record = await this.store.getApproval(id);
    if (!record) {
      throw new ApprovalNotFoundError(`No approval with id ${id}`, { approvalId: id });
    }
    if (record.status === 'consumed') {
      throw new ApprovalMismatchError(`Approval ${id} has already been used`, {
        approvalId: id,
        status: record.status,
      });
    }
    if (record.status === 'rejected') {
      throw new ApprovalMismatchError(`Approval ${id} was rejected by the owner`, {
        approvalId: id,
      });
    }
    if (record.status !== 'approved') {
      throw new ApprovalMismatchError(
        `Approval ${id} is ${record.status}; it must be approved by the owner first`,
        { approvalId: id, status: record.status },
      );
    }
    if (Date.parse(record.expiresAt) <= this.clock.now()) {
      await this.store.updateApproval(id, { status: 'expired' });
      throw new ApprovalExpiredError(`Approval ${id} expired at ${record.expiresAt}`, {
        approvalId: id,
        expiresAt: record.expiresAt,
      });
    }

    const currentHash: Hex = actionHash(action);
    if (currentHash !== record.actionHash) {
      throw new ApprovalMismatchError(
        `Approval ${id} was granted for a different action; the action hash no longer matches`,
        { approvalId: id, approvedHash: record.actionHash, presentedHash: currentHash },
      );
    }

    const consumedAt = this.clock.nowIso();
    // Conditional transition: the checks above ran on a read that a concurrent
    // redemption may already have acted on (T8-4).
    if (!(await this.store.consumeApproval(id, consumedAt))) {
      throw new ApprovalMismatchError(`Approval ${id} has already been used`, {
        approvalId: id,
        status: 'consumed',
      });
    }
    return { ...record, status: 'consumed', consumedAt };
  }

  private async requirePending(id: string): Promise<ApprovalRecord> {
    const record = await this.store.getApproval(id);
    if (!record) {
      throw new ApprovalNotFoundError(`No approval with id ${id}`, { approvalId: id });
    }
    const withExpiry = this.withExpiry(record);
    if (withExpiry.status !== 'pending') {
      throw new ApprovalMismatchError(
        `Approval ${id} is ${withExpiry.status} and can no longer be decided`,
        { approvalId: id, status: withExpiry.status },
      );
    }
    return withExpiry;
  }

  /** Present an expired-but-still-pending record as expired. */
  private withExpiry(record: ApprovalRecord): ApprovalRecord {
    if (record.status === 'pending' && Date.parse(record.expiresAt) <= this.clock.now()) {
      return { ...record, status: 'expired' };
    }
    return record;
  }
}
