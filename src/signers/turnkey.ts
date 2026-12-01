/**
 * Turnkey EVM signer adapter.
 *
 * Turnkey is optional. Its SDK is not a dependency of this package; it is
 * imported dynamically so that installing `flare-agent-runtime` does not drag in
 * a custody provider you may not use.
 *
 * This adapter targets the current supported mechanism: `@turnkey/sdk-server`
 * plus `@turnkey/viem`'s `createAccount`, which returns a viem `LocalAccount`
 * whose signing happens inside Turnkey. The obsolete hand-rolled HTTP and
 * stamping code found in the older Flare AI Kit is deliberately not ported; see
 * `docs/reviews/research-notes.md`.
 *
 * Not exercised against a live Turnkey organisation in this build; no
 * credentials were available. The failure modes it can reach without
 * credentials (missing packages, missing configuration) are covered by tests.
 */

import { ConfigurationError, SignerUnavailableError } from '../core/errors.js';
import type { Address, Hex } from '../core/types.js';
import type { EvmSigner, EvmTransactionRequest, TypedDataRequest } from './types.js';

export interface TurnkeySignerOptions {
  apiBaseUrl?: string;
  apiPublicKey: string;
  apiPrivateKey: string;
  organizationId: string;
  /** Wallet account address or private-key id to sign with. */
  signWith: string;
}

/** Dynamic import through a variable so TypeScript does not require the module
 * to be installed at build time. */
async function importOptional(specifier: string): Promise<Record<string, unknown>> {
  return (await import(specifier)) as Record<string, unknown>;
}

/** The subset of a viem LocalAccount this adapter relies on. */
interface TurnkeyAccount {
  address: Address;
  signTransaction(transaction: Record<string, unknown>): Promise<Hex>;
  signTypedData(payload: Record<string, unknown>): Promise<Hex>;
}

export class TurnkeyEvmSigner implements EvmSigner {
  readonly kind = 'turnkey';
  readonly developmentOnly = false;

  #account: TurnkeyAccount | undefined;

  constructor(private readonly options: TurnkeySignerOptions) {
    if (
      !options.apiPublicKey ||
      !options.apiPrivateKey ||
      !options.organizationId ||
      !options.signWith
    ) {
      throw new ConfigurationError(
        'Turnkey signer needs apiPublicKey, apiPrivateKey, organizationId and signWith',
      );
    }
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): TurnkeyEvmSigner | undefined {
    const apiPublicKey = env['TURNKEY_API_PUBLIC_KEY'];
    const apiPrivateKey = env['TURNKEY_API_PRIVATE_KEY'];
    const organizationId = env['TURNKEY_ORGANIZATION_ID'];
    const signWith = env['TURNKEY_SIGN_WITH'];
    if (!apiPublicKey || !apiPrivateKey || !organizationId || !signWith) return undefined;
    return new TurnkeyEvmSigner({
      apiPublicKey,
      apiPrivateKey,
      organizationId,
      signWith,
      ...(env['TURNKEY_API_BASE_URL'] ? { apiBaseUrl: env['TURNKEY_API_BASE_URL'] } : {}),
    });
  }

  private async account(): Promise<TurnkeyAccount> {
    if (this.#account) return this.#account;

    let Turnkey: new (config: Record<string, unknown>) => { apiClient(): unknown };
    let createAccount: (config: Record<string, unknown>) => Promise<TurnkeyAccount>;

    try {
      // Indirect specifiers: these packages are optional and are not resolved at
      // build time, so `flare-agent-runtime` compiles and installs without them.
      const sdk = (await importOptional('@turnkey/sdk-server')) as {
        Turnkey: new (config: Record<string, unknown>) => { apiClient(): unknown };
      };
      const viemAdapter = (await importOptional('@turnkey/viem')) as {
        createAccount: (config: Record<string, unknown>) => Promise<TurnkeyAccount>;
      };
      Turnkey = sdk.Turnkey;
      createAccount = viemAdapter.createAccount;
    } catch (error) {
      throw new SignerUnavailableError(
        'Turnkey support requires the optional packages `@turnkey/sdk-server` and `@turnkey/viem`. Install them to use TurnkeyEvmSigner.',
        { error: error instanceof Error ? error.message : String(error) },
      );
    }

    const client = new Turnkey({
      apiBaseUrl: this.options.apiBaseUrl ?? 'https://api.turnkey.com',
      apiPublicKey: this.options.apiPublicKey,
      apiPrivateKey: this.options.apiPrivateKey,
      defaultOrganizationId: this.options.organizationId,
    });

    this.#account = await createAccount({
      client: client.apiClient(),
      organizationId: this.options.organizationId,
      signWith: this.options.signWith,
    });
    return this.#account;
  }

  async getAddress(): Promise<Address> {
    return (await this.account()).address;
  }

  async signTransaction(request: EvmTransactionRequest): Promise<Hex> {
    const account = await this.account();
    return account.signTransaction({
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
  }

  async signTypedData(request: TypedDataRequest): Promise<Hex> {
    const account = await this.account();
    return account.signTypedData({
      domain: request.domain,
      types: request.types,
      primaryType: request.primaryType,
      message: request.message,
    });
  }
}
