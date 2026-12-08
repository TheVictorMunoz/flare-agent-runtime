/**
 * ProofRails adapter.
 *
 * Optional. The runtime works without it; when enabled, it connects x402
 * payments to receipts and evidence automatically.
 *
 * Two behaviours matter most and are enforced here rather than left to callers:
 *
 *  - `payment submitted` is not `receipt anchored`. A receipt is complete only
 *    when its current bundle hash is the value committed on chain, so
 *    `waitForReceipt` resolves on `anchored`, stops on `failed`, and treats a
 *    polling timeout as "still pending", never as failure.
 *  - a slow or failed receipt is never a reason to pay again. Nothing in this
 *    file can initiate a payment.
 */

import {
  ProofRailsNotConfiguredError,
  ProofRailsReceiptFailedError,
  ProofRailsTimeoutError,
} from '../core/errors.js';
import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/logger.js';
import { trimTrailingSlashes } from '../core/url-policy.js';
import type { Store } from '../persistence/types.js';
import {
  TERMINAL_RECEIPT_STATUSES,
  type ProofRailsReceipt,
  type RecordPaymentRequest,
  type RecordPaymentResponse,
  type VerifyRequest,
  type VerifyResponse,
} from './types.js';
import { readBoundedJson, readBoundedText } from './http.js';

export const PROOFRAILS_DEFAULT_BASE_URL = 'https://app.proofrails.com';

/**
 * Largest ProofRails JSON response the client reads. A receipt is well under a
 * kilobyte; the cap only exists so a hostile or broken server cannot make the
 * runtime buffer an unbounded body.
 */
export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

export interface ProofRailsClientOptions {
  baseUrl?: string;
  /** Server-side project key. Needed only for write and project-scoped routes. */
  apiKey?: string;
  fetchImpl?: typeof fetch;
  clock: Clock;
  logger: Logger;
  store: Store;
  timeoutMs?: number;
  /** Ceiling on a JSON response body. Defaults to 1 MiB. */
  maxResponseBytes?: number;
  /**
   * How the poll loop waits. Injectable so a test can drive a fixed clock
   * instead of sleeping in real time, and so the deadline check stays
   * consistent with whatever clock the runtime was given.
   */
  sleep?: (ms: number) => Promise<void>;
}

export interface WaitForReceiptOptions {
  /** Total wall-clock budget. Defaults to 5 minutes. */
  timeoutMs?: number;
  /** First delay between polls. Doubles up to `maxDelayMs`. */
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** Called after each poll. */
  onPoll?: (receipt: ProofRailsReceipt, attempt: number) => void;
}

export class ProofRailsClient {
  readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly store: Store;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ProofRailsClientOptions) {
    this.baseUrl = trimTrailingSlashes(options.baseUrl ?? PROOFRAILS_DEFAULT_BASE_URL);
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.clock = options.clock;
    this.logger = options.logger;
    this.store = options.store;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  get hasWriteCredentials(): boolean {
    return Boolean(this.apiKey);
  }

  private async request<T>(
    path: string,
    init: { method?: string; body?: unknown; requiresKey?: boolean } = {},
  ): Promise<T> {
    if (init.requiresKey && !this.apiKey) {
      throw new ProofRailsNotConfiguredError(
        `${path} requires a ProofRails project API key. Set PROOFRAILS_API_KEY, or use the public read routes.`,
        { path },
      );
    }

    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.apiKey) headers['X-API-Key'] = this.apiKey;
    if (init.body !== undefined) headers['content-type'] = 'application/json';

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      // A followed redirect would replay X-API-Key to wherever the Location
      // header points, including another origin. The API does not redirect, so
      // a redirect is an error rather than something to follow.
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const text = await readBoundedText(response, 4096);
      throw new ProofRailsReceiptFailedError(
        `ProofRails ${init.method ?? 'GET'} ${path} returned HTTP ${response.status}: ${text.slice(0, 300)}`,
        { path, status: response.status },
      );
    }
    return readBoundedJson<T>(response, this.maxResponseBytes, `ProofRails ${path} response`);
  }

  /** Service health. Public route. */
  async health(): Promise<unknown> {
    return this.request('/v1/health');
  }

  /**
   * Record a payment that already happened.
   *
   * This does not move funds. ProofRails deduplicates on both
   * (chain, tip_tx_hash) and `reference`, so a retry with the original values
   * returns the original receipt rather than creating a second one.
   */
  async recordPayment(request: RecordPaymentRequest): Promise<RecordPaymentResponse> {
    return this.request<RecordPaymentResponse>('/v1/iso/record-tip', {
      method: 'POST',
      body: request,
      requiresKey: true,
    });
  }

  /** Public receipt lookup. */
  async getReceipt(receiptId: string): Promise<ProofRailsReceipt> {
    return this.request<ProofRailsReceipt>(`/v1/iso/receipts/${encodeURIComponent(receiptId)}`);
  }

  /** Artifacts generated for a receipt. Public route. */
  async getMessages(receiptId: string): Promise<unknown> {
    return this.request(`/v1/iso/messages/${encodeURIComponent(receiptId)}`);
  }

  /** Receipt event history. Public route. */
  async getEvents(receiptId: string): Promise<unknown> {
    return this.request(`/v1/iso/events/${encodeURIComponent(receiptId)}`);
  }

  /** Anchor records for a receipt. Public route. */
  async getAnchors(receiptId: string): Promise<unknown> {
    return this.request(`/v1/anchors/${encodeURIComponent(receiptId)}`);
  }

  /** Hosted verification. Downloads and hashes the ZIP when a URL is supplied. */
  async verify(request: VerifyRequest): Promise<VerifyResponse> {
    if (!request.bundle_url && !request.bundle_hash) {
      throw new ProofRailsNotConfiguredError('verify needs bundle_url, bundle_hash, or both');
    }
    return this.request<VerifyResponse>('/v1/iso/verify', { method: 'POST', body: request });
  }

  /**
   * Poll until the receipt reaches a terminal state.
   *
   * Bounded and exponential. A timeout resolves as `ProofRailsTimeoutError` with
   * `recommendedNextAction: 'wait'`. The receipt is not failed; the poll simply
   * ran out of budget, and nothing about that justifies another payment.
   */
  async waitForReceipt(
    receiptId: string,
    options: WaitForReceiptOptions = {},
  ): Promise<ProofRailsReceipt> {
    const budgetMs = options.timeoutMs ?? 300_000;
    const started = this.clock.now();
    const maxDelay = options.maxDelayMs ?? 15_000;
    let delay = options.initialDelayMs ?? 1_000;
    let attempt = 0;
    /**
     * Time deliberately waited, tracked separately from the clock. The clock may
     * be injected and may not advance on its own, so the budget is spent against
     * whichever of the two moves first.
     */
    let slept = 0;
    let last: ProofRailsReceipt | undefined;

    for (;;) {
      attempt += 1;
      const receipt = await this.getReceipt(receiptId);
      last = receipt;
      options.onPoll?.(receipt, attempt);
      await this.persistReceiptStatus(receiptId, receipt);

      if (receipt.status === 'anchored') return receipt;
      if (receipt.status === 'failed') {
        throw new ProofRailsReceiptFailedError(
          `ProofRails receipt ${receiptId} reached the failed state. The payment itself is unaffected; do not repay.`,
          { receiptId, status: receipt.status },
        );
      }
      if (!TERMINAL_RECEIPT_STATUSES.includes(receipt.status)) {
        const elapsed = Math.max(this.clock.now() - started, slept);
        if (elapsed + delay >= budgetMs) break;
        await this.sleep(delay);
        slept += delay;
        delay = Math.min(delay * 2, maxDelay);
        continue;
      }
      break;
    }

    throw new ProofRailsTimeoutError(
      `Receipt ${receiptId} was still ${last?.status ?? 'pending'} when the polling budget ran out. This is not a failure of the receipt and must never trigger another payment; poll again later.`,
      { receiptId, lastStatus: last?.status ?? 'unknown', attempts: attempt },
    );
  }

  /** Mirror the receipt state onto the persisted payment record. */
  private async persistReceiptStatus(receiptId: string, receipt: ProofRailsReceipt): Promise<void> {
    const payments = await this.store.listX402Payments(200);
    const match = payments.find((entry) => entry.receiptId === receiptId);
    if (!match) return;
    await this.store.updateX402Payment(match.id, {
      receiptStatus: receipt.status,
      meta: {
        ...match.meta,
        bundleHash: receipt.bundle_hash ?? null,
        flareTxId: receipt.flare_txid ?? null,
        bundleUrl: receipt.bundle_url ?? null,
      },
    });
    this.logger.debug('proofrails receipt state', { receiptId, status: receipt.status });
  }
}
