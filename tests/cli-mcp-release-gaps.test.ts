/**
 * Gaps found while documenting the December 2026 fixes:
 * - `flare-agent smart-account prepare` could only pass a bare hash, which is
 *   refused, so the command could never work. It now takes `--user-op <file>`.
 * - The MCP `proofrails_verify` tool could not bind a receipt to a payment.
 * - `flare-agent reconcile` could not set the in-flight lease.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli/index.js';
import { createMcpServer } from '../src/mcp/server.js';
import { createFlareAgentRuntime, FlareAgentRuntime } from '../src/runtime.js';
import { X402Client } from '../src/x402/client.js';
import { parseUserOperationJson } from '../src/smart-accounts/user-operation-input.js';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows can hold a SQLite handle briefly; the OS cleans temp later.
    }
  }
});
afterEach(() => vi.restoreAllMocks());

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'far-gaps-'));
  dirs.push(dir);
  return dir;
}

const OPERATION = {
  sender: '0x6666666666666666666666666666666666666666',
  nonce: '0',
  initCode: '0x',
  callData: '0x',
  accountGasLimits: `0x${'00'.repeat(32)}`,
  preVerificationGas: '0',
  gasFees: `0x${'00'.repeat(32)}`,
  paymasterAndData: '0x',
  signature: '0x',
};

async function cli(args: string[]): Promise<{ code: number; err: string }> {
  let err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    err += String(chunk);
    return true;
  });
  const code = await runCli(args);
  vi.restoreAllMocks();
  return { code, err };
}

describe('user operation JSON input', () => {
  it('parses a full operation', () => {
    const operation = parseUserOperationJson(JSON.stringify(OPERATION));
    expect(operation.nonce).toBe(0n);
    expect(operation.sender).toBe(OPERATION.sender);
  });

  it('refuses a bare hash, unknown keys, non-canonical integers and bad JSON', () => {
    expect(() =>
      parseUserOperationJson(JSON.stringify({ userOperationHash: '0x' + 'ab'.repeat(32) })),
    ).toThrow(/invalid user operation/);
    expect(() => parseUserOperationJson(JSON.stringify({ ...OPERATION, extra: 1 }))).toThrow(
      /invalid user operation/,
    );
    expect(() => parseUserOperationJson(JSON.stringify({ ...OPERATION, nonce: '01' }))).toThrow(
      /nonce/,
    );
    expect(() => parseUserOperationJson('{')).toThrow(/not valid JSON/);
  });
});

describe('flare-agent smart-account prepare', () => {
  function policyFile(): string {
    const file = join(tempDir(), 'policy.json');
    writeFileSync(file, JSON.stringify({ agent: { name: 'gaps' }, networks: ['coston2'] }));
    return file;
  }

  it('asks for --user-op instead of accepting a hash', async () => {
    const { code, err } = await cli([
      'smart-account',
      'prepare',
      'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
      '--drops',
      '1000000',
      '--wallet-id',
      '0',
      '--executor-fee',
      '0',
      '--uop-hash',
      `0x${'ab'.repeat(32)}`,
      '--policy',
      policyFile(),
      '--store',
      join(tempDir(), 'runtime.db'),
    ]);
    expect(code).toBe(1);
    expect(err).toMatch(/--user-op <file\.json>/);
  });

  it('passes the parsed operation to prepareInstruction', async () => {
    const opFile = join(tempDir(), 'op.json');
    writeFileSync(opFile, JSON.stringify(OPERATION));
    const prepare = vi
      .spyOn(
        (await import('../src/smart-accounts/index.js')).SmartAccounts.prototype,
        'prepareInstruction',
      )
      .mockRejectedValue(new Error('stop here'));
    const { code, err } = await cli([
      'smart-account',
      'prepare',
      'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
      '--drops',
      '1000000',
      '--wallet-id',
      '0',
      '--executor-fee',
      '0',
      '--user-op',
      opFile,
      '--policy',
      policyFile(),
      '--store',
      join(tempDir(), 'runtime.db'),
    ]);
    expect(code).toBe(1);
    expect(err).toMatch(/stop here/);
    expect(prepare).toHaveBeenCalledTimes(1);
    const input = prepare.mock.calls[0]?.[0] as {
      userOperation: { sender: string; nonce: bigint };
    };
    expect(input.userOperation.sender).toBe(OPERATION.sender);
    expect(input.userOperation.nonce).toBe(0n);
  });
});

describe('flare-agent reconcile --in-flight-lease-minutes', () => {
  it('passes the lease to runtime.reconcile and rejects a bad value', async () => {
    const reconcile = vi.spyOn(FlareAgentRuntime.prototype, 'reconcile').mockResolvedValue([]);
    vi.spyOn(X402Client.prototype, 'reconcile').mockResolvedValue([]);
    const file = join(tempDir(), 'policy.json');
    writeFileSync(file, JSON.stringify({ agent: { name: 'gaps' }, networks: ['coston2'] }));
    const store = join(tempDir(), 'runtime.db');
    const ok = await cli([
      'reconcile',
      '--in-flight-lease-minutes',
      '3',
      '--policy',
      file,
      '--store',
      store,
    ]);
    expect(ok.code).toBe(0);
    expect(reconcile).toHaveBeenCalledWith({ inFlightLeaseMs: 180_000 });
    const bad = await cli([
      'reconcile',
      '--in-flight-lease-minutes',
      '1.5',
      '--policy',
      file,
      '--store',
      store,
    ]);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/whole number of minutes/);
  });
});

describe('MCP proofrails_verify', () => {
  it('forwards expectedTransactionHash to verifyEvidence', async () => {
    const runtime = await createFlareAgentRuntime({
      network: 'coston2',
      policy: { agent: { name: 'gaps-mcp' }, networks: ['coston2'] },
      store: { kind: 'memory' },
      logLevel: 'silent',
      rpcUrl: 'http://127.0.0.1:9',
    });
    const verify = vi.spyOn(runtime, 'verifyEvidence').mockResolvedValue({
      receiptId: 'rcpt_1',
      verified: false,
      checks: [],
      scope: '',
    });
    const server = createMcpServer({ runtime });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'gaps', version: '0' });
    await client.connect(clientSide);
    const tx = `0x${'cd'.repeat(32)}`;
    await client.callTool({
      name: 'proofrails_verify',
      arguments: { receiptId: 'rcpt_1', expectedTransactionHash: tx },
    });
    await client.callTool({ name: 'proofrails_verify', arguments: { receiptId: 'rcpt_1' } });
    expect(verify).toHaveBeenNthCalledWith(1, 'rcpt_1', { expectedTransactionHash: tx });
    expect(verify).toHaveBeenNthCalledWith(2, 'rcpt_1', {});
    await client.close();
    await runtime.close();
  });
});
