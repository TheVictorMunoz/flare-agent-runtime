/**
 * x402 V2 wire types.
 *
 * Shapes match the official `@x402/core` v2 protocol types, verified against
 * `@x402/core` 2.19.0 (the version ProofRails documents as exercised on the
 * hosted Flare path) and re-checked against 2.21.0. They are declared here
 * rather than imported so that the runtime owns its own validation and does not
 * hand control of the payment decision to a third-party client.
 */

import type { Hex } from '../core/types.js';

/** CAIP-2, e.g. `eip155:14`. */
export type X402Network = `${string}:${string}`;

export interface X402PaymentRequirements {
  scheme: string;
  network: X402Network;
  /** Token contract address for EVM schemes. */
  asset: string;
  /** Base units, decimal string. */
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  /** Carries the EIP-712 domain (`name`, `version`) and, for ProofRails, `facilitator`. */
  extra: Record<string, unknown>;
}

export interface X402ResourceInfo {
  url: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
}

/** Body of the base64 `PAYMENT-REQUIRED` header on a 402. */
export interface X402PaymentRequired {
  x402Version: number;
  error?: string;
  resource: X402ResourceInfo;
  accepts: X402PaymentRequirements[];
  extensions?: Record<string, unknown>;
}

/** EIP-3009 `TransferWithAuthorization` message. */
export interface Eip3009Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  /** 32-byte hex. The replay-protection key. */
  nonce: Hex;
  /**
   * Split signature components, carried alongside the packed `signature`.
   *
   * The x402 v2 reference client sends only a packed 65-byte `signature`, and
   * most servers reconstruct `v`/`r`/`s` from it. The ProofRails hosted
   * facilitator does not: sending the packed signature alone makes its
   * settlement call revert with `ECRecover: invalid signature 'v' value`,
   * verified against Flare mainnet on 2026-08-10. Including the components
   * explicitly makes both kinds of server work, and adds no information a
   * recipient could not already derive from the signature.
   *
   * Set `signatureComponents: 'omit'` to send the strict reference shape.
   */
  v?: number;
  r?: Hex;
  s?: Hex;
}

export interface X402ExactEvmPayload {
  authorization: Eip3009Authorization;
  signature: Hex;
}

/** Body of the base64 `PAYMENT-SIGNATURE` header on the paid retry. */
export interface X402PaymentPayload {
  x402Version: number;
  resource?: X402ResourceInfo;
  accepted: X402PaymentRequirements;
  payload: Record<string, unknown>;
  extensions?: Record<string, unknown>;
}

/** Body of the base64 `PAYMENT-RESPONSE` header after settlement. */
export interface X402SettleResponse {
  success: boolean;
  errorReason?: string;
  errorMessage?: string;
  payer?: string;
  transaction: string;
  network: X402Network;
  amount?: string;
  extensions?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  /** ProofRails adds these alongside the standard fields. */
  receiptId?: string;
  receiptUrl?: string;
  verifierUrl?: string;
}

export const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export const HEADER_PAYMENT_REQUIRED = 'PAYMENT-REQUIRED';
export const HEADER_PAYMENT_SIGNATURE = 'PAYMENT-SIGNATURE';
export const HEADER_PAYMENT_RESPONSE = 'PAYMENT-RESPONSE';
/** Legacy aliases some servers still emit. */
export const HEADER_LEGACY_PAYMENT = 'X-PAYMENT';
export const HEADER_LEGACY_PAYMENT_RESPONSE = 'X-PAYMENT-RESPONSE';
