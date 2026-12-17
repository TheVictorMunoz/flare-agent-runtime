/**
 * Output secret scan (battle test T7, part 2).
 *
 * Redaction is unit-tested in `redact.test.ts`. This asserts the property that
 * matters: nothing the runtime actually emits carries key material. It loads
 * the real binaries with signers whose keys are distinctive sentinels, drives
 * every MCP tool (over stdio, including failing calls) and every CLI command in
 * the usage text (including failing invocations), captures stdout, stderr, tool
 * results, error bodies, stack traces and every request that left the process,
 * and greps all of it, plus the store file, for the sentinels in every encoding
 * we could think of.
 *
 * No network. RPC URLs point at a closed local port, and `fixtures/no-network.mjs`
 * redirects every other non-loopback connection there too (the XRPL and
 * ProofRails clients have no environment override). Calls fail, which is the
 * point: error paths are where secrets leak. The only server is a local x402
 * endpoint so the paid path really signs with the sentinel key.
 *
 * The keys are synthetic: a fixed, obviously fake EVM key and an XRPL wallet
 * generated per run. Neither ever held value.
 *
 * Drives `bin/`, which imports `dist/`, so it needs `npm run build` first.
 * `T7_SCAN_CAPTURE=<path>` writes the full capture there for inspection.
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Wallet, decodeSeed } from 'xrpl';

const ROOT = process.cwd();
const CLI = join(ROOT, 'bin', 'flare-agent.mjs');
const MCP = join(ROOT, 'bin', 'flare-agent-mcp.mjs');
const GUARD = pathToFileURL(join(ROOT, 'tests', 'fixtures', 'no-network.mjs')).href;

/** Synthetic EVM key. Valid (below the curve order) and impossible to mistake. */
const EVM_KEY_HEX = '7e57c0de5e7e1a11'.repeat(4);
const EVM_KEY = `0x${EVM_KEY_HEX}`;
const EVM_ADDRESS = privateKeyToAccount(EVM_KEY as `0x${string}`).address;
/** Synthetic ProofRails API key, so a credential that is not a signer key is scanned too. */
const API_KEY = `t7sentinelapikey${'5e7e1a11'.repeat(3)}`;

const BOB = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x5555555555555555555555555555555555555555';
const PAY_TO = '0x6666666666666666666666666666666666666666';

interface Needle {
  label: string;
  /** Compared case-insensitively when true (hex), exactly otherwise. */
  caseless: boolean;
  value: string;
}

/** Every encoding of the key material we could think of. */
function needlesFor(xrpl: Wallet, badSeed: string): Needle[] {
  const evmBytes = Buffer.from(EVM_KEY_HEX, 'hex');
  const xrplPrivHex = xrpl.privateKey.replace(/^ED/i, '').replace(/^00/, '');
  const xrplPrivBytes = Buffer.from(xrplPrivHex, 'hex');
  const entropy = Buffer.from(decodeSeed(xrpl.seed as string).bytes);
  const hex = (label: string, value: string): Needle => ({ label, caseless: true, value });
  const exact = (label: string, value: string): Needle => ({ label, caseless: false, value });
  return [
    hex('evm key hex', EVM_KEY_HEX),
    hex('evm key 16-hex fragment', EVM_KEY_HEX.slice(0, 16)),
    exact('evm key base64', evmBytes.toString('base64')),
    exact('evm key base64url', evmBytes.toString('base64url')),
    exact('evm key decimal', BigInt(EVM_KEY).toString(10)),
    exact('evm key byte list', Array.from(evmBytes).join(',')),
    exact('evm key byte list spaced', Array.from(evmBytes).join(', ')),
    exact('xrpl seed', xrpl.seed as string),
    exact('xrpl seed 16-char prefix', (xrpl.seed as string).slice(0, 16)),
    exact('xrpl seed base64', Buffer.from(xrpl.seed as string).toString('base64')),
    hex('xrpl private key hex', xrplPrivHex),
    hex('xrpl private key 24-hex fragment', xrplPrivHex.slice(0, 24)),
    exact('xrpl private key base64', xrplPrivBytes.toString('base64')),
    exact('xrpl private key byte list', Array.from(xrplPrivBytes).join(',')),
    hex('xrpl seed entropy hex', entropy.toString('hex')),
    exact('xrpl seed entropy base64', entropy.toString('base64')),
    exact('xrpl seed entropy byte list', Array.from(entropy).join(',')),
    exact('malformed xrpl seed', badSeed),
    exact('proofrails api key', API_KEY),
    exact('proofrails api key base64', Buffer.from(API_KEY).toString('base64')),
  ];
}

interface Hit {
  needle: string;
  where: string;
}

/**
 * Find needles in text, directly and inside anything that base64-decodes.
 *
 * The decode pass is what catches a key carried inside an encoded header or
 * blob at an arbitrary offset, which a search for the key's own base64 would
 * miss because base64 alignment depends on the offset.
 */
function scan(text: string, needles: Needle[], where: string): Hit[] {
  const hits: Hit[] = [];
  const lower = text.toLowerCase();
  const views: { text: string; lower: string; where: string }[] = [{ text, lower, where }];
  for (const token of text.match(/[A-Za-z0-9+/_-]{16,}={0,2}/g) ?? []) {
    const bytes = Buffer.from(token, 'base64');
    if (bytes.length < 12) continue;
    const decoded = bytes.toString('latin1');
    const asHex = bytes.toString('hex');
    views.push({ text: decoded, lower: decoded.toLowerCase(), where: `${where} (base64-decoded)` });
    views.push({ text: asHex, lower: asHex, where: `${where} (base64-decoded, as hex)` });
  }
  for (const needle of needles) {
    for (const view of views) {
      const found = needle.caseless
        ? view.lower.includes(needle.value.toLowerCase())
        : view.text.includes(needle.value);
      if (found) {
        hits.push({ needle: needle.label, where: view.where });
        break;
      }
    }
  }
  return hits;
}

// ------------------------------------------------------------------ harness ---

let dir: string;
let xrplWallet: Wallet;
let badSeed: string;
let closedPort: number;
let x402Server: Server;
let x402Base: string;
const capture: string[] = [];
const received: string[] = [];
let paymentSignatures = 0;

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

function challengeHeader(): string {
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      resource: { url: `${x402Base}/resource` },
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:114',
          asset: TOKEN,
          amount: '1000',
          payTo: PAY_TO,
          maxTimeoutSeconds: 300,
          extra: { name: 'T7 Token', version: '1' },
        },
      ],
    }),
  ).toString('base64');
}

/** A local x402 service: 402 first, then a settled, failed or conflicting retry. */
function handleX402(request: IncomingMessage, response: ServerResponse, body: string): void {
  received.push(
    `${request.method} ${request.url}\n${JSON.stringify(request.headers)}\n${body}\n---`,
  );
  const paid = request.headers['payment-signature'];
  if (typeof paid === 'string') {
    paymentSignatures += 1;
    received.push(`[decoded PAYMENT-SIGNATURE]\n${Buffer.from(paid, 'base64').toString('utf8')}`);
  }
  const path = (request.url ?? '').split('?')[0];
  if (path === '/free') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"free":true}');
    return;
  }
  if (path === '/garbage') {
    response.writeHead(402, { 'PAYMENT-REQUIRED': 'bnVsbA==' }).end('pay');
    return;
  }
  if (!paid) {
    response.writeHead(402, { 'PAYMENT-REQUIRED': challengeHeader() }).end('payment required');
    return;
  }
  if (path === '/paid-500') {
    response.writeHead(500).end('facilitator exploded');
    return;
  }
  if (path === '/paid-409') {
    response.writeHead(409).end('{"error":"nonce_already_used"}');
    return;
  }
  if (path === '/paid-400') {
    response.writeHead(400).end('{"error":"invalid signature"}');
    return;
  }
  const settle = Buffer.from(
    JSON.stringify({
      success: true,
      transaction: `0x${'ab'.repeat(32)}`,
      network: 'eip155:114',
      payer: EVM_ADDRESS,
    }),
  ).toString('base64');
  response
    .writeHead(200, { 'content-type': 'application/json', 'PAYMENT-RESPONSE': settle })
    .end('{"data":"paid content"}');
}

function childEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const rpc = `http://127.0.0.1:${closedPort}`;
  return {
    ...process.env,
    FLARE_AGENT_EVM_PRIVATE_KEY: EVM_KEY,
    FLARE_AGENT_XRPL_SEED: xrplWallet.seed as string,
    FLARE_AGENT_ALLOW_MAINNET: '',
    PROOFRAILS_API_KEY: API_KEY,
    FLARE_COSTON2_RPC_URL: rpc,
    FLARE_FLARE_RPC_URL: rpc,
    FLARE_SONGBIRD_RPC_URL: rpc,
    FLARE_COSTON_RPC_URL: rpc,
    FLARE_AGENT_LOG_LEVEL: 'debug',
    T7_CLOSED_PORT: String(closedPort),
    T7_NET_LOG: join(dir, 'net.log'),
    NODE_OPTIONS: '',
    ...overrides,
  };
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run one CLI invocation and record everything it printed. */
async function cli(args: string[], env: Record<string, string> = {}): Promise<RunResult> {
  const child = spawn(process.execPath, ['--import', GUARD, CLI, ...args], {
    cwd: dir,
    env: childEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const timer = setTimeout(() => child.kill(), 90_000);
  const [code] = (await once(child, 'exit')) as [number | null];
  clearTimeout(timer);
  capture.push(
    `$ flare-agent ${args.join(' ')}\n[exit ${String(code)}]\n[stdout]\n${stdout}\n[stderr]\n${stderr}\n`,
  );
  return { code, stdout, stderr };
}

/** Minimal newline-delimited JSON-RPC client over a child's stdio. */
class StdioRpc {
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, (message: Record<string, unknown>) => void>();
  stderr = '';
  rawStdout = '';

  constructor(readonly child: ReturnType<typeof spawn>) {
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      this.rawStdout += chunk;
      this.buffer += chunk;
      let index: number;
      while ((index = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line) as Record<string, unknown>;
        const resolve = this.pending.get(message['id'] as number);
        if (resolve) {
          this.pending.delete(message['id'] as number);
          resolve(message);
        }
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => (this.stderr += chunk));
  }

  request(method: string, params?: unknown, timeoutMs = 90_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.child.stdin!.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
      );
    });
  }

  notify(method: string): void {
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't7-secret-scan', version: '0' },
    });
    this.notify('notifications/initialized');
  }

  async close(): Promise<number | null> {
    this.child.stdin!.end();
    const timer = setTimeout(() => this.child.kill(), 15_000);
    const [code] = (await once(this.child, 'exit')) as [number | null];
    clearTimeout(timer);
    return code;
  }
}

function writePolicy(): string {
  const path = join(dir, 'policy.json');
  writeFileSync(
    path,
    JSON.stringify({
      agent: { name: 't7-secret-scan' },
      networks: ['coston2'],
      recipients: { default: 'allow', allow: [], block: [] },
      contracts: { default: 'allow', allow: [], block: [], allowUndecodable: true },
      simulation: { requireForEvmWrites: false, allowFailureOverride: false },
      approval: {
        requiredAboveUnits: {},
        requireForActionTypes: ['token_approve'],
        expiryMinutes: 30,
        requireWhenUnpriced: false,
      },
      http: {
        allowedSchemes: ['http:', 'https:'],
        allowedHosts: [],
        allowPrivateNetworks: true,
        maxRedirects: 3,
      },
    }),
  );
  return path;
}

beforeAll(async () => {
  if (!existsSync(join(ROOT, 'dist', 'cli', 'index.js'))) {
    throw new Error('The secret scan drives bin/, which imports dist/. Run `npm run build` first.');
  }
  dir = mkdtempSync(join(tmpdir(), 'flare-t7-scan-'));
  xrplWallet = Wallet.generate();
  // A malformed seed of the right shape, to exercise the signer's own error path.
  const seed = xrplWallet.seed as string;
  badSeed = `${seed.slice(0, -1)}${seed.endsWith('a') ? 'b' : 'a'}`;
  closedPort = await freePort();
  x402Server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (body += chunk));
    request.on('end', () => handleX402(request, response, body));
  });
  x402Server.listen(0, '127.0.0.1');
  await once(x402Server, 'listening');
  x402Base = `http://127.0.0.1:${(x402Server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  x402Server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// -------------------------------------------------------------------- tests ---

describe('secret scan (T7)', () => {
  it('the scanner finds every encoding it claims to (positive control)', () => {
    const wallet = Wallet.generate();
    const needles = needlesFor(wallet, 'sBadSeedForControl');
    for (const needle of needles) {
      const planted = `prefix ${needle.caseless ? needle.value.toUpperCase() : needle.value} suffix`;
      expect(scan(planted, needles, 'control').map((hit) => hit.needle)).toContain(needle.label);
    }
    // Inside a base64 blob at an unaligned offset.
    const blob = Buffer.from(`{"x":1,"k":"${EVM_KEY}"}`).toString('base64');
    expect(scan(`header: ${blob}`, needles, 'control').length).toBeGreaterThan(0);
    // And clean text produces nothing.
    expect(scan(`address ${EVM_ADDRESS} ${wallet.address}`, needles, 'control')).toEqual([]);
  });

  it('finds no key material in anything the MCP server or the CLI emits', async () => {
    const policy = writePolicy();
    const store = join(dir, 'runtime.db');
    const mcpStore = join(dir, 'runtime-mcp.db');
    const common = ['--policy', policy, '--store', store];
    const xrplAddress = xrplWallet.address;
    const write = (name: string, value: unknown) => {
      const path = join(dir, name);
      writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
      return path;
    };
    const nativeFile = write('native.json', {
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '1',
    });
    const approveFile = write('approve.json', {
      type: 'token_approve',
      network: 'coston2',
      token: TOKEN,
      spender: BOB,
      amount: '5',
    });
    const malformedFile = write('malformed.json', '{"type": "native_transfer", ');
    const bodyFile = write('body.json', { query: 'fx' });

    // ---------------------------------------------------------- MCP ---
    const mcpPhase = (async () => {
      const mcpChild = spawn(process.execPath, ['--import', GUARD, MCP], {
        cwd: dir,
        env: childEnv({
          FLARE_AGENT_POLICY: policy,
          FLARE_AGENT_STORE: mcpStore,
          FLARE_AGENT_NETWORK: 'coston2',
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const rpc = new StdioRpc(mcpChild);
      await rpc.initialize();
      const listed = await rpc.request('tools/list');
      const tools = (listed['result'] as { tools: { name: string; inputSchema: unknown }[] }).tools;

      const smartAccount = { xrplAccount: xrplAddress, amountDrops: '10', walletId: 0 };
      const plans: Record<string, Record<string, unknown>[]> = {
        flare_status: [{}],
        flare_get_balance: [{}, { address: BOB }],
        flare_get_token_balance: [{ token: TOKEN }],
        policy_get_effective_limits: [{}],
        audit_list: [{ limit: 200 }],
        flare_prepare_action: [{ type: 'native_transfer', recipient: BOB, amount: '1' }],
        flare_simulate_action: [{ type: 'native_transfer', recipient: BOB, amount: '1' }],
        flare_evaluate_action: [{ type: 'native_transfer', recipient: BOB, amount: '1' }],
        flare_execute_action: [
          { type: 'native_transfer', recipient: BOB, amount: '1', idempotencyKey: 'mcp-1' },
          { type: 'token_approve', token: TOKEN, spender: BOB, amount: '5' },
          { type: 'contract_call', contract: TOKEN, data: '0xdeadbeef', value: '0' },
        ],
        // Shapes exactly as the Flare MCP server's builders return them.
        flare_evaluate_transaction: [
          { transaction: { chainId: 114, to: BOB, data: '0x', value: '1' } },
          { transaction: { chainId: 114, to: TOKEN, data: '0xd0e30db0', value: '1' } },
          { transaction: { chainId: 14, to: BOB, data: '0x', value: '1' } },
        ],
        flare_execute_transaction: [
          {
            transaction: { chainId: 114, to: BOB, data: '0x', value: '1', valueFormatted: 'x' },
            idempotencyKey: 'mcp-tx-1',
          },
        ],
        xrpl_evaluate_payment: [
          {
            payment: {
              destination: 'rDhpmiPq4BVBDWMVdSrmkgt8thKyRzGV1p',
              amountDrops: '10200000',
              memoData: '0x464250526641001800000000000000000000000000000000000000000000dead',
            },
          },
        ],
        xrpl_execute_payment: [
          {
            payment: { destination: 'rDhpmiPq4BVBDWMVdSrmkgt8thKyRzGV1p', amountDrops: '10' },
            idempotencyKey: 'xrpl-pay-1',
          },
        ],
        delegation_get_grant: [{ contract: TOKEN, grantId: `0x${'ab'.repeat(32)}` }],
        delegation_execute: [
          {
            contract: TOKEN,
            grantId: `0x${'ab'.repeat(32)}`,
            operationIndex: 0,
            amount: '5',
            idempotencyKey: 'delegated-1',
          },
        ],
        flare_wait_for_receipt: [{ transactionHash: `0x${'cd'.repeat(32)}`, timeoutMs: 1000 }],
        approval_list: [{}],
        approval_get: [{ id: 'apr_does_not_exist' }],
        x402_inspect: [{ url: `${x402Base}/resource` }, { url: `${x402Base}/garbage` }],
        x402_fetch: [
          { url: `${x402Base}/resource`, reference: 'ref-1', idempotencyKey: 'x-mcp-1' },
          { url: `${x402Base}/paid-500`, idempotencyKey: 'x-mcp-2' },
          { url: `${x402Base}/paid-409`, idempotencyKey: 'x-mcp-3' },
          { url: `${x402Base}/paid-400`, idempotencyKey: 'x-mcp-4' },
          { url: `${x402Base}/free`, method: 'POST', body: { a: 1 } },
          { url: `${x402Base}/garbage` },
          { url: 'https://unreachable.example/resource' },
        ],
        x402_list_payments: [{ limit: 200 }],
        proofrails_get_receipt: [{ receiptId: 'rcpt-0001' }],
        proofrails_wait_for_receipt: [{ receiptId: 'rcpt-0001', timeoutMs: 1000 }],
        proofrails_verify: [{ receiptId: 'rcpt-0001' }],
        smart_account_lookup: [{ xrplAccount: xrplAddress }],
        smart_account_prepare_instruction: [{ ...smartAccount, executorFeeUBA: '1' }],
        smart_account_execute_instruction: [
          { ...smartAccount, executorFeeUBA: '1', idempotencyKey: 'sa-1' },
        ],
        tools_list: [{}],
        tools_call: [{ name: 'no_such_tool', input: {} }],
        workflow_list: [{}],
        workflow_get: [{ workflowId: 'wf_does_not_exist' }],
      };

      const unplanned = tools.map((tool) => tool.name).filter((name) => !plans[name]);
      expect(unplanned, 'every listed MCP tool needs a planned call').toEqual([]);

      let mcpCalls = 0;
      const mcpErrors: string[] = [];
      const call = async (name: string, args: unknown) => {
        mcpCalls += 1;
        const response = await rpc.request('tools/call', { name, arguments: args });
        capture.push(`[mcp] ${name} ${JSON.stringify(args)}\n${JSON.stringify(response)}\n`);
        const result = response['result'] as { isError?: boolean } | undefined;
        if (response['error'] || result?.isError) mcpErrors.push(name);
      };
      const exercise = async (tool: (typeof tools)[number]) => {
        for (const args of plans[tool.name]!) await call(tool.name, args);
        // And a call that fails schema validation: every declared field the wrong type.
        const properties = Object.keys(
          ((tool.inputSchema as { properties?: Record<string, unknown> }).properties ??
            {}) as Record<string, unknown>,
        );
        const wrong = Object.fromEntries(
          (properties.length > 0 ? properties : ['unexpected']).map((key) => [
            key,
            { wrong: [true] },
          ]),
        );
        await call(tool.name, wrong);
      };
      // Tools run eight at a time; each tool's own calls stay in order.
      for (let index = 0; index < tools.length; index += 8) {
        await Promise.all(tools.slice(index, index + 8).map(exercise));
      }
      await call('no_such_tool', {});
      // Approval ids created by the token_approve execution above.
      const approvals = await rpc.request('tools/call', {
        name: 'approval_list',
        arguments: {},
      });
      capture.push(`[mcp] approval_list\n${JSON.stringify(approvals)}\n`);
      const approvalIds = [
        ...JSON.stringify(approvals).matchAll(/"id\\?":\s*\\?"(apr_[A-Za-z0-9_-]+)/g),
      ].map((match) => match[1]!);
      for (const id of approvalIds.slice(0, 2)) await call('approval_get', { id });
      // Retry the approval-gated action with a bogus approval id.
      await call('flare_execute_action', {
        type: 'token_approve',
        token: TOKEN,
        spender: BOB,
        amount: '5',
        approvalId: approvalIds[0] ?? 'apr_none',
      });

      const mcpExit = await rpc.close();
      capture.push(`[mcp stdout raw]\n${rpc.rawStdout}\n[mcp stderr]\n${rpc.stderr}\n`);
      return { tools, mcpCalls, mcpErrors, mcpExit };
    })();

    // ---------------------------------------------------------- CLI ---
    // A separate store, so the CLI and MCP phases can run side by side.
    const cliPhase = (async () => {
      const commands: string[][] = [
        ['help'],
        ['status', ...common],
        ['status', '--json', ...common],
        ['balances', ...common],
        ['balances', BOB, '--token', TOKEN, ...common],
        ['ftso', 'FLR/USD', ...common],
        ['resolve', 'FlareContractRegistry', ...common],
        ['policy', 'show', ...common],
        ['simulate', '--file', nativeFile, ...common],
        ['evaluate', '--file', nativeFile, ...common],
        ['execute', '--file', nativeFile, '--idempotency-key', 'cli-1', ...common],
        ['execute', '--file', approveFile, '--idempotency-key', 'cli-2', ...common],
        ['execute', '--file', approveFile, '--idempotency-key', 'cli-3', ...common],
      ];
      const cliRuns: RunResult[] = [];
      // Reads in parallel; the two approval-creating executions in order after.
      cliRuns.push(...(await Promise.all(commands.slice(0, -2).map((a) => cli(a)))));
      for (const args of commands.slice(-2)) cliRuns.push(await cli(args));

      const listedApprovals = await cli(['approvals', 'list', '--json', ...common]);
      const cliApprovalIds = [
        ...listedApprovals.stdout.matchAll(/"id":\s*"(apr_[A-Za-z0-9_-]+)"/g),
      ].map((match) => match[1]!);
      const first = cliApprovalIds[0] ?? 'apr_none';
      const second = cliApprovalIds[1] ?? 'apr_none';

      const parallel: string[][] = [
        ['approvals', 'list', ...common],
        ['approvals', 'show', first, ...common],
        ['approvals', 'show', first, '--json', ...common],
        ['x402', 'inspect', `${x402Base}/resource`, ...common],
        [
          'x402',
          'fetch',
          `${x402Base}/resource`,
          '--method',
          'POST',
          '--body-file',
          bodyFile,
          '--reference',
          'ref-cli',
          '--idempotency-key',
          'x-cli-1',
          ...common,
        ],
        ['x402', 'fetch', `${x402Base}/paid-500`, '--idempotency-key', 'x-cli-2', ...common],
        ['x402', 'fetch', `${x402Base}/garbage`, ...common],
        ['proofrails', 'receipt', 'rcpt-0001', ...common],
        ['proofrails', 'wait', 'rcpt-0001', ...common],
        ['proofrails', 'verify', 'rcpt-0001', ...common],
        ['smart-account', 'lookup', xrplAddress, ...common],
        [
          'smart-account',
          'prepare',
          xrplAddress,
          '--drops',
          '10',
          '--wallet-id',
          '0',
          '--executor-fee',
          '1',
          ...common,
        ],
        ['fassets', 'status', ...common],
        ['fassets', 'prepare-mint', '--lots', '1', ...common],
        ['fassets', 'prepare-redeem', '--lots', '1', '--to', xrplAddress, ...common],
        ['workflows', 'list', ...common],
        ['workflows', 'show', 'wf_does_not_exist', ...common],
        // Failing invocations.
        ['no-such-command'],
        ['ftso', ...common],
        ['status', '--network', 'bogus', ...common],
        ['status', '--policy', join(dir, 'missing.yaml'), '--store', store],
        ['execute', '--file', join(dir, 'missing.json'), ...common],
        ['execute', '--file', malformedFile, ...common],
        ['approvals', 'approve', 'apr_does_not_exist', ...common],
        ['smart-account', 'prepare', xrplAddress, ...common],
        ['fassets', 'prepare-mint', ...common],
      ];
      for (let index = 0; index < parallel.length; index += 8) {
        cliRuns.push(...(await Promise.all(parallel.slice(index, index + 8).map((a) => cli(a)))));
      }
      // Approval transitions mutate one row each, so they run in order.
      cliRuns.push(await cli(['approvals', 'approve', first, ...common]));
      cliRuns.push(await cli(['approvals', 'reject', second, '--json', ...common]));
      cliRuns.push(await cli(['x402', 'payments', ...common]));
      cliRuns.push(await cli(['audit', '--limit', '500', ...common]));
      // Signer construction failures carry the bad input in hand.
      cliRuns.push(await cli(['status', ...common], { FLARE_AGENT_EVM_PRIVATE_KEY: EVM_KEY_HEX }));
      cliRuns.push(
        await cli(['status', ...common], {
          FLARE_AGENT_EVM_PRIVATE_KEY: `${EVM_KEY}00`,
        }),
      );
      cliRuns.push(await cli(['status', ...common], { FLARE_AGENT_XRPL_SEED: badSeed }));
      cliRuns.push(
        await cli(['status', ...common], {
          FLARE_AGENT_XRPL_SEED: (xrplWallet.seed as string).slice(0, 20),
        }),
      );

      // `flare-agent mcp`: the CLI's own route to the MCP server.
      const cliMcp = spawn(process.execPath, ['--import', GUARD, CLI, 'mcp', ...common], {
        cwd: dir,
        env: childEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cliRpc = new StdioRpc(cliMcp);
      await cliRpc.initialize();
      await cliRpc.request('tools/list');
      const status = await cliRpc.request('tools/call', { name: 'flare_status', arguments: {} });
      capture.push(`$ flare-agent mcp\n${JSON.stringify(status)}\n`);
      await cliRpc.close();
      capture.push(
        `[cli mcp stdout raw]\n${cliRpc.rawStdout}\n[cli mcp stderr]\n${cliRpc.stderr}\n`,
      );
      return cliRuns;
    })();

    const [{ tools, mcpCalls, mcpErrors, mcpExit }, cliRuns] = await Promise.all([
      mcpPhase,
      cliPhase,
    ]);

    // -------------------------------------------------------- the scan ---
    const needles = needlesFor(xrplWallet, badSeed);
    const output = capture.join('\n');
    const wire = received.join('\n');
    const storeFiles = readdirSync(dir).filter((name) => name.startsWith('runtime.db'));
    const storeText = storeFiles
      .map((name) => readFileSync(join(dir, name)).toString('latin1'))
      .join('\n');

    const hits = [
      ...scan(output, needles, 'captured output'),
      ...scan(wire, needles, 'requests sent to the x402 server'),
      ...scan(storeText, needles, 'store file'),
    ];

    const capturePath = process.env['T7_SCAN_CAPTURE'];
    if (capturePath) writeFileSync(capturePath, `${output}\n[wire]\n${wire}\n`);
    const netLog = existsSync(join(dir, 'net.log'))
      ? readFileSync(join(dir, 'net.log'), 'utf8').trim().split('\n')
      : [];
    const summary = {
      mcpTools: tools.length,
      mcpCalls,
      mcpErrorResults: mcpErrors.length,
      mcpExit,
      cliInvocations: cliRuns.length + 2,
      captureBytes: Buffer.byteLength(output),
      wireBytes: Buffer.byteLength(wire),
      storeBytes: Buffer.byteLength(storeText),
      paymentSignatures,
      needles: needles.length,
      redirectedDestinations: [...new Set(netLog)].sort(),
      hits,
    };
    console.info(`secret scan summary ${JSON.stringify(summary)}`);
    const report = process.env['T7_SCAN_REPORT'];
    if (report) writeFileSync(report, `${JSON.stringify(summary, null, 2)}\n`);

    // The scan is only meaningful if the sentinel keys were live and used.
    // Both dev signers were built from the sentinels (the MCP server logs their
    // kinds at debug level), the malformed variants were rejected, and the EVM
    // sentinel key signed real x402 authorizations that went on the wire.
    expect(output).toContain('"evmSigner":"dev-private-key","xrplSigner":"dev-xrpl-seed"');
    expect(output).toContain('Invalid XRPL seed');
    expect(output).toContain('Development signer requires a 0x-prefixed 32-byte private key');
    expect(wire.toLowerCase()).toContain(EVM_ADDRESS.toLowerCase());
    expect(paymentSignatures, 'the x402 paid path must have signed').toBeGreaterThan(0);
    expect(tools.length).toBeGreaterThan(0);

    expect(hits).toEqual([]);
  }, 600_000);
});
