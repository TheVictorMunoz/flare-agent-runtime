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

export function decodePaymentRequiredHeader(header: string): X402PaymentRequired {
  const decoded = decodeBase64Json<X402PaymentRequired>(header, 'PAYMENT-REQUIRED');
  if (typeof decoded.x402Version !== 'number' || !Array.isArray(decoded.accepts)) {
    throw new X402ChallengeInvalidError('PAYMENT-REQUIRED is missing x402Version or accepts', {
      received: Object.keys(decoded).join(','),
    });
  }
  if (decoded.accepts.length === 0) {
    throw new X402ChallengeInvalidError('PAYMENT-REQUIRED offered no payment options');
  }
  return decoded;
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
