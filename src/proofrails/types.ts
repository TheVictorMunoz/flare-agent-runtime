/**
 * ProofRails types.
 *
 * Field names follow the live hosted API documented at docs.proofrails.com
 * (machine indexes fetched 2026-08-10). Only routes the documentation states
 * exist in the deployed OpenAPI are modelled here; no route is invented.
 */

export type ReceiptStatus = 'pending' | 'awaiting_anchor' | 'anchored' | 'failed';

/** Terminal states. Polling stops on these. */
export const TERMINAL_RECEIPT_STATUSES: readonly ReceiptStatus[] = ['anchored', 'failed'];

/** `GET /v1/iso/receipts/{rid}` */
export interface ProofRailsReceipt {
  id: string;
  status: ReceiptStatus;
  bundle_hash?: string | null;
  flare_txid?: string | null;
  xml_url?: string | null;
  bundle_url?: string | null;
  resource_hash?: string | null;
  created_at?: string | null;
  anchored_at?: string | null;
}

/** `POST /v1/iso/record-tip` */
export interface RecordPaymentRequest {
  /** Settlement transaction hash. */
  tip_tx_hash: string;
  chain: string;
  /** Decimal string. Never produced by floating-point arithmetic. */
  amount: string;
  currency: string;
  sender_wallet: string;
  receiver_wallet: string;
  /** Stable business identifier. Also the deduplication key. */
  reference: string;
  resource_hash?: string;
  callback_url?: string;
}

export interface RecordPaymentResponse {
  receipt_id: string;
  status: ReceiptStatus;
}

/** `POST /v1/iso/verify` */
export interface VerifyRequest {
  bundle_url?: string;
  bundle_hash?: string;
}

export interface VerifyResponse {
  matches_onchain: boolean;
  bundle_hash?: string | null;
  flare_txid?: string | null;
  anchored_at?: string | null;
  errors?: string[];
}

/**
 * The result of local evidence verification.
 *
 * Deliberately enumerates every individual check and its outcome. A caller must
 * be able to see exactly what was established: a bundle hash matching an
 * on-chain commitment proves integrity and timing of that hash and nothing more.
 */
export interface EvidenceVerification {
  receiptId: string;
  /** Overall verdict across the checks that were actually run. */
  verified: boolean;
  checks: EvidenceCheck[];
  /** Plain-language statement of the limits of this result. */
  scope: string;
  bundleHash?: string | undefined;
  flareTxId?: string | undefined;
  anchoredAt?: string | undefined;
}

/** Per-call options for `EvidenceVerifier.verifyReceipt`. */
export interface VerifyReceiptOptions {
  /**
   * The settlement transaction of the payment this receipt is supposed to
   * record. When set, the `tip_tx_hash` inside the signed bundle must equal it
   * (check `receipt_matches_payment`), so a receipt id taken from a server's
   * response cannot stand in for a different payment.
   */
  expectedTransactionHash?: string | undefined;
}

export interface EvidenceCheck {
  name: string;
  /** `pass`, `fail`, or `skipped` when the input for the check was unavailable. */
  result: 'pass' | 'fail' | 'skipped';
  detail: string;
}

/** Parsed `manifest.json` from an evidence bundle. */
export interface EvidenceManifest {
  files?: {
    name?: string;
    path?: string;
    sha256?: string;
    hash?: string;
    size?: number;
    bytes?: number;
  }[];
  [key: string]: unknown;
}
