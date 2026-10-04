/**
 * A lookup of a missing id is a structured NOT_FOUND (T7-F4).
 *
 * `approval_get` and `workflow_get` passed `undefined` to the result encoder,
 * which the MCP SDK rejects, so the agent received JSON-RPC error -32602
 * ("Invalid tools/call result") instead of a tool result it could branch on.
 * In-process, over the SDK's in-memory transport, so no network or build.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMcpServer } from '../src/mcp/server.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../src/runtime.js';

let runtime: FlareAgentRuntime;
let client: Client;

beforeAll(async () => {
  runtime = await createFlareAgentRuntime({
    network: 'coston2',
    policy: { agent: { name: 't7-f4' }, networks: ['coston2'] },
    store: { kind: 'memory' },
    logLevel: 'silent',
    rpcUrl: 'http://127.0.0.1:9',
  });
  const server = createMcpServer({ runtime });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: 't7-f4', version: '0' });
  await client.connect(clientSide);
});

afterAll(async () => {
  await client?.close();
  await runtime?.close();
});

describe('MCP lookups of a missing id', () => {
  it.each([
    ['approval_get', { id: 'apr_does_not_exist' }],
    ['workflow_get', { workflowId: 'wf_does_not_exist' }],
  ])('%s returns a NOT_FOUND tool error', async (name, args) => {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { type: string; text: string }[];
    };
    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    expect(body['code']).toBe('NOT_FOUND');
    expect(body['recommendedNextAction']).toBe('change_plan');
  });
});
