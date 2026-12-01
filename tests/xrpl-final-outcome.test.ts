/**
 * XRPL reconciliation reads (`XrplClient.finalOutcome`).
 *
 * Releasing an XRPL reservation frees its idempotency key and its budget, so a
 * payment may be released only when the ledger proves it can never land: the
 * server searched every ledger up to the payment's LastLedgerSequence and the
 * validated ledger is past it. Every weaker answer must stay `unknown`.
 */

import { describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../src/core/logger.js';
import { XrplClient } from '../src/xrpl/client.js';

const HASH = 'D'.repeat(64);

function notFound(searchedAll: boolean): Error {
  return Object.assign(new Error('Transaction not found.'), {
    data: { error: 'txnNotFound', searched_all: searchedAll },
  });
}

function clientWith(request: () => Promise<unknown>, ledgerIndex = 200): XrplClient {
  const client = new XrplClient({ network: 'testnet', logger: silentLogger });
  vi.spyOn(client, 'connect').mockResolvedValue({
    request: vi.fn(request),
    getLedgerIndex: vi.fn(async () => ledgerIndex),
  } as never);
  return client;
}

describe('XRPL final outcome', () => {
  it('reports success for a validated tesSUCCESS payment', async () => {
    const client = clientWith(async () => ({
      result: { validated: true, meta: { TransactionResult: 'tesSUCCESS' } },
    }));
    expect((await client.finalOutcome(HASH, 100, 120)).outcome).toBe('success');
  });

  it('reports failure for a validated payment with another result code', async () => {
    const client = clientWith(async () => ({
      result: { validated: true, meta: { TransactionResult: 'tecUNFUNDED_PAYMENT' } },
    }));
    expect(await client.finalOutcome(HASH, 100, 120)).toMatchObject({
      outcome: 'failed',
      detail: 'validated tecUNFUNDED_PAYMENT',
    });
  });

  it('stays unknown while the payment is found but not validated', async () => {
    const client = clientWith(async () => ({ result: { validated: false } }));
    expect((await client.finalOutcome(HASH, 100, 120)).outcome).toBe('unknown');
  });

  it('reports expired only when the whole range was searched and has passed', async () => {
    const client = clientWith(async () => {
      throw notFound(true);
    }, 121);
    expect((await client.finalOutcome(HASH, 100, 120)).outcome).toBe('expired');
  });

  it('stays unknown when the server did not search every ledger in the range', async () => {
    // A server with a history gap cannot prove absence.
    const client = clientWith(async () => {
      throw notFound(false);
    }, 500);
    expect((await client.finalOutcome(HASH, 100, 120)).outcome).toBe('unknown');
  });

  it('stays unknown while LastLedgerSequence has not passed', async () => {
    const client = clientWith(async () => {
      throw notFound(true);
    }, 120);
    expect((await client.finalOutcome(HASH, 100, 120)).outcome).toBe('unknown');
  });

  it('stays unknown when no ledger range was recorded', async () => {
    const client = clientWith(async () => {
      throw notFound(true);
    }, 500);
    expect((await client.finalOutcome(HASH, undefined, undefined)).outcome).toBe('unknown');
  });

  it('stays unknown on any other lookup error', async () => {
    const client = clientWith(async () => {
      throw new Error('socket closed');
    });
    expect((await client.finalOutcome(HASH, 100, 120)).outcome).toBe('unknown');
  });
});
