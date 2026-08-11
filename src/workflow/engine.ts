/**
 * Cross-chain workflow engine.
 *
 * A cross-chain action is a parent workflow of individually inspectable steps:
 *
 *   step 1  XRPL payment
 *   step 2  FDC / executor processing
 *   step 3  FXRP mint
 *   step 4  Smart Account user operation
 *   step 5  resulting Flare action
 *
 * The point of persisting it is narrow and important: after a crash, the runtime
 * must not repeat step 1. Every value-moving step is stamped with a stable
 * idempotency key derived from the workflow id and the step index, and a step
 * that is already `running` or `completed` is never re-executed — it is surfaced
 * for reconciliation instead.
 */

import type { Clock } from '../core/clock.js';
import { CrossChainWorkflowPendingError, ReconciliationRequiredError } from '../core/errors.js';
import { describeError } from '../core/errors.js';
import { newWorkflowId } from '../core/ids.js';
import type { Logger } from '../core/logger.js';
import type { JsonObject } from '../core/types.js';
import type { Store, WorkflowRecord, WorkflowStepRecord } from '../persistence/types.js';

export interface WorkflowStepDefinition<TContext extends JsonObject = JsonObject> {
  name: string;
  /** True when the step moves value and must never be repeated blindly. */
  movesValue: boolean;
  /**
   * Called when the step needs to run.
   * `idempotencyKey` is stable across restarts for this workflow and step.
   */
  run(input: {
    context: TContext;
    idempotencyKey: string;
    workflowId: string;
    previous: readonly WorkflowStepRecord[];
  }): Promise<JsonObject>;
  /**
   * Called instead of `run` when a restart found this step already in flight.
   * Must determine whether the step actually completed. Returning `undefined`
   * means "still unknown", which halts the workflow for a human.
   */
  reconcile?(input: {
    context: TContext;
    idempotencyKey: string;
    step: WorkflowStepRecord;
  }): Promise<JsonObject | undefined>;
}

export interface WorkflowDefinition<TContext extends JsonObject = JsonObject> {
  kind: string;
  steps: WorkflowStepDefinition<TContext>[];
}

export interface WorkflowRunResult {
  workflow: WorkflowRecord;
  completed: boolean;
}

/** Stable per-step idempotency key. Same workflow, same step, same key. */
export function stepIdempotencyKey(workflowId: string, index: number, name: string): string {
  return `${workflowId}:${index}:${name}`;
}

export class WorkflowEngine {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  /** Create a workflow record without running anything. */
  async create<TContext extends JsonObject>(
    definition: WorkflowDefinition<TContext>,
    context: TContext,
  ): Promise<WorkflowRecord> {
    const now = this.clock.nowIso();
    const record: WorkflowRecord = {
      id: newWorkflowId(),
      kind: definition.kind,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      context,
      steps: definition.steps.map((step, index) => ({
        index,
        name: step.name,
        status: 'pending',
        idempotencyKey: stepIdempotencyKey('pending', index, step.name),
      })),
    };
    // Now that the id exists, rewrite the keys to include it.
    record.steps = record.steps.map((step) => ({
      ...step,
      idempotencyKey: stepIdempotencyKey(record.id, step.index, step.name),
    }));
    await this.store.createWorkflow(record);
    return record;
  }

  async get(workflowId: string): Promise<WorkflowRecord | undefined> {
    return this.store.getWorkflow(workflowId);
  }

  async list(status?: WorkflowRecord['status']): Promise<WorkflowRecord[]> {
    return this.store.listWorkflows(status ? { status } : {});
  }

  /**
   * Run or resume a workflow.
   *
   * Safe to call repeatedly. Completed steps are skipped, and a value-moving
   * step found in the `running` state is reconciled rather than repeated.
   */
  async run<TContext extends JsonObject>(
    definition: WorkflowDefinition<TContext>,
    workflowId: string,
  ): Promise<WorkflowRunResult> {
    let record = await this.store.getWorkflow(workflowId);
    if (!record) {
      throw new ReconciliationRequiredError(`No workflow with id ${workflowId}`, { workflowId });
    }

    await this.store.updateWorkflow(workflowId, { status: 'running' });
    record = { ...record, status: 'running' };

    for (const definitionStep of definition.steps) {
      const index = definition.steps.indexOf(definitionStep);
      const step = record.steps[index];
      if (!step) continue;

      if (step.status === 'completed' || step.status === 'skipped') continue;

      const idempotencyKey =
        step.idempotencyKey ?? stepIdempotencyKey(workflowId, index, definitionStep.name);

      // A step left `running` by a crash. This is precisely where an agent
      // saying "try again" must not be read as "send the money again".
      if (step.status === 'running' && definitionStep.movesValue) {
        const reconciled = definitionStep.reconcile
          ? await definitionStep.reconcile({
              context: record.context as TContext,
              idempotencyKey,
              step,
            })
          : undefined;

        if (reconciled === undefined) {
          await this.patchStep(workflowId, index, {
            status: 'running',
            error: {
              message:
                'Step was interrupted while moving value and its outcome could not be determined automatically.',
            },
          });
          await this.store.updateWorkflow(workflowId, { status: 'needs_reconciliation' });
          throw new ReconciliationRequiredError(
            `Workflow ${workflowId} step ${index} (${definitionStep.name}) moved value and was interrupted. Determine whether it completed before resuming; the runtime will not repeat it.`,
            { workflowId, stepIndex: index, stepName: definitionStep.name, idempotencyKey },
          );
        }

        await this.patchStep(workflowId, index, {
          status: 'completed',
          result: reconciled,
          finishedAt: this.clock.nowIso(),
        });
        record = (await this.store.getWorkflow(workflowId)) ?? record;
        continue;
      }

      await this.patchStep(workflowId, index, {
        status: 'running',
        startedAt: this.clock.nowIso(),
      });
      record = (await this.store.getWorkflow(workflowId)) ?? record;

      try {
        const result = await definitionStep.run({
          context: record.context as TContext,
          idempotencyKey,
          workflowId,
          previous: record.steps.slice(0, index),
        });
        await this.patchStep(workflowId, index, {
          status: 'completed',
          result,
          finishedAt: this.clock.nowIso(),
        });
        record = (await this.store.getWorkflow(workflowId)) ?? record;
      } catch (error) {
        const described = describeError(error);
        await this.patchStep(workflowId, index, {
          status: definitionStep.movesValue ? 'running' : 'failed',
          error: described,
          finishedAt: this.clock.nowIso(),
        });

        // A value-moving step that threw stays `running`, not `failed`: the
        // runtime does not know whether the value moved, and only a
        // reconciliation may conclude that it did not.
        const status = definitionStep.movesValue ? 'needs_reconciliation' : 'failed';
        await this.store.updateWorkflow(workflowId, { status });
        this.logger.error('workflow step failed', {
          workflowId,
          step: definitionStep.name,
          movesValue: definitionStep.movesValue,
          error: described,
        });

        if (definitionStep.movesValue) {
          throw new ReconciliationRequiredError(
            `Workflow ${workflowId} step ${index} (${definitionStep.name}) failed while moving value. Its outcome is unknown; reconcile before resuming.`,
            { workflowId, stepIndex: index, stepName: definitionStep.name, cause: described },
          );
        }
        throw error;
      }
    }

    const finished = await this.store.getWorkflow(workflowId);
    const allDone =
      finished?.steps.every((step) => step.status === 'completed' || step.status === 'skipped') ??
      false;
    await this.store.updateWorkflow(workflowId, {
      status: allDone ? 'completed' : 'needs_reconciliation',
    });
    const final = (await this.store.getWorkflow(workflowId)) ?? finished;

    if (!allDone && final) {
      throw new CrossChainWorkflowPendingError(
        workflowId,
        `Workflow ${workflowId} did not complete every step.`,
        { steps: final.steps.map((step) => `${step.name}:${step.status}`).join(',') },
      );
    }

    return { workflow: final as WorkflowRecord, completed: allDone };
  }

  /** Mark a reconciled step so a halted workflow can resume. */
  async resolveStep(
    workflowId: string,
    stepIndex: number,
    outcome: { status: 'completed' | 'failed' | 'skipped'; result?: JsonObject },
  ): Promise<WorkflowRecord | undefined> {
    await this.patchStep(workflowId, stepIndex, {
      status: outcome.status,
      ...(outcome.result ? { result: outcome.result } : {}),
      finishedAt: this.clock.nowIso(),
    });
    await this.store.updateWorkflow(workflowId, { status: 'pending' });
    return this.store.getWorkflow(workflowId);
  }

  private async patchStep(
    workflowId: string,
    index: number,
    patch: Partial<WorkflowStepRecord>,
  ): Promise<void> {
    const record = await this.store.getWorkflow(workflowId);
    if (!record) return;
    const steps = record.steps.map((step) => (step.index === index ? { ...step, ...patch } : step));
    await this.store.updateWorkflow(workflowId, { steps });
  }
}
