/**
 * x402 client.
 *
 * The whole point of this file is the ordering:
 *
 *   request -> 402 -> parse -> normalize -> POLICY -> balance check -> sign
 *     -> persist -> retry -> persist settlement
 *
 * The runtime never wraps `fetch` with a signer and lets a library decide when
 * to pay. A model asking for a resource is a request to *inspect* a payment
 * requirement, not authorisation to meet it.
 *
 * Two rules are absolute here:
 *  - the authorization is persisted before it leaves the process, so a lost
 *    response is always reconcilable;
 *  - a 409 `nonce_already_used`, a timeout or an ambiguous failure never
 *    produces a second payment.
 */

import { getAddress } from 'viem';
import { actionHash } from '../actions/hash.js';
import type { X402PaymentAction } from '../actions/types.js';
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  ResponseTooLargeError,
  readBodyPrefix,
  readBoundedBody,
  responseWithBody,
} from '../core/bounded-body.js';
import type { Clock } from '../core/clock.js';
import {
  InsufficientBalanceError,
  X402ChallengeInvalidError,
  X402ReconciliationRequiredError,
} from '../core/errors.js';
import { newIdempotencyKey, random32 } from '../core/ids.js';
import { redactString } from '../core/redact.js';
import type { Logger } from '../core/logger.js';
import type { Address, Hex, JsonObject } from '../core/types.js';
import {
  DEFAULT_URL_POLICY,
  guardedFetchFollow,
  type DnsResolver,
  type GuardedFetchOptions,
  type GuardedFetchResult,
  type GuardedRequest,
  type UrlPolicy,
} from '../core/url-policy.js';
import type { Evaluation } from '../policy/engine.js';
import type { Store, X402PaymentRecord } from '../persistence/types.js';
import type { AgentWallet } from '../wallet/agent-wallet.js';
import { normalizeChallenge, selectPaymentOption } from './challenge.js';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
  readHeader,
} from './headers.js';
import {
  EIP3009_TYPES,
  HEADER_LEGACY_PAYMENT,
  HEADER_LEGACY_PAYMENT_RESPONSE,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  type Eip3009Authorization,
  type X402PaymentPayload,
  type X402PaymentRequired,
  type X402PaymentRequirements,
  type X402SettleResponse,
} from './types.js';

export interface X402FetchInit {
  method?: string;
  headers?: Record<string, string>;
  /** Object bodies are JSON-encoded. The same bytes are replayed on the paid retry. */
  body?: unknown;
  /** Restrict which CAIP-2 network is acceptable, before policy runs. */
  preferNetwork?: string;
  preferAsset?: string;
  scheme?: string;
  taskId?: string;
  /** Supply to make a retry idempotent across process restarts. */
  idempotencyKey?: string;
  /** Redeem an owner approval for this exact payment. */
  approvalId?: string;
  /** Business reference recorded with any ProofRails receipt. */
  reference?: string;
  timeoutMs?: number;
}

export interface X402PaymentSummary {
  paymentId: string;
  network: string;
  chainId: number;
  token: Address;
  amount: string;
  recipient: Address;
  facilitator?: string | undefined;
  endpoint: string;
  nonce: string;
  validUntil: number;
  transactionHash?: string | undefined;
  payer?: string | undefined;
  receiptId?: string | undefined;
  receiptUrl?: string | undefined;
  verifierUrl?: string | undefined;
  usdValue?: string | null;
}

export interface X402FetchResult {
  response: Response;
  /** Present only when a payment was actually made. */
  payment?: X402PaymentSummary;
  /** ProofRails identifiers when the service returned them. */
  evidence?: JsonObject;
  /** The resource body, decoded as JSON when the response says so. */
  data?: unknown;
}

export interface X402InspectResult {
  status: number;
  /** Absent when the resource was free. */
  challenge?: X402PaymentRequired;
  selected?: X402PaymentRequirements;
  action?: X402PaymentAction;
  evaluation?: Evaluation;
  /** True when the resource returned successfully without payment. */
  free: boolean;
}

export interface X402ClientOptions {
  wallet: AgentWallet;
  store: Store;
  clock: Clock;
  logger: Logger;
  fetchImpl?: typeof fetch;
  /**
   * Bounds every outbound request this client makes, before the first one.
   *
   * The URL is agent-chosen, so without this an `x402_fetch` is a request
   * forgery primitive against whatever the host can reach (FLARE-RT-003).
   * Defaults to HTTPS-only, public destinations only, three redirect hops.
   */
  urlPolicy?: UrlPolicy;
  /** Injectable DNS resolution, so tests can prove the check without a network. */
  resolveDns?: DnsResolver;
  /**
   * Whether to include split `v`/`r`/`s` alongside the packed signature.
   *
   * Defaults to `'include'`, which is what the ProofRails hosted facilitator
   * requires. `'omit'` sends the strict x402 v2 reference shape.
   */
  signatureComponents?: 'include' | 'omit';
  /** Reads the payer's token balance so an unaffordable payment is not signed. */
  readTokenBalance?: (
    chainId: number,
    token: Address,
    owner: Address,
  ) => Promise<{ raw: string; decimals: number; symbol: string } | undefined>;
  /**
   * Reads EIP-3009 `authorizationState(authorizer, nonce)` on the token, which
   * is true once that authorization has been used on chain. It is the only
   * source that can say whether a signed payment settled: a facilitator's
   * answer cannot, in either direction (T4). Returns undefined when the chain
   * cannot be read.
   */
  /**
   * Decimals the owner declares for x402 tokens, keyed by lowercase address.
   * Takes precedence over a chain read. Without either, a payment is unpriced
   * and USD caps deny it (T2-12).
   */
  tokenDecimals?: Record<string, number>;
  /** Reads `decimals()` and `symbol()` of a token on any chain it can reach. */
  readTokenMetadata?: (
    chainId: number,
    token: Address,
  ) => Promise<{ decimals: number; symbol: string } | undefined>;
  readAuthorizationState?: (
    chainId: number,
    token: Address,
    authorizer: Address,
    nonce: Hex,
  ) => Promise<boolean | undefined>;
  /**
   * Reads `authorizationState` together with the timestamp of the block it was
   * read at, both from the same RPC and the same block. `reconcile()` uses it
   * to decide expiry by chain time rather than the local clock: an unused
   * authorization is released only when that block is past `validBefore` plus
   * `reconcileGraceSeconds`. Without it, `reconcile()` never releases a hold.
   */
  readAuthorizationSnapshot?: (
    chainId: number,
    token: Address,
    authorizer: Address,
    nonce: Hex,
  ) => Promise<{ used: boolean; blockNumber: bigint; blockTimestamp: number } | undefined>;
  /** Chain-time margin past `validBefore` before an unused hold is released. Default 120 s. */
  reconcileGraceSeconds?: number;
}

/** Default margin, in seconds of chain time, past `validBefore` before a release. */
export const DEFAULT_RECONCILE_GRACE_SECONDS = 120;

/** A payment released as expired is re-checked until it has this many unused readings. */
const EXPIRY_CHECKS_TO_FINALIZE = 2;

/** Error-body bytes kept for a reconciliation record; the rest is discarded. */
const ERROR_SNIPPET_BYTES = 4096;

/** What `X402Client.reconcile()` concluded for one open payment. */
export interface X402ReconcileOutcome {
  paymentId: string;
  idempotencyKey: string;
  outcome: 'settled' | 'expired_unused' | 'pending' | 'unknown';
  detail: string;
}

/**
 * Redact and bound a caller-supplied string before it is persisted.
 *
 * The length cap is minimization rather than defence: a business reference or a
 * resource identifier has no reason to be a kilobyte, and an unbounded one is a
 * place for a payload to sit in the database.
 */
function boundedText(value: string, limit = 512): string {
  const safe = redactString(value);
  return safe.length > limit ? `${safe.slice(0, limit)}…[truncated]` : safe;
}

function toRequestInit(init: X402FetchInit): {
  method: string;
  headers: Record<string, string>;
  body?: string;
} {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.body === undefined || method === 'GET' || method === 'HEAD') {
    return { method, headers };
  }
  if (typeof init.body === 'string') {
    return { method, headers, body: init.body };
  }
  headers['content-type'] ??= 'application/json';
  return { method, headers, body: JSON.stringify(init.body) };
}

/**
 * First non-empty string among `names`, read from the settlement response and
 * then from its `extra`. Anything that is not a short plain string is ignored:
 * the header is server-controlled input that ends up in the store and in URLs.
 */
function settlementField(
  settle: X402SettleResponse | undefined,
  ...names: string[]
): string | undefined {
  if (!settle) return undefined;
  const sources = [settle as unknown as Record<string, unknown>, settle.extra ?? {}];
  for (const source of sources) {
    for (const name of names) {
      const value = source[name];
      if (typeof value === 'string' && value.length > 0 && value.length <= 2048) return value;
    }
  }
  return undefined;
}

export class X402Client {
  private readonly wallet: AgentWallet;
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly urlPolicy: UrlPolicy;
  private readonly resolveDns: DnsResolver | undefined;
  private readonly readTokenBalance: X402ClientOptions['readTokenBalance'];
  private readonly readAuthorizationState: X402ClientOptions['readAuthorizationState'];
  private readonly readTokenMetadata: X402ClientOptions['readTokenMetadata'];
  private readonly tokenDecimals: Record<string, number>;
  private readonly signatureComponents: 'include' | 'omit';
  private readonly readAuthorizationSnapshot: X402ClientOptions['readAuthorizationSnapshot'];
  private readonly reconcileGraceSeconds: number;
  private readonly maxResponseBytes: number;

  constructor(options: X402ClientOptions) {
    this.wallet = options.wallet;
    this.store = options.store;
    this.clock = options.clock;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.urlPolicy = options.urlPolicy ?? DEFAULT_URL_POLICY;
    this.resolveDns = options.resolveDns;
    this.readTokenBalance = options.readTokenBalance;
    this.readAuthorizationState = options.readAuthorizationState;
    this.readTokenMetadata = options.readTokenMetadata;
    this.tokenDecimals = Object.fromEntries(
      Object.entries(options.tokenDecimals ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    this.signatureComponents = options.signatureComponents ?? 'include';
    this.readAuthorizationSnapshot = options.readAuthorizationSnapshot;
    this.reconcileGraceSeconds = options.reconcileGraceSeconds ?? DEFAULT_RECONCILE_GRACE_SECONDS;
    this.maxResponseBytes = this.urlPolicy.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  /**
   * The single outbound door.
   *
   * Every request this client makes goes through here, so `inspect` and `fetch`
   * cannot drift apart on what they consider a legal destination. The audit
   * found the check missing from both, and one guard is harder to half-apply
   * than two.
   */
  private async guardedFetch(
    url: string,
    request: Omit<GuardedRequest, 'url'>,
    timeoutMs: number,
    options: GuardedFetchOptions = {},
  ): Promise<GuardedFetchResult> {
    return guardedFetchFollow(
      this.fetchImpl,
      url,
      { ...request, signal: AbortSignal.timeout(timeoutMs) },
      this.urlPolicy,
      this.resolveDns,
      options,
    );
  }

  /**
   * Fetch a resource without paying, and report what payment it would demand
   * and how policy would rule on it. Never signs.
   */
  async inspect(url: string, init: X402FetchInit = {}): Promise<X402InspectResult> {
    const request = toRequestInit(init);
    const reached = await this.guardedFetch(url, request, init.timeoutMs ?? 30_000);
    const { response } = reached;
    // inspect never reads a body; do not leave one streaming into the socket.
    await response.body?.cancel().catch(() => {});

    if (response.status !== 402) {
      return { status: response.status, free: response.ok };
    }

    // Policy rules on the host that actually demanded payment. Before the
    // 2026-12 audit this was the URL the caller asked for, so a trusted host
    // that redirected elsewhere carried the other host's challenge through
    // x402.allowedDomains.
    const payUrl = reached.url;
    const header = readHeader(response.headers, HEADER_PAYMENT_REQUIRED);
    if (!header) {
      throw new X402ChallengeInvalidError(
        `Server returned 402 without a ${HEADER_PAYMENT_REQUIRED} header`,
        { url: payUrl },
      );
    }

    const challenge = decodePaymentRequiredHeader(header);
    const selected = selectPaymentOption(challenge, {
      endpoint: payUrl,
      now: this.clock.nowSeconds(),
      ...(init.scheme ? { scheme: init.scheme } : {}),
      ...(init.preferNetwork ? { preferNetwork: init.preferNetwork } : {}),
      ...(init.preferAsset ? { preferAsset: init.preferAsset } : {}),
    });

    const action = await this.buildAction(payUrl, challenge, selected, init);
    const evaluation = await this.wallet.evaluate(action);

    return { status: 402, challenge, selected, action, evaluation, free: false };
  }

  /**
   * Fetch a resource, paying if, and only if, the owner's policy authorises
   * the exact payment the server demanded.
   */
  async fetch(url: string, init: X402FetchInit = {}): Promise<X402FetchResult> {
    const request = toRequestInit(init);
    const timeoutMs = init.timeoutMs ?? 30_000;

    const reached = await this.guardedFetch(url, request, timeoutMs);
    const first = reached.response;

    if (first.status !== 402) {
      // Free, or a genuine error. Either way no payment is involved, so a body
      // over the limit is a plain error here.
      return await this.readResponse(first, reached.url);
    }
    await first.body?.cancel().catch(() => {});

    // From here on everything is about the URL that returned the 402, not the
    // one the caller asked for. Policy (x402.allowedDomains), the persisted
    // record and the paid request all use it, and the paid request goes there
    // directly, so a redirect cannot carry the signature to another host.
    const payUrl = reached.url;
    const payRequest = reached.request;

    const header = readHeader(first.headers, HEADER_PAYMENT_REQUIRED);
    if (!header) {
      throw new X402ChallengeInvalidError(
        `Server returned 402 without a ${HEADER_PAYMENT_REQUIRED} header`,
        { url: payUrl },
      );
    }
    const challenge = decodePaymentRequiredHeader(header);
    const option = selectPaymentOption(challenge, {
      endpoint: payUrl,
      now: this.clock.nowSeconds(),
      ...(init.scheme ? { scheme: init.scheme } : {}),
      ...(init.preferNetwork ? { preferNetwork: init.preferNetwork } : {}),
      ...(init.preferAsset ? { preferAsset: init.preferAsset } : {}),
    });

    const idempotencyKey = init.idempotencyKey ?? newIdempotencyKey();

    // A previous run may already have paid for this exact intent.
    const previous = await this.store.findX402PaymentByIdempotencyKey(idempotencyKey);
    if (previous && previous.status !== 'failed') {
      throw new X402ReconciliationRequiredError(
        `A payment with idempotency key ${idempotencyKey} is already recorded as ${previous.status}. Reconcile it before requesting this resource again; the runtime will not pay twice for one key.`,
        {
          paymentId: previous.id,
          status: previous.status,
          transactionHash: previous.transactionHash ?? null,
          receiptId: previous.receiptId ?? null,
        },
      );
    }

    const action = await this.buildAction(payUrl, challenge, option, { ...init, idempotencyKey });

    // POLICY. Throws PolicyDeniedError or ApprovalRequiredError; in both cases
    // nothing has been signed and no money has moved.
    const grant = await this.wallet.authorize(action, {
      idempotencyKey,
      ...(init.approvalId ? { approvalId: init.approvalId } : {}),
    });

    try {
      const payer = (await this.wallet.evmAddress()) as Address | undefined;
      if (!payer) {
        throw new X402ChallengeInvalidError('No EVM signer address is available to pay with');
      }

      await this.assertAffordable(action, payer);

      const authorization: Eip3009Authorization = {
        from: getAddress(payer),
        to: getAddress(action.payTo),
        value: action.amount,
        validAfter: '0',
        // Derived from the action, not recomputed from the clock. The action
        // was built a moment earlier; recomputing here lets a one-second tick
        // produce a window wider than the one policy authorized, which the
        // wallet's binding check then rejects.
        validBefore: String(action.validUntil),
        nonce: random32(),
      };

      const record = await this.persistBeforeSigning(
        action,
        authorization,
        idempotencyKey,
        init,
        grant.spendId,
      );

      const signature = await this.wallet.signTypedData(grant, {
        domain: {
          name: String(option.extra['name']),
          version: String(option.extra['version']),
          chainId: action.chainId,
          verifyingContract: getAddress(action.token),
        },
        types: EIP3009_TYPES as unknown as Record<string, { name: string; type: string }[]>,
        primaryType: 'TransferWithAuthorization',
        message: {
          from: getAddress(authorization.from),
          to: getAddress(authorization.to),
          value: BigInt(authorization.value),
          validAfter: BigInt(authorization.validAfter),
          validBefore: BigInt(authorization.validBefore),
          nonce: authorization.nonce,
        },
      });

      // The packed signature is the standard field. The split components are
      // attached because the ProofRails facilitator reads those rather than
      // recovering them itself; see the note on `Eip3009Authorization`.
      const authorizationForWire: Eip3009Authorization =
        this.signatureComponents === 'include'
          ? {
              ...authorization,
              v: Number.parseInt(signature.slice(130, 132), 16),
              r: `0x${signature.slice(2, 66)}` as Hex,
              s: `0x${signature.slice(66, 130)}` as Hex,
            }
          : authorization;

      const payload: X402PaymentPayload = {
        x402Version: challenge.x402Version,
        accepted: option,
        payload: { authorization: authorizationForWire, signature },
        ...(challenge.resource ? { resource: challenge.resource } : {}),
        ...(challenge.extensions ? { extensions: challenge.extensions } : {}),
      };

      const encoded = encodePaymentSignatureHeader(payload);

      let paid: Response;
      try {
        // Straight to the URL that issued the challenge, with exactly the
        // request that reached it, and with redirects refused: a 3xx answer to
        // a signed request is an unknown outcome and is handled as one below.
        paid = (
          await this.guardedFetch(
            payUrl,
            {
              ...payRequest,
              headers: {
                ...payRequest.headers,
                [HEADER_PAYMENT_SIGNATURE]: encoded,
                [HEADER_LEGACY_PAYMENT]: encoded,
              },
            },
            timeoutMs,
            { redirect: 'error' },
          )
        ).response;
      } catch (error) {
        // The authorization was signed and may have reached the facilitator.
        // This is exactly the case where a naive client would pay twice.
        await this.store.updateX402Payment(record.id, { status: 'unknown' });
        await this.wallet.settle(grant, {
          status: 'needs_reconciliation',
          x402: { paymentId: record.id, nonce: authorization.nonce },
        });
        throw new X402ReconciliationRequiredError(
          `The paid request failed in transit after the authorization was signed: ${error instanceof Error ? error.message : String(error)}. Reconcile payment ${record.id} (nonce ${authorization.nonce}) before any retry.`,
          { paymentId: record.id, nonce: authorization.nonce, endpoint: action.endpoint },
        );
      }

      try {
        return await this.handlePaidResponse(grant, record, action, paid);
      } catch (error) {
        if (error instanceof X402ReconciliationRequiredError) throw error;
        // Anything else that fails after the signature left the process leaves
        // the outcome open. It must not reach the release below.
        const message = error instanceof Error ? error.message : String(error);
        throw await this.requireReconciliation(
          grant,
          record,
          `Handling the paid response failed after the authorization was signed (${message}).`,
          { handlingError: message.slice(0, 500) },
        );
      }
    } catch (error) {
      // Anything that threw before a signature can safely release the hold.
      if (
        error instanceof X402ReconciliationRequiredError ||
        error instanceof InsufficientBalanceError
      ) {
        if (error instanceof InsufficientBalanceError) {
          await this.wallet.release(grant, 'insufficient balance before signing').catch(() => {});
        }
        throw error;
      }
      await this.wallet.release(grant, 'x402 flow failed before signing').catch(() => {});
      throw error;
    }
  }

  /** Balance preflight so an authorization that cannot settle is never signed. */
  private async assertAffordable(action: X402PaymentAction, payer: Address): Promise<void> {
    if (!this.readTokenBalance) return;
    const balance = await this.readTokenBalance(action.chainId, action.token, payer).catch(
      () => undefined,
    );
    if (!balance) return;
    if (BigInt(balance.raw) < BigInt(action.amount)) {
      throw new InsufficientBalanceError(
        `Payer holds ${balance.raw} base units of ${balance.symbol} but the resource requires ${action.amount}`,
        {
          required: action.amount,
          available: balance.raw,
          token: action.token,
          symbol: balance.symbol,
        },
      );
    }
  }

  private async persistBeforeSigning(
    action: X402PaymentAction,
    authorization: Eip3009Authorization,
    idempotencyKey: string,
    init: X402FetchInit,
    spendId: string | undefined,
  ): Promise<X402PaymentRecord> {
    const now = this.clock.nowIso();
    const record: X402PaymentRecord = {
      id: `x402_${authorization.nonce.slice(2, 18)}`,
      idempotencyKey,
      actionHash: actionHash(action),
      endpoint: action.endpoint,
      network: action.caip2,
      token: action.token,
      amount: action.amount,
      payTo: action.payTo,
      facilitator: action.facilitator,
      nonce: authorization.nonce,
      validUntil: Number(authorization.validBefore),
      status: 'signed',
      // The address that signs. `payer` is later overwritten with what the
      // service reports; reconciliation must read the chain for this one.
      authorizer: authorization.from,
      ...(spendId ? { spendId } : {}),
      createdAt: now,
      updatedAt: now,
      ...(init.reference ? { businessReference: boundedText(init.reference) } : {}),
      meta: { resource: boundedText(action.resource ?? action.endpoint) },
    };
    // Audit rows go through `redact` in AuditLog, but payment rows are written
    // straight to the store, and `endpoint`/`resource`/`businessReference` are
    // caller text: an `?api_key=` in the URL was persisted verbatim
    // (FLARE-RT-004). Request headers and bodies are deliberately not persisted
    // at all: nothing above copies them into the record.
    await this.store.createX402Payment({
      ...record,
      endpoint: boundedText(record.endpoint),
    });
    return record;
  }

  /**
   * Leave a signed payment open for `reconcile()` and build the error to throw.
   *
   * Every outcome after signing that is not a verified success ends here: the
   * record becomes `unknown`, the grant `needs_reconciliation`, and the agent
   * gets an error whose next action is to reconcile, never to retry.
   */
  private async requireReconciliation(
    grant: Parameters<AgentWallet['settle']>[0],
    record: X402PaymentRecord,
    message: string,
    meta: JsonObject = {},
    settleExtra: JsonObject = {},
  ): Promise<X402ReconciliationRequiredError> {
    const { x402: extraX402, ...extra } = settleExtra;
    await this.store.updateX402Payment(record.id, {
      status: 'unknown',
      meta: { ...record.meta, ...meta },
    });
    await this.wallet.settle(grant, {
      status: 'needs_reconciliation',
      ...extra,
      x402: {
        paymentId: record.id,
        nonce: record.nonce,
        ...(extraX402 && typeof extraX402 === 'object' && !Array.isArray(extraX402)
          ? extraX402
          : meta),
      },
    });
    return new X402ReconciliationRequiredError(
      `${message} The authorization stays valid until ${record.validUntil}, so it may still settle; reconcile payment ${record.id} (nonce ${record.nonce}) before any retry. Do not create a second payment.`,
      { paymentId: record.id, nonce: record.nonce, endpoint: record.endpoint, ...meta },
    );
  }

  private async handlePaidResponse(
    grant: Parameters<AgentWallet['settle']>[0],
    record: X402PaymentRecord,
    action: X402PaymentAction,
    response: Response,
  ): Promise<X402FetchResult> {
    if (response.status === 409) {
      // The authorization nonce was already consumed. The money may already have
      // moved. Under no circumstances sign a replacement.
      const body = await readBodyPrefix(response, ERROR_SNIPPET_BYTES);
      throw await this.requireReconciliation(
        grant,
        record,
        'The service reported the authorization nonce as already used (HTTP 409); the payment may already have settled.',
        { conflict: body.slice(0, 500) },
        { x402: { conflict: true } },
      );
    }

    if (!response.ok) {
      // Every non-2xx answer after signing is ambiguous, 4xx and 3xx included.
      // The signed authorization stays valid on chain until validBefore, so a
      // server can reject the request and still submit it. Treating a 400 as
      // "nothing settled" let a retry sign a second payment (T4). Only the
      // chain can release this hold: see `reconcile()`. A 3xx is never
      // followed: the signature goes to one URL only.
      const body = await readBodyPrefix(response, ERROR_SNIPPET_BYTES);
      throw await this.requireReconciliation(
        grant,
        record,
        `The service returned HTTP ${response.status} after the authorization was signed.`,
        { httpStatus: response.status, body: body.slice(0, 500) },
        { error: { status: response.status, body: body.slice(0, 500) } },
      );
    }

    // A 2xx whose PAYMENT-RESPONSE cannot be read says nothing about whether
    // the payment settled. Before the 2026-12 audit it threw a challenge error
    // (next action: change_plan) with the record still `signed`, so a retry
    // without the same idempotency key signed again.
    const responseHeader = readHeader(
      response.headers,
      HEADER_PAYMENT_RESPONSE,
      HEADER_LEGACY_PAYMENT_RESPONSE,
    );
    let settle: X402SettleResponse | undefined;
    if (responseHeader) {
      try {
        settle = decodePaymentResponseHeader(responseHeader);
      } catch (error) {
        await response.body?.cancel().catch(() => {});
        const reason = error instanceof Error ? error.message : String(error);
        throw await this.requireReconciliation(
          grant,
          record,
          `The service answered HTTP ${response.status} with an unreadable PAYMENT-RESPONSE header (${reason}).`,
          { httpStatus: response.status, invalidPaymentResponse: reason.slice(0, 500) },
        );
      }
    }

    // Read the body before recording any outcome, so an oversize body cannot
    // leave a record marked settled with the resource lost.
    let read: { response: Response; data: unknown };
    try {
      read = await this.readResponse(response, action.endpoint);
    } catch (error) {
      if (!(error instanceof ResponseTooLargeError)) throw error;
      throw await this.requireReconciliation(
        grant,
        record,
        `The paid response body exceeded http.maxResponseBytes (${error.limit} bytes) and was discarded.`,
        { httpStatus: response.status, responseTooLarge: error.limit },
      );
    }

    // The hosted ProofRails server sends snake_case (`receipt_id`, `receipt_url`,
    // `verify_url`); camelCase and `extra` are accepted for other facilitators.
    const receiptId = settlementField(settle, 'receiptId', 'receipt_id');
    const receiptUrl = settlementField(settle, 'receiptUrl', 'receipt_url');
    const verifierUrl = settlementField(settle, 'verifierUrl', 'verify_url', 'verifier_url');

    // A facilitator's success is a claim. When the chain can be read, the
    // payment is settled only if the authorization was actually used (T4).
    const onChain =
      settle?.success && this.readAuthorizationState
        ? await this.readAuthorizationState(
            action.chainId,
            action.token,
            (record.authorizer ?? (await this.wallet.evmAddress())) as Address,
            record.nonce as Hex,
          ).catch(() => undefined)
        : undefined;
    const settled = Boolean(settle?.success) && onChain !== false;

    await this.store.updateX402Payment(record.id, {
      status: settled ? 'settled' : 'unknown',
      ...(onChain === false ? { meta: { unconfirmedSuccess: true } } : {}),
      ...(settle?.transaction ? { transactionHash: settle.transaction } : {}),
      ...(settle?.payer ? { payer: settle.payer } : {}),
      ...(receiptId ? { receiptId } : {}),
      ...(receiptUrl ? { receiptUrl } : {}),
      ...(verifierUrl ? { verifierUrl } : {}),
    });

    const payment: X402PaymentSummary = {
      paymentId: record.id,
      network: action.caip2,
      chainId: action.chainId,
      token: action.token,
      amount: action.amount,
      recipient: action.payTo,
      facilitator: action.facilitator,
      endpoint: action.endpoint,
      nonce: record.nonce,
      validUntil: record.validUntil,
      transactionHash: settle?.transaction,
      payer: settle?.payer,
      receiptId,
      receiptUrl,
      verifierUrl,
      usdValue: grant.evaluation.usdAmount,
    };

    await this.wallet.settle(grant, {
      status: settled ? 'confirmed' : 'needs_reconciliation',
      ...(settle?.transaction ? { transactionHash: settle.transaction } : {}),
      x402: payment as unknown as JsonObject,
    });

    this.logger.info('x402 payment settled', {
      paymentId: record.id,
      transaction: settle?.transaction,
      receiptId,
    });

    return {
      response: read.response,
      payment,
      ...(receiptId ? { evidence: { receiptId, receiptUrl, verifierUrl } as JsonObject } : {}),
      data: read.data,
    };
  }

  /**
   * Settle x402 payments whose outcome was left open, by asking the chain.
   *
   * - authorization used on chain: `settled`, and the spend is confirmed;
   * - unused, and the block it was read at is past `validBefore` plus
   *   `reconcileGraceSeconds`: it can never settle now, so the payment is
   *   `failed` and the hold is released. Expiry is decided by chain time, not
   *   the local clock, so clock skew or a lagging RPC cannot release an
   *   authorization that still settles;
   * - unused and not provably expired by chain time: `pending`, left as it is;
   * - chain unreadable: `unknown`, left as it is.
   *
   * Payments already released as expired are read again until a second reading
   * confirms them unused. One found used after all is marked `settled`, its
   * spend re-confirmed, and the event logged as an error.
   */
  async reconcile(): Promise<X402ReconcileOutcome[]> {
    const outcomes: X402ReconcileOutcome[] = [];
    const walletAddress = (await this.wallet.evmAddress()) as Address | undefined;
    const candidates = (await this.store.listX402Payments(10_000)).filter(
      (payment) =>
        ['signed', 'submitted', 'unknown'].includes(payment.status) ||
        (payment.status === 'failed' &&
          payment.meta['reason'] === 'expired unused' &&
          Number(payment.meta['expiryChecks'] ?? 0) < EXPIRY_CHECKS_TO_FINALIZE),
    );

    for (const payment of candidates) {
      const base = { paymentId: payment.id, idempotencyKey: payment.idempotencyKey };
      const recheck = payment.status === 'failed';
      const chainId = Number(payment.network.split(':')[1]);
      // The address that signed this authorization, recorded before signing.
      // Rows written before that field existed fall back to the wallet; the
      // `payer` column is what the service reported and is not trusted here.
      const authorizer = (payment.authorizer ?? walletAddress) as Address | undefined;
      const state = await this.readState(chainId, payment, authorizer);
      const spend = payment.spendId
        ? await this.store.getSpend(payment.spendId)
        : await this.store.findSpendByIdempotencyKey(payment.idempotencyKey);
      const expiryLine = payment.validUntil + this.reconcileGraceSeconds;

      if (state === undefined) {
        if (!recheck) {
          outcomes.push({ ...base, outcome: 'unknown', detail: 'authorization state unreadable' });
        }
        continue;
      }

      if (state.used) {
        await this.store.updateX402Payment(payment.id, {
          status: 'settled',
          meta: {
            ...payment.meta,
            reconciledAt: this.clock.nowIso(),
            ...(recheck ? { settledAfterRelease: true } : {}),
          },
        });
        if (spend) {
          await this.store.updateSpendState(spend.id, 'confirmed', {
            ...(recheck
              ? { meta: { reconfirmedReason: 'x402 authorization used after release' } }
              : {}),
          });
        }
        if (recheck) {
          this.logger.error(
            'x402 authorization previously released as expired was USED on chain; spend re-confirmed. Check for a second payment of the same obligation.',
            {
              paymentId: payment.id,
              idempotencyKey: payment.idempotencyKey,
              nonce: payment.nonce,
              spendId: spend?.id ?? null,
            },
          );
        }
        outcomes.push({
          ...base,
          outcome: 'settled',
          detail: recheck
            ? 'authorization used on chain after it had been released as expired; spend re-confirmed'
            : 'authorization used on chain',
        });
        continue;
      }

      const provablyExpired =
        state.blockTimestamp !== undefined && state.blockTimestamp > expiryLine;

      if (recheck) {
        if (provablyExpired) {
          await this.store.updateX402Payment(payment.id, {
            meta: {
              ...payment.meta,
              expiryChecks: Number(payment.meta['expiryChecks'] ?? 0) + 1,
            },
          });
        }
        continue;
      }

      if (provablyExpired) {
        await this.store.updateX402Payment(payment.id, {
          status: 'failed',
          meta: {
            ...payment.meta,
            reconciledAt: this.clock.nowIso(),
            reason: 'expired unused',
            expiryChecks: 1,
            chainTimestamp: state.blockTimestamp ?? null,
          },
        });
        if (spend) {
          await this.store.updateSpendState(spend.id, 'released', {
            meta: { releaseReason: 'x402 authorization expired unused' },
          });
        }
        outcomes.push({
          ...base,
          outcome: 'expired_unused',
          detail: `unused on chain at block time ${state.blockTimestamp}, past validBefore ${payment.validUntil} plus ${this.reconcileGraceSeconds}s`,
        });
      } else {
        outcomes.push({
          ...base,
          outcome: 'pending',
          detail:
            state.blockTimestamp === undefined
              ? `unused on chain; chain time unavailable, so it is not released (valid until ${payment.validUntil})`
              : `unused on chain at block time ${state.blockTimestamp}; not released before ${expiryLine} (validBefore ${payment.validUntil} plus ${this.reconcileGraceSeconds}s)`,
        });
      }
    }
    return outcomes;
  }

  /**
   * Whether an authorization was used, and the chain time of that reading.
   *
   * Prefers the snapshot reader, which reads both from one block. The plain
   * reader gives no chain time, so with it alone nothing is ever released.
   */
  private async readState(
    chainId: number,
    payment: X402PaymentRecord,
    authorizer: Address | undefined,
  ): Promise<{ used: boolean; blockTimestamp?: number } | undefined> {
    if (!authorizer || !Number.isInteger(chainId)) return undefined;
    const token = payment.token as Address;
    const nonce = payment.nonce as Hex;
    if (this.readAuthorizationSnapshot) {
      const snapshot = await this.readAuthorizationSnapshot(
        chainId,
        token,
        authorizer,
        nonce,
      ).catch(() => undefined);
      if (!snapshot || typeof snapshot.used !== 'boolean') return undefined;
      return Number.isFinite(snapshot.blockTimestamp)
        ? { used: snapshot.used, blockTimestamp: snapshot.blockTimestamp }
        : { used: snapshot.used };
    }
    if (!this.readAuthorizationState) return undefined;
    const used = await this.readAuthorizationState(chainId, token, authorizer, nonce).catch(
      () => undefined,
    );
    return used === undefined ? undefined : { used };
  }

  /**
   * Read a response body within `http.maxResponseBytes`.
   *
   * Returns a copy of the response carrying the bytes already read, so a
   * caller can still read `result.response` without a second, unbounded read.
   * Throws `ResponseTooLargeError` at the limit; a transport error mid-body
   * yields no data, as before.
   */
  private async readResponse(
    response: Response,
    url: string,
  ): Promise<{ response: Response; data: unknown }> {
    let bytes: Uint8Array;
    try {
      bytes = await readBoundedBody(response, this.maxResponseBytes, url);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) throw error;
      return { response, data: undefined };
    }
    const copy = responseWithBody(response, bytes);
    const contentType = response.headers.get('content-type') ?? '';
    const text = new TextDecoder().decode(bytes);
    try {
      return {
        response: copy,
        data: contentType.includes('application/json') ? JSON.parse(text) : text,
      };
    } catch {
      return { response: copy, data: undefined };
    }
  }

  /** Build the normalized action, enriching decimals/symbol where possible. */
  private async buildAction(
    url: string,
    challenge: X402PaymentRequired,
    option: X402PaymentRequirements,
    init: X402FetchInit,
  ): Promise<X402PaymentAction> {
    const base = normalizeChallenge(challenge, option, {
      endpoint: url,
      now: this.clock.nowSeconds(),
      ...(init.taskId ? { taskId: init.taskId } : {}),
      ...(init.idempotencyKey ? { idempotencyKey: init.idempotencyKey } : {}),
    });

    const declared = this.tokenDecimals[base.token.toLowerCase()];
    if (declared !== undefined) return { ...base, decimals: declared };

    const metadata = this.readTokenMetadata
      ? await this.readTokenMetadata(base.chainId, base.token).catch(() => undefined)
      : undefined;
    if (metadata) return { ...base, decimals: metadata.decimals, symbol: metadata.symbol };

    if (!this.readTokenBalance) return base;
    const payer = (await this.wallet.evmAddress()) as Address | undefined;
    if (!payer) return base;
    const balance = await this.readTokenBalance(base.chainId, base.token, payer).catch(
      () => undefined,
    );
    if (!balance) return base;
    return { ...base, decimals: balance.decimals, symbol: balance.symbol };
  }

  /** Look up a recorded payment so an agent can reconcile rather than re-pay. */
  async getPayment(paymentId: string): Promise<X402PaymentRecord | undefined> {
    return this.store.getX402Payment(paymentId);
  }

  async findPaymentByNonce(nonce: string): Promise<X402PaymentRecord | undefined> {
    return this.store.findX402PaymentByNonce(nonce);
  }

  async listPayments(limit = 50): Promise<X402PaymentRecord[]> {
    return this.store.listX402Payments(limit);
  }
}
