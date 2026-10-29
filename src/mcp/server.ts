/**
 * MCP server.
 *
 * This is the agent-facing surface. What is *not* here is as deliberate as what
 * is:
 *
 *   - no tool returns a private key, seed, API key or signer handle;
 *   - no tool mutates policy;
 *   - `approval_approve` and `approval_reject` are absent — approving is an
 *     owner action performed through the CLI, out of band from the agent;
 *   - there is no "sign arbitrary bytes" tool;
 *   - every write goes through `runtime.execute`, which runs the full gate.
 *
 * An agent can therefore propose, inspect, simulate and execute within its
 * authority, and can see when it is blocked, but cannot widen that authority.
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
const amountSchema = z.string().regex(/^\d+$/, 'base units as an integer string');
const networkSchema = z.enum(['flare', 'coston2', 'songbird', 'coston']);

export interface McpServerOptions {
  runtime: FlareAgentRuntime;
  name?: string;
  version?: string;
}

export function createMcpServer(options: McpServerOptions): McpServer {
  const { runtime } = options;
  const server = new McpServer({
    name: options.name ?? 'flare-agent-runtime',
    version: options.version ?? '0.1.0',
  });

  // ---------------------------------------------------------------- reads ---

  server.registerTool(
    'flare_status',
    {
      title: 'Runtime status',
      description:
        'Network, signer kinds, addresses and store backend. Contains no secret material.',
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
    'flare_read_ftso',
    {
      title: 'Read an FTSO feed',
      description:
        'Current FTSOv2 value for a feed such as FLR/USD or XRP/USD. Free, no signature.',
      inputSchema: { feed: z.string().min(3).describe('e.g. FLR/USD') },
    },
    async ({ feed }) => guard(() => runtime.flare.ftso.getFeed(feed)),
  );

  server.registerTool(
    'flare_network_info',
    {
      title: 'Network information',
      description: 'Chain id, RPC, explorer and current block for the configured network.',
      inputSchema: {},
    },
    async () => guard(() => runtime.flare.networkInfo()),
  );

  server.registerTool(
    'flare_resolve_contract',
    {
      title: 'Resolve a Flare protocol contract',
      description:
        'Look up a protocol contract address through FlareContractRegistry, e.g. FtsoV2, AssetManagerFXRP, MasterAccountController.',
      inputSchema: { name: z.string().min(2) },
    },
    async ({ name }) =>
      guard(async () => ({ name, address: await runtime.flare.registry.address(name) })),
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
    abi: z.array(z.string()).optional().describe('Human-readable ABI fragments'),
    functionName: z.string().optional(),
    args: z.array(z.unknown()).optional(),
    data: z.string().optional(),
    taskId: z.string().optional(),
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
        idempotencyKey: z
          .string()
          .optional()
          .describe('Reuse across retries so the same intent cannot pay twice'),
        approvalId: z
          .string()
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
      inputSchema: { id: z.string().min(3) },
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
        url: z.string().url(),
        method: z.string().optional(),
        body: z.unknown().optional(),
        preferNetwork: z.string().optional(),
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
        url: z.string().url(),
        method: z.string().optional(),
        body: z.unknown().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        preferNetwork: z.string().optional(),
        idempotencyKey: z.string().optional(),
        approvalId: z.string().optional(),
        reference: z.string().optional(),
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
      inputSchema: { receiptId: z.string().min(4) },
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
        receiptId: z.string().min(4),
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
      inputSchema: { receiptId: z.string().min(4) },
    },
    async ({ receiptId }) => guard(() => runtime.verifyEvidence(receiptId)),
  );

  // -------------------------------------------------------- smart accounts ---

  server.registerTool(
    'smart_account_lookup',
    {
      title: 'Look up a Smart Account',
      description:
        'Resolve the Flare personal account for an XRPL address and read its balances, nonce, executor and the registered XRPL provider wallets.',
      inputSchema: { xrplAccount: z.string().min(25) },
    },
    async ({ xrplAccount }) => guard(() => runtime.smartAccounts.lookup(xrplAccount)),
  );

  server.registerTool(
    'smart_account_prepare_instruction',
    {
      title: 'Prepare a Smart Account instruction',
      description:
        'Build the XRPL payment that carries a Smart Account memo instruction (0xFE hash-committed or 0xFF inline), evaluate it against policy, and return the unsigned transaction. Works with no XRPL signer configured.',
      inputSchema: {
        xrplAccount: z.string().min(25),
        amountDrops: amountSchema,
        walletId: z.number().int().min(0).max(255),
        executorFeeUBA: amountSchema,
        opcode: z.enum(['0xFE', '0xFF']).optional(),
        userOperationHash: z
          .string()
          .regex(/^0x[0-9a-fA-F]{64}$/)
          .optional(),
        destination: z.string().optional(),
        taskId: z.string().optional(),
      },
    },
    async ({
      xrplAccount,
      amountDrops,
      walletId,
      executorFeeUBA,
      opcode,
      userOperationHash,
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
          ...(userOperationHash ? { userOperationHash: userOperationHash as Hex } : {}),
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
        'Prepare, evaluate and — when an XRPL signer is configured — sign and submit the XRPL payment carrying the instruction. Fails cleanly with SIGNER_UNAVAILABLE when no signer is present.',
      inputSchema: {
        xrplAccount: z.string().min(25),
        amountDrops: amountSchema,
        walletId: z.number().int().min(0).max(255),
        executorFeeUBA: amountSchema,
        opcode: z.enum(['0xFE', '0xFF']).optional(),
        userOperationHash: z
          .string()
          .regex(/^0x[0-9a-fA-F]{64}$/)
          .optional(),
        destination: z.string().optional(),
        idempotencyKey: z.string().optional(),
        approvalId: z.string().optional(),
      },
    },
    async ({
      xrplAccount,
      amountDrops,
      walletId,
      executorFeeUBA,
      opcode,
      userOperationHash,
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
          ...(userOperationHash ? { userOperationHash: userOperationHash as Hex } : {}),
          ...(destination ? { destination } : {}),
        });
        return runtime.execute(action, {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(approvalId ? { approvalId } : {}),
        });
      }),
  );

  // ---------------------------------------------------------------- fassets ---

  server.registerTool(
    'fassets_get_state',
    {
      title: 'FAssets state',
      description:
        'FXRP AssetManager settings, lot size, minting pause state and the currently available agents.',
      inputSchema: {},
    },
    async () =>
      guard(async () => ({
        settings: await runtime.fassets.getSettings(),
        agents: await runtime.fassets.availableAgents(0n, 10n),
        directMintingPaymentAddress: await runtime.fassets.directMintingPaymentAddress(),
      })),
  );

  server.registerTool(
    'fassets_prepare_mint',
    {
      title: 'Prepare an FXRP collateral reservation',
      description:
        'Select an agent and build the reserveCollateral action, including the native reservation fee. Evaluates it against policy without executing.',
      inputSchema: {
        lots: z.string().regex(/^\d+$/),
        agentVault: addressSchema.optional(),
      },
    },
    async ({ lots, agentVault }) =>
      guard(async () => {
        const action = await runtime.fassets.prepareReserveCollateral({
          lots: BigInt(lots),
          ...(agentVault ? { agentVault: agentVault as Address } : {}),
        });
        return { action, evaluation: await runtime.evaluate(action) };
      }),
  );

  server.registerTool(
    'fassets_prepare_minting_payment',
    {
      title: 'Prepare the XRPL payment that completes a mint',
      description:
        'Step 2 of minting. Read a live collateral reservation and build the XRPL payment that pays it: the agent XRPL address, the lot value plus the agent minting fee, and the payment reference as a memo. The agent executor submits the FDC proof afterwards, so no FDC round trip is needed here. Refuses a reservation that is no longer active. Evaluates against policy without executing.',
      inputSchema: {
        collateralReservationId: z.string().regex(/^\d+$/),
        account: z.string().min(25),
        xrplNetwork: z.enum(['mainnet', 'testnet', 'devnet']).optional(),
      },
    },
    async ({ collateralReservationId, account, xrplNetwork }) =>
      guard(async () => {
        const action = await runtime.fassets.prepareMintingPayment({
          collateralReservationId: BigInt(collateralReservationId),
          account,
          ...(xrplNetwork ? { xrplNetwork } : {}),
        });
        return { action, evaluation: await runtime.evaluate(action) };
      }),
  );

  server.registerTool(
    'fassets_prepare_redeem',
    {
      title: 'Prepare an FXRP redemption',
      description:
        'Build the redeem action for a number of lots to an XRPL address, and evaluate it against policy without executing.',
      inputSchema: {
        lots: z.string().regex(/^\d+$/),
        redeemerUnderlyingAddress: z.string().min(25),
      },
    },
    async ({ lots, redeemerUnderlyingAddress }) =>
      guard(async () => {
        const action = await runtime.fassets.prepareRedeem({
          lots: BigInt(lots),
          redeemerUnderlyingAddress,
        });
        return { action, evaluation: await runtime.evaluate(action) };
      }),
  );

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
        name: z.string().min(3),
        input: z.record(z.string(), z.unknown()).optional(),
        taskId: z.string().optional(),
        idempotencyKey: z.string().optional(),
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
      inputSchema: { workflowId: z.string().min(3) },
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
