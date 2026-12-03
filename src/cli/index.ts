/**
 * CLI.
 *
 * This is the owner's console. It is the only place approvals can be granted,
 * which is what keeps approval out of the agent's reach: the agent talks to the
 * MCP server, the owner talks to this.
 *
 * Approving is explicit and per-id. There is no "approve everything" mode and no
 * interactive prompt inside the agent process.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { NotFoundError, describeError } from '../core/errors.js';
import { safeStringify } from '../core/json.js';
import { redact } from '../core/redact.js';
import type { Address } from '../core/types.js';
import { isFlareNetworkName, type FlareNetworkName } from '../flare/chains.js';
import { defaultDryRunPolicy, type PolicySource } from '../policy/load.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../runtime.js';
import { MEMO_OPCODE } from '../smart-accounts/index.js';
import { parseUserOperationJson } from '../smart-accounts/user-operation-input.js';
import { VERSION } from '../version.js';
import { createStyler, type StyleEnv, type Styler } from './style.js';
import { terminalSafe } from './terminal.js';
import {
  formatBaseUnits,
  renderBalances,
  renderFeed,
  renderHelp,
  renderInitDone,
  renderStatus,
  renderWelcome,
  starterPolicy,
  welcomeContext,
} from './welcome.js';

interface ParsedArgs {
  command: string[];
  flags: Record<string, string | boolean>;
}

/**
 * Flags that never take a value.
 *
 * Without this set the parser was greedy: any flag followed by a non-flag token
 * swallowed it. `flare-agent --json ftso FLR/USD` therefore set `json` to
 * `'ftso'` and left the command as `['FLR/USD']`, which exited 1 with nothing on
 * stdout. `--json` is documented as a global option, so putting it first is the
 * natural thing to do and it silently did the wrong thing.
 */
const BOOLEAN_FLAGS = new Set(['json', 'help', 'version', 'force']);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const command: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token) continue;
    if (token === '--') {
      // Everything after a bare `--` is positional.
      command.push(...argv.slice(index + 1).filter((entry): entry is string => Boolean(entry)));
      break;
    }
    if (token.startsWith('--')) {
      const name = token.slice(2);
      // `--flag=value` is unambiguous, so accept it regardless of the flag kind.
      const equals = name.indexOf('=');
      if (equals !== -1) {
        flags[name.slice(0, equals)] = name.slice(equals + 1);
        continue;
      }
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true;
        continue;
      }
      const next = argv[index + 1];
      if (next && !next.startsWith('--')) {
        flags[name] = next;
        index += 1;
      } else {
        flags[name] = true;
      }
    } else {
      command.push(token);
    }
  }
  return { command, flags };
}

/**
 * The one way the CLI writes results. Both forms pass through `terminalSafe`:
 * JSON escapes C0 controls itself but not DEL, C1 or bidi characters, and a
 * human-readable string may carry anything an agent put into a record (D2).
 */
function print(value: unknown, json: boolean): void {
  if (json || typeof value !== 'string') {
    // A JSON string never holds a raw newline, so the newlines kept here are
    // the indentation's own and the output still parses.
    process.stdout.write(
      `${terminalSafe(safeStringify(redact(value), 2) ?? 'null', { keepNewlines: true })}\n`,
    );
  } else {
    process.stdout.write(`${terminalSafe(value, { keepNewlines: true })}\n`);
  }
}

/** Write to stderr with the same escaping as `print`. */
function printError(text: string): void {
  process.stderr.write(terminalSafe(text, { keepNewlines: true }));
}

function flagString(flags: ParsedArgs['flags'], name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * `1.5 FLR (1500000000000000000 base units of coston2:native)` when the record
 * carries decimals, base units alone for records written before 0.1.1.
 */
export function approvalAmount(
  summary: Record<string, unknown>,
  field: (value: unknown) => string,
): string {
  const baseUnits = `${field(summary['amount'])} base units of ${field(summary['asset'])}`;
  const readable = formatBaseUnits(summary['amount'], summary['decimals']);
  if (readable === null) return baseUnits;
  const symbol = typeof summary['symbol'] === 'string' ? ` ${field(summary['symbol'])}` : '';
  return `${readable}${symbol} (${baseUnits})`;
}

/** Human-readable rendering of an approval request. */
function renderApproval(record: {
  id: string;
  actionType: string;
  status: string;
  reasons: string[];
  actionHash: string;
  createdAt: string;
  expiresAt: string;
  summary: Record<string, unknown>;
}): string {
  const summary = record.summary;
  // Each value is escaped on its own, newlines included, so no field can start
  // a line of its own and pose as another field (D2).
  const field = (value: unknown): string => terminalSafe(String(value ?? '-'));
  const lines = [
    `Approval ${field(record.id)}`,
    `  status        ${field(record.status)}`,
    `  action        ${field(record.actionType)}`,
    `  network       ${field(summary['network'])}`,
    `  amount        ${approvalAmount(summary, field)}`,
    `  USD value     ${summary['usdValue'] === null ? 'unpriced' : `$${field(summary['usdValue'])}`}`,
    `  destination   ${field(summary['destination'])}`,
    `  contract      ${field(summary['contract'])}`,
    `  function      ${field(summary['functionName'])}`,
    `  endpoint      ${field(summary['endpoint'])}`,
    `  facilitator   ${field(summary['facilitator'])}`,
    `  action hash   ${field(record.actionHash)}`,
    `  created       ${field(record.createdAt)}`,
    `  expires       ${field(record.expiresAt)}`,
    `  required because:`,
    ...record.reasons.map((reason) => `    - ${field(reason)}`),
  ];
  return lines.join('\n');
}

/**
 * Commands that only read, and therefore need no owner policy to be meaningful.
 *
 * Deliberately an allowlist. A new command is treated as capable of moving value
 * until someone decides otherwise, so forgetting to classify one fails closed.
 */
const READ_ONLY_COMMANDS = new Set([
  'status',
  'balances',
  'ftso',
  'resolve',
  'policy',
  'approvals',
  'workflows',
  'audit',
  'smart-account',
  'fassets',
  'proofrails',
]);

/**
 * Resolve the policy the CLI should run under.
 *
 * `defaultDryRunPolicy` has always documented itself as what the CLI uses when
 * no policy file is supplied, and the CLI never called it: both call sites
 * hard-coded `./agent-policy.yaml`, so the first command anyone ran in a fresh
 * directory failed with ENOENT. For `ftso FLR/USD`, which cannot spend anything,
 * that is a poor first five minutes.
 *
 * The fallback is restricted to read-only commands, and that restriction is the
 * whole safety argument. It is tempting to treat the dry-run policy as safe for
 * everything because `contracts.default` is `deny`, and that is wrong: `deny`
 * there governs contract *calls*, while `spending: { perAsset: {} }` means no
 * configured limit rather than a zero limit. A native transfer evaluates to
 * ALLOW under it. So anything that can move value still requires a real policy,
 * and the previous ENOENT is the correct answer for those commands.
 *
 * An explicit `--policy` is always honoured and still errors when the file is
 * missing. Asking for a specific policy and silently getting a different one
 * would be worse than failing.
 */
function resolvePolicySource(
  flags: ParsedArgs['flags'],
  command: string,
  network: FlareNetworkName,
  quiet: boolean,
): PolicySource {
  const explicit = flagString(flags, 'policy');
  if (explicit !== undefined) return explicit;

  const defaultPath = './agent-policy.yaml';
  if (existsSync(defaultPath) || !READ_ONLY_COMMANDS.has(command)) return defaultPath;

  if (!quiet) {
    const style = createStyler(stderrStyleEnv());
    // Built from constants and a command name on the read-only allowlist, so
    // it is styled directly; printError would escape the colour codes.
    process.stderr.write(
      `\n  ${style.muted(`No ${defaultPath} here, so running read-only: ${command} cannot move value.`)}` +
        `\n  ${style.muted('Commands that can spend need a policy: flare-agent init, or --policy <path>.')}\n`,
    );
  }
  return defaultDryRunPolicy(network);
}

/**
 * Warn when a file that decides what the agent may spend sits inside the
 * directory the MCP server runs in, which is usually the agent's own project.
 * The policy sets the limits and the store holds approvals; an agent that can
 * edit either can widen its own budget. A warning, not a refusal: the
 * quick-start layout keeps both there, and only the operator can move them.
 */
export function authorityFileWarnings(
  files: { label: string; path: string }[],
  cwd: string = process.cwd(),
): string[] {
  const warnings: string[] = [];
  for (const file of files) {
    const rel = relative(resolve(cwd), resolve(cwd, file.path));
    const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    if (inside) {
      warnings.push(
        `Warning: the ${file.label} (${file.path}) is inside the working directory ${cwd}. ` +
          `If the agent can write files here it can change its own limits or approvals. ` +
          `Keep it in a directory the agent cannot write and pass --policy / --store.`,
      );
    }
  }
  return warnings;
}

/** `--in-flight-lease-minutes <n>` for `reconcile`; omitted means the runtime default. */
function reconcileOptions(flags: ParsedArgs['flags']): { inFlightLeaseMs?: number } {
  const raw = flagString(flags, 'in-flight-lease-minutes');
  if (raw === undefined) return {};
  if (!/^(0|[1-9]\d*)$/.test(raw)) {
    throw new Error('--in-flight-lease-minutes must be a whole number of minutes');
  }
  return { inFlightLeaseMs: Number(raw) * 60_000 };
}

function stderrStyleEnv(): StyleEnv {
  return {
    isTTY: Boolean(process.stderr.isTTY),
    columns: process.stderr.columns,
    env: process.env,
    platform: process.platform,
  };
}

/** Readable output only on a terminal; pipes and `--json` keep the JSON. */
function prettyOutput(json: boolean): Styler | null {
  return !json && process.stdout.isTTY ? createStyler() : null;
}

/**
 * `flare-agent init`: write a starter policy. Refuses to replace an existing
 * file unless `--force` is given, because that file is the owner's grant.
 */
function runInit(flags: ParsedArgs['flags'], json: boolean): number {
  const networkFlag = flagString(flags, 'network') ?? 'coston2';
  if (!isFlareNetworkName(networkFlag)) throw new Error(`Unknown network ${networkFlag}`);
  const path = flagString(flags, 'policy') ?? './agent-policy.yaml';
  if (existsSync(path) && flags['force'] !== true) {
    throw new Error(`${path} already exists. Pass --force to replace it.`);
  }
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, starterPolicy(networkFlag), { encoding: 'utf8' });
  if (json) print({ written: path, network: networkFlag }, true);
  else process.stdout.write(`${renderInitDone(createStyler(), path, networkFlag)}\n`);
  return 0;
}

async function withRuntime<T>(
  flags: ParsedArgs['flags'],
  command: string,
  fn: (runtime: FlareAgentRuntime) => Promise<T>,
): Promise<T> {
  const networkFlag = flagString(flags, 'network') ?? 'coston2';
  if (!isFlareNetworkName(networkFlag)) {
    throw new Error(`Unknown network ${networkFlag}`);
  }
  const network = networkFlag as FlareNetworkName;
  const runtime = await createFlareAgentRuntime({
    network,
    policy: resolvePolicySource(flags, command, network, Boolean(flags['json'])),
    store: { kind: 'sqlite', path: flagString(flags, 'store') ?? '.flare-agent/runtime.db' },
    logLevel: flags['json'] ? 'silent' : 'warn',
  });
  try {
    return await fn(runtime);
  } finally {
    await runtime.close();
  }
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const { command, flags } = parseArgs(argv);
  const json = flags['json'] === true;
  const [head, ...rest] = command;

  if (head === 'version' || flags['version']) {
    process.stdout.write(
      json
        ? `${JSON.stringify({ version: VERSION })}
`
        : `${VERSION}
`,
    );
    return 0;
  }

  if (head === 'help' || flags['help']) {
    process.stdout.write(`${renderHelp(createStyler(), VERSION)}\n`);
    return 0;
  }

  if (!head) {
    const policyPath = flagString(flags, 'policy') ?? './agent-policy.yaml';
    const network = flagString(flags, 'network') ?? 'coston2';
    const context = welcomeContext(VERSION, network, policyPath, existsSync(policyPath));
    process.stdout.write(`${renderWelcome(createStyler(), context)}\n`);
    return 0;
  }

  const pretty = prettyOutput(json);

  try {
    switch (head) {
      case 'init':
        return runInit(flags, json);

      case 'status': {
        const status = await withRuntime(flags, head, (runtime) => runtime.status());
        if (pretty) {
          const store = flagString(flags, 'store') ?? '.flare-agent/runtime.db';
          process.stdout.write(`${renderStatus(pretty, redact(status), store)}\n`);
        } else {
          print(status, true);
        }
        return 0;
      }

      case 'reconcile':
        print(
          await withRuntime(flags, head, async (runtime) => ({
            evm: await runtime.reconcile(reconcileOptions(flags)),
            x402: await runtime.x402.reconcile(),
          })),
          true,
        );
        return 0;

      case 'balances': {
        const result = await withRuntime(flags, head, async (runtime) => {
          const address =
            (rest[0] as Address | undefined) ?? ((await runtime.wallet.evmAddress()) as Address);
          if (!address) throw new Error('No address given and no EVM signer configured');
          const native = await runtime.flare.getNativeBalance(address);
          const tokenFlag = flagString(flags, 'token');
          const tokens = tokenFlag
            ? await Promise.all(
                tokenFlag
                  .split(',')
                  .map((token) => runtime.flare.getTokenBalance(token.trim() as Address, address)),
              )
            : [];
          return { address, native, tokens };
        });
        if (pretty) process.stdout.write(`${renderBalances(pretty, redact(result))}\n`);
        else print(result, true);
        return 0;
      }

      case 'ftso': {
        const feed = rest[0];
        if (!feed) throw new Error('Usage: flare-agent ftso <feed>, e.g. FLR/USD');
        const value = await withRuntime(flags, head, (runtime) => runtime.flare.ftso.getFeed(feed));
        if (pretty) {
          const shown = redact(value) as unknown as Record<string, unknown>;
          process.stdout.write(`${renderFeed(pretty, shown)}\n`);
        } else {
          print(value, true);
        }
        return 0;
      }

      case 'resolve': {
        const name = rest[0];
        if (!name) throw new Error('Usage: flare-agent resolve <registry name>');
        print(
          await withRuntime(flags, head, async (runtime) => ({
            name,
            address: await runtime.flare.registry.address(name),
          })),
          true,
        );
        return 0;
      }

      case 'policy': {
        if (rest[0] !== 'show') throw new Error('Usage: flare-agent policy show');
        print(await withRuntime(flags, head, async (runtime) => runtime.effectiveLimits()), true);
        return 0;
      }

      case 'simulate':
      case 'evaluate':
      case 'execute': {
        const file = flagString(flags, 'file');
        if (!file) throw new Error(`Usage: flare-agent ${head} --file <action.json>`);
        const action = readJsonFile(file) as Parameters<FlareAgentRuntime['prepare']>[0];
        const result = await withRuntime(flags, head, async (runtime) => {
          if (head === 'simulate') return runtime.simulate(action);
          if (head === 'evaluate') return runtime.evaluate(action);
          return runtime.execute(action, {
            ...(flagString(flags, 'idempotency-key')
              ? { idempotencyKey: flagString(flags, 'idempotency-key') as string }
              : {}),
            ...(flagString(flags, 'approval-id')
              ? { approvalId: flagString(flags, 'approval-id') as string }
              : {}),
          });
        });
        print(result, true);
        return 0;
      }

      case 'approvals': {
        const [sub, id] = rest;
        return await withRuntime(flags, head, async (runtime) => {
          if (sub === 'list' || sub === undefined) {
            const status = flagString(flags, 'status') as
              'pending' | 'approved' | 'rejected' | 'expired' | 'consumed' | undefined;
            const records = await runtime.owner.approvals.list(status);
            if (json) {
              print(records, true);
            } else if (records.length === 0) {
              print('No approval requests.', false);
            } else {
              for (const record of records) {
                print(
                  renderApproval(record as unknown as Parameters<typeof renderApproval>[0]),
                  false,
                );
                print('', false);
              }
            }
            return 0;
          }
          if (!id) throw new Error(`Usage: flare-agent approvals ${sub} <id>`);
          if (sub === 'show') {
            const record = await runtime.owner.approvals.get(id);
            if (!record) throw new Error(`No approval with id ${id}`);
            print(
              json
                ? record
                : renderApproval(record as unknown as Parameters<typeof renderApproval>[0]),
              json,
            );
            return 0;
          }
          if (sub === 'approve') {
            const record = await runtime.owner.approvals.approve(id, 'cli');
            print(
              json
                ? record
                : `Approved ${record.id}. The agent may now execute this exact action once.`,
              json,
            );
            return 0;
          }
          if (sub === 'reject') {
            const record = await runtime.owner.approvals.reject(id, 'cli');
            print(json ? record : `Rejected ${record.id}.`, json);
            return 0;
          }
          throw new Error('Usage: flare-agent approvals list|show|approve|reject');
        });
      }

      case 'x402': {
        const [sub, url] = rest;
        return await withRuntime(flags, head, async (runtime) => {
          if (sub === 'payments') {
            print(await runtime.x402.listPayments(50), true);
            return 0;
          }
          if (!url) throw new Error('Usage: flare-agent x402 inspect|fetch <url>');
          const bodyFile = flagString(flags, 'body-file');
          const init = {
            ...(flagString(flags, 'method')
              ? { method: flagString(flags, 'method') as string }
              : {}),
            ...(bodyFile ? { body: readJsonFile(bodyFile) } : {}),
            ...(flagString(flags, 'reference')
              ? { reference: flagString(flags, 'reference') as string }
              : {}),
            ...(flagString(flags, 'idempotency-key')
              ? { idempotencyKey: flagString(flags, 'idempotency-key') as string }
              : {}),
          };
          if (sub === 'inspect') {
            print(await runtime.x402.inspect(url, init), true);
            return 0;
          }
          if (sub === 'fetch') {
            const result = await runtime.x402.fetch(url, init);
            print(
              {
                status: result.response.status,
                data: result.data,
                payment: result.payment,
                evidence: result.evidence,
              },
              true,
            );
            return 0;
          }
          throw new Error('Usage: flare-agent x402 inspect|fetch|payments');
        });
      }

      case 'proofrails': {
        const [sub, id] = rest;
        if (!sub || !id) throw new Error('Usage: flare-agent proofrails receipt|wait|verify <id>');
        return await withRuntime(flags, head, async (runtime) => {
          if (sub === 'verify') {
            print(await runtime.verifyEvidence(id), true);
            return 0;
          }
          if (!runtime.proofrails) throw new Error('ProofRails is not enabled on this runtime');
          if (sub === 'receipt') {
            print(await runtime.proofrails.getReceipt(id), true);
            return 0;
          }
          if (sub === 'wait') {
            print(await runtime.proofrails.waitForReceipt(id), true);
            return 0;
          }
          throw new Error('Usage: flare-agent proofrails receipt|wait|verify <id>');
        });
      }

      case 'smart-account': {
        const [sub, xrplAccount] = rest;
        if (!sub || !xrplAccount) {
          throw new Error('Usage: flare-agent smart-account lookup|prepare <xrpl-address>');
        }
        return await withRuntime(flags, head, async (runtime) => {
          if (sub === 'lookup') {
            print(await runtime.smartAccounts.lookup(xrplAccount), true);
            return 0;
          }
          if (sub === 'prepare') {
            const drops = flagString(flags, 'drops');
            if (!drops) throw new Error('smart-account prepare needs --drops <n>');
            const walletId = flagString(flags, 'wallet-id');
            const executorFee = flagString(flags, 'executor-fee');
            if (!walletId || !/^\d+$/.test(walletId)) {
              throw new Error('smart-account prepare needs --wallet-id <0-255>');
            }
            if (!executorFee || !/^\d+$/.test(executorFee)) {
              throw new Error('smart-account prepare needs --executor-fee <uba>');
            }
            const userOpPath = flagString(flags, 'user-op');
            if (!userOpPath) {
              throw new Error(
                'smart-account prepare needs --user-op <file.json>: the full PackedUserOperation (a bare hash is not accepted)',
              );
            }
            const status = await runtime.status();
            const action = await runtime.smartAccounts.prepareInstruction({
              xrplAccount,
              xrplNetwork: status['xrplNetwork'] as 'mainnet' | 'testnet' | 'devnet',
              amountDrops: drops,
              walletId: Number(walletId),
              executorFeeUBA: BigInt(executorFee),
              opcode: (flagString(flags, 'opcode') ?? MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH) as
                '0xFE' | '0xFF',
              userOperation: parseUserOperationJson(readFileSync(userOpPath, 'utf8')),
            });
            print(await runtime.prepareXrplPayment(action), true);
            return 0;
          }
          throw new Error('Usage: flare-agent smart-account lookup|prepare');
        });
      }

      case 'fassets': {
        const [sub] = rest;
        return await withRuntime(flags, head, async (runtime) => {
          if (sub === 'status' || sub === undefined) {
            print(
              {
                settings: await runtime.fassets.getSettings(),
                agents: await runtime.fassets.availableAgents(0n, 10n),
                directMintingPaymentAddress: await runtime.fassets.directMintingPaymentAddress(),
              },
              true,
            );
            return 0;
          }
          const lots = flagString(flags, 'lots');
          if (!lots) throw new Error(`flare-agent fassets ${sub} needs --lots <n>`);
          if (sub === 'prepare-mint') {
            const action = await runtime.fassets.prepareReserveCollateral({
              lots: BigInt(lots),
              ...(flagString(flags, 'agent')
                ? { agentVault: flagString(flags, 'agent') as Address }
                : {}),
            });
            print({ action, evaluation: await runtime.evaluate(action) }, true);
            return 0;
          }
          if (sub === 'prepare-redeem') {
            const to = flagString(flags, 'to');
            if (!to) throw new Error('fassets prepare-redeem needs --to <xrpl-address>');
            const action = await runtime.fassets.prepareRedeem({
              lots: BigInt(lots),
              redeemerUnderlyingAddress: to,
            });
            print({ action, evaluation: await runtime.evaluate(action) }, true);
            return 0;
          }
          throw new Error('Usage: flare-agent fassets status|prepare-mint|prepare-redeem');
        });
      }

      case 'workflows': {
        const [sub, id] = rest;
        return await withRuntime(flags, head, async (runtime) => {
          if (sub === 'show') {
            if (!id) throw new Error('Usage: flare-agent workflows show <id>');
            const workflow = await runtime.workflows.get(id);
            // Printed `undefined` and exited 0 before T7-F4.
            if (!workflow) throw new NotFoundError(`No workflow with id ${id}`, { id });
            print(workflow, true);
            return 0;
          }
          const status = flagString(flags, 'status') as
            'pending' | 'running' | 'completed' | 'failed' | 'needs_reconciliation' | undefined;
          print(await runtime.workflows.list(status), true);
          return 0;
        });
      }

      case 'audit': {
        const limit = Number.parseInt(flagString(flags, 'limit') ?? '20', 10);
        print(await withRuntime(flags, head, (runtime) => runtime.audit.list(limit)), true);
        return 0;
      }

      case 'mcp': {
        const networkFlag = flagString(flags, 'network') ?? 'coston2';
        if (!isFlareNetworkName(networkFlag)) throw new Error(`Unknown network ${networkFlag}`);
        const mcpNetwork = networkFlag as FlareNetworkName;
        const mcpPolicy = resolvePolicySource(flags, 'mcp', mcpNetwork, false);
        const mcpStore = flagString(flags, 'store') ?? '.flare-agent/runtime.db';
        for (const warning of authorityFileWarnings([
          ...(typeof mcpPolicy === 'string' ? [{ label: 'policy file', path: mcpPolicy }] : []),
          { label: 'store', path: mcpStore },
        ])) {
          printError(`${terminalSafe(warning)}
`);
        }
        const runtime = await createFlareAgentRuntime({
          network: mcpNetwork,
          policy: mcpPolicy,
          store: { kind: 'sqlite', path: mcpStore },
          // stdout is the MCP transport; logs must not touch it.
          logLevel: 'warn',
        });
        const { startStdioServer } = await import('../mcp/server.js');
        await startStdioServer(runtime);
        // Serve until the client closes stdin. `startStdioServer` resolves once
        // the transport is connected, and returning then let
        // `bin/flare-agent.mjs` call `process.exit(0)` under the server before
        // it answered a single request (T7-F3).
        await new Promise<void>((resolve) => {
          process.stdin.once('end', resolve);
          process.stdin.once('close', resolve);
        });
        await runtime.close();
        return 0;
      }

      default:
        printError(
          `Unknown command: ${terminalSafe(head)}\nRun flare-agent help for the full list.\n`,
        );
        return 1;
    }
  } catch (error) {
    const described = redact(describeError(error));
    if (!json && process.stderr.isTTY) {
      // On a terminal: one readable line, plus the code when it carries one.
      // The text is escaped first and only then coloured.
      const style = createStyler(stderrStyleEnv());
      const code = typeof described['code'] === 'string' ? described['code'] : 'UNKNOWN';
      const message = terminalSafe(String(described['message'] ?? 'Unknown error'));
      process.stderr.write(
        `\n  ${style.red(style.rich ? '✗' : 'x')} ${message}` +
          `${code === 'UNKNOWN' ? '' : `  ${style.muted(terminalSafe(code))}`}\n` +
          `  ${style.muted('Details with --json. All commands: flare-agent help')}\n\n`,
      );
    } else {
      printError(`${safeStringify(described, 2) ?? 'null'}\n`);
    }
    return 1;
  }
}
