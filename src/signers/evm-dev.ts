/**
 * Development EVM signer.
 *
 * Holds a private key in process memory. Intended for local development, tests
 * and Coston2. It refuses to be constructed against a mainnet chain unless the
 * caller sets an explicit acknowledgement flag, and the key is never returned,
 * logged or exposed through any accessor.
 */

import { privateKeyToAccount } from 'viem/accounts';
import { serializeTransaction, type PrivateKeyAccount } from 'viem';
import { ConfigurationError } from '../core/errors.js';
import type { Address, Hex } from '../core/types.js';
import type { EvmSigner, EvmTransactionRequest, TypedDataRequest } from './types.js';

const MAINNET_CHAIN_IDS = new Set([14, 19]);

export interface DevEvmSignerOptions {
  /** 0x-prefixed 32-byte key. Prefer `fromEnv`. */
  privateKey: string;
  /**
   * Required to use this signer on Flare or Songbird mainnet. Exists so that
   * pointing a dev key at real funds is a deliberate act.
   */
  allowMainnet?: boolean;
}

export class DevEvmSigner implements EvmSigner {
  readonly kind = 'dev-private-key';
  readonly developmentOnly = true;

  /** Private, never exposed. */
  readonly #account: PrivateKeyAccount;
  readonly #allowMainnet: boolean;

  constructor(options: DevEvmSignerOptions) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(options.privateKey)) {
      throw new ConfigurationError('Development signer requires a 0x-prefixed 32-byte private key');
    }
    this.#account = privateKeyToAccount(options.privateKey as Hex);
    this.#allowMainnet = options.allowMainnet === true;
  }

  /**
   * Build from `FLARE_AGENT_EVM_PRIVATE_KEY`.
   * Returns undefined when the variable is unset, so callers can run in
   * prepare-only mode without a signer.
   */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): DevEvmSigner | undefined {
    const key = env['FLARE_AGENT_EVM_PRIVATE_KEY'];
    if (!key) return undefined;
    return new DevEvmSigner({
      privateKey: key,
      allowMainnet: env['FLARE_AGENT_ALLOW_MAINNET'] === 'true',
    });
  }

  async getAddress(): Promise<Address> {
    return this.#account.address;
  }

  private assertChainAllowed(chainId: number): void {
    if (MAINNET_CHAIN_IDS.has(chainId) && !this.#allowMainnet) {
      throw new ConfigurationError(
        `The development signer is blocked on chain ${chainId}. Set FLARE_AGENT_ALLOW_MAINNET=true (or allowMainnet) to use it against real funds, or configure a production signer.`,
        { chainId },
      );
    }
  }

  async signTransaction(request: EvmTransactionRequest): Promise<Hex> {
    this.assertChainAllowed(request.chainId);
    const signature = await this.#account.signTransaction({
      to: request.to,
      data: request.data,
      value: request.value,
      gas: request.gas,
      maxFeePerGas: request.maxFeePerGas,
      maxPriorityFeePerGas: request.maxPriorityFeePerGas,
      nonce: request.nonce,
      chainId: request.chainId,
      type: 'eip1559',
    });
    return signature;
  }

  async signTypedData(request: TypedDataRequest): Promise<Hex> {
    if (request.domain.chainId !== undefined) {
      this.assertChainAllowed(request.domain.chainId);
    }
    return this.#account.signTypedData({
      domain: request.domain,
      types: request.types,
      primaryType: request.primaryType,
      message: request.message,
    } as never);
  }
}

/** Re-exported so callers can build a raw serialized tx in tests. */
export { serializeTransaction };
