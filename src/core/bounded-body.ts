/**
 * Bounded response body reading.
 *
 * A body is remote input of arbitrary size. `response.text()` and
 * `response.json()` buffer all of it, so the only thing bounding a hostile
 * stream was the request timeout, and hundreds of megabytes can arrive well
 * inside thirty seconds in the process that holds the wallet. Every body the
 * x402 client reads goes through here instead: the stream is read chunk by
 * chunk, and cancelled the moment it passes the limit.
 */

import { PolicyDeniedError } from './errors.js';

/** Default cap on a response body: 4 MiB. */
export const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Upper bound an owner may configure: 64 MiB. */
export const MAX_RESPONSE_BYTES_CEILING = 64 * 1024 * 1024;

/** A response body exceeded the configured byte limit and was cancelled. */
export class ResponseTooLargeError extends PolicyDeniedError {
  readonly limit: number;

  constructor(limit: number, received: number, url?: string) {
    super(
      `The response body exceeded the ${limit} byte limit (http.maxResponseBytes) and was cancelled after ${received} bytes`,
      { limit, received, ...(url ? { url } : {}) },
    );
    this.limit = limit;
  }
}

/**
 * Read a body, refusing anything larger than `limit` bytes.
 *
 * A declared `content-length` above the limit is refused before any byte is
 * read. A stream that grows past the limit is cancelled at that point; the
 * bytes already read are discarded.
 */
export async function readBoundedBody(
  response: Response,
  limit: number,
  url?: string,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => {});
    throw new ResponseTooLargeError(limit, declared, url);
  }

  const body = response.body;
  if (!body) return new Uint8Array(0);

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new ResponseTooLargeError(limit, total, url);
      chunks.push(value);
    }
  } finally {
    // Cancelling a finished stream is a no-op; cancelling an unfinished one
    // stops the transfer rather than leaving the socket to drain.
    await reader.cancel().catch(() => {});
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Read at most `limit` bytes of a body as text and discard the rest.
 *
 * For error snippets that are only ever shown truncated: an oversize error
 * page is not a reason to fail, but it is not a reason to buffer it either.
 */
export async function readBodyPrefix(response: Response, limit: number): Promise<string> {
  const body = response.body;
  if (!body) return '';
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let text = '';
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = limit - total;
      const slice = value.byteLength > room ? value.subarray(0, room) : value;
      total += slice.byteLength;
      text += decoder.decode(slice, { stream: true });
    }
    text += decoder.decode();
  } catch {
    // A body cut off mid-stream still yields what arrived.
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text;
}

/** Statuses for which the Response constructor refuses a body. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * A copy of `response` whose body is the already-read `bytes`.
 *
 * Lets a caller still read `result.response` without a second, unbounded read
 * of the network stream.
 */
export function responseWithBody(response: Response, bytes: Uint8Array): Response {
  const status = response.status >= 200 && response.status <= 599 ? response.status : 200;
  return new Response(NULL_BODY_STATUSES.has(status) ? null : bytes, {
    status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
