/**
 * XRPL client and payment preparation.
 *
 * Two modes are supported, and both run policy:
 *
 *  - prepare-only: build the exact transaction, evaluate it, hand it back
 *    unsigned for a human or an external wallet to sign;
 *  - signed: the same path, then a configured XRPL signer signs and submits.
 *
 * An XRPL seed is never exposed to a model, returned from a tool, or logged.
 */

import { Client, dropsToXrp, xrpToDrops, type Payment, type SubmittableTransaction } from 'xrpl';
import type { XrplPaymentAction } from '../actions/types.js';
import { ConfigurationError, RpcError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { JsonObject } from '../core/types.js';
import type { AgentWallet, AuthorizationGrant } from '../wallet/agent-wallet.js';

export type XrplNetwork = 'mainnet' | 'testnet' | 'devnet';

export const XRPL_ENDPOINTS: Record<XrplNetwork, string> = {
  mainnet: 'wss://xrplcluster.com',
  testnet: 'wss://s.altnet.rippletest.net:51233',
  devnet: 'wss://s.devnet.rippletest.net:51233',
};

export interface XrplAccountInfo {
  address: string;
  /** Drops. */
  balance: string;
  balanceXrp: string;
  sequence: number;
  ownerCount: number;
  exists: boolean;
}

export interface PreparedXrplPayment {
  action: XrplPaymentAction;
  /** The transaction to sign. Autofilled when the ledger allowed it. */
  transaction: Payment;
  /** Total fee in drops, or `0` when the transaction could not be autofilled. */
  fee: string;
  lastLedgerSequence?: number | undefined;
  /**
   * The validated ledger index autofill ran against. Passed to the wallet so
   * it can bound how long the signed blob stays submittable.
   */
  ledgerIndexAtPrepare?: number | undefined;
  /**
   * False when Sequence, Fee and LastLedgerSequence could not be filled in,
   * typically because the sending account is not funded yet. The transaction is
   * still returned so a prepare-only caller can inspect exactly what would be
   * signed, but it is not submittable as-is.
   */
  autofilled: boolean;
  /** Why autofill was skipped, when it was. */
  autofillError?: string | undefined;
}

export interface XrplSubmitResult {
  hash: string;
  engineResult: string;
  accepted: boolean;
  validated: boolean;
  raw: JsonObject;
}

export interface XrplClientOptions {
  network: XrplNetwork;
  endpoint?: string;
  logger: Logger;
}

/** Encode a UTF-8 string as an XRPL memo hex field. */
export function toMemoHex(value: string): string {
  return Buffer.from(value, 'utf8').toString('hex').toUpperCase();
}

/** Encode raw bytes as an XRPL memo hex field. */
export function bytesToMemoHex(value: Uint8Array | string): string {
  if (typeof value === 'string') {
    const stripped = value.startsWith('0x') ? value.slice(2) : value;
    return stripped.toUpperCase();
  }
  return Buffer.from(value).toString('hex').toUpperCase();
}

export class XrplClient {
  readonly network: XrplNetwork;
  private readonly endpoint: string;
  private readonly logger: Logger;
  private client: Client | undefined;

  constructor(options: XrplClientOptions) {
    this.network = options.network;
    this.endpoint = options.endpoint ?? XRPL_ENDPOINTS[options.network];
    this.logger = options.logger;
  }

  async connect(): Promise<Client> {
    if (this.client?.isConnected()) return this.client;
    this.client = new Client(this.endpoint);
    try {
      await this.client.connect();
    } catch (error) {
      throw new RpcError(
        `Cannot connect to XRPL ${this.network} at ${this.endpoint}: ${error instanceof Error ? error.message : String(error)}`,
        { network: this.network },
      );
    }
    return this.client;
  }

  async disconnect(): Promise<void> {
    if (this.client?.isConnected()) await this.client.disconnect();
    this.client = undefined;
  }

  async getAccountInfo(address: string): Promise<XrplAccountInfo> {
    const client = await this.connect();
    try {
      const response = await client.request({
        command: 'account_info',
        account: address,
        ledger_index: 'validated',
      });
      const data = response.result.account_data;
      return {
        address,
        balance: String(data.Balance),
        balanceXrp: dropsToXrp(String(data.Balance)).toString(),
        sequence: Number(data.Sequence),
        ownerCount: Number(data.OwnerCount ?? 0),
        exists: true,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('actNotFound')) {
        return {
          address,
          balance: '0',
          balanceXrp: '0',
          sequence: 0,
          ownerCount: 0,
          exists: false,
        };
      }
      throw new RpcError(`XRPL account_info failed for ${address}: ${message}`, { address });
    }
  }

  /**
   * Build and autofill a Payment.
   *
   * Returns the exact transaction that would be signed, so a caller in
   * prepare-only mode can hand it to a wallet without this runtime ever holding
   * a key.
   */
  async preparePayment(action: XrplPaymentAction): Promise<PreparedXrplPayment> {
    if (action.xrplNetwork !== this.network) {
      throw new ConfigurationError(
        `Action targets XRPL ${action.xrplNetwork} but this client is connected to ${this.network}`,
        { expected: this.network, received: action.xrplNetwork },
      );
    }

    const client = await this.connect();
    const payment: Payment = {
      TransactionType: 'Payment',
      Account: action.account,
      Destination: action.destination,
      Amount: action.amountDrops,
      ...(action.destinationTag !== undefined ? { DestinationTag: action.destinationTag } : {}),
      ...(action.memos && action.memos.length > 0
        ? {
            Memos: action.memos.map((memo) => ({
              Memo: {
                MemoData: memo.data,
                ...(memo.type ? { MemoType: toMemoHex(memo.type) } : {}),
                ...(memo.format ? { MemoFormat: toMemoHex(memo.format) } : {}),
              },
            })),
          }
        : {}),
    };

    try {
      const filled = (await client.autofill(payment)) as Payment;
      // Read after autofill so the reference can only be at or behind the
      // ledger the expiry was derived from, never ahead of it.
      const ledgerIndexAtPrepare = client.getLedgerIndex
        ? await client.getLedgerIndex().catch(() => undefined)
        : undefined;
      return {
        action,
        transaction: filled,
        fee: String(filled.Fee ?? '0'),
        lastLedgerSequence: filled.LastLedgerSequence,
        ledgerIndexAtPrepare,
        autofilled: true,
      };
    } catch (error) {
      // A malformed address is a caller error and should surface as one.
      const message = error instanceof Error ? error.message : String(error);
      if (/actMalformed|Account malformed/i.test(message)) {
        throw new ConfigurationError(
          `XRPL account ${action.account} is not a valid classic address`,
          { account: action.account },
        );
      }
      // An unfunded or unknown account cannot be autofilled, but prepare-only
      // callers still want to see the exact transaction that would be signed.
      this.logger.warn('XRPL autofill unavailable; returning an unfilled transaction', {
        account: action.account,
        error: message,
      });
      return {
        action,
        transaction: payment,
        fee: '0',
        autofilled: false,
        autofillError: message,
      };
    }
  }

  /**
   * Sign and submit an authorized payment.
   *
   * Requires an `AuthorizationGrant`, so this cannot run on a payment that did
   * not pass the policy gate.
   */
  async signAndSubmit(
    wallet: AgentWallet,
    grant: AuthorizationGrant,
    prepared: PreparedXrplPayment,
  ): Promise<XrplSubmitResult> {
    if (!prepared.autofilled) {
      throw new ConfigurationError(
        `This XRPL payment could not be autofilled (${prepared.autofillError ?? 'unknown reason'}) and is not submittable. Fund the account or supply Sequence, Fee and LastLedgerSequence.`,
        { account: prepared.action.account },
      );
    }
    const client = await this.connect();
    const signed = await wallet.signXrplTransaction(grant, {
      transaction: prepared.transaction as unknown as Record<string, unknown>,
      ...(prepared.ledgerIndexAtPrepare !== undefined
        ? { ledgerIndexAtPrepare: prepared.ledgerIndexAtPrepare }
        : {}),
    });

    // Record submission before the network call: an XRPL payment that lands
    // after a lost response must not look like it never happened.
    // The expiry is stored so reconciliation can prove a lost payment can no
    // longer land, instead of leaving it open forever.
    const lastLedgerSequence = (prepared.transaction as { LastLedgerSequence?: number })
      .LastLedgerSequence;
    await wallet.markSubmitted(grant, signed.hash, {
      xrplSubmission: {
        network: this.network,
        lastLedgerSequence: lastLedgerSequence ?? null,
        ledgerIndexAtPrepare: prepared.ledgerIndexAtPrepare ?? null,
      },
    });

    try {
      const response = await client.submitAndWait(
        signed.txBlob as unknown as SubmittableTransaction,
      );
      const result = response.result;
      const engineResult =
        typeof result.meta === 'object' && result.meta && 'TransactionResult' in result.meta
          ? String((result.meta as { TransactionResult: string }).TransactionResult)
          : 'unknown';
      return {
        hash: String(result.hash),
        engineResult,
        accepted: engineResult === 'tesSUCCESS',
        validated: result.validated === true,
        raw: { hash: String(result.hash), engineResult, validated: result.validated === true },
      };
    } catch (error) {
      this.logger.error('XRPL submit failed after signing', {
        hash: signed.hash,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new RpcError(
        `XRPL submission failed after the transaction was signed (hash ${signed.hash}): ${error instanceof Error ? error.message : String(error)}. Check the ledger for this hash before resubmitting.`,
        { hash: signed.hash },
      );
    }
  }

  /**
   * Final outcome of a submitted payment, for reconciliation.
   *
   * `expired` is returned only when the server says it searched every ledger
   * from `minLedger` to `lastLedgerSequence` and the validated ledger is past
   * `lastLedgerSequence`: then the signed transaction can never be included.
   * Anything less certain is `unknown`, so the caller keeps the record open.
   */
  async finalOutcome(
    hash: string,
    minLedger: number | undefined,
    lastLedgerSequence: number | undefined,
  ): Promise<{ outcome: 'success' | 'failed' | 'expired' | 'unknown'; detail: string }> {
    const client = await this.connect();
    try {
      const response = await client.request({
        command: 'tx',
        transaction: hash,
        ...(minLedger !== undefined && lastLedgerSequence !== undefined
          ? { min_ledger: minLedger, max_ledger: lastLedgerSequence }
          : {}),
      });
      const result = response.result as unknown as Record<string, unknown>;
      if (result['validated'] !== true) {
        return { outcome: 'unknown', detail: 'found but not yet validated' };
      }
      const meta = result['meta'] as { TransactionResult?: string } | undefined;
      const code = meta?.TransactionResult ?? 'unknown';
      return code === 'tesSUCCESS'
        ? { outcome: 'success', detail: `validated ${code}` }
        : { outcome: 'failed', detail: `validated ${code}` };
    } catch (error) {
      const data = (error as { data?: { error?: string; searched_all?: boolean } }).data;
      if (data?.error !== 'txnNotFound') {
        return {
          outcome: 'unknown',
          detail: `lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (minLedger === undefined || lastLedgerSequence === undefined) {
        return { outcome: 'unknown', detail: 'not found, and no ledger range was recorded' };
      }
      const validated = await client.getLedgerIndex().catch(() => undefined);
      if (data.searched_all === true && validated !== undefined && validated > lastLedgerSequence) {
        return {
          outcome: 'expired',
          detail: `not in ledgers ${minLedger}..${lastLedgerSequence}, and ledger ${validated} is past its LastLedgerSequence`,
        };
      }
      return { outcome: 'unknown', detail: 'not found yet; its LastLedgerSequence has not passed' };
    }
  }

  /** Look up a transaction so a workflow can reconcile instead of repaying. */
  async getTransaction(hash: string): Promise<JsonObject | undefined> {
    const client = await this.connect();
    try {
      const response = await client.request({ command: 'tx', transaction: hash });
      const result = response.result as unknown as Record<string, unknown>;
      return {
        hash: String(result['hash'] ?? hash),
        validated: result['validated'] === true,
        meta:
          typeof result['meta'] === 'object' ? JSON.parse(JSON.stringify(result['meta'])) : null,
      };
    } catch {
      return undefined;
    }
  }
}

export { dropsToXrp, xrpToDrops };
