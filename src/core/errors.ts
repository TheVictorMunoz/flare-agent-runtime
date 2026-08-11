/**
 * Typed error hierarchy.
 *
 * Every error carries a stable `code` and a `recommendedNextAction` so an agent
 * can branch deterministically instead of pattern-matching on English text.
 */

import type { JsonObject, RecommendedNextAction } from './types.js';

export type RuntimeErrorCode =
  | 'POLICY_DENIED'
  | 'APPROVAL_REQUIRED'
  | 'APPROVAL_EXPIRED'
  | 'APPROVAL_MISMATCH'
  | 'APPROVAL_NOT_FOUND'
  | 'SIMULATION_FAILED'
  | 'SIGNER_UNAVAILABLE'
  | 'INSUFFICIENT_BALANCE'
  | 'PAYMENT_REQUIREMENTS_MISMATCH'
  | 'X402_RECONCILIATION_REQUIRED'
  | 'X402_CHALLENGE_INVALID'
  | 'PROOFRAILS_RECEIPT_FAILED'
  | 'PROOFRAILS_TIMEOUT'
  | 'PROOFRAILS_NOT_CONFIGURED'
  | 'CROSS_CHAIN_WORKFLOW_PENDING'
  | 'FCC_INVOCATION_FAILED'
  | 'UNSUPPORTED_ACTION'
  | 'CONFIGURATION_ERROR'
  | 'RPC_ERROR'
  | 'RECONCILIATION_REQUIRED'
  | 'NOT_FOUND';

/** Base class for every error the runtime raises deliberately. */
export class FlareAgentRuntimeError extends Error {
  readonly code: RuntimeErrorCode;
  readonly recommendedNextAction: RecommendedNextAction;
  readonly details: JsonObject;

  constructor(
    code: RuntimeErrorCode,
    message: string,
    recommendedNextAction: RecommendedNextAction,
    details: JsonObject = {},
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.recommendedNextAction = recommendedNextAction;
    this.details = details;
  }

  /** Safe, secret-free representation for tool output and audit records. */
  toJSON(): JsonObject {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      recommendedNextAction: this.recommendedNextAction,
      details: this.details,
    };
  }
}

export class PolicyDeniedError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('POLICY_DENIED', message, 'change_plan', details);
  }
}

export class ApprovalRequiredError extends FlareAgentRuntimeError {
  readonly approvalId: string;
  constructor(approvalId: string, message: string, details: JsonObject = {}) {
    super('APPROVAL_REQUIRED', message, 'ask_owner', { ...details, approvalId });
    this.approvalId = approvalId;
  }
}

export class ApprovalExpiredError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('APPROVAL_EXPIRED', message, 'ask_owner', details);
  }
}

/** The approved action hash no longer matches the action being executed. */
export class ApprovalMismatchError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('APPROVAL_MISMATCH', message, 'ask_owner', details);
  }
}

export class ApprovalNotFoundError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('APPROVAL_NOT_FOUND', message, 'ask_owner', details);
  }
}

export class SimulationFailedError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('SIMULATION_FAILED', message, 'change_plan', details);
  }
}

export class SignerUnavailableError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('SIGNER_UNAVAILABLE', message, 'ask_owner', details);
  }
}

export class InsufficientBalanceError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('INSUFFICIENT_BALANCE', message, 'fund_wallet', details);
  }
}

/** The 402 challenge does not match what policy or the caller expected. */
export class PaymentRequirementsMismatchError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('PAYMENT_REQUIREMENTS_MISMATCH', message, 'change_plan', details);
  }
}

/**
 * A payment authorization was signed but its outcome is unknown, or the server
 * reported the nonce as already used. Reconcile before doing anything else.
 * Never retry a payment on this error.
 */
export class X402ReconciliationRequiredError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('X402_RECONCILIATION_REQUIRED', message, 'reconcile', details);
  }
}

export class X402ChallengeInvalidError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('X402_CHALLENGE_INVALID', message, 'change_plan', details);
  }
}

export class ProofRailsReceiptFailedError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('PROOFRAILS_RECEIPT_FAILED', message, 'permanent_failure', details);
  }
}

/**
 * Polling ran out of budget. This says nothing about the receipt itself, and it
 * must never be treated as a reason to pay again.
 */
export class ProofRailsTimeoutError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('PROOFRAILS_TIMEOUT', message, 'wait', details);
  }
}

export class ProofRailsNotConfiguredError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('PROOFRAILS_NOT_CONFIGURED', message, 'change_plan', details);
  }
}

export class CrossChainWorkflowPendingError extends FlareAgentRuntimeError {
  readonly workflowId: string;
  constructor(workflowId: string, message: string, details: JsonObject = {}) {
    super('CROSS_CHAIN_WORKFLOW_PENDING', message, 'wait', { ...details, workflowId });
    this.workflowId = workflowId;
  }
}

export class FccInvocationError extends FlareAgentRuntimeError {
  constructor(
    message: string,
    recommendedNextAction: RecommendedNextAction = 'retry',
    details: JsonObject = {},
  ) {
    super('FCC_INVOCATION_FAILED', message, recommendedNextAction, details);
  }
}

export class UnsupportedActionError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('UNSUPPORTED_ACTION', message, 'change_plan', details);
  }
}

export class ConfigurationError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('CONFIGURATION_ERROR', message, 'ask_owner', details);
  }
}

export class RpcError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('RPC_ERROR', message, 'retry', details);
  }
}

/**
 * A value-moving action was found in an indeterminate state on restart and must
 * be reconciled before the runtime will consider repeating it.
 */
export class ReconciliationRequiredError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('RECONCILIATION_REQUIRED', message, 'reconcile', details);
  }
}

export class NotFoundError extends FlareAgentRuntimeError {
  constructor(message: string, details: JsonObject = {}) {
    super('NOT_FOUND', message, 'change_plan', details);
  }
}

export function isRuntimeError(value: unknown): value is FlareAgentRuntimeError {
  return value instanceof FlareAgentRuntimeError;
}

/** Convert anything thrown into a structured, secret-free shape. */
export function describeError(value: unknown): JsonObject {
  if (isRuntimeError(value)) return value.toJSON();
  if (value instanceof Error) {
    return { name: value.name, message: value.message, code: 'UNKNOWN' };
  }
  return { name: 'UnknownError', message: String(value), code: 'UNKNOWN' };
}
