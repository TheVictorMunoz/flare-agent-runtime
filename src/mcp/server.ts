/**
 * MCP server.
 *
 * This is the agent-facing surface. What is *not* here is as deliberate as what
 * is:
 *
 *   - no tool returns a private key, seed, API key or signer handle;
 *   - no tool mutates policy;
 *   - `approval_approve` and `approval_reject` are absent: approving is an
 *     owner action performed through the CLI, out of band from the agent;
 *   - there is no "sign arbitrary bytes" tool;
 *   - every write goes through `runtime.execute`, which runs the full gate.
 *
 * An agent can therefore propose, inspect, simulate and execute within its
 * authority, and can see when it is blocked, but cannot widen that authority.
 *
 * Reads and transaction building belong to the Flare MCP server
 * (https://mcp.flare.network), which is read-only and returns unsigned
 * transactions. This server is the wallet for that output: the
 * `*_transaction` and `*_payment` tools take it unchanged, work out what it
 * does, and sign only what the owner's policy allows.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { NotFoundError, describeError, isRuntimeError } from '../core/errors.js';
import { safeStringify } from '../core/json.js';
import { redact } from '../core/redact.js';
import type { Address, Hex } from '../core/types.js';
import type { FlareAgentRuntime } from '../runtime.js';
import { MEMO_OPCODE } from '../smart-accounts/index.js';
import {
  toPackedUserOperation,
  userOperationInputSchema,
} from '../smart-accounts/user-operation-input.js';
import { VERSION } from '../version.js';
import { isTerminalSafe } from '../cli/terminal.js';

/** Sent to the client at initialize, so an agent knows how the two servers split the work. */
export const SERVER_INSTRUCTIONS = [
  'This server holds the agent wallet and enforces the owner policy. It never builds protocol transactions itself.',
  'Use the Flare MCP server (https://mcp.flare.network) to read Flare and to build transactions: its *_build_* tools return an unsigned `transaction`, and fassets_prepare_minting_payment returns an XRPL `payment`.',
  'Pass that `transaction` to flare_evaluate_transaction to see what it does and whether policy allows it, then flare_execute_transaction to sign and send it. Pass a `payment` to xrpl_evaluate_payment / xrpl_execute_payment.',
  'Build with from = the address flare_status reports, so the builder simulates as this wallet. A DENY lists its reasons; REQUIRE_APPROVAL means the owner must approve through the CLI, then retry with approvalId.',
  'If a write was interrupted (a crash, a timeout, a lost response), read openActions in flare_status before retrying: a listed action may already be on chain. The runtime refuses to sign the same action again while an earlier copy is open. Check its transaction hash, and leave settling it to the owner (`flare-agent reconcile`).',
].join('\n');

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(value: unknown): ToolResult {
  // `JSON.stringify(undefined)` is undefined, which the MCP SDK rejects as an
  // invalid result, so the agent saw a protocol error instead of an answer (T7-F4).
  return { content: [{ type: 'text', text: safeStringify(redact(value), 2) ?? 'null' }] };
}

/** A lookup that found nothing is a structured NOT_FOUND, not an empty result. */
async function found<T>(what: string, id: string, lookup: Promise<T | undefined>): Promise<T> {
  const value = await lookup;
  if (value === undefined || value === null) {
    throw new NotFoundError(`No ${what} with id ${id}`, { id });
  }
  return value;
}

/**
 * Errors are returned as structured tool results rather than thrown, so an agent
 * can branch on `code` and `recommendedNextAction` instead of parsing prose.
 */
function fail(error: unknown): ToolResult {
  const described = describeError(error);
  return {
    content: [{ type: 'text', text: safeStringify(redact(described), 2) }],
    isError: true,
  };
}

async function guard(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (error) {
    if (!isRuntimeError(error)) {
      return fail(error);
    }
    return fail(error);
  }
}

const addressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x-prefixed 20-byte address');
// Canonical spelling only: "06" and "6" would otherwise be two different actions (C5).
const amountSchema = z
  .string()
  .regex(/^(0|[1-9]\d*)$/, 'base units as an integer string with no leading zeros');
/**
 * Free text from the agent. Control characters (C0, DEL, C1) and invisible
 * formatting characters (bidi overrides and isolates, zero-width characters)
 * are refused: they end up in approval records, logs and the owner's terminal,
 * where an ESC sequence or a bidi override can redraw what the owner is about
 * to approve, and in HTTP headers, where CR/LF splits a request (D2).
 */
const UNSAFE_TEXT_MESSAGE = 'must not contain control or invisible formatting characters';
const safeTextSchema = z.string().refine(isTerminalSafe, UNSAFE_TEXT_MESSAGE);
/**
 * A URL the agent supplies. `url()` alone accepts raw ESC, CR and LF, because
 * the WHATWG parser strips or encodes them only in its own copy; the original
 * string, with the controls, is what would be stored and printed.
 */
const safeUrlSchema = z.string().url().refine(isTerminalSafe, UNSAFE_TEXT_MESSAGE);
const networkSchema = z.enum(['flare', 'coston2', 'songbird', 'coston']);

export interface McpServerOptions {
  runtime: FlareAgentRuntime;
  name?: string;
  version?: string;
}

export function createMcpServer(options: McpServerOptions): McpServer {
  const { runtime } = options;
  const server = new McpServer(
    {
      name: options.name ?? 'flare-agent-runtime',
      version: options.version ?? VERSION,
    },
    { instructions: SERVER_INSTRUCTIONS },
  );

  // ---------------------------------------------------------------- reads ---

  server.registerTool(
    'flare_status',
    {
      title: 'Runtime status',
      description:
        'Network, signer kinds, addresses, store backend, and openActions: writes that were signed or reserved but never settled. Check these before retrying after an interruption. The RPC endpoint is reported as its origin only (scheme, host, port), so a provider key in its path or query is never returned. Contains no secret material.',
      inputSchema: {},
    },
    async () => guard(() => runtime.status()),
  );

  server.registerTool(
    'flare_get_balance',
    {
      title: 'Native balance',
      description: 'Native coin balance (FLR/C2FLR/SGB/CFLR). Defaults to the agent wallet.',
      inputSchema: { address: addressSchema.optional() },
    },
    async ({ address }) =>
      guard(async () => {
        const target =
          (address as Address | undefined) ?? ((await runtime.wallet.evmAddress()) as Address);
        if (!target) throw new Error('No address supplied and no EVM signer is configured');
        return runtime.flare.getNativeBalance(target);
      }),
  );

  server.registerTool(
    'flare_get_token_balance',
    {
      title: 'ERC-20 balance',
      description: 'ERC-20 balance for an address. Defaults to the agent wallet.',
      inputSchema: { token: addressSchema, address: addressSchema.optional() },
    },
    async ({ token, address }) =>
      guard(async () => {
        const target =
          (address as Address | undefined) ?? ((await runtime.wallet.evmAddress()) as Address);
        if (!target) throw new Error('No address supplied and no EVM signer is configured');
        return runtime.flare.getTokenBalance(token as Address, target);
      }),
  );

  server.registerTool(
    'policy_get_effective_limits',
    {
      title: 'Effective policy limits',
      description:
        'Read-only view of the owner policy currently in force. This tool cannot change policy.',
      inputSchema: {},
    },
    async () => guard(async () => runtime.effectiveLimits()),
  );

  server.registerTool(
    'audit_list',
    {
      title: 'Recent audit records',
      description: 'Structured audit trail of recent actions. Secrets are redacted.',
      inputSchema: { limit: z.number().int().min(1).max(200).optional() },
    },
    async ({ limit }) => guard(() => runtime.audit.list(limit ?? 20)),
  );

  // ------------------------------------------------------- actions & writes ---

  const actionInputSchema = {
    type: z.enum(['native_transfer', 'token_transfer', 'token_approve', 'contract_call']),
    network: networkSchema.optional(),
    recipient: addressSchema.optional(),
    token: addressSchema.optional(),
    spender: addressSchema.optional(),
    contract: addressSchema.optional(),
    amount: amountSchema.optional(),
    value: amountSchema.optional(),
    abi: z.array(safeTextSchema).optional().describe('Human-readable ABI fragments'),
    functionName: safeTextSchema.optional(),
    args: z.array(z.unknown()).optional(),
    data: safeTextSchema.optional(),
    taskId: safeTextSchema.optional(),
  };

  function toActionInput(
    input: Record<string, unknown>,
  ): Parameters<FlareAgentRuntime['prepare']>[0] {
    return {
      ...input,
      network: (input['network'] as string | undefined) ?? runtime.network,
    } as Parameters<FlareAgentRuntime['prepare']>[0];
  }

  server.registerTool(
    'flare_prepare_action',
    {
      title: 'Normalize an action',
      description:
        'Turn a proposed action into its normalized form and binding action hash, plus the exact transaction that would be sent. Does not simulate, sign or send.',
      inputSchema: actionInputSchema,
    },
    async (input) => guard(() => runtime.prepareDetailed(toActionInput(input))),
  );

  server.registerTool(
    'flare_simulate_action',
    {
      title: 'Simulate an action',
      description:
        'Static-call the action and estimate gas. Returns the decoded revert reason when it would fail. Never signs.',
      inputSchema: actionInputSchema,
    },
    async (input) => guard(() => runtime.simulate(toActionInput(input))),
  );

  server.registerTool(
    'flare_evaluate_action',
    {
      title: 'Evaluate an action against policy',
      description:
        'Return ALLOW, DENY or REQUIRE_APPROVAL with reasons, the USD value, and the limits that would be reserved. Never signs.',
      inputSchema: actionInputSchema,
    },
    async (input) => guard(() => runtime.evaluate(toActionInput(input))),
  );

  server.registerTool(
    'flare_execute_action',
    {
      title: 'Execute an action',
      description:
        'Run the full pipeline: simulate, evaluate policy, reserve limits, sign, broadcast and wait. Returns a structured error with recommendedNextAction when policy denies the action or an owner approval is required.',
      inputSchema: {
        ...actionInputSchema,
        idempotencyKey: safeTextSchema
          .optional()
          .describe('Reuse across retries so the same intent cannot pay twice'),
        approvalId: safeTextSchema
          .optional()
          .describe('Redeem an owner approval for this exact action'),
        waitForReceipt: z.boolean().optional(),
      },
    },
    async (input) =>
      guard(() =>
        runtime.execute(toActionInput(input), {
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          ...(input.approvalId ? { approvalId: input.approvalId } : {}),
          ...(input.waitForReceipt !== undefined ? { waitForReceipt: input.waitForReceipt } : {}),
        }),
      ),
  );

  server.registerTool(
    'flare_wait_for_receipt',
    {
      title: 'Wait for a transaction receipt',
      description: 'Wait for an EVM transaction to be included and return its receipt.',
      inputSchema: {
        transactionHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
        timeoutMs: z.number().int().min(1000).max(600_000).optional(),
      },
    },
    async ({ transactionHash, timeoutMs }) =>
      guard(() => runtime.waitForReceipt(transactionHash as Hex, timeoutMs ? { timeoutMs } : {})),
  );

  // ---------------------------------------- transactions built by Flare MCP ---

  const unsignedTransactionInput = z
    .object({
      chainId: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
      to: addressSchema,
      data: safeTextSchema.optional(),
      value: amountSchema.optional(),
    })
    .loose()
    .describe(
      'The `transaction` object a Flare MCP *_build_* tool returned, passed through unchanged',
    );

  const xrplPaymentInput = z
    .object({
      destination: safeTextSchema.min(25),
      amountDrops: amountSchema,
      memoData: safeTextSchema.optional(),
      destinationTag: z.number().int().min(0).optional(),
    })
    .loose()
    .describe(
      'The `payment` object from Flare MCP fassets_prepare_minting_payment, or any XRP payment plan',
    );

  server.registerTool(
    'flare_evaluate_transaction',
    {
      title: 'Evaluate an unsigned transaction',
      description:
        'Take the `transaction` a Flare MCP server (https://mcp.flare.network) *_build_* tool returned, work out what it does (target contract, function, arguments, who receives value) and return ALLOW, DENY or REQUIRE_APPROVAL with reasons. Simulates as this wallet. Never signs.',
      inputSchema: { transaction: unsignedTransactionInput, taskId: safeTextSchema.optional() },
    },
    async ({ transaction, taskId }) =>
      guard(async () => {
        const { action, target } = await runtime.actionFromTransaction(
          transaction,
          taskId ? { taskId } : {},
        );
        return { target, action, evaluation: await runtime.evaluate(action) };
      }),
  );

  server.registerTool(
    'flare_execute_transaction',
    {
      title: 'Sign and send an unsigned transaction',
      description:
        'Sign and send the `transaction` a Flare MCP *_build_* tool returned, only if the owner policy allows exactly what it does: decode, simulate, evaluate, reserve limits, sign, broadcast and wait. Returns a structured error with recommendedNextAction on DENY or when an owner approval is required.',
      inputSchema: {
        transaction: unsignedTransactionInput,
        taskId: safeTextSchema.optional(),
        idempotencyKey: safeTextSchema
          .optional()
          .describe('Reuse across retries so the same intent cannot pay twice'),
        approvalId: safeTextSchema
          .optional()
          .describe('Redeem an owner approval for this exact action'),
        waitForReceipt: z.boolean().optional(),
      },
    },
    async ({ transaction, taskId, idempotencyKey, approvalId, waitForReceipt }) =>
      guard(async () => {
        const { action, target } = await runtime.actionFromTransaction(transaction, {
          ...(taskId ? { taskId } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        const result = await runtime.execute(action, {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
          ...(waitForReceipt !== undefined ? { waitForReceipt } : {}),
        });
        return { target, ...result };
      }),
  );

  // ------------------------------------------------- delegated execution ---

  const grantIdSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'must be a 32-byte 0x grant id');

  server.registerTool(
    'delegation_get_grant',
    {
      title: 'Read a delegation grant',
      description:
        'Read what a user authorized this agent to do through a delegation contract: token, allowed operations with their index, per-execution limit, remaining budget, next execution time, expiry and whether it was revoked. Fails when the contract is not one this runtime recognises. Never signs.',
      inputSchema: { contract: addressSchema, grantId: grantIdSchema },
    },
    async ({ contract, grantId }) =>
      guard(() => runtime.delegations.readGrant(contract as Address, grantId as Hex)),
  );

  server.registerTool(
    'delegation_execute',
    {
      title: 'Execute under a delegation grant',
      description:
        'Run one operation a user already authorized on chain, with the tokens of that user, through the full pipeline: read the grant, simulate, evaluate policy, reserve limits, sign with this wallet as executor, broadcast and wait. The recipient is fixed by the grant and cannot be chosen here.',
      inputSchema: {
        contract: addressSchema,
        grantId: grantIdSchema,
        operationIndex: z.number().int().min(0).max(255),
        amount: amountSchema.describe('Base units of the grant token'),
        taskId: safeTextSchema.optional(),
        idempotencyKey: safeTextSchema
          .optional()
          .describe('Reuse across retries so the same intent cannot run twice'),
        approvalId: safeTextSchema
          .optional()
          .describe('Redeem an owner approval for this exact action'),
      },
    },
    async ({ contract, grantId, operationIndex, amount, taskId, idempotencyKey, approvalId }) =>
      guard(async () => {
        const action = await runtime.delegations.prepareExecution({
          contract: contract as Address,
          grantId: grantId as Hex,
          operationIndex,
          amount,
          ...(taskId ? { taskId } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        return runtime.execute(action, {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
        });
      }),
  );

  server.registerTool(
    'xrpl_evaluate_payment',
    {
      title: 'Evaluate an XRP payment plan',
      description:
        'Take a `payment` plan, such as the one Flare MCP fassets_prepare_minting_payment returns for minting FXRP through the Core Vault, decode its memo (who receives the minted FXRP) and evaluate it against policy. Returns the unsigned XRPL transaction too. Never signs.',
      inputSchema: {
        payment: xrplPaymentInput,
        account: safeTextSchema
          .optional()
          .describe('Paying XRPL account; defaults to the configured XRPL signer'),
        taskId: safeTextSchema.optional(),
      },
    },
    async ({ payment, account, taskId }) =>
      guard(async () => {
        const action = await runtime.actionFromXrplPayment(payment, {
          ...(account ? { account } : {}),
          ...(taskId ? { taskId } : {}),
        });
        return { action, ...(await runtime.prepareXrplPayment(action)) };
      }),
  );

  server.registerTool(
    'xrpl_execute_payment',
    {
      title: 'Sign and submit an XRP payment plan',
      description:
        'Sign and submit a `payment` plan with the XRPL signer, only if the owner policy allows it. A direct-minting memo must mint to this wallet or an owner-listed recipient, and the payment must go to the Core Vault. Fails cleanly with SIGNER_UNAVAILABLE when no XRPL signer is configured.',
      inputSchema: {
        payment: xrplPaymentInput,
        taskId: safeTextSchema.optional(),
        idempotencyKey: safeTextSchema.optional(),
        approvalId: safeTextSchema.optional(),
      },
    },
    async ({ payment, taskId, idempotencyKey, approvalId }) =>
      guard(async () => {
        const action = await runtime.actionFromXrplPayment(payment, {
          ...(taskId ? { taskId } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        return runtime.execute(action, {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
        });
      }),
  );

  // ------------------------------------------------------------- approvals ---

  server.registerTool(
    'approval_list',
    {
      title: 'List approval requests',
      description:
        'Approval requests raised by policy. Read-only: approving is an owner action performed through the CLI, not available to an agent.',
      inputSchema: {
        status: z.enum(['pending', 'approved', 'rejected', 'expired', 'consumed']).optional(),
      },
    },
    async ({ status }) => guard(() => runtime.approvals.list(status)),
  );

  server.registerTool(
    'approval_get',
    {
      title: 'Get an approval request',
      description: 'Details of one approval request, including why it was required.',
      inputSchema: { id: safeTextSchema.min(3) },
    },
    async ({ id }) => guard(() => found('approval request', id, runtime.approvals.get(id))),
  );

  // ------------------------------------------------------------------ x402 ---

  server.registerTool(
    'x402_inspect',
    {
      title: 'Inspect a paid resource',
      description:
        'Request a resource without paying, decode the 402 challenge, and report the payment it demands together with how policy would rule on it. Never signs.',
      inputSchema: {
        url: safeUrlSchema,
        method: safeTextSchema.optional(),
        body: z.unknown().optional(),
        preferNetwork: safeTextSchema.optional(),
      },
    },
    async ({ url, method, body, preferNetwork }) =>
      guard(() =>
        runtime.x402.inspect(url, {
          ...(method ? { method } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(preferNetwork ? { preferNetwork } : {}),
        }),
      ),
  );

  server.registerTool(
    'x402_fetch',
    {
      title: 'Fetch a paid resource',
      description:
        'Fetch a resource, paying only if the owner policy authorises the exact payment demanded. Returns the resource plus payment and receipt identifiers. On a lost or conflicting response it returns a reconciliation error and never pays twice.',
      inputSchema: {
        url: safeUrlSchema,
        method: safeTextSchema.optional(),
        body: z.unknown().optional(),
        headers: z.record(safeTextSchema, safeTextSchema).optional(),
        preferNetwork: safeTextSchema.optional(),
        idempotencyKey: safeTextSchema.optional(),
        approvalId: safeTextSchema.optional(),
        reference: safeTextSchema.optional(),
      },
    },
    async ({ url, method, body, headers, preferNetwork, idempotencyKey, approvalId, reference }) =>
      guard(async () => {
        const result = await runtime.x402.fetch(url, {
          ...(method ? { method } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(headers ? { headers } : {}),
          ...(preferNetwork ? { preferNetwork } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
          ...(reference ? { reference } : {}),
        });
        return {
          status: result.response.status,
          data: result.data,
          payment: result.payment,
          evidence: result.evidence,
        };
      }),
  );

  server.registerTool(
    'x402_list_payments',
    {
      title: 'List recorded x402 payments',
      description:
        'Payments this runtime has signed, with their settlement and receipt state. Use this to reconcile instead of paying again.',
      inputSchema: { limit: z.number().int().min(1).max(200).optional() },
    },
    async ({ limit }) => guard(() => runtime.x402.listPayments(limit ?? 20)),
  );

  // ------------------------------------------------------------ proofrails ---

  server.registerTool(
    'proofrails_get_receipt',
    {
      title: 'Get a ProofRails receipt',
      description:
        'Current receipt state. A receipt is complete only at "anchored"; pending and awaiting_anchor mean processing is still running, not that the payment failed.',
      inputSchema: { receiptId: safeTextSchema.min(4) },
    },
    async ({ receiptId }) =>
      guard(async () => {
        if (!runtime.proofrails) throw new Error('ProofRails is not enabled on this runtime');
        return runtime.proofrails.getReceipt(receiptId);
      }),
  );

  server.registerTool(
    'proofrails_wait_for_receipt',
    {
      title: 'Wait for a ProofRails receipt to anchor',
      description:
        'Poll with bounded exponential backoff until the receipt anchors or fails. A timeout is reported as "wait", never as a reason to pay again.',
      inputSchema: {
        receiptId: safeTextSchema.min(4),
        timeoutMs: z.number().int().min(1000).max(900_000).optional(),
      },
    },
    async ({ receiptId, timeoutMs }) =>
      guard(async () => {
        if (!runtime.proofrails) throw new Error('ProofRails is not enabled on this runtime');
        return runtime.proofrails.waitForReceipt(receiptId, timeoutMs ? { timeoutMs } : {});
      }),
  );

  server.registerTool(
    'proofrails_verify',
    {
      title: 'Verify ProofRails evidence',
      description:
        'Download the evidence bundle, recompute its hash, check the manifest inventory and signature, and compare against the on-chain EvidenceAnchored commitment. Returns every check performed and an explicit statement of what a pass does and does not establish.',
      inputSchema: {
        receiptId: safeTextSchema.min(4),
        expectedTransactionHash: z
          .string()
          .regex(/^(0x)?[0-9a-fA-F]{64}$/)
          .optional()
          .describe(
            'The settlement transaction of the payment this receipt should record. When given, the signed bundle must record it (check receipt_matches_payment).',
          ),
      },
    },
    async ({ receiptId, expectedTransactionHash }) =>
      guard(() =>
        runtime.verifyEvidence(
          receiptId,
          expectedTransactionHash ? { expectedTransactionHash } : {},
        ),
      ),
  );

  // -------------------------------------------------------- smart accounts ---

  server.registerTool(
    'smart_account_lookup',
    {
      title: 'Look up a Smart Account',
      description:
        'Resolve the Flare personal account for an XRPL address and read its balances, nonce, executor and the XRPL address instructions are paid to (the FAssets direct-minting address).',
      inputSchema: { xrplAccount: safeTextSchema.min(25) },
    },
    async ({ xrplAccount }) => guard(() => runtime.smartAccounts.lookup(xrplAccount)),
  );

  server.registerTool(
    'smart_account_prepare_instruction',
    {
      title: 'Prepare a Smart Account instruction',
      description:
        'Build the XRPL payment that carries a Smart Account memo instruction (0xFE hash-committed or 0xFF inline) from the full user operation, evaluate it against policy, and return the unsigned transaction. Denied unless the owner set smartAccounts.allowInstructions. Policy decodes the operation’s executeUserOp calls and checks each against contracts and recipients; an instruction that passes still needs owner approval. A bare operation hash is not accepted. Works with no XRPL signer configured.',
      inputSchema: {
        xrplAccount: safeTextSchema.min(25),
        amountDrops: amountSchema,
        walletId: z.number().int().min(0).max(255),
        executorFeeUBA: amountSchema,
        opcode: z.enum(['0xFE', '0xFF']).optional(),
        userOperation: userOperationInputSchema,
        destination: safeTextSchema.optional(),
        taskId: safeTextSchema.optional(),
      },
    },
    async ({
      xrplAccount,
      amountDrops,
      walletId,
      executorFeeUBA,
      opcode,
      userOperation,
      destination,
      taskId,
    }) =>
      guard(async () => {
        const action = await runtime.smartAccounts.prepareInstruction({
          xrplAccount,
          xrplNetwork: (await runtime.status())['xrplNetwork'] as 'mainnet' | 'testnet' | 'devnet',
          amountDrops,
          walletId,
          executorFeeUBA: BigInt(executorFeeUBA),
          opcode: (opcode ?? MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH) as '0xFE' | '0xFF',
          userOperation: toPackedUserOperation(userOperation),
          ...(destination ? { destination } : {}),
          ...(taskId ? { taskId } : {}),
        });
        return runtime.prepareXrplPayment(action);
      }),
  );

  server.registerTool(
    'smart_account_execute_instruction',
    {
      title: 'Execute a Smart Account instruction',
      description:
        'Prepare, evaluate and (when an XRPL signer is configured) sign and submit the XRPL payment carrying the instruction, built from the full user operation. Denied unless the owner set smartAccounts.allowInstructions; every decoded call is checked against contracts and recipients, and the owner must approve the instruction (retry with approvalId). Fails cleanly with SIGNER_UNAVAILABLE when no signer is present.',
      inputSchema: {
        xrplAccount: safeTextSchema.min(25),
        amountDrops: amountSchema,
        walletId: z.number().int().min(0).max(255),
        executorFeeUBA: amountSchema,
        opcode: z.enum(['0xFE', '0xFF']).optional(),
        userOperation: userOperationInputSchema,
        destination: safeTextSchema.optional(),
        idempotencyKey: safeTextSchema.optional(),
        approvalId: safeTextSchema.optional(),
      },
    },
    async ({
      xrplAccount,
      amountDrops,
      walletId,
      executorFeeUBA,
      opcode,
      userOperation,
      destination,
      idempotencyKey,
      approvalId,
    }) =>
      guard(async () => {
        const action = await runtime.smartAccounts.prepareInstruction({
          xrplAccount,
          xrplNetwork: (await runtime.status())['xrplNetwork'] as 'mainnet' | 'testnet' | 'devnet',
          amountDrops,
          walletId,
          executorFeeUBA: BigInt(executorFeeUBA),
          opcode: (opcode ?? MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH) as '0xFE' | '0xFF',
          userOperation: toPackedUserOperation(userOperation),
          ...(destination ? { destination } : {}),
        });
        return runtime.execute(action, {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
        });
      }),
  );

  // FAssets reads and planning (fassets_get_state, fassets_prepare_mint,
  // fassets_prepare_minting_payment, fassets_prepare_redeem) were removed on
  // 2026-11-26. The Flare MCP server plans every FAssets flow, including Core
  // Vault minting, and its output is signed here through flare_execute_transaction
  // and xrpl_execute_payment. The library API (`runtime.fassets`) is unchanged.

  // FCC tools (fcc_get_extension_info, fcc_invoke, fcc_wait_for_result) were
  // removed on 2026-09-29 when FCC was paused. The adapter still exists under
  // `flare-agent-runtime/experimental` and can be driven directly; it is no
  // longer exposed to an agent, because its route table is known to be wrong
  // against the live Coston2 proxies. See `src/experimental.ts`.

  // ------------------------------------------------------------------ tools ---

  server.registerTool(
    'tools_list',
    {
      title: 'List registered runtime tools',
      description:
        'Application-registered tools with their risk classification: free-read, paid-read, onchain-write or cross-chain-write.',
      inputSchema: {},
    },
    async () => guard(async () => runtime.tools.list()),
  );

  server.registerTool(
    'tools_call',
    {
      title: 'Call a registered runtime tool',
      description:
        'Invoke a registered tool. Tools that move value are authorised through the policy engine before their body runs.',
      inputSchema: {
        name: safeTextSchema.min(3),
        input: z.record(z.string(), z.unknown()).optional(),
        taskId: safeTextSchema.optional(),
        idempotencyKey: safeTextSchema.optional(),
      },
    },
    async ({ name, input, taskId, idempotencyKey }) =>
      guard(() =>
        runtime.callTool(name, (input ?? {}) as Record<string, never>, {
          ...(taskId ? { taskId } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
        }),
      ),
  );

  // -------------------------------------------------------------- workflows ---

  server.registerTool(
    'workflow_list',
    {
      title: 'List cross-chain workflows',
      description:
        'Persisted cross-chain workflows and their per-step state. A workflow in needs_reconciliation has a value-moving step whose outcome is unknown.',
      inputSchema: {
        status: z
          .enum(['pending', 'running', 'completed', 'failed', 'needs_reconciliation'])
          .optional(),
      },
    },
    async ({ status }) => guard(() => runtime.workflows.list(status)),
  );

  server.registerTool(
    'workflow_get',
    {
      title: 'Get a cross-chain workflow',
      description: 'Full step-by-step state of one workflow.',
      inputSchema: { workflowId: safeTextSchema.min(3) },
    },
    async ({ workflowId }) =>
      guard(() => found('workflow', workflowId, runtime.workflows.get(workflowId))),
  );

  return server;
}

/** Start the MCP server on stdio. */
export async function startStdioServer(runtime: FlareAgentRuntime): Promise<void> {
  const server = createMcpServer({ runtime });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
