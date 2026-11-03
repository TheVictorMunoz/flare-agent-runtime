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
  guardedFetch,
  type DnsResolver,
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
}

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
  }

  /**
   * The single outbound door.
   *
   * Every request this client makes goes through here, so `inspect` and `fetch`
   * cannot drift apart on what they consider a legal destination — the audit
   * found the check missing from both, and one guard is harder to half-apply
   * than two.
   */
  private async guardedFetch(url: string, init: RequestInit): Promise<Response> {
    return guardedFetch(this.fetchImpl, url, init, this.urlPolicy, this.resolveDns);
  }

  /**
   * Fetch a resource without paying, and report what payment it would demand
   * and how policy would rule on it. Never signs.
   */
  async inspect(url: string, init: X402FetchInit = {}): Promise<X402InspectResult> {
    const request = toRequestInit(init);
    const response = await this.guardedFetch(url, {
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
    });

    if (response.status !== 402) {
      return { status: response.status, free: response.ok };
    }

    const header = readHeader(response.headers, HEADER_PAYMENT_REQUIRED);
    if (!header) {
      throw new X402ChallengeInvalidError(
        `Server returned 402 without a ${HEADER_PAYMENT_REQUIRED} header`,
        { url },
      );
    }

    const challenge = decodePaymentRequiredHeader(header);
    const selected = selectPaymentOption(challenge, {
      endpoint: url,
      now: this.clock.nowSeconds(),
      ...(init.scheme ? { scheme: init.scheme } : {}),
      ...(init.preferNetwork ? { preferNetwork: init.preferNetwork } : {}),
      ...(init.preferAsset ? { preferAsset: init.preferAsset } : {}),
    });

    const action = await this.buildAction(url, challenge, selected, init);
    const evaluation = await this.wallet.evaluate(action);

    return { status: 402, challenge, selected, action, evaluation, free: false };
  }

  /**
   * Fetch a resource, paying if — and only if — the owner's policy authorises
   * the exact payment the server demanded.
   */
  async fetch(url: string, init: X402FetchInit = {}): Promise<X402FetchResult> {
    const request = toRequestInit(init);
    const timeoutMs = init.timeoutMs ?? 30_000;

    const first = await this.guardedFetch(url, {
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (first.status !== 402) {
      // Free, or a genuine error. Either way no payment is involved.
      return { response: first, data: await this.decodeBody(first) };
    }

    const header = readHeader(first.headers, HEADER_PAYMENT_REQUIRED);
    if (!header) {
      throw new X402ChallengeInvalidError(
        `Server returned 402 without a ${HEADER_PAYMENT_REQUIRED} header`,
        { url },
      );
    }
    const challenge = decodePaymentRequiredHeader(header);
    const option = selectPaymentOption(challenge, {
      endpoint: url,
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

    const action = await this.buildAction(url, challenge, option, { ...init, idempotencyKey });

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

      const record = await this.persistBeforeSigning(action, authorization, idempotencyKey, init);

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
        paid = await this.guardedFetch(url, {
          method: request.method,
          headers: {
            ...request.headers,
            [HEADER_PAYMENT_SIGNATURE]: encoded,
            [HEADER_LEGACY_PAYMENT]: encoded,
          },
          ...(request.body !== undefined ? { body: request.body } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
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
          { paymentId: record.id, nonce: authorization.nonce, endpoint: url },
        );
      }

      return await this.handlePaidResponse(grant, record, action, paid, url);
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
      createdAt: now,
      updatedAt: now,
      ...(init.reference ? { businessReference: boundedText(init.reference) } : {}),
      meta: { resource: boundedText(action.resource ?? action.endpoint) },
    };
    // Audit rows go through `redact` in AuditLog, but payment rows are written
    // straight to the store, and `endpoint`/`resource`/`businessReference` are
    // caller text: an `?api_key=` in the URL was persisted verbatim
    // (FLARE-RT-004). Request headers and bodies are deliberately not persisted
    // at all — nothing above copies them into the record.
    await this.store.createX402Payment({
      ...record,
      endpoint: boundedText(record.endpoint),
    });
    return record;
  }

  private async handlePaidResponse(
    grant: Parameters<AgentWallet['settle']>[0],
    record: X402PaymentRecord,
    action: X402PaymentAction,
    response: Response,
    url: string,
  ): Promise<X402FetchResult> {
    const responseHeader = readHeader(
      response.headers,
      HEADER_PAYMENT_RESPONSE,
      HEADER_LEGACY_PAYMENT_RESPONSE,
    );

    if (response.status === 409) {
      // The authorization nonce was already consumed. The money may already have
      // moved. Under no circumstances sign a replacement.
      const body = await response.text().catch(() => '');
      await this.store.updateX402Payment(record.id, {
        status: 'unknown',
        meta: { conflict: body.slice(0, 500) },
      });
      await this.wallet.settle(grant, {
        status: 'needs_reconciliation',
        x402: { paymentId: record.id, nonce: record.nonce, conflict: true },
      });
      throw new X402ReconciliationRequiredError(
        `The service reported the authorization nonce as already used (HTTP 409). Payment ${record.id} may already have settled. Reconcile before any further action; do not create a second payment.`,
        { paymentId: record.id, nonce: record.nonce, endpoint: url, body: body.slice(0, 500) },
      );
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      // Every non-2xx answer after signing is ambiguous, 4xx included. The
      // signed authorization stays valid on chain until validBefore, so a
      // server can reject the request and still submit it. Treating a 400 as
      // "nothing settled" let a retry sign a second payment (T4). Only the
      // chain can release this hold: see `reconcile()`.
      await this.store.updateX402Payment(record.id, {
        status: 'unknown',
        meta: { httpStatus: response.status, body: body.slice(0, 500) },
      });
      await this.wallet.settle(grant, {
        status: 'needs_reconciliation',
        error: { status: response.status, body: body.slice(0, 500) },
        x402: { paymentId: record.id, nonce: record.nonce },
      });
      throw new X402ReconciliationRequiredError(
        `The service returned HTTP ${response.status} after the authorization was signed. The authorization stays valid until ${record.validUntil}, so it may still settle; reconcile payment ${record.id} before retrying.`,
        {
          paymentId: record.id,
          nonce: record.nonce,
          status: response.status,
          body: body.slice(0, 500),
        },
      );
    }

    let settle: X402SettleResponse | undefined;
    if (responseHeader) {
      settle = decodePaymentResponseHeader(responseHeader);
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
            (await this.wallet.evmAddress()) as Address,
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
      response,
      payment,
      ...(receiptId ? { evidence: { receiptId, receiptUrl, verifierUrl } as JsonObject } : {}),
      data: await this.decodeBody(response),
    };
  }

  /**
   * Settle x402 payments whose outcome was left open, by asking the chain.
   *
   * - authorization used on chain: `settled`, and the spend is confirmed;
   * - unused and past `validBefore`: it can never settle now, so the payment
   *   is `failed` and the hold is released. This is the only state in which
   *   releasing is provably safe;
   * - unused and still valid: `pending`, left as it is;
   * - chain unreadable: `unknown`, left as it is.
   */
  async reconcile(): Promise<X402ReconcileOutcome[]> {
    const outcomes: X402ReconcileOutcome[] = [];
    const payer = (await this.wallet.evmAddress()) as Address | undefined;
    const open = (await this.store.listX402Payments(10_000)).filter((payment) =>
      ['signed', 'submitted', 'unknown'].includes(payment.status),
    );
    for (const payment of open) {
      const base = { paymentId: payment.id, idempotencyKey: payment.idempotencyKey };
      const chainId = Number(payment.network.split(':')[1]);
      const used =
        payer && this.readAuthorizationState && Number.isInteger(chainId)
          ? await this.readAuthorizationState(
              chainId,
              payment.token as Address,
              payer,
              payment.nonce as Hex,
            ).catch(() => undefined)
          : undefined;
      const spend = await this.store.findSpendByIdempotencyKey(payment.idempotencyKey);

      if (used === undefined) {
        outcomes.push({ ...base, outcome: 'unknown', detail: 'authorization state unreadable' });
      } else if (used) {
        await this.store.updateX402Payment(payment.id, { status: 'settled' });
        if (spend) await this.store.updateSpendState(spend.id, 'confirmed');
        outcomes.push({ ...base, outcome: 'settled', detail: 'authorization used on chain' });
      } else if (this.clock.nowSeconds() > payment.validUntil) {
        await this.store.updateX402Payment(payment.id, {
          status: 'failed',
          meta: { reconciledAt: this.clock.nowIso(), reason: 'expired unused' },
        });
        if (spend) {
          await this.store.updateSpendState(spend.id, 'released', {
            meta: { releaseReason: 'x402 authorization expired unused' },
          });
        }
        outcomes.push({
          ...base,
          outcome: 'expired_unused',
          detail: `unused on chain and expired at ${payment.validUntil}`,
        });
      } else {
        outcomes.push({
          ...base,
          outcome: 'pending',
          detail: `unused on chain but valid until ${payment.validUntil}`,
        });
      }
    }
    return outcomes;
  }

  private async decodeBody(response: Response): Promise<unknown> {
    const contentType = response.headers.get('content-type') ?? '';
    const clone = response.clone();
    try {
      if (contentType.includes('application/json')) return await clone.json();
      return await clone.text();
    } catch {
      return undefined;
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
