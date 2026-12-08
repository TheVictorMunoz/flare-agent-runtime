/**
 * Development XRPL signer.
 *
 * Holds a family seed in process memory. Test and development use only. The
 * seed never leaves the object, and no method returns it. It refuses to sign
 * for XRPL mainnet, or for a request that does not state its network, unless
 * constructed with `allowMainnet` (`FLARE_AGENT_ALLOW_MAINNET=true` through
 * `fromEnv`).
 *
 * Production deployments should implement `XrplSigner` against an HSM, a custody
 * provider, or (when it becomes publicly available) a Protocol Managed Wallet.
 */

import { Wallet } from 'xrpl';
import { ConfigurationError } from '../core/errors.js';
import type { XrplSignedTransaction, XrplSigner, XrplTransactionRequest } from './types.js';

export interface DevXrplSignerOptions {
  /** XRPL family seed, e.g. `sEd...`. */
  seed: string;
  /** Required before this signer will be used against XRPL mainnet. */
  allowMainnet?: boolean;
}

export class DevXrplSigner implements XrplSigner {
  readonly kind = 'dev-xrpl-seed';
  readonly developmentOnly = true;

  readonly #wallet: Wallet;
  readonly #allowMainnet: boolean;

  constructor(options: DevXrplSignerOptions) {
    if (!options.seed || options.seed.length < 16) {
      throw new ConfigurationError('Development XRPL signer requires a family seed');
    }
    try {
      this.#wallet = Wallet.fromSeed(options.seed);
    } catch {
      // The decoder's message can quote a character of the seed, so it is not
      // passed on.
      throw new ConfigurationError('Invalid XRPL seed: it does not decode as an XRPL family seed');
    }
    this.#allowMainnet = options.allowMainnet === true;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): DevXrplSigner | undefined {
    const seed = env['FLARE_AGENT_XRPL_SEED'];
    if (!seed) return undefined;
    return new DevXrplSigner({
      seed,
      allowMainnet: env['FLARE_AGENT_ALLOW_MAINNET'] === 'true',
    });
  }

  get allowsMainnet(): boolean {
    return this.#allowMainnet;
  }

  async getAddress(): Promise<string> {
    return this.#wallet.address;
  }

  async signTransaction(request: XrplTransactionRequest): Promise<XrplSignedTransaction> {
    // An unstated network is treated as mainnet: the seed is in process memory,
    // so real funds need the explicit acknowledgement (D3).
    if (request.network !== 'testnet' && request.network !== 'devnet' && !this.#allowMainnet) {
      throw new ConfigurationError(
        `The development XRPL signer is blocked on XRPL ${request.network ?? 'an unstated network'}. Set FLARE_AGENT_ALLOW_MAINNET=true (or allowMainnet) to use it against real funds, or configure a production signer.`,
        { network: request.network ?? null },
      );
    }
    const signed = this.#wallet.sign(request.transaction as never);
    return { txBlob: signed.tx_blob, hash: signed.hash };
  }
}
