/**
 * Flare Confidential Compute adapter.
 *
 * FCC itself is not rebuilt here. An FCC deployment has two parts: a TEE machine
 * that is not publicly reachable, and a publicly reachable TEE proxy that manages
 * queues and results. This adapter talks to the proxy through a small, generic
 * request/poll interface, so any extension can be registered as a runtime tool
 * without changing the core.
 *
 * The lifecycle is generalised from the pattern in
 * `flare-foundation/fce-weather-insurance-x402-agent`: submit an invocation, get
 * a handle, poll until a result or an error, surface both clearly.
 *
 * When reaching an extension costs money (because the proxy is x402-gated), the
 * payment goes through the same policy path as any other payment. A confidential
 * request body never enters an audit record; only its SHA-256 digest does.
 */

import { canonicalStringify } from '../core/json.js';
import type { Clock } from '../core/clock.js';
import { FccInvocationError } from '../core/errors.js';
import { sha256Hex } from '../core/ids.js';
import type { Logger } from '../core/logger.js';
import { trimTrailingSlashes } from '../core/url-policy.js';
import type { JsonObject } from '../core/types.js';
import type { FccAction } from '../actions/types.js';
import type { X402Client, X402FetchInit } from '../x402/client.js';
import type { RegisteredTool, ToolContext } from '../tools/registry.js';

export interface FccExtensionInfo {
  extension: string;
  /** Proxy base URL. */
  endpoint: string;
  /** Whatever the proxy reports about itself: code versions, machines, health. */
  info: JsonObject;
  /** True when calls to this extension are x402-gated. */
  paid: boolean;
}

export interface FccInvocation {
  /** Handle returned by the proxy, used to poll. */
  requestId: string;
  extension: string;
  method: string;
  status: 'pending' | 'completed' | 'failed';
  submittedAt: string;
}

export interface FccResult {
  requestId: string;
  status: 'pending' | 'completed' | 'failed';
  result?: unknown;
  error?: string;
  /** TEE attestation material when the proxy returns any. Not interpreted here. */
  attestation?: JsonObject;
}

export interface FccAdapterOptions {
  /** Proxy base URL, e.g. `https://proxy.example.com`. */
  baseUrl: string;
  extension: string;
  /** Set when the proxy requires x402 payment. */
  paid?: boolean;
  /** Route templates. Defaults follow the weather-agent proxy shape. */
  routes?: {
    info?: string;
    invoke?: string;
    result?: string;
  };
  headers?: Record<string, string>;
  timeoutMs?: number;
  clock: Clock;
  logger: Logger;
  fetchImpl?: typeof fetch;
  /** Required when `paid` is true; payments then run through runtime policy. */
  x402?: X402Client;
  /** How the poll loop waits. Injectable for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_ROUTES = {
  info: '/info',
  invoke: '/invoke',
  result: '/result/{requestId}',
};

export class FccAdapter {
  readonly extension: string;
  readonly baseUrl: string;
  readonly paid: boolean;

  private readonly routes: Required<NonNullable<FccAdapterOptions['routes']>>;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly x402: X402Client | undefined;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: FccAdapterOptions) {
    this.extension = options.extension;
    this.baseUrl = trimTrailingSlashes(options.baseUrl);
    this.paid = options.paid === true;
    this.routes = { ...DEFAULT_ROUTES, ...(options.routes ?? {}) };
    this.headers = options.headers ?? {};
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.clock = options.clock;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.x402 = options.x402;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

    if (this.paid && !this.x402) {
      throw new FccInvocationError(
        `FCC extension ${this.extension} is marked paid but no x402 client was supplied. A paid FCC call must go through runtime payment policy.`,
        'change_plan',
        { extension: this.extension },
      );
    }
  }

  /** Normalized action for an invocation, so policy can rule on it. */
  buildAction(method: string, payload: unknown, context: ToolContext = {}): FccAction {
    const url = new URL(`${this.baseUrl}${this.routes.invoke}`);
    return {
      type: 'fcc_invoke',
      domain: 'http',
      extension: this.extension,
      method,
      endpoint: url.toString(),
      domainName: url.hostname,
      payloadHash: sha256Hex(canonicalStringify(payload)),
      ...(this.paid ? { paid: true } : {}),
      ...(context.taskId ? { taskId: context.taskId } : {}),
      ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
    };
  }

  /** Extension metadata reported by the proxy. */
  async getExtensionInfo(): Promise<FccExtensionInfo> {
    const url = `${this.baseUrl}${this.routes.info}`;
    try {
      const response = await this.fetchImpl(url, {
        headers: { accept: 'application/json', ...this.headers },
        // Owner headers (often credentials) must not be replayed to whatever a
        // redirect points at, so redirects are refused rather than followed.
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return {
        extension: this.extension,
        endpoint: this.baseUrl,
        info: (await response.json()) as JsonObject,
        paid: this.paid,
      };
    } catch (error) {
      throw new FccInvocationError(
        `Could not read FCC extension info for ${this.extension} at ${url}: ${error instanceof Error ? error.message : String(error)}`,
        'retry',
        { extension: this.extension, endpoint: url },
      );
    }
  }

  /**
   * Submit an invocation.
   *
   * When the proxy is x402-gated the call goes through `X402Client`, which means
   * the payment is normalized, policy-checked and recorded exactly like any
   * other payment. There is no bypass for confidential compute.
   */
  async invoke(
    method: string,
    payload: unknown,
    options: { context?: ToolContext; x402?: X402FetchInit } = {},
  ): Promise<FccInvocation> {
    const url = `${this.baseUrl}${this.routes.invoke}`;
    const body = { method, payload };

    if (this.paid && this.x402) {
      const result = await this.x402.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.headers },
        body,
        ...(options.context?.taskId ? { taskId: options.context.taskId } : {}),
        ...(options.context?.idempotencyKey
          ? { idempotencyKey: options.context.idempotencyKey }
          : {}),
        ...(options.x402 ?? {}),
      });
      return this.toInvocation(method, result.data);
    }

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...this.headers,
        },
        body: JSON.stringify(body),
        // Owner headers (often credentials) must not be replayed to whatever a
        // redirect points at, so redirects are refused rather than followed.
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
      }
      return this.toInvocation(method, await response.json());
    } catch (error) {
      throw new FccInvocationError(
        `FCC invocation of ${this.extension}.${method} failed: ${error instanceof Error ? error.message : String(error)}`,
        'retry',
        { extension: this.extension, method },
      );
    }
  }

  private toInvocation(method: string, data: unknown): FccInvocation {
    const record = (data ?? {}) as Record<string, unknown>;
    const requestId =
      (record['requestId'] as string | undefined) ??
      (record['request_id'] as string | undefined) ??
      (record['id'] as string | undefined);
    if (!requestId) {
      throw new FccInvocationError(
        `FCC proxy accepted the ${this.extension}.${method} invocation but returned no request id, so the result cannot be polled.`,
        'change_plan',
        { extension: this.extension, method },
      );
    }
    return {
      requestId,
      extension: this.extension,
      method,
      status: 'pending',
      submittedAt: this.clock.nowIso(),
    };
  }

  /** One poll of a submitted invocation. */
  async getResult(requestId: string): Promise<FccResult> {
    const url = `${this.baseUrl}${this.routes.result.replace('{requestId}', encodeURIComponent(requestId))}`;
    try {
      const response = await this.fetchImpl(url, {
        headers: { accept: 'application/json', ...this.headers },
        // Owner headers (often credentials) must not be replayed to whatever a
        // redirect points at, so redirects are refused rather than followed.
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.status === 404) {
        return { requestId, status: 'pending' };
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
      }
      const data = (await response.json()) as Record<string, unknown>;
      const status = String(data['status'] ?? 'pending');
      return {
        requestId,
        status: status === 'completed' || status === 'failed' ? status : 'pending',
        ...(data['result'] !== undefined ? { result: data['result'] } : {}),
        ...(data['error'] ? { error: String(data['error']) } : {}),
        ...(data['attestation'] ? { attestation: data['attestation'] as JsonObject } : {}),
      };
    } catch (error) {
      throw new FccInvocationError(
        `Could not poll FCC result ${requestId}: ${error instanceof Error ? error.message : String(error)}`,
        'retry',
        { extension: this.extension, requestId },
      );
    }
  }

  /** Poll until the invocation resolves, with a bounded budget. */
  async waitForResult(
    requestId: string,
    options: { timeoutMs?: number; initialDelayMs?: number; maxDelayMs?: number } = {},
  ): Promise<FccResult> {
    const budgetMs = options.timeoutMs ?? 120_000;
    const started = this.clock.now();
    let delay = options.initialDelayMs ?? 1_000;
    const maxDelay = options.maxDelayMs ?? 10_000;
    /** Waited time, tracked separately so an injected clock cannot stall the loop. */
    let slept = 0;

    for (;;) {
      const result = await this.getResult(requestId);
      if (result.status === 'completed') return result;
      if (result.status === 'failed') {
        throw new FccInvocationError(
          `FCC request ${requestId} failed: ${result.error ?? 'no reason given'}`,
          'change_plan',
          { extension: this.extension, requestId },
        );
      }
      const elapsed = Math.max(this.clock.now() - started, slept);
      if (elapsed + delay >= budgetMs) {
        throw new FccInvocationError(
          `FCC request ${requestId} was still pending when the polling budget ran out. It may still complete; poll again rather than re-invoking.`,
          'wait',
          { extension: this.extension, requestId },
        );
      }
      await this.sleep(delay);
      slept += delay;
      delay = Math.min(delay * 2, maxDelay);
      this.logger.debug('polling FCC result', { requestId, extension: this.extension });
    }
  }
}

export interface CreateFccToolOptions {
  name: string;
  description: string;
  adapter: FccAdapter;
  /** Method dispatched on the extension. Defaults to the tool name. */
  method?: string;
  inputSchema: JsonObject;
  /** Wait for the result inside the tool call. Defaults to true. */
  await?: boolean;
  timeoutMs?: number;
}

/**
 * Wrap an FCC extension as a runtime tool.
 *
 * This is the registration path third-party extensions use; adding one requires
 * no change to the core runtime.
 */
export function createFccTool(options: CreateFccToolOptions): RegisteredTool<JsonObject, unknown> {
  const method = options.method ?? options.name;
  const adapter = options.adapter;

  return {
    name: options.name,
    description: options.description,
    risk: adapter.paid ? 'paid-read' : 'free-read',
    inputSchema: options.inputSchema,
    metadata: { extension: adapter.extension, endpoint: adapter.baseUrl, method },
    toAction: (input, context) => adapter.buildAction(method, input, context),
    async execute(input, context) {
      const invocation = await adapter.invoke(method, input, { context });
      if (options.await === false) return invocation;
      return adapter.waitForResult(invocation.requestId, {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
    },
  };
}
