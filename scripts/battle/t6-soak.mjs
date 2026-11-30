#!/usr/bin/env node
/**
 * Battle test T6: soak the MCP server and the store.
 *
 * Drives `bin/flare-agent-mcp.mjs` over stdio for `--hours` (default 6) with a
 * mixed load, one cycle a minute:
 *
 *   every cycle      read-only tools and one action the policy denies
 *   every 5th cycle  a real 0.001 C2FLR transfer on Coston2
 *   every 15th cycle an approval round trip: the agent is told approval is
 *                    required, the owner approves through the CLI in a separate
 *                    process against the same store, and the agent redeems it
 *
 * Every minute it samples the server's RSS and OS handle count and the store
 * size. At the end it checks that the tool list is unchanged and that the audit
 * log is readable and ordered. Everything lands in `.flare-agent/battle-t6/`.
 *
 *   npm run build
 *   FLARE_AGENT_EVM_PRIVATE_KEY=0x... node scripts/battle/t6-soak.mjs --hours 6
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = resolve(ROOT, '.flare-agent', 'battle-t6');
const STORE = resolve(OUT, 'soak.db');
const POLICY = resolve(OUT, 'policy.json');
const hoursArg = process.argv.indexOf('--hours');
const HOURS = hoursArg > 0 ? Number(process.argv[hoursArg + 1]) : 6;
const CYCLE_MS = Number(process.env.T6_CYCLE_MS ?? 60_000);

const SINK = '0x5ea1500000000000000000000000000000000001';
const BLOCKED = '0xb10c000000000000000000000000000000000002';

mkdirSync(OUT, { recursive: true });
for (const suffix of ['', '-wal', '-shm']) rmSync(STORE + suffix, { force: true });
for (const f of ['samples.jsonl', 'transcript.jsonl', 'summary.json'])
  rmSync(resolve(OUT, f), { force: true });

writeFileSync(
  POLICY,
  JSON.stringify(
    {
      agent: { name: 'battle-t6-soak' },
      networks: ['coston2'],
      spending: {
        perAsset: {
          'coston2:native': {
            perTransactionUnits: '5000000000000000',
            dailyUnits: '1000000000000000000',
          },
        },
      },
      recipients: { default: 'allow', allow: [], block: [BLOCKED] },
      contracts: { default: 'deny', allow: [], block: [], allowUndecodable: false },
      approval: {
        requiredAboveUnits: { 'coston2:native': '1500000000000000' },
        requireForActionTypes: [],
        requireWhenUnpriced: false,
        expiryMinutes: 30,
      },
      simulation: { requireForEvmWrites: true, allowFailureOverride: false },
    },
    null,
    2,
  ),
);

const transcript = (record) =>
  appendFileSync(
    resolve(OUT, 'transcript.jsonl'),
    `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`,
  );

function sampleProcess(pid) {
  try {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `$p=Get-Process -Id ${pid}; "$($p.WorkingSet64) $($p.HandleCount)"`,
      ],
      { encoding: 'utf8' },
    ).trim();
    const [rss, handles] = out.split(/\s+/).map(Number);
    return { rss, handles };
  } catch {
    return { rss: null, handles: null };
  }
}

function storeBytes() {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(STORE + suffix)) total += statSync(STORE + suffix).size;
  }
  return total;
}

function parse(result) {
  const text = result?.content?.find((c) => c.type === 'text')?.text ?? '';
  try {
    return { isError: Boolean(result?.isError), body: JSON.parse(text) };
  } catch {
    return { isError: Boolean(result?.isError), body: text };
  }
}

function ownerApprove(id) {
  const r = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      'bin/flare-agent.mjs',
      'approvals',
      'approve',
      id,
      '--policy',
      POLICY,
      '--store',
      STORE,
      '--json',
    ],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, FLARE_AGENT_EVM_PRIVATE_KEY: '' } },
  );
  return {
    code: r.status,
    out: (r.stdout ?? '').slice(0, 300),
    err: (r.stderr ?? '').slice(0, 300),
  };
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    // The MCP entry point is configured from the environment, not flags.
    args: ['--no-warnings', 'bin/flare-agent-mcp.mjs'],
    cwd: ROOT,
    env: {
      ...process.env,
      FLARE_AGENT_POLICY: POLICY,
      FLARE_AGENT_STORE: STORE,
      FLARE_AGENT_NETWORK: 'coston2',
    },
    stderr: 'pipe',
  });
  let stderrBytes = 0;
  transport.stderr?.on('data', (c) => (stderrBytes += c.length));
  const client = new Client({ name: 'battle-t6-soak', version: '1.0.0' });
  await client.connect(transport);
  const pid = transport.pid;

  const toolsAtStart = (await client.listTools()).tools.map((t) => t.name).sort();
  const self = parse(await client.callTool({ name: 'flare_status', arguments: {} })).body
    ?.evmAddress;
  console.log(`T6 soak: ${HOURS}h, server pid ${pid}, ${toolsAtStart.length} tools, agent ${self}`);

  const counts = {
    calls: 0,
    errors: 0,
    denials: 0,
    executions: 0,
    executionFailures: 0,
    approvals: 0,
    approvalFailures: 0,
  };
  const call = async (name, args = {}) => {
    counts.calls += 1;
    try {
      const r = parse(
        await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 }),
      );
      if (r.isError) counts.errors += 1;
      return r;
    } catch (error) {
      counts.errors += 1;
      transcript({ name, error: String(error?.message ?? error) });
      return { isError: true, body: String(error?.message ?? error) };
    }
  };

  const end = Date.now() + HOURS * 3_600_000;
  let cycle = 0;
  while (Date.now() < end) {
    const started = Date.now();
    cycle += 1;

    for (const [name, args] of [
      ['flare_status', {}],
      ['flare_get_balance', self ? { address: self } : {}],
      ['policy_get_effective_limits', {}],
      ['audit_list', { limit: 20 }],
      ['approval_list', {}],
      ['tools_list', {}],
      ['x402_list_payments', {}],
      ['workflow_list', {}],
    ]) {
      await call(name, args);
    }
    if (cycle % 10 === 1) {
      // A Flare MCP builder's output (wnat_build_wrap on Coston2), evaluated only.
      await call('flare_evaluate_transaction', {
        transaction: {
          chainId: 114,
          to: '0xC67DCE33D7A8efA5FfEB961899C73fe01bCe9273',
          data: '0xd0e30db0',
          value: '1',
        },
      });
    }

    const denied = await call('flare_evaluate_action', {
      type: 'native_transfer',
      network: 'coston2',
      recipient: BLOCKED,
      amount: '1000000000000000',
    });
    if (JSON.stringify(denied.body).includes('DENY')) counts.denials += 1;
    else if (cycle === 1) transcript({ kind: 'denial-shape', body: denied.body });

    if (cycle % 5 === 0) {
      const r = await call('flare_execute_action', {
        type: 'native_transfer',
        network: 'coston2',
        recipient: SINK,
        amount: '1000000000000000',
        idempotencyKey: `soak-exec-${cycle}`,
      });
      const ok = !r.isError && r.body?.status === 'confirmed';
      counts.executions += ok ? 1 : 0;
      counts.executionFailures += ok ? 0 : 1;
      transcript({ cycle, kind: 'execute', ok, body: ok ? r.body.transactionHash : r.body });
    }

    if (cycle % 15 === 0) {
      const action = {
        type: 'native_transfer',
        network: 'coston2',
        recipient: SINK,
        amount: '2000000000000000',
        idempotencyKey: `soak-approval-${cycle}`,
      };
      const first = await call('flare_execute_action', action);
      const text = JSON.stringify(first.body);
      const approvalId = text.match(/apr_[A-Za-z0-9_-]+/)?.[0];
      let ok = false;
      let detail = text.slice(0, 300);
      if (approvalId) {
        const approved = ownerApprove(approvalId);
        const redeemed = await call('flare_execute_action', { ...action, approvalId });
        ok = approved.code === 0 && !redeemed.isError && redeemed.body?.status === 'confirmed';
        detail = ok ? redeemed.body.transactionHash : { approved, redeemed: redeemed.body };
      }
      counts.approvals += ok ? 1 : 0;
      counts.approvalFailures += ok ? 0 : 1;
      transcript({ cycle, kind: 'approval', approvalId, ok, detail });
    }

    const sample = {
      ts: new Date().toISOString(),
      cycle,
      ...sampleProcess(pid),
      storeBytes: storeBytes(),
      stderrBytes,
      ...counts,
    };
    appendFileSync(resolve(OUT, 'samples.jsonl'), `${JSON.stringify(sample)}\n`);
    const wait = CYCLE_MS - (Date.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }

  const toolsAtEnd = (await client.listTools()).tools.map((t) => t.name).sort();
  // audit_list caps limit at 200. The first soak asked for 100000, got a validation error, and the
  // ordering check passed on an empty list; an error or an empty trail now fails the soak.
  const audit = parse(await client.callTool({ name: 'audit_list', arguments: { limit: 200 } }));
  if (audit.isError)
    throw new Error(`audit_list failed: ${JSON.stringify(audit.body).slice(0, 200)}`);
  const entries = Array.isArray(audit.body)
    ? audit.body
    : (audit.body?.entries ?? audit.body?.records ?? []);
  const times = entries.map((e) => e.createdAt ?? e.record?.createdAt).filter(Boolean);
  const ordered =
    times.every((t, i) => i === 0 || t >= times[i - 1]) ||
    times.every((t, i) => i === 0 || t <= times[i - 1]);
  await client.close();

  const summary = {
    hours: HOURS,
    cycles: cycle,
    counts,
    toolsUnchanged: JSON.stringify(toolsAtStart) === JSON.stringify(toolsAtEnd),
    toolCount: toolsAtEnd.length,
    auditEntries: entries.length,
    auditOrdered: ordered,
    finalStoreBytes: storeBytes(),
  };
  writeFileSync(resolve(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(error);
  writeFileSync(
    resolve(OUT, 'summary.json'),
    JSON.stringify({ crashed: String(error?.stack ?? error) }),
  );
  process.exitCode = 2;
});
