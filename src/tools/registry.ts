/**
 * Tool registry.
 *
 * External capabilities register themselves with metadata that the policy layer
 * can act on. The runtime distinguishes a free read from a paid read from an
 * on-chain write from a cross-chain write, and that classification is what
 * decides whether a tool call needs a policy evaluation at all.
 *
 * Tool metadata arrives from application code, not from a model. It is still
 * treated as untrusted for anything security-relevant: a tool cannot declare
 * itself exempt from policy, and a tool that says it is a `free-read` while
 * returning a normalized value-moving action is still evaluated.
 */

import type { AgentAction } from '../actions/types.js';
import { ConfigurationError, NotFoundError } from '../core/errors.js';
import type { JsonObject, RiskClass } from '../core/types.js';

export interface ToolContext {
  /** Correlates a tool call with the agent task that triggered it. */
  taskId?: string | undefined;
  idempotencyKey?: string | undefined;
}

export interface RegisteredTool<TInput = JsonObject, TOutput = unknown> {
  name: string;
  description: string;
  /** How much authority invoking this tool implies. */
  risk: RiskClass;
  /** JSON Schema for `input`. Surfaced to MCP clients. */
  inputSchema: JsonObject;
  /**
   * Build the normalized action this tool would perform, when it performs one.
   * Anything value-moving must return an action so the policy engine can rule on
   * it before `execute` runs.
   */
  toAction?(input: TInput, context: ToolContext): Promise<AgentAction> | AgentAction;
  /** Perform the tool's work. For value-moving tools this runs only after
   * policy has authorised the action returned by `toAction`. */
  execute(input: TInput, context: ToolContext): Promise<TOutput>;
  /** Free-form metadata for discovery. Never consulted for security decisions. */
  metadata?: JsonObject;
}

export function movesValueByRisk(risk: RiskClass): boolean {
  return risk === 'paid-read' || risk === 'onchain-write' || risk === 'cross-chain-write';
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool<never, unknown>>();

  register<TInput, TOutput>(tool: RegisteredTool<TInput, TOutput>): void {
    if (!/^[a-z][a-z0-9_]{2,63}$/.test(tool.name)) {
      throw new ConfigurationError(
        `Tool name ${tool.name} must be lowercase snake_case, 3-64 characters`,
        { name: tool.name },
      );
    }
    if (this.tools.has(tool.name)) {
      throw new ConfigurationError(`A tool named ${tool.name} is already registered`, {
        name: tool.name,
      });
    }
    if (movesValueByRisk(tool.risk) && !tool.toAction) {
      throw new ConfigurationError(
        `Tool ${tool.name} is classified as ${tool.risk} but does not implement toAction(). Value-moving tools must produce a normalized action so policy can evaluate them.`,
        { name: tool.name, risk: tool.risk },
      );
    }
    this.tools.set(tool.name, tool as unknown as RegisteredTool<never, unknown>);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): RegisteredTool<never, unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new NotFoundError(`No tool named ${name} is registered`, { name });
    }
    return tool;
  }

  list(): {
    name: string;
    description: string;
    risk: RiskClass;
    movesValue: boolean;
    inputSchema: JsonObject;
    metadata?: JsonObject;
  }[] {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      risk: tool.risk,
      movesValue: movesValueByRisk(tool.risk),
      inputSchema: tool.inputSchema,
      ...(tool.metadata ? { metadata: tool.metadata } : {}),
    }));
  }

  get size(): number {
    return this.tools.size;
  }
}
