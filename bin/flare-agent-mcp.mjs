#!/usr/bin/env node
/**
 * MCP entry point for Claude Code, Cursor and other MCP clients.
 *
 * stdout carries the JSON-RPC transport, so nothing else may be written there.
 * Configuration comes from the environment:
 *
 *   FLARE_AGENT_POLICY    policy file (default ./agent-policy.yaml)
 *   FLARE_AGENT_NETWORK   flare | coston2 | songbird | coston (default coston2)
 *   FLARE_AGENT_STORE     SQLite path (default .flare-agent/runtime.db)
 */
import { quietSqliteWarning } from './quiet-sqlite-warning.mjs';

quietSqliteWarning();
const { createFlareAgentRuntime } = await import('../dist/runtime.js');
const { startStdioServer } = await import('../dist/mcp/server.js');

const runtime = await createFlareAgentRuntime({
  network: process.env.FLARE_AGENT_NETWORK ?? 'coston2',
  policy: process.env.FLARE_AGENT_POLICY ?? './agent-policy.yaml',
  store: { kind: 'sqlite', path: process.env.FLARE_AGENT_STORE ?? '.flare-agent/runtime.db' },
  logLevel: process.env.FLARE_AGENT_LOG_LEVEL ?? 'warn',
});

process.on('SIGINT', () => {
  void runtime.close().finally(() => process.exit(0));
});
process.on('SIGTERM', () => {
  void runtime.close().finally(() => process.exit(0));
});

await startStdioServer(runtime);
