/**
 * The README's copy-paste examples, held to what the code accepts.
 *
 * Battle test T9 followed README.md as a new user. The policy under "Configure
 * policy" did not load: its `address: "0x…"` placeholder fails schema
 * validation, and the CLI refuses every command, read-only ones included, while
 * an invalid `./agent-policy.yaml` is present. A documented example nobody runs
 * drifts, so these run them.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeAction, normalizeNativeTransfer } from '../src/actions/normalize.js';
import { loadPolicy } from '../src/policy/load.js';

const readme = readFileSync('README.md', 'utf8');

/** The first fenced block of `lang` after `heading`. */
function blockAfter(heading: string, lang: string): string {
  const start = readme.indexOf(heading);
  if (start < 0) throw new Error(`README has no heading ${heading}`);
  const fence = new RegExp('```' + lang + '\\n([\\s\\S]*?)```').exec(readme.slice(start));
  if (!fence) throw new Error(`no \`\`\`${lang} block after ${heading}`);
  return fence[1]!;
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'far-readme-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('README examples', () => {
  it('the policy under "Configure policy" loads as written', () => {
    const path = join(dir, 'agent-policy.yaml');
    writeFileSync(path, blockAfter('## Configure policy', 'yaml'), 'utf8');
    const policy = loadPolicy(path);
    expect(policy.contracts.default).toBe('deny');
    expect(policy.contracts.allow).toHaveLength(1);
    expect(policy.contracts.allow[0]!.methods).toEqual(['deposit()']);
  });

  it('the policy and client config under "Use with the Flare MCP server" are valid', () => {
    const path = join(dir, 'flare-mcp-policy.yaml');
    const section = '## Use with the Flare MCP server';
    writeFileSync(path, `networks: [coston2]\n${blockAfter(section, 'yaml')}`, 'utf8');
    const policy = loadPolicy(path);
    expect(policy.contracts.allow.map((rule) => rule.registry)).toEqual([
      'WNat',
      'RewardManager',
      'FdcHub',
    ]);
    // Every listed method is a signature the runtime can produce from calldata.
    expect(policy.contracts.allow.flatMap((rule) => rule.methods)).toContain(
      'claim(address,address,uint24,bool,(bytes32[],(uint24,bytes20,uint120,uint8))[])',
    );
    const config = JSON.parse(blockAfter(section, 'json')) as {
      mcpServers: Record<string, { url?: string }>;
    };
    expect(config.mcpServers['flare']?.url).toBe('https://mcp.flare.network');
    expect(Object.keys(config.mcpServers)).toContain('flare-agent-runtime');
  });

  it('the action.json under "Execute a Coston2 action" normalizes', () => {
    const action = JSON.parse(blockAfter('## Execute a Coston2 action', 'json')) as unknown;
    const normalized = normalizeAction(action as Parameters<typeof normalizeNativeTransfer>[0]);
    expect(normalized.type).toBe('native_transfer');
  });
});
