/**
 * `flare-agent mcp` serves until its client goes away (T7-F3).
 *
 * The command started the stdio server and returned, and `bin/flare-agent.mjs`
 * then called `process.exit(0)`, so the documented way to run the MCP server
 * from the owner CLI exited before answering `initialize`. Drives the built
 * binary, like `cli-policy-fallback.test.ts`.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI = join(process.cwd(), 'bin', 'flare-agent.mjs');
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'flare-cli-mcp-'));
  const built = join(process.cwd(), 'dist', 'cli', 'index.js');
  if (!existsSync(built)) {
    throw new Error(
      `This suite drives the built CLI and ${built} is missing. Run \`npm run build\`.`,
    );
  }
  writeFileSync(
    join(dir, 'policy.json'),
    JSON.stringify({ agent: { name: 't7-f3' }, networks: ['coston2'] }),
  );
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('flare-agent mcp', () => {
  it('answers initialize and tools/list, then exits 0 when stdin closes', async () => {
    const child = spawn(
      process.execPath,
      [CLI, 'mcp', '--policy', join(dir, 'policy.json'), '--store', join(dir, 'runtime.db')],
      {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          FLARE_AGENT_EVM_PRIVATE_KEY: '',
          FLARE_AGENT_XRPL_SEED: '',
          FLARE_COSTON2_RPC_URL: 'http://127.0.0.1:9',
        },
      },
    );
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.resume();
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));

    const waitFor = async (id: number) => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const line = stdout
          .split('\n')
          .find((entry) => entry.includes(`"id":${id}`) && entry.includes('"result"'));
        if (line) return JSON.parse(line) as { result: Record<string, unknown> };
        if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`no response to request ${id}`);
    };

    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 't7', version: '0' },
      },
    });
    const init = await waitFor(1);
    expect(init.result['serverInfo']).toBeDefined();
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const list = await waitFor(2);
    expect((list.result['tools'] as unknown[]).length).toBeGreaterThan(0);

    child.stdin.end();
    expect(await exited).toBe(0);
  }, 60_000);
});
