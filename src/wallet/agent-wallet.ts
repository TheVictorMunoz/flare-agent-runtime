/**
 * The agent wallet.
 *
 * This is the security core. Signers are held in private fields with no getter,
 * and the only way to reach one is to present an `AuthorizationGrant` that this
 * object minted itself and still recognises. A caller cannot fabricate a grant:
 * grants are tracked in a private set keyed by identity, so a structurally
 * identical object literal is rejected.
 *
 * The path is fixed and cannot be reordered by a caller:
 *
 *   normalize -> evaluate -> approval (stop, if required) -> reserve -> sign
 *     -> broadcast -> settle -> audit
 *
 * A REQUIRE_APPROVAL decision throws before any reservation is taken and before
 * any signer is touched. The older Flare AI Kit logged the requirement and then
 * signed anyway; that behaviour is not reproduced here, and there is a test for
 * it.
 */

import { isEvmAction, type AgentAction } from '../actions/types.js';
import { encodeEvmAction } from '../actions/encode.js';
import { snapshotAction } from '../actions/snapshot.js';
import { assertActionConsistent } from '../actions/verify.js';
import { EIP3009_TYPES } from '../x402/types.js';
import { AuditLog, type AuditEntry } from '../core/audit.js';
import type { Clock } from '../core/clock.js';
import {
  ApprovalRequiredError,
  ConfigurationError,
  PolicyDeniedError,
  ReconciliationRequiredError,
  SignerUnavailableError,
} from '../core/errors.js';
import { newActionId, newIdempotencyKey } from '../core/ids.js';
import type { Logger } from '../core/logger.js';
import { redact } from '../core/redact.js';
import type { ExecutionStatus, Hex, JsonObject } from '../core/types.js';
import type { Evaluation, EvaluationContext, PolicyEngine } from '../policy/engine.js';
import type { ApprovalManager } from '../policy/approvals.js';
import type { SpendRecord, SpendStateUpdate, Store } from '../persistence/types.js';
import type {
  EvmSigner,
  EvmTransactionRequest,
  TypedDataRequest,
  XrplSignedTransaction,
  XrplSigner,
  XrplTransactionRequest,
} from '../signers/types.js';

/** Proof that an action passed the full gate. Only `AgentWallet` can mint one. */
/** An XRPL memo entry as it appears on a submitted transaction. */
interface MemoEntry {
  Memo?: { MemoData?: unknown; MemoType?: unknown; MemoFormat?: unknown };
}

export interface AuthorizationGrant {
  readonly actionId: string;
  readonly actionHash: Hex;
  readonly action: AgentAction;
  readonly evaluation: Evaluation;
  readonly idempotencyKey: string;
  readonly spendId?: string | undefined;
  /**
   * Reservation for native value attached alongside the primary asset.
   *
   * Tracked separately so it is settled and released together with the primary
   * record. Without it the native hold stayed `reserved` forever and silently
   * consumed future budget.
   */
  readonly nativeSpendId?: string | undefined;
  readonly approvalId?: string | undefined;
}

export interface AuthorizeOptions extends EvaluationContext {
  /** Supply to make a retry idempotent. Defaults to a fresh key. */
  idempotencyKey?: string;
  /** Redeem a previously granted approval for this exact action. */
  approvalId?: string;
  /** Skip requiring a signer, e.g. for prepare-only flows. */
  requireSigner?: boolean;
}

export interface SettleOutcome {
  status: ExecutionStatus;
  transactionHash?: string | undefined;
  receipt?: JsonObject | undefined;
  x402?: JsonObject | undefined;
  proofrails?: JsonObject | undefined;
  workflowId?: string | undefined;
  error?: JsonObject | undefined;
}

export interface AgentWalletOptions {
  engine: PolicyEngine;
  approvals: ApprovalManager;
  store: Store;
  audit: AuditLog;
  clock: Clock;
  logger: Logger;
  evmSigner?: EvmSigner | undefined;
  xrplSigner?: XrplSigner | undefined;
  /**
   * How many signed-but-unsettled grants may be outstanding before signing
   * stops. Defaults to 512. See `#maxOutstandingSignedGrants`.
   */
  maxOutstandingSignedGrants?: number | undefined;
}

export class AgentWallet {
  readonly #evmSigner: EvmSigner | undefined;
  readonly #xrplSigner: XrplSigner | undefined;
  /**
   * Grants that may still produce a signature.
   *
   * A grant is removed from this set *synchronously* at the top of a signing
   * method, before any `await`. That is what makes a grant single-use: two
   * concurrent calls cannot both pass the check, because JavaScript runs the
   * check-and-delete to completion before yielding.
   */
  readonly #liveGrants = new Set<AuthorizationGrant>();
  /**
   * Grants that have signed and may still be settled.
   *
   * Bookkeeping (`markSubmitted`, `settle`, `release`) must keep working after
   * a grant has been consumed, or a signed transaction could never be recorded.
   *
   * Entries leave this set only through `retireGrant`, which runs on settle and
   * release. Nothing evicts a grant that has not reached one of those terminal
   * states. An earlier version bounded the set by dropping the oldest entry
   * past 512, which silently revoked the ability to settle a transaction that
   * had already been signed and possibly broadcast (FLARE-RT-002): creating an
   * unrelated 513th grant made the first one un-reconcilable.
   */
  readonly #consumedGrants = new Set<AuthorizationGrant>();
  /**
   * Ceiling on grants that have signed but not settled.
   *
   * Unsettled signed grants are outstanding liabilities, not cache entries, so
   * the response to too many of them is to stop signing and say so, not to
   * forget one. Reaching this ceiling means settle/release is not being called,
   * which is an operator problem that must surface rather than accumulate.
   */
  readonly #maxOutstandingSignedGrants: number;
  /** Cached public address of the EVM signer, for the synchronous payer check. */
  #evmSignerAddress: string | undefined;

  private readonly engine: PolicyEngine;
  private readonly approvals: ApprovalManager;
  private readonly store: Store;
  private readonly audit: AuditLog;
  private readonly clock: Clock;
  private readonly logger: Logger;

  constructor(options: AgentWalletOptions) {
    this.engine = options.engine;
    this.approvals = options.approvals;
    this.store = options.store;
    this.audit = options.audit;
    this.clock = options.clock;
    this.logger = options.logger;
    this.#evmSigner = options.evmSigner;
    this.#xrplSigner = options.xrplSigner;
    this.#maxOutstandingSignedGrants = options.maxOutstandingSignedGrants ?? 512;
  }

  /**
   * How many grants have signed and not yet settled or released.
   *
   * These are the in-process records that let `settle`/`release` recognise a
   * grant. They do not survive a restart; the durable record of the same work
   * is the spend ledger, where a signed action sits in `reserved` or
   * `submitted` until it is closed out. After a crash, recover by listing those
   * states through the store rather than by expecting a grant object to still
   * exist; see `outstandingSignedActions`.
   */
  outstandingSignedGrantCount(): number {
    return this.#consumedGrants.size;
  }

  /**
   * The durable view of the same question, for reconciliation after a restart:
   * spend records that were reserved or broadcast and never closed out.
   */
  async outstandingSignedActions(): Promise<SpendRecord[]> {
    return this.store.listSpend({ states: ['reserved', 'submitted'] });
  }

  /** Public address of the EVM signer, or undefined when none is configured. */
  async evmAddress(): Promise<string | undefined> {
    if (!this.#evmSigner) return undefined;
    this.#evmSignerAddress ??= await this.#evmSigner.getAddress();
    return this.#evmSignerAddress;
  }

  /** Public address of the XRPL signer, or undefined when none is configured. */
  async xrplAddress(): Promise<string | undefined> {
    return this.#xrplSigner ? this.#xrplSigner.getAddress() : undefined;
  }

  /** Signer metadata for status output. Contains no secret material. */
  signerInfo(): {
    evm?: { kind: string; developmentOnly: boolean };
    xrpl?: { kind: string; developmentOnly: boolean };
  } {
    return {
      ...(this.#evmSigner
        ? { evm: { kind: this.#evmSigner.kind, developmentOnly: this.#evmSigner.developmentOnly } }
        : {}),
      ...(this.#xrplSigner
        ? {
            xrpl: {
              kind: this.#xrplSigner.kind,
              developmentOnly: this.#xrplSigner.developmentOnly,
            },
          }
        : {}),
    };
  }

  hasEvmSigner(): boolean {
    return this.#evmSigner !== undefined;
  }

  hasXrplSigner(): boolean {
    return this.#xrplSigner !== undefined;
  }

  /**
   * Evaluate without reserving or signing.
   * Used by `simulate`, prepare-only flows and the read-only MCP tools.
   */
  async evaluate(action: AgentAction, context: EvaluationContext = {}): Promise<Evaluation> {
    return this.engine.evaluate(action, context);
  }

  /**
   * Run the full gate and, on success, return a grant that unlocks signing.
   *
   * Throws `PolicyDeniedError` on DENY and `ApprovalRequiredError` on
   * REQUIRE_APPROVAL. In both cases nothing has been reserved or signed.
   */
  async authorize(input: AgentAction, options: AuthorizeOptions = {}): Promise<AuthorizationGrant> {
    // Everything below works on a private frozen copy. The grant carries this
    // copy to the signing check, so nothing the caller does to its own object
    // after this line can change what a signature is compared against.
    const action = snapshotAction(input);
    // Policy reads descriptive fields; the signer signs bytes. Refuse an action
    // where the two disagree before anything is evaluated (T8-2).
    assertActionConsistent(action);
    const actionId = newActionId();
    const idempotencyKey = options.idempotencyKey ?? action.idempotencyKey ?? newIdempotencyKey();
    const evaluation = await this.engine.evaluate(action, options);

    const baseEntry: AuditEntry = {
      actionId,
      taskId: action.taskId,
      actionType: action.type,
      actionHash: evaluation.actionHash,
      createdAt: this.clock.nowIso(),
      normalizedAction: redact(action) as unknown as JsonObject,
      policyDecision: evaluation.decision,
      policyReasons: evaluation.reasons,
      idempotencyKey,
      status: 'proposed',
      ...(options.simulation ? { simulation: options.simulation as unknown as JsonObject } : {}),
    };

    if (evaluation.decision === 'DENY') {
      await this.audit.record({ ...baseEntry, status: 'denied' });
      throw new PolicyDeniedError(
        `Policy denied ${action.type}: ${evaluation.reasons.join('; ')}`,
        { reasons: evaluation.reasons, actionHash: evaluation.actionHash },
      );
    }

    const approvalId = options.approvalId;

    if (evaluation.decision === 'REQUIRE_APPROVAL') {
      if (!approvalId) {
        // Stop here. No reservation, no signature, no network call.
        const approval = await this.approvals.create(action, evaluation);
        await this.audit.record({
          ...baseEntry,
          policyReasons: evaluation.approvalReasons,
          approvalId: approval.id,
          status: 'awaiting_approval',
        });
        throw new ApprovalRequiredError(
          approval.id,
          `Owner approval is required before this ${action.type} can run: ${evaluation.approvalReasons.join('; ')}`,
          {
            reasons: evaluation.approvalReasons,
            actionHash: evaluation.actionHash,
            expiresAt: approval.expiresAt,
          },
        );
      }
      // Revalidates status, expiry and the exact action hash, and consumes.
      await this.approvals.consume(approvalId, action);
    } else if (approvalId) {
      // An approval was offered for an action that no longer needs one. Consume
      // it anyway so it cannot be reused later against a different evaluation.
      await this.approvals.consume(approvalId, action);
    }

    const requireSigner = options.requireSigner !== false;
    if (requireSigner) this.assertSignerFor(action);

    // Cache the signer address here so the payer binding in typed-data signing
    // can be checked synchronously, without an await between the grant claim
    // and the comparison.
    await this.evmAddress().catch(() => undefined);

    let spendId: string | undefined;
    let nativeSpendId: string | undefined;
    if (evaluation.requiresReservation) {
      const outcome = await this.store.reserveSpend({
        idempotencyKey,
        actionHash: evaluation.actionHash,
        actionType: action.type,
        assetKey: evaluation.assetKey,
        assetAmount: evaluation.assetAmount,
        usdAmount: evaluation.usdAmount,
        approvalId,
        windows: evaluation.windows,
        assetWindows: evaluation.assetWindows,
        meta: { network: 'network' in action ? String(action.network) : action.domain },
      });

      if (outcome.status === 'limit_exceeded') {
        await this.audit.record({
          ...baseEntry,
          policyDecision: 'DENY',
          policyReasons: outcome.reasons,
          approvalId,
          status: 'denied',
        });
        throw new PolicyDeniedError(`Policy denied ${action.type}: ${outcome.reasons.join('; ')}`, {
          reasons: outcome.reasons,
          actionHash: evaluation.actionHash,
        });
      }

      if (outcome.status === 'duplicate') {
        await this.audit.record({
          ...baseEntry,
          approvalId,
          spendId: outcome.record.id,
          status: 'needs_reconciliation',
        });
        throw this.duplicateError(idempotencyKey, outcome.record, outcome.match);
      }

      spendId = outcome.record.id;

      // FAssets collateral attaches native value alongside the fAsset units.
      // Reserve it separately so the ledger reflects everything the signature
      // will move, and release the first hold if the second cannot be taken
      // (B3-05).
      if (BigInt(evaluation.nativeAmount) > 0n && 'network' in action) {
        const nativeOutcome = await this.store.reserveSpend({
          idempotencyKey: `${idempotencyKey}:native`,
          actionHash: evaluation.actionHash,
          actionType: `${action.type}:native`,
          assetKey: `${String(action.network)}:native`,
          assetAmount: evaluation.nativeAmount,
          usdAmount: evaluation.nativeUsdAmount,
          approvalId,
          windows: evaluation.windows,
          assetWindows: this.engine.nativeAssetWindows(String(action.network)),
          meta: { attachedTo: spendId },
        });

        if (nativeOutcome.status === 'reserved') {
          nativeSpendId = nativeOutcome.record.id;
        }

        if (nativeOutcome.status !== 'reserved') {
          await this.store.updateSpendState(spendId, 'released', {
            meta: { releaseReason: 'attached native collateral could not be reserved' },
          });
          const reasons =
            nativeOutcome.status === 'limit_exceeded'
              ? nativeOutcome.reasons
              : ['a reservation for the attached native value already exists'];
          await this.audit.record({
            ...baseEntry,
            policyDecision: 'DENY',
            policyReasons: reasons,
            approvalId,
            status: 'denied',
          });
          throw new PolicyDeniedError(`Policy denied ${action.type}: ${reasons.join('; ')}`, {
            reasons,
            actionHash: evaluation.actionHash,
          });
        }
      }
    }

    const grant: AuthorizationGrant = Object.freeze({
      actionId,
      actionHash: evaluation.actionHash,
      action,
      evaluation,
      idempotencyKey,
      spendId,
      nativeSpendId,
      approvalId,
    });
    this.#liveGrants.add(grant);

    await this.store.upsertExecution({
      actionId,
      idempotencyKey,
      actionHash: evaluation.actionHash,
      actionType: action.type,
      status: 'approved',
      createdAt: this.clock.nowIso(),
      updatedAt: this.clock.nowIso(),
      audit: redact(action) as unknown as JsonObject,
    });

    return grant;
  }

  private duplicateError(
    idempotencyKey: string,
    record: SpendRecord,
    match: 'idempotency_key' | 'same_action' = 'idempotency_key',
  ): ReconciliationRequiredError {
    const tx = record.txHash ? ` (transaction ${record.txHash})` : '';
    const message =
      match === 'same_action'
        ? `The same action is already ${record.state} under idempotency key ${record.idempotencyKey}${tx} and its outcome is not settled. Check that transaction before retrying; the owner settles it with \`flare-agent reconcile\`. The runtime will not sign the same action again while an earlier copy may still land.`
        : `An action with idempotency key ${idempotencyKey} is already ${record.state}. Reconcile its outcome before retrying; the runtime will not move value twice for the same key.`;
    return new ReconciliationRequiredError(message, {
      match,
      existingIdempotencyKey: record.idempotencyKey,
      idempotencyKey,
      spendId: record.id,
      state: record.state,
      transactionHash: record.txHash ?? null,
      actionHash: record.actionHash,
    });
  }

  private assertSignerFor(action: AgentAction): void {
    if (action.domain === 'evm' && !this.#evmSigner) {
      throw new SignerUnavailableError(
        `Action ${action.type} needs an EVM signer but none is configured. Configure one, or use the prepare-only API.`,
        { domain: 'evm' },
      );
    }
    if (action.domain === 'xrpl' && !this.#xrplSigner) {
      throw new SignerUnavailableError(
        `Action ${action.type} needs an XRPL signer but none is configured. Configure one, or use the prepare-only API.`,
        { domain: 'xrpl' },
      );
    }
    if (action.type === 'x402_payment' && !this.#evmSigner) {
      throw new SignerUnavailableError(
        'x402 payments need an EVM signer to produce the EIP-3009 authorization.',
        { domain: 'http' },
      );
    }
  }

  /**
   * Claim the single signature a grant authorises.
   *
   * Synchronous and non-reentrant by construction: the membership test and the
   * delete happen in one uninterrupted step, so concurrent callers cannot both
   * succeed.
   */
  /**
   * Check a grant may still sign, without consuming it.
   *
   * Separated from consumption so an invalid request is rejected *before* the
   * grant is spent. Consuming first meant one malformed call permanently
   * disabled a legitimate one, a denial of service against the honest path.
   */
  private assertGrantSignable(grant: AuthorizationGrant): void {
    if (this.#liveGrants.has(grant)) {
      // Refuse to add another outstanding liability when the ones already
      // signed are not being closed out. Failing closed here is what lets
      // `#consumedGrants` be unbounded-but-safe: nothing is ever evicted, so
      // the set can only grow while settlement is neglected, and it stops
      // growing before it becomes a leak.
      if (this.#consumedGrants.size >= this.#maxOutstandingSignedGrants) {
        throw new ReconciliationRequiredError(
          `${this.#consumedGrants.size} grants have signed without being settled or released, at the limit of ${this.#maxOutstandingSignedGrants}. Settle or release the outstanding actions before signing again; list them with outstandingSignedActions().`,
          {
            outstanding: this.#consumedGrants.size,
            limit: this.#maxOutstandingSignedGrants,
            actionId: grant.actionId,
          },
        );
      }
      return;
    }
    if (this.#consumedGrants.has(grant)) {
      throw new SignerUnavailableError(
        'This authorization grant has already been used to sign. A grant authorises exactly one signature; call authorize() again for another.',
        { actionId: grant.actionId, actionHash: grant.actionHash },
      );
    }
    throw new SignerUnavailableError(
      'Signing was attempted without a valid authorization grant from this wallet. Every value-moving operation must go through AgentWallet.authorize().',
    );
  }

  private consumeGrantForSigning(grant: AuthorizationGrant): void {
    if (this.#liveGrants.delete(grant)) {
      this.#consumedGrants.add(grant);
      return;
    }
    if (this.#consumedGrants.has(grant)) {
      throw new SignerUnavailableError(
        'This authorization grant has already been used to sign. A grant authorises exactly one signature; call authorize() again for another.',
        { actionId: grant.actionId, actionHash: grant.actionHash },
      );
    }
    throw new SignerUnavailableError(
      'Signing was attempted without a valid authorization grant from this wallet. Every value-moving operation must go through AgentWallet.authorize().',
    );
  }

  /** Bookkeeping accepts a grant that is live or already consumed. */
  private assertGrantKnown(grant: AuthorizationGrant): void {
    if (!this.#liveGrants.has(grant) && !this.#consumedGrants.has(grant)) {
      throw new SignerUnavailableError(
        'Signing was attempted without a valid authorization grant from this wallet. Every value-moving operation must go through AgentWallet.authorize().',
      );
    }
  }

  /** Retire a grant from both sets. */
  private retireGrant(grant: AuthorizationGrant): void {
    this.#liveGrants.delete(grant);
    this.#consumedGrants.delete(grant);
  }

  /**
   * Reject a signing request that is not the action policy evaluated.
   *
   * A live grant alone is not sufficient authority. Without this check a grant
   * obtained for a trivial allowed action would be a bearer token to sign
   * anything at all: policy would evaluate action A while the signer produced a
   * signature over transaction B. The grant authorises one specific action, and
   * that is what these comparisons enforce.
   */
  private assertEvmRequestMatchesGrant(
    grant: AuthorizationGrant,
    request: EvmTransactionRequest,
  ): void {
    const action = grant.action;
    if (!isEvmAction(action)) {
      throw new SignerUnavailableError(
        `The grant authorises a ${action.type} action, which is not an EVM transaction.`,
        { actionType: action.type },
      );
    }

    const expected = encodeEvmAction(action);
    const mismatches: string[] = [];

    if (request.to.toLowerCase() !== expected.to.toLowerCase()) mismatches.push('to');
    // A native transfer carries no calldata; the executor omits the field.
    if ((request.data ?? '0x').toLowerCase() !== expected.data.toLowerCase()) {
      mismatches.push('data');
    }
    if ((request.value ?? 0n) !== expected.value) mismatches.push('value');
    if (request.chainId !== action.chainId) mismatches.push('chainId');

    if (mismatches.length > 0) {
      throw new SignerUnavailableError(
        `The transaction presented for signing does not match the authorized action (${mismatches.join(', ')} differ). A grant authorises exactly one action.`,
        { actionType: action.type, actionHash: grant.actionHash, mismatches: mismatches.join(',') },
      );
    }

    this.assertFeeWithinPolicy(request);
  }

  /**
   * Bound the fee fields the caller supplied.
   *
   * `nonce`, `gas` and the fee caps cannot be derived from the action (the
   * executor reads them from the chain at execution time), so they cannot be
   * bound by equality. They are bounded by policy instead. Leaving them
   * unchecked meant a grant for a 1 wei transfer could authorise a signature
   * over a transaction whose fee alone was economically catastrophic (B3-02).
   *
   * `nonce` is deliberately not constrained: it cannot cause loss on its own,
   * the chain rejects reuse, and a grant now authorises a single signature.
   */
  private assertFeeWithinPolicy(request: EvmTransactionRequest): void {
    const gas = this.engine.currentPolicy.gas;
    const problems: string[] = [];

    // Both fields are mandatory. A ceiling that only applies to fields the
    // caller chose to send is not a ceiling: omitting `gas` or `maxFeePerGas`
    // previously skipped the check entirely and left the fee unbounded.
    if (request.gas === undefined) {
      problems.push('gas is required so the gas ceiling can be applied');
    }
    if (request.maxFeePerGas === undefined) {
      problems.push('maxFeePerGas is required so the fee ceiling can be applied');
    }

    if (request.gas !== undefined && gas.maxGasLimit && request.gas > BigInt(gas.maxGasLimit)) {
      problems.push(`gas limit ${request.gas} exceeds gas.maxGasLimit ${gas.maxGasLimit}`);
    }
    if (
      request.maxFeePerGas !== undefined &&
      gas.maxFeePerGasWei &&
      request.maxFeePerGas > BigInt(gas.maxFeePerGasWei)
    ) {
      problems.push(
        `maxFeePerGas ${request.maxFeePerGas} exceeds gas.maxFeePerGasWei ${gas.maxFeePerGasWei}`,
      );
    }
    if (
      request.maxPriorityFeePerGas !== undefined &&
      request.maxFeePerGas !== undefined &&
      request.maxPriorityFeePerGas > request.maxFeePerGas
    ) {
      problems.push('maxPriorityFeePerGas exceeds maxFeePerGas');
    }
    if (
      request.gas !== undefined &&
      request.maxFeePerGas !== undefined &&
      gas.maxTransactionFeeWei
    ) {
      const worstCase = request.gas * request.maxFeePerGas;
      if (worstCase > BigInt(gas.maxTransactionFeeWei)) {
        problems.push(
          `worst-case fee ${worstCase} wei exceeds gas.maxTransactionFeeWei ${gas.maxTransactionFeeWei}`,
        );
      }
    }

    if (problems.length > 0) {
      throw new SignerUnavailableError(
        `The transaction fee parameters are outside the owner's gas policy: ${problems.join('; ')}.`,
        { problems: problems.join('; ') },
      );
    }
  }

  /** As above, for the EIP-3009 authorization behind an x402 payment. */
  private assertTypedDataMatchesGrant(grant: AuthorizationGrant, request: TypedDataRequest): void {
    const action = grant.action;
    if (action.type !== 'x402_payment') {
      throw new SignerUnavailableError(
        `Typed-data signing is only authorised for x402 payments; the grant covers ${action.type}.`,
        { actionType: action.type },
      );
    }
    if (request.primaryType !== 'TransferWithAuthorization') {
      throw new SignerUnavailableError(
        `Refusing to sign typed data of type ${request.primaryType}; only TransferWithAuthorization is authorised.`,
        { primaryType: request.primaryType },
      );
    }

    // The struct definition and the domain key set are part of what gets
    // signed. A caller-chosen `types` or an extra domain field such as `salt`
    // produced a signature over a struct or domain policy never saw (T8-6).
    // Only the canonical EIP-3009 shape is signed.
    const sameKeys = (value: object, expected: readonly string[]): boolean => {
      const keys = Object.keys(value).sort();
      return keys.length === expected.length && keys.every((key, i) => key === expected[i]);
    };
    if (
      !sameKeys(request.domain, ['chainId', 'name', 'verifyingContract', 'version']) ||
      JSON.stringify(request.types) !== JSON.stringify(EIP3009_TYPES)
    ) {
      throw new SignerUnavailableError(
        'The typed data presented for signing is not the canonical EIP-3009 TransferWithAuthorization (domain keys or struct types differ).',
        { actionHash: grant.actionHash },
      );
    }

    const message = request.message as {
      from?: unknown;
      to?: unknown;
      value?: unknown;
      validAfter?: unknown;
      validBefore?: unknown;
      nonce?: unknown;
    };
    const mismatches: string[] = [];

    if (String(message.to ?? '').toLowerCase() !== action.payTo.toLowerCase()) {
      mismatches.push('to');
    }
    if (String(message.value ?? '') !== action.amount) mismatches.push('value');
    if (
      String(request.domain.verifyingContract ?? '').toLowerCase() !== action.token.toLowerCase()
    ) {
      mismatches.push('verifyingContract');
    }
    if (request.domain.chainId !== action.chainId) mismatches.push('chainId');
    // The policy engine evaluated `caip2`; the signature binds `chainId`. They
    // must name the same chain, or an action built outside normalizeChallenge
    // could be evaluated as one network and signed for another (T7-F1).
    if (action.caip2 !== `eip155:${String(action.chainId)}`) mismatches.push('caip2');

    // The EIP-712 domain decides which contract will accept the signature, so it
    // must be the domain the policy engine evaluated, not one the caller chose.
    //
    // These were previously compared only when the action carried them, so an
    // action constructed directly rather than from a 402 challenge skipped the
    // check entirely. They are now required: an action that cannot state its
    // domain cannot be signed.
    if (action.eip712Name === undefined || action.eip712Version === undefined) {
      throw new SignerUnavailableError(
        'The authorized x402 action does not declare its EIP-712 domain (eip712Name / eip712Version), so the signature cannot be bound to it. Build the action from a 402 challenge via normalizeChallenge().',
        { actionHash: grant.actionHash },
      );
    }
    if (request.domain.name !== action.eip712Name) mismatches.push('domain.name');
    if (request.domain.version !== action.eip712Version) mismatches.push('domain.version');

    // The validity window is the authorization's own expiry. Anything wider than
    // the action's window is a different authorization.
    if (String(message.validAfter ?? '') !== '0') mismatches.push('validAfter');
    if (Number(message.validBefore ?? -1) > action.validUntil) mismatches.push('validBefore');

    // The payer must be this wallet's signer, not an address the caller named.
    const signerAddress = this.#evmSignerAddress;
    if (
      signerAddress !== undefined &&
      String(message.from ?? '').toLowerCase() !== signerAddress.toLowerCase()
    ) {
      mismatches.push('from');
    }

    // The nonce is generated per authorization and cannot be bound by equality,
    // but a malformed one is never legitimate.
    const nonce = String(message.nonce ?? '');
    if (!/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
      throw new SignerUnavailableError(
        'The payment authorization nonce must be 32 bytes of hex; refusing to sign.',
        { actionHash: grant.actionHash },
      );
    }

    if (mismatches.length > 0) {
      throw new SignerUnavailableError(
        `The payment authorization presented for signing does not match the authorized action (${mismatches.join(', ')} differ).`,
        { actionHash: grant.actionHash, mismatches: mismatches.join(',') },
      );
    }
  }

  /** As above, for an XRPL payment. */
  private assertXrplRequestMatchesGrant(
    grant: AuthorizationGrant,
    request: XrplTransactionRequest,
  ): void {
    const action = grant.action;
    if (action.type !== 'xrpl_payment') {
      throw new SignerUnavailableError(
        `The grant authorises a ${action.type} action, which is not an XRPL payment.`,
        { actionType: action.type },
      );
    }

    const tx = request.transaction as Record<string, unknown>;
    const mismatches: string[] = [];

    if (String(tx['TransactionType'] ?? '') !== 'Payment') mismatches.push('TransactionType');
    if (String(tx['Account'] ?? '') !== action.account) mismatches.push('Account');
    if (String(tx['Destination'] ?? '') !== action.destination) mismatches.push('Destination');
    if (String(tx['Amount'] ?? '') !== action.amountDrops) mismatches.push('Amount');

    // A destination tag routes funds within the receiving account. Two payments
    // with the same destination and amount but different tags can credit
    // different parties, so the tag is part of the authorized action (B3-04).
    const presentedTag = tx['DestinationTag'];
    const authorizedTag = action.destinationTag;
    if (
      (authorizedTag === undefined && presentedTag !== undefined) ||
      (authorizedTag !== undefined && Number(presentedTag) !== authorizedTag)
    ) {
      mismatches.push('DestinationTag');
    }

    // Memos carry Smart Account instructions. Swapping a memo changes what the
    // payment *does* on Flare while leaving every amount field identical, so the
    // memo set is compared exactly.
    //
    // MemoType and MemoFormat are compared too. An XRPL memo is a typed triple
    // and an interpreter may key off the type, so comparing MemoData alone left
    // the other two fields free for an attacker to choose.
    const hexOf = (value: string | undefined): string =>
      value === undefined ? '' : Buffer.from(value, 'utf8').toString('hex').toUpperCase();
    const authorizedMemos = (action.memos ?? []).map((memo) =>
      [memo.data.toUpperCase(), hexOf(memo.type), hexOf(memo.format)].join('|'),
    );
    const presentedMemos = Array.isArray(tx['Memos'])
      ? (tx['Memos'] as MemoEntry[]).map((entry) =>
          [
            String(entry?.Memo?.MemoData ?? '').toUpperCase(),
            String(entry?.Memo?.MemoType ?? '').toUpperCase(),
            String(entry?.Memo?.MemoFormat ?? '').toUpperCase(),
          ].join('|'),
        )
      : [];
    if (
      authorizedMemos.length !== presentedMemos.length ||
      authorizedMemos.some((memo, index) => memo !== presentedMemos[index])
    ) {
      mismatches.push('Memos');
    }

    if (mismatches.length > 0) {
      throw new SignerUnavailableError(
        `The XRPL transaction presented for signing does not match the authorized action (${mismatches.join(', ')} differ).`,
        { actionHash: grant.actionHash, mismatches: mismatches.join(',') },
      );
    }

    this.assertXrplEnvelopeWithinPolicy(grant, request);
  }

  /**
   * Bound the parts of an XRPL transaction that are signed but not derivable
   * from the authorized action.
   *
   * Matching the payment identity fields is not enough. Every field in the
   * object is covered by the signature, so anything left uncompared was
   * attacker-chosen: a valid 1 XRP payment grant could carry `Fee:
   * 1000000000` (1000 XRP) to the signer, and `tfPartialPayment` could turn
   * `Amount` from an exact delivery into a ceiling (FLARE-RT-001).
   *
   * The fee, sequence and expiry cannot be bound by equality (the executor
   * autofills them from the ledger), so this mirrors `assertFeeWithinPolicy`
   * on the EVM side: mandatory presence, type checks, and a policy ceiling.
   * Everything outside the known set is rejected rather than ignored, so a
   * field added by a future XRPL amendment cannot silently ride along.
   */
  private assertXrplEnvelopeWithinPolicy(
    grant: AuthorizationGrant,
    request: XrplTransactionRequest,
  ): void {
    const tx = request.transaction as Record<string, unknown>;
    const xrpl = this.engine.currentPolicy.xrpl;
    const problems: string[] = [];

    // Fields bound by equality above, plus the envelope fields bounded here.
    // Anything else is not authorised and is not signed.
    const allowed = new Set([
      'TransactionType',
      'Account',
      'Destination',
      'Amount',
      'DestinationTag',
      'Memos',
      'Fee',
      'Sequence',
      'LastLedgerSequence',
      'Flags',
      'SigningPubKey',
      'NetworkID',
    ]);
    const unexpected = Object.keys(tx).filter((key) => !allowed.has(key));
    if (unexpected.length > 0) {
      problems.push(`unauthorised transaction fields: ${unexpected.sort().join(', ')}`);
    }

    // A ceiling that only applies when the caller chooses to send the field is
    // not a ceiling, so presence is mandatory: the same reasoning that makes
    // `gas` and `maxFeePerGas` mandatory for EVM.
    const integerOf = (name: string): bigint | undefined => {
      const raw = tx[name];
      if (raw === undefined) {
        problems.push(`${name} is required so the XRPL envelope can be bounded`);
        return undefined;
      }
      if (typeof raw !== 'string' && typeof raw !== 'number') {
        problems.push(`${name} must be an integer of drops or ledgers`);
        return undefined;
      }
      const text = String(raw);
      if (!/^\d+$/.test(text)) {
        problems.push(`${name} must be a non-negative integer, received ${text}`);
        return undefined;
      }
      return BigInt(text);
    };

    const fee = integerOf('Fee');
    if (fee !== undefined && fee > BigInt(xrpl.maxFeeDrops)) {
      problems.push(`Fee ${fee} drops exceeds xrpl.maxFeeDrops ${xrpl.maxFeeDrops}`);
    }

    integerOf('Sequence');

    // A signed blob stays submittable until this ledger closes. Absent, it
    // never expires; unbounded, the replay window is unbounded. The offset is
    // only meaningful against the ledger the transaction was filled at, so it
    // is checked whenever the caller supplies that reference.
    const lastLedger = integerOf('LastLedgerSequence');
    if (lastLedger !== undefined && lastLedger === 0n) {
      problems.push('LastLedgerSequence must be a positive ledger index');
    }
    const reference = request.ledgerIndexAtPrepare;
    if (reference !== undefined && lastLedger !== undefined) {
      const window = lastLedger - BigInt(reference);
      if (window > BigInt(xrpl.maxLedgerValidityWindow)) {
        problems.push(
          `LastLedgerSequence is ${window} ledgers ahead of ledger ${reference}, exceeding xrpl.maxLedgerValidityWindow ${xrpl.maxLedgerValidityWindow}`,
        );
      }
    }

    // `tfPartialPayment` turns `Amount` into a maximum rather than an exact
    // delivery, which changes what the authorized payment means. No Payment
    // flag is authorised by an action today, so the only accepted values are
    // absent and zero.
    // Parsed the same strict way as Fee rather than with `Number()`. `Number([])`
    // and `Number(['0'])` are both 0, so an empty array in this field read as
    // "no flags set" and signed. Found by attacking this check rather than by
    // restating it; see tests/attack/fix-bypass.test.ts.
    if (tx['Flags'] !== undefined) {
      const flags = integerOf('Flags');
      if (flags !== undefined && flags !== 0n) {
        problems.push(
          `Flags ${String(tx['Flags'])} is not authorised; no payment flag is covered by a grant`,
        );
      }
    }

    // An empty `SigningPubKey` is how xrpl.js marks a multisign payload; a
    // populated one names the key that will sign. Neither is chosen by the
    // caller here, so only the autofilled placeholder is accepted.
    const signingPubKey = tx['SigningPubKey'];
    if (signingPubKey !== undefined && String(signingPubKey) !== '') {
      problems.push('SigningPubKey is set by the signer and must not be supplied by the caller');
    }

    if (problems.length > 0) {
      throw new SignerUnavailableError(
        `The XRPL transaction envelope is outside the owner's policy: ${problems.join('; ')}.`,
        { actionHash: grant.actionHash, problems: problems.join('; ') },
      );
    }
  }

  /** Sign an EVM transaction. Requires a live grant for this exact action. */
  async signEvmTransaction(
    grant: AuthorizationGrant,
    request: EvmTransactionRequest,
  ): Promise<Hex> {
    this.assertGrantSignable(grant);
    this.assertEvmRequestMatchesGrant(grant, request);
    this.consumeGrantForSigning(grant);
    if (!this.#evmSigner) {
      throw new SignerUnavailableError('No EVM signer is configured');
    }
    return this.#evmSigner.signTransaction(request);
  }

  /** Sign EIP-712 typed data. Requires a live grant for this exact payment. */
  async signTypedData(grant: AuthorizationGrant, request: TypedDataRequest): Promise<Hex> {
    this.assertGrantSignable(grant);
    this.assertTypedDataMatchesGrant(grant, request);
    this.consumeGrantForSigning(grant);
    if (!this.#evmSigner) {
      throw new SignerUnavailableError('No EVM signer is configured');
    }
    return this.#evmSigner.signTypedData(request);
  }

  /** Sign an XRPL transaction. Requires a live grant for this exact payment. */
  async signXrplTransaction(
    grant: AuthorizationGrant,
    request: XrplTransactionRequest,
  ): Promise<XrplSignedTransaction> {
    this.assertGrantSignable(grant);
    this.assertXrplRequestMatchesGrant(grant, request);
    if (!this.#xrplSigner) {
      throw new SignerUnavailableError('No XRPL signer is configured');
    }
    // The grant's action names the XRPL network, and the XRPL client refuses
    // to submit to any other, so it is the network this signature is for.
    const network = grant.action.type === 'xrpl_payment' ? grant.action.xrplNetwork : undefined;
    this.assertXrplSignerAllowedOn(this.#xrplSigner, network);
    this.consumeGrantForSigning(grant);
    return this.#xrplSigner.signTransaction({ ...request, ...(network ? { network } : {}) });
  }

  /**
   * A development XRPL signer holds a seed in process memory and must not sign
   * for XRPL mainnet unless the owner said so (D3). The EVM development signer
   * has always refused Flare mainnet; this is the XRPL counterpart, and it does
   * not depend on the signer implementing the check itself.
   */
  private assertXrplSignerAllowedOn(signer: XrplSigner, network: string | undefined): void {
    if (!signer.developmentOnly) return;
    if (network !== undefined && network !== 'mainnet') return;
    if (signer.allowsMainnet === true) return;
    throw new ConfigurationError(
      `The development XRPL signer is blocked on XRPL ${network ?? 'an unstated network'}. Set FLARE_AGENT_ALLOW_MAINNET=true (or allowMainnet) to use it against real funds, or configure a production signer.`,
      { network: network ?? null, signer: signer.kind },
    );
  }

  /**
   * Apply one guarded update to every reservation of a grant, refusing with
   * `ReconciliationRequiredError` when one of them is no longer in a state the
   * step expects. Records already updated stay updated; the caller aborts and
   * closes the grant out, which releases or settles them consistently.
   */
  private async advanceReservations(
    grant: AuthorizationGrant,
    state: 'reserved' | 'submitted',
    patch: SpendStateUpdate,
    step: string,
    tolerate: (record: SpendRecord | undefined) => boolean = () => false,
  ): Promise<void> {
    for (const id of [grant.spendId, grant.nativeSpendId]) {
      if (!id) continue;
      if (await this.store.updateSpendState(id, state, patch)) continue;
      const record = await this.store.getSpend(id);
      if (tolerate(record)) continue;
      throw new ReconciliationRequiredError(
        step === 'signing'
          ? `Spend reservation ${id} is ${record?.state ?? 'missing'}, not open, so signing was refused and nothing was signed. It was closed elsewhere, most likely by reconcile() in another process. Authorize the action again if it is still wanted.`
          : `Spend reservation ${id} is ${record?.state ?? 'missing'}, not open, so recording ${step} was refused. It was closed elsewhere, most likely by reconcile() in another process. A transaction signed or broadcast before this point may still land: run reconcile before authorizing the action again.`,
        {
          spendId: id,
          state: record?.state ?? null,
          step,
          actionId: grant.actionId,
          idempotencyKey: grant.idempotencyKey,
        },
      );
    }
  }

  /**
   * Record that this grant is about to reach the signer.
   *
   * `runtime.reconcile()` releases an EVM reservation only when it carries
   * neither this mark nor a signed transaction, because only then is it
   * certain that no signature exists anywhere (T5). The mark is written only
   * while the record is still `reserved`; if reconcile released it in the
   * meantime this throws and the caller must not sign (D1).
   */
  async markSigning(grant: AuthorizationGrant): Promise<void> {
    this.assertGrantKnown(grant);
    await this.advanceReservations(
      grant,
      'reserved',
      { meta: { signingStartedAt: this.clock.nowIso() }, expect: { states: ['reserved'] } },
      'signing',
    );
  }

  /**
   * Persist a signed EVM transaction before it is broadcast.
   *
   * Without this, a crash between signing and hearing back from the node left
   * a reservation with no hash, which no restart could ever resolve (T5). The
   * raw bytes let reconciliation rebroadcast the same signature instead of
   * ever signing a second time. Throws, so the caller does not broadcast, when
   * the reservation is no longer open.
   */
  async markSigned(
    grant: AuthorizationGrant,
    signed: { hash: string; raw: string; nonce: number; from: string; chainId: number },
  ): Promise<void> {
    this.assertGrantKnown(grant);
    await this.advanceReservations(
      grant,
      'reserved',
      {
        txHash: signed.hash,
        meta: { signedTransaction: { ...signed } },
        expect: { states: ['reserved'] },
      },
      'broadcast',
    );
  }

  /**
   * Mark the reservation as submitted.
   *
   * XRPL calls this before the network call, so a refusal there stops the
   * payment from being sent. EVM calls it after broadcast; a record that
   * reconciliation has meanwhile confirmed from the chain under the same hash
   * is accepted as it is. Anything else that is no longer open throws (D1).
   */
  async markSubmitted(
    grant: AuthorizationGrant,
    transactionHash?: string,
    meta?: JsonObject,
  ): Promise<void> {
    this.assertGrantKnown(grant);
    await this.advanceReservations(
      grant,
      'submitted',
      {
        ...(transactionHash ? { txHash: transactionHash } : {}),
        ...(meta ? { meta } : {}),
        expect: { states: ['reserved', 'submitted'] },
      },
      'submission',
      (record) =>
        record?.state === 'confirmed' &&
        transactionHash !== undefined &&
        record.txHash === transactionHash,
    );
  }

  /**
   * Close out an authorization: update the spend ledger, write the audit record
   * and retire the grant so it cannot sign again.
   */
  async settle(grant: AuthorizationGrant, outcome: SettleOutcome): Promise<void> {
    this.assertGrantKnown(grant);

    const spendState =
      outcome.status === 'confirmed'
        ? 'confirmed'
        : outcome.status === 'failed'
          ? 'released'
          : 'submitted';
    // The primary reservation and any attached native reservation describe one
    // action, so they move together.
    for (const id of [grant.spendId, grant.nativeSpendId]) {
      if (!id) continue;
      const applied = await this.store.updateSpendState(id, spendState, {
        ...(outcome.transactionHash ? { txHash: outcome.transactionHash } : {}),
      });
      if (!applied) {
        // The record is final already, for example confirmed from the chain by
        // reconcile. Its state stands; the audit below still records what this
        // execution saw.
        this.logger.warn('settle left a spend record unchanged because it is already final', {
          spendId: id,
          requested: spendState,
          actionId: grant.actionId,
        });
      }
    }

    const signerAddress = await this.evmAddress().catch(() => undefined);

    await this.audit.record({
      actionId: grant.actionId,
      taskId: grant.action.taskId,
      actionType: grant.action.type,
      actionHash: grant.actionHash,
      createdAt: this.clock.nowIso(),
      normalizedAction: redact(grant.action) as unknown as JsonObject,
      policyDecision: grant.evaluation.decision,
      policyReasons: grant.evaluation.reasons,
      approvalId: grant.approvalId,
      signerAddress,
      spendId: grant.spendId,
      idempotencyKey: grant.idempotencyKey,
      transactionHash: outcome.transactionHash,
      receipt: outcome.receipt,
      x402: outcome.x402,
      proofrails: outcome.proofrails,
      workflowId: outcome.workflowId,
      status: outcome.status,
      error: outcome.error,
    });

    await this.store.upsertExecution({
      actionId: grant.actionId,
      idempotencyKey: grant.idempotencyKey,
      actionHash: grant.actionHash,
      actionType: grant.action.type,
      status: outcome.status,
      createdAt: this.clock.nowIso(),
      updatedAt: this.clock.nowIso(),
      txHash: outcome.transactionHash,
      workflowId: outcome.workflowId,
      audit: redact({ action: grant.action, outcome }) as unknown as JsonObject,
    });

    this.retireGrant(grant);
  }

  /**
   * Release a reservation that never resulted in a signature.
   *
   * Only safe when the runtime is certain nothing was signed. Anything that
   * reached a signer must go through `settle` with `needs_reconciliation`.
   */
  /**
   * Close out a grant after its execution threw.
   *
   * A grant that signed may be on chain, so it is kept as
   * `needs_reconciliation`. One that never reached the signer is released: its
   * hold would otherwise outlive the failure and, because the same action is
   * refused while an earlier copy is open, block an honest retry until an owner
   * reconciled something that never left the process.
   */
  async closeAfterFailure(grant: AuthorizationGrant, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    if (this.#consumedGrants.has(grant)) {
      await this.settle(grant, { status: 'needs_reconciliation', error: { message } });
      return;
    }
    await this.release(grant, `failed before signing: ${message}`);
  }

  async release(grant: AuthorizationGrant, reason: string): Promise<void> {
    this.assertGrantKnown(grant);
    // A grant that has signed cannot be "released": its signature may already
    // be on chain, and releasing handed the amount back to the budget. The
    // wallet knows which grants signed, so it enforces the rule documented
    // above instead of trusting the caller (T8-5).
    if (this.#consumedGrants.has(grant)) {
      this.logger.warn('release() called on a signed grant; recording needs_reconciliation', {
        actionId: grant.actionId,
        reason,
      });
      await this.settle(grant, {
        status: 'needs_reconciliation',
        error: { message: `release refused after signing: ${reason}` },
      });
      return;
    }
    for (const id of [grant.spendId, grant.nativeSpendId]) {
      if (!id) continue;
      await this.store.updateSpendState(id, 'released', { meta: { releaseReason: reason } });
    }
    this.logger.debug('released authorization', { actionId: grant.actionId, reason });
    this.retireGrant(grant);
  }
}
