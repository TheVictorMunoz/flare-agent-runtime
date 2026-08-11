/**
 * Cross-chain workflows.
 *
 * The single most important property: a restart must not repeat an XRP payment.
 * These tests simulate a crash mid-step and assert the runtime halts for
 * reconciliation instead of running the value-moving step again.
 */

import { describe, expect, it } from 'vitest';
import { FixedClock } from '../src/core/clock.js';
import { ReconciliationRequiredError } from '../src/core/errors.js';
import { silentLogger } from '../src/core/logger.js';
import { MemoryStore } from '../src/persistence/memory.js';
import {
  WorkflowEngine,
  stepIdempotencyKey,
  type WorkflowDefinition,
} from '../src/workflow/engine.js';
import type { JsonObject } from '../src/core/types.js';

interface MintContext extends JsonObject {
  xrplAccount: string;
  lots: string;
}

function buildEngine() {
  const clock = new FixedClock();
  const store = new MemoryStore({ clock });
  return { engine: new WorkflowEngine(store, clock, silentLogger), store, clock };
}

describe('workflow: happy path', () => {
  it('runs every step once and completes', async () => {
    const { engine } = buildEngine();
    const calls: string[] = [];

    const definition: WorkflowDefinition<MintContext> = {
      kind: 'fxrp-mint',
      steps: [
        {
          name: 'xrpl_payment',
          movesValue: true,
          run: async ({ idempotencyKey }) => {
            calls.push(`xrpl_payment:${idempotencyKey}`);
            return { hash: 'XRPLHASH' };
          },
        },
        {
          name: 'fdc_processing',
          movesValue: false,
          run: async () => {
            calls.push('fdc_processing');
            return { proof: '0xproof' };
          },
        },
        {
          name: 'fxrp_mint',
          movesValue: true,
          run: async () => {
            calls.push('fxrp_mint');
            return { transactionHash: '0xmint' };
          },
        },
      ],
    };

    const created = await engine.create(definition, { xrplAccount: 'rTest', lots: '1' });
    const result = await engine.run(definition, created.id);

    expect(result.completed).toBe(true);
    expect(calls).toEqual([
      `xrpl_payment:${stepIdempotencyKey(created.id, 0, 'xrpl_payment')}`,
      'fdc_processing',
      'fxrp_mint',
    ]);
  });

  it('gives each value-moving step a stable idempotency key across runs', async () => {
    const { engine } = buildEngine();
    const seen: string[] = [];

    const definition: WorkflowDefinition<MintContext> = {
      kind: 'stable-keys',
      steps: [
        {
          name: 'pay',
          movesValue: true,
          run: async ({ idempotencyKey }) => {
            seen.push(idempotencyKey);
            return {};
          },
        },
      ],
    };

    const created = await engine.create(definition, { xrplAccount: 'rTest', lots: '1' });
    await engine.run(definition, created.id);
    // Re-running skips the completed step, so the key is asserted from creation.
    await engine.run(definition, created.id);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(stepIdempotencyKey(created.id, 0, 'pay'));
  });
});

describe('workflow: crash safety', () => {
  it('does not repeat an interrupted XRP payment after a restart', async () => {
    const { engine, store } = buildEngine();
    let paymentAttempts = 0;

    const definition: WorkflowDefinition<MintContext> = {
      kind: 'fxrp-mint',
      steps: [
        {
          name: 'xrpl_payment',
          movesValue: true,
          run: async () => {
            paymentAttempts += 1;
            // Simulate the process dying after the payment left the machine.
            throw new Error('process crashed after submitting the XRPL payment');
          },
        },
      ],
    };

    const created = await engine.create(definition, { xrplAccount: 'rTest', lots: '1' });
    await expect(engine.run(definition, created.id)).rejects.toBeInstanceOf(
      ReconciliationRequiredError,
    );
    expect(paymentAttempts).toBe(1);

    const halted = await store.getWorkflow(created.id);
    expect(halted?.status).toBe('needs_reconciliation');
    // The step stays `running`, not `failed`: the runtime does not know that the
    // money did not move.
    expect(halted?.steps[0]?.status).toBe('running');

    // The agent says "try again". The runtime must not pay again.
    await expect(engine.run(definition, created.id)).rejects.toBeInstanceOf(
      ReconciliationRequiredError,
    );
    expect(paymentAttempts).toBe(1);
  });

  it('resumes after an explicit reconciliation', async () => {
    const { engine } = buildEngine();
    let paymentAttempts = 0;
    let mintAttempts = 0;

    const definition: WorkflowDefinition<MintContext> = {
      kind: 'fxrp-mint',
      steps: [
        {
          name: 'xrpl_payment',
          movesValue: true,
          run: async () => {
            paymentAttempts += 1;
            throw new Error('crashed');
          },
        },
        {
          name: 'fxrp_mint',
          movesValue: true,
          run: async () => {
            mintAttempts += 1;
            return { transactionHash: '0xmint' };
          },
        },
      ],
    };

    const created = await engine.create(definition, { xrplAccount: 'rTest', lots: '1' });
    await expect(engine.run(definition, created.id)).rejects.toThrow();
    expect(mintAttempts).toBe(0);

    // A human checks the ledger and confirms the payment landed.
    await engine.resolveStep(created.id, 0, {
      status: 'completed',
      result: { hash: 'XRPLHASH', reconciledBy: 'owner' },
    });

    const resumed = await engine.run(definition, created.id);
    expect(resumed.completed).toBe(true);
    expect(paymentAttempts).toBe(1);
    expect(mintAttempts).toBe(1);
  });

  it('uses a reconcile hook to settle an interrupted step automatically', async () => {
    const { engine } = buildEngine();
    let paymentAttempts = 0;

    const definition: WorkflowDefinition<MintContext> = {
      kind: 'fxrp-mint',
      steps: [
        {
          name: 'xrpl_payment',
          movesValue: true,
          run: async () => {
            paymentAttempts += 1;
            throw new Error('crashed');
          },
          // On resume, look the transaction up on the ledger rather than resend.
          reconcile: async () => ({ hash: 'XRPLHASH', foundOnLedger: true }),
        },
      ],
    };

    const created = await engine.create(definition, { xrplAccount: 'rTest', lots: '1' });
    await expect(engine.run(definition, created.id)).rejects.toThrow();

    const resumed = await engine.run(definition, created.id);
    expect(resumed.completed).toBe(true);
    expect(paymentAttempts).toBe(1);
    expect(resumed.workflow.steps[0]?.result).toEqual({ hash: 'XRPLHASH', foundOnLedger: true });
  });

  it('halts when a reconcile hook cannot determine the outcome', async () => {
    const { engine, store } = buildEngine();

    const definition: WorkflowDefinition<MintContext> = {
      kind: 'fxrp-mint',
      steps: [
        {
          name: 'xrpl_payment',
          movesValue: true,
          run: async () => {
            throw new Error('crashed');
          },
          reconcile: async () => undefined,
        },
      ],
    };

    const created = await engine.create(definition, { xrplAccount: 'rTest', lots: '1' });
    await expect(engine.run(definition, created.id)).rejects.toThrow();
    await expect(engine.run(definition, created.id)).rejects.toBeInstanceOf(
      ReconciliationRequiredError,
    );

    expect((await store.getWorkflow(created.id))?.status).toBe('needs_reconciliation');
  });

  it('marks a non-value step as failed rather than pending reconciliation', async () => {
    const { engine, store } = buildEngine();

    const definition: WorkflowDefinition<MintContext> = {
      kind: 'read-only',
      steps: [
        {
          name: 'read_state',
          movesValue: false,
          run: async () => {
            throw new Error('rpc down');
          },
        },
      ],
    };

    const created = await engine.create(definition, { xrplAccount: 'rTest', lots: '1' });
    await expect(engine.run(definition, created.id)).rejects.toThrow(/rpc down/);

    const record = await store.getWorkflow(created.id);
    expect(record?.status).toBe('failed');
    expect(record?.steps[0]?.status).toBe('failed');
  });
});
