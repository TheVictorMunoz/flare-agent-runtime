/**
 * Challenge normalization.
 *
 * A 402 is untrusted input from a remote server. This module turns it into a
 * normalized `X402PaymentAction` and validates the structural claims — CAIP-2
 * shape, address shape, integer amount, sane validity window — before the policy
 * engine sees it. Structural rejection here and policy rejection there are
 * separate layers on purpose.
 */

import { X402ChallengeInvalidError } from '../core/errors.js';
import type { X402PaymentAction } from '../actions/types.js';
import type { Address } from '../core/types.js';
import { networkForCaip2, type FlareNetworkName } from '../flare/chains.js';
import type { X402PaymentRequired, X402PaymentRequirements } from './types.js';

export interface NormalizeChallengeOptions {
  endpoint: string;
  /** Unix seconds. */
  now: number;
  /** Restrict to a scheme; defaults to `exact`. */
  scheme?: string;
  /** Preferred CAIP-2 network when the server offers several. */
  preferNetwork?: string;
  /** Preferred asset address when the server offers several on one network. */
  preferAsset?: string;
  taskId?: string;
  idempotencyKey?: string;
  /** Decimals for the payment token when the caller already knows them. */
  decimals?: number;
  symbol?: string;
}

function isAddress(value: unknown): value is Address {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
}

/**
 * The chain id of a canonical `eip155:<decimal>` CAIP-2 string, or undefined.
 *
 * Canonical means no sign, no leading zero, no exponent, no hex, no trailing
 * text, and a safe integer, so that the string the policy engine compares and
 * the number the signer binds are the same chain.
 */
export function eip155ChainId(network: unknown): number | undefined {
  if (typeof network !== 'string') return undefined;
  const match = /^eip155:([1-9][0-9]{0,15})$/.exec(network);
  if (!match) return undefined;
  const chainId = Number(match[1]);
  return Number.isSafeInteger(chainId) ? chainId : undefined;
}

/**
 * Render an untrusted field for an error message without invoking it.
 *
 * Interpolating a decoded object calls its `toString`, and JSON can set that to
 * a string, which turns an error message into a TypeError (T7-F2).
 */
function printable(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  return Array.isArray(value) ? '[array]' : `[${typeof value}]`;
}

/** Pick the option the caller is willing to pay, or explain why none fit. */
export function selectPaymentOption(
  challenge: X402PaymentRequired,
  options: NormalizeChallengeOptions,
): X402PaymentRequirements {
  const scheme = options.scheme ?? 'exact';
  const candidates = challenge.accepts.filter((entry) => entry.scheme === scheme);
  if (candidates.length === 0) {
    throw new X402ChallengeInvalidError(
      `Server offered no "${scheme}" payment option (offered: ${challenge.accepts.map((entry) => `${printable(entry.scheme)}/${printable(entry.network)}`).join(', ')})`,
      { scheme },
    );
  }

  let filtered = candidates;
  if (options.preferNetwork) {
    const byNetwork = filtered.filter((entry) => entry.network === options.preferNetwork);
    if (byNetwork.length === 0) {
      throw new X402ChallengeInvalidError(
        `Server offered no payment option on ${options.preferNetwork} (offered: ${candidates.map((entry) => printable(entry.network)).join(', ')})`,
        { preferNetwork: options.preferNetwork },
      );
    }
    filtered = byNetwork;
  }
  if (options.preferAsset) {
    const byAsset = filtered.filter(
      (entry) =>
        typeof entry.asset === 'string' &&
        entry.asset.toLowerCase() === options.preferAsset?.toLowerCase(),
    );
    if (byAsset.length === 0) {
      throw new X402ChallengeInvalidError(
        `Server offered no payment option using asset ${options.preferAsset}`,
        { preferAsset: options.preferAsset },
      );
    }
    filtered = byAsset;
  }

  const selected = filtered[0];
  if (!selected) {
    throw new X402ChallengeInvalidError('No payment option remained after filtering');
  }
  return selected;
}

/** 2^256 - 1: the largest `value` an EIP-3009 authorization can carry. */
const MAX_UINT256 = (1n << 256n) - 1n;

/** Structural validation of a single option. */
export function validateRequirements(option: X402PaymentRequirements): void {
  // The option is decoded from untrusted JSON, so its declared types are a
  // claim, not a fact. A regex test coerces its argument to a string, which let
  // `["eip155:114"]` and `[1000]` through and then crashed or reached the
  // signer boundary with a value of the wrong type (T7-F2).
  for (const field of ['scheme', 'network', 'asset', 'amount', 'payTo'] as const) {
    if (typeof option[field] !== 'string') {
      throw new X402ChallengeInvalidError(`Payment option ${field} is not a string`, {
        field,
        type: Array.isArray(option[field]) ? 'array' : typeof option[field],
      });
    }
  }
  // The chain id signed into the EIP-712 domain is read from this string, so it
  // must be one the policy engine reads the same way. Before T7-F1 any
  // `namespace:reference` passed and the chain id was `parseInt` of the
  // reference: `solana:114` evaluated as an unknown network, skipped the
  // `networks` allowlist, and was signed for chain 114 (Coston2). This client
  // only signs EIP-3009, so only a canonical `eip155:<decimal>` is acceptable.
  if (eip155ChainId(option.network) === undefined) {
    throw new X402ChallengeInvalidError(
      `Payment option network ${String(option.network)} is not a canonical eip155 CAIP-2 identifier (eip155:<chain id>)`,
      { network: String(option.network) },
    );
  }
  if (!isAddress(option.asset)) {
    throw new X402ChallengeInvalidError(
      `Payment option asset ${option.asset} is not an EVM token address`,
      { asset: option.asset },
    );
  }
  if (!isAddress(option.payTo)) {
    throw new X402ChallengeInvalidError(
      `Payment option payTo ${option.payTo} is not an EVM address`,
      { payTo: option.payTo },
    );
  }
  if (!/^\d+$/.test(option.amount)) {
    throw new X402ChallengeInvalidError(
      `Payment option amount ${option.amount} is not an integer of base units`,
      { amount: option.amount },
    );
  }
  if (BigInt(option.amount) === 0n) {
    throw new X402ChallengeInvalidError('Payment option amount is zero');
  }
  // The amount policy evaluates is the string; the amount signed is its BigInt.
  // They are only the same number written the same way when the string is
  // canonical, and a value past uint256 cannot be signed at all.
  if (option.amount.length > 78 || BigInt(option.amount) > MAX_UINT256) {
    throw new X402ChallengeInvalidError('Payment option amount exceeds uint256', {
      amount: `${option.amount.slice(0, 80)}${option.amount.length > 80 ? '...' : ''}`,
    });
  }
  if (option.amount !== BigInt(option.amount).toString()) {
    throw new X402ChallengeInvalidError(
      `Payment option amount ${option.amount} is not in canonical form (no leading zeros)`,
      { amount: option.amount },
    );
  }
  // An integer, because validBefore is `now + maxTimeoutSeconds` and becomes a
  // uint256: a fractional value used to pass here, clear policy, and then throw
  // a SyntaxError from BigInt() with a payment row already written.
  if (
    typeof option.maxTimeoutSeconds !== 'number' ||
    !Number.isSafeInteger(option.maxTimeoutSeconds) ||
    option.maxTimeoutSeconds <= 0
  ) {
    throw new X402ChallengeInvalidError(
      `Payment option maxTimeoutSeconds ${printable(option.maxTimeoutSeconds)} is not a positive integer`,
    );
  }
  if (typeof option.extra !== 'object' || option.extra === null || Array.isArray(option.extra)) {
    throw new X402ChallengeInvalidError('Payment option extra is not an object', {
      asset: option.asset,
    });
  }
  const name = option.extra?.['name'];
  const version = option.extra?.['version'];
  if (typeof name !== 'string' || typeof version !== 'string') {
    throw new X402ChallengeInvalidError(
      'Payment option is missing the EIP-712 domain parameters (extra.name and extra.version) needed to sign an EIP-3009 authorization',
      { asset: option.asset },
    );
  }
}

/** Read the facilitator address a challenge declares, if any. */
export function facilitatorOf(option: X402PaymentRequirements): Address | undefined {
  const raw = option.extra?.['facilitator'];
  return isAddress(raw) ? raw : undefined;
}

/** Convert a validated option into the action the policy engine evaluates. */
export function normalizeChallenge(
  challenge: X402PaymentRequired,
  option: X402PaymentRequirements,
  options: NormalizeChallengeOptions,
): X402PaymentAction {
  validateRequirements(option);

  // validateRequirements guarantees a canonical eip155 network here. Anything
  // else used to be signed for whatever chain parseInt produced while policy
  // skipped the network allowlist (T7 F1, T8 finding 3).
  const chainId = eip155ChainId(option.network) as number;
  const flareNetwork = networkForCaip2(option.network);
  const url = new URL(options.endpoint);

  const facilitator = facilitatorOf(option);

  return {
    type: 'x402_payment',
    domain: 'http',
    caip2: option.network,
    chainId,
    network: (flareNetwork?.name ?? 'unknown') as FlareNetworkName | 'unknown',
    scheme: option.scheme,
    token: option.asset as Address,
    amount: option.amount,
    payTo: option.payTo as Address,
    endpoint: options.endpoint,
    domainName: url.hostname,
    validUntil: options.now + option.maxTimeoutSeconds,
    ...(facilitator ? { facilitator } : {}),
    // Bound at signing time; see Eip3009Authorization / B3-03.
    eip712Name: String(option.extra['name']),
    eip712Version: String(option.extra['version']),
    ...(options.decimals !== undefined ? { decimals: options.decimals } : {}),
    ...(options.symbol ? { symbol: options.symbol } : {}),
    ...(challenge.resource?.url ? { resource: challenge.resource.url } : {}),
    ...(options.taskId ? { taskId: options.taskId } : {}),
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
  };
}
