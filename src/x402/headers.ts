/**
 * x402 header codecs.
 *
 * Base64 of UTF-8 JSON, matching `@x402/core`'s `safeBase64Encode`. Decoding is
 * strict: a malformed header is rejected rather than coerced, because the header
 * is the document that decides how much money moves.
 */

import { X402ChallengeInvalidError } from '../core/errors.js';
import type { X402PaymentPayload, X402PaymentRequired, X402SettleResponse } from './types.js';

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export function encodeBase64Json(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

export function decodeBase64Json<T>(header: string, what: string): T {
  const trimmed = header.trim();
  if (!trimmed || !BASE64_PATTERN.test(trimmed)) {
    throw new X402ChallengeInvalidError(`${what} header is not valid base64`, { what });
  }
  let text: string;
  try {
    text = Buffer.from(trimmed, 'base64').toString('utf8');
  } catch (error) {
    throw new X402ChallengeInvalidError(
      `${what} header could not be base64-decoded: ${error instanceof Error ? error.message : String(error)}`,
      { what },
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new X402ChallengeInvalidError(
      `${what} header did not contain valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { what },
    );
  }
}

/**
 * Deepest nesting a PAYMENT-REQUIRED document may have.
 *
 * The protocol's own shapes are at most four levels deep. The bound exists
 * because parts of the challenge (`resource`, `extensions`, the selected option)
 * are re-encoded into the PAYMENT-SIGNATURE header after the authorization is
 * signed, and `JSON.stringify` overflows the stack on deep input: before T7-F2 a
 * challenge nested a few thousand levels deep was signed and then crashed with a
 * RangeError.
 */
export const MAX_CHALLENGE_DEPTH = 32;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Iterative, so measuring the depth cannot itself overflow. */
function exceedsDepth(value: unknown, limit: number): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop() as [unknown, number];
    if (typeof node !== 'object' || node === null) continue;
    if (depth >= limit) return true;
    for (const child of Object.values(node as Record<string, unknown>)) {
      if (typeof child === 'object' && child !== null) stack.push([child, depth + 1]);
    }
  }
  return false;
}

export function decodePaymentRequiredHeader(header: string): X402PaymentRequired {
  const decoded = decodeBase64Json<unknown>(header, 'PAYMENT-REQUIRED');
  // A `null`, array or scalar body used to reach property reads and throw a
  // TypeError rather than a challenge error (T7-F2).
  if (!isPlainObject(decoded)) {
    throw new X402ChallengeInvalidError('PAYMENT-REQUIRED is not a JSON object');
  }
  if (typeof decoded['x402Version'] !== 'number' || !Array.isArray(decoded['accepts'])) {
    throw new X402ChallengeInvalidError('PAYMENT-REQUIRED is missing x402Version or accepts', {
      received: Object.keys(decoded).join(','),
    });
  }
  const accepts = decoded['accepts'] as unknown[];
  if (accepts.length === 0) {
    throw new X402ChallengeInvalidError('PAYMENT-REQUIRED offered no payment options');
  }
  if (!accepts.every(isPlainObject)) {
    throw new X402ChallengeInvalidError(
      'PAYMENT-REQUIRED lists a payment option that is not an object',
    );
  }
  const resource = decoded['resource'];
  if (
    resource !== undefined &&
    (!isPlainObject(resource) ||
      (resource['url'] !== undefined && typeof resource['url'] !== 'string'))
  ) {
    throw new X402ChallengeInvalidError(
      'PAYMENT-REQUIRED resource is not an object with a string url',
    );
  }
  if (decoded['extensions'] !== undefined && !isPlainObject(decoded['extensions'])) {
    throw new X402ChallengeInvalidError('PAYMENT-REQUIRED extensions is not an object');
  }
  if (exceedsDepth(decoded, MAX_CHALLENGE_DEPTH)) {
    throw new X402ChallengeInvalidError(
      `PAYMENT-REQUIRED is nested more than ${MAX_CHALLENGE_DEPTH} levels deep`,
    );
  }
  return decoded as unknown as X402PaymentRequired;
}

export function encodePaymentSignatureHeader(payload: X402PaymentPayload): string {
  return encodeBase64Json(payload);
}

export function decodePaymentResponseHeader(header: string): X402SettleResponse {
  return decodeBase64Json<X402SettleResponse>(header, 'PAYMENT-RESPONSE');
}

/** Case-insensitive header read that also checks the legacy alias. */
export function readHeader(headers: Headers, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = headers.get(name);
    if (value) return value;
  }
  return undefined;
}
