/**
 * Live ProofRails.
 *
 * Opt-in with `LIVE_PROOFRAILS_TESTS=true`. Read-only: it checks health and
 * capability discovery, and verifies a receipt if `PROOFRAILS_RECEIPT_ID` names
 * one. It never makes a payment, because the hosted x402 path spends real USD₮0
 * on Flare mainnet.
 */

import { describe, expect, it } from 'vitest';
import { FixedClock } from '../../src/core/clock.js';
import { silentLogger } from '../../src/core/logger.js';
import { MemoryStore } from '../../src/persistence/memory.js';
import { ProofRailsClient } from '../../src/proofrails/client.js';
import { EvidenceVerifier } from '../../src/proofrails/verify.js';

const enabled = process.env['LIVE_PROOFRAILS_TESTS'] === 'true';
const suite = enabled ? describe : describe.skip;

suite('live: ProofRails', () => {
  const clock = new FixedClock(Date.now());
  const store = new MemoryStore({ clock });
  const client = new ProofRailsClient({
    clock,
    logger: silentLogger,
    store,
    ...(process.env['PROOFRAILS_API_KEY'] ? { apiKey: process.env['PROOFRAILS_API_KEY'] } : {}),
  });

  it('reports service health', async () => {
    const health = await client.health();
    expect(health).toBeDefined();
  });

  it('resolves the EvidenceAnchor contract from the published registry', async () => {
    const verifier = new EvidenceVerifier(client);
    const anchor = await verifier.resolveAnchorContract();
    expect(anchor.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(anchor.chainId).toBe(14);
    expect(anchor.registry.status).toBe('match');
  });

  const receiptId = process.env['PROOFRAILS_RECEIPT_ID'];
  const receiptTest = receiptId ? it : it.skip;

  receiptTest('verifies a known receipt and reports every check', async () => {
    const verifier = new EvidenceVerifier(client);
    const result = await verifier.verifyReceipt(receiptId as string);

    // Whatever the verdict, the result must enumerate its checks and state its scope.
    expect(result.checks.length).toBeGreaterThan(0);
    expect(result.scope).toMatch(/does not establish/i);
    for (const check of result.checks) {
      expect(['pass', 'fail', 'skipped']).toContain(check.result);
    }
  });
});
