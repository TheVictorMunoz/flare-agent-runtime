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

/** Pick the option the caller is willing to pay, or explain why none fit. */
export function selectPaymentOption(
  challenge: X402PaymentRequired,
  options: NormalizeChallengeOptions,
): X402PaymentRequirements {
  const scheme = options.scheme ?? 'exact';
  const candidates = challenge.accepts.filter((entry) => entry.scheme === scheme);
  if (candidates.length === 0) {
    throw new X402ChallengeInvalidError(
      `Server offered no "${scheme}" payment option (offered: ${challenge.accepts.map((entry) => `${entry.scheme}/${entry.network}`).join(', ')})`,
      { scheme },
    );
  }

  let filtered = candidates;
  if (options.preferNetwork) {
    const byNetwork = filtered.filter((entry) => entry.network === options.preferNetwork);
    if (byNetwork.length === 0) {
      throw new X402ChallengeInvalidError(
        `Server offered no payment option on ${options.preferNetwork} (offered: ${candidates.map((entry) => entry.network).join(', ')})`,
        { preferNetwork: options.preferNetwork },
      );
    }
    filtered = byNetwork;
  }
  if (options.preferAsset) {
    const byAsset = filtered.filter(
      (entry) => entry.asset.toLowerCase() === options.preferAsset?.toLowerCase(),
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

/** Structural validation of a single option. */
export function validateRequirements(option: X402PaymentRequirements): void {
  if (!/^[a-z0-9-]+:[A-Za-z0-9-]+$/.test(option.network)) {
    throw new X402ChallengeInvalidError(
      `Payment option network ${option.network} is not a CAIP-2 identifier`,
      { network: option.network },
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
  if (
    typeof option.maxTimeoutSeconds !== 'number' ||
    !Number.isFinite(option.maxTimeoutSeconds) ||
    option.maxTimeoutSeconds <= 0
  ) {
    throw new X402ChallengeInvalidError(
      `Payment option maxTimeoutSeconds ${String(option.maxTimeoutSeconds)} is not a positive number`,
    );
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

  // The authorization is EIP-712 over an EVM chain id, so only an eip155
  // network with a canonical decimal reference can be paid. Anything else used
  // to be parsed with parseInt and signed for whatever chain that produced,
  // while policy saw a non-Flare network and skipped the network allowlist
  // (T8, finding 3).
  const [namespace, reference] = option.network.split(':');
  if (namespace !== 'eip155' || !reference || !/^[1-9]\d{0,15}$/.test(reference)) {
    throw new X402ChallengeInvalidError(
      `Payment option network ${option.network} is not an eip155 chain this runtime can sign for`,
      { network: option.network },
    );
  }
  const chainId = Number(reference);
  const flareNetwork = networkForCaip2(option.network);
  const url = new URL(options.endpoint);

  const facilitator = facilitatorOf(option);

  return {
    type: 'x402_payment',
    domain: 'http',
    caip2: option.network,
    chainId: Number.isNaN(chainId) ? -1 : chainId,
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
