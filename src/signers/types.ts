/**
 * Signer interfaces.
 *
 * Deliberately narrow. A signer exposes an address and the ability to produce a
 * signature over a *specific, structured* payload. There is no `signRaw`, no
 * `exportKey` and no way to retrieve secret material. Not because callers are
 * trusted to avoid it, but because the method does not exist.
 *
 * Adding a new custody provider means implementing one of these interfaces. No
 * change to the policy or runtime API is required.
 */

import type { Address, Hex } from '../core/types.js';

export interface EvmTransactionRequest {
  to: Address;
  data?: Hex;
  value?: bigint;
  gas?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  nonce?: number;
  chainId: number;
}

export interface TypedDataRequest {
  domain: {
    name?: string;
    version?: string;
    chainId?: number;
    verifyingContract?: Address;
    salt?: Hex;
  };
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

export interface EvmSigner {
  /** Stable identifier for audit records, e.g. `env-private-key`, `turnkey`. */
  readonly kind: string;
  /** True for signers that must never be pointed at mainnet. */
  readonly developmentOnly: boolean;
  getAddress(): Promise<Address>;
  /** Returns a signed, RLP-encoded transaction ready to broadcast. */
  signTransaction(request: EvmTransactionRequest): Promise<Hex>;
  /** EIP-712. Used for x402 EIP-3009 authorizations. */
  signTypedData(request: TypedDataRequest): Promise<Hex>;
}

export interface XrplTransactionRequest {
  /** An xrpl.js transaction object, already autofilled. */
  transaction: Record<string, unknown>;
  /**
   * The validated ledger index the transaction was autofilled against.
   *
   * `LastLedgerSequence` is how long the signed blob stays submittable, and it
   * is only meaningful relative to a reference ledger. Supplying that reference
   * lets the wallet bound the validity window against
   * `xrpl.maxLedgerValidityWindow`. Callers that cannot supply it still get the
   * fee cap and the envelope allowlist, but the window is not checked
   * (FLARE-RT-001).
   */
  ledgerIndexAtPrepare?: number;
  /**
   * The XRPL network the transaction is for. `AgentWallet` always sets it from
   * the authorized action, so a signer can refuse a network it must not sign
   * for. A development signer treats a missing value as mainnet (D3).
   */
  network?: 'mainnet' | 'testnet' | 'devnet';
}

export interface XrplSignedTransaction {
  /** Signed transaction blob ready for `submit`. */
  txBlob: string;
  /** Transaction hash of the signed blob. */
  hash: string;
}

export interface XrplSigner {
  readonly kind: string;
  readonly developmentOnly: boolean;
  /**
   * For a development signer: true only when the owner acknowledged mainnet
   * use (`FLARE_AGENT_ALLOW_MAINNET=true` or `allowMainnet`). `AgentWallet`
   * refuses an XRPL mainnet signature from a development signer without it.
   */
  readonly allowsMainnet?: boolean;
  getAddress(): Promise<string>;
  signTransaction(request: XrplTransactionRequest): Promise<XrplSignedTransaction>;
}

/**
 * Extension point for Protocol Managed Wallets and other custody systems that
 * sign for external chains through Flare contracts.
 *
 * Nothing in the runtime depends on this being implemented, and no adapter
 * ships. It exists so a PMW adapter can be added later as another signer
 * without redesigning the policy path.
 *
 * `chain` was narrowed to `'xrpl'` on 2026-09-29. It previously also offered
 * `'btc'` and `'doge'`, which was an overclaim: the PMW contract reports only
 * `XRP` and `EVM` key types, PMW documentation names XRPL and BTC but BTC is
 * not supported on chain, and DOGE appears in neither. Widen this only against
 * a key type the deployed contract actually reports.
 *
 * PMW rides on FCC, which is paused. See `src/experimental.ts`.
 */
export interface ExternalChainSigner {
  readonly kind: string;
  readonly chain: 'xrpl';
  getAddress(): Promise<string>;
  /** Submit a signing request and return a handle to poll. */
  requestSignature(payload: {
    unsignedTx: Record<string, unknown>;
  }): Promise<{ requestId: string }>;
  /** Poll a previously submitted request. */
  getSignature(
    requestId: string,
  ): Promise<{ status: 'pending' | 'signed' | 'failed'; txBlob?: string }>;
}
