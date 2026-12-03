/**
 * The first things a person sees: the welcome screen, `help`, `init`, readable
 * amounts and explorer links, and the colour rules that keep piped output plain.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeAction } from '../src/actions/normalize.js';
import { approvalAmount } from '../src/cli/index.js';
import { colorLevel, createStyler, wordmarkRows, type StyleEnv } from '../src/cli/style.js';
import {
  formatBaseUnits,
  renderStatus,
  renderWelcome,
  starterPolicy,
  welcomeContext,
} from '../src/cli/welcome.js';
import { redact } from '../src/core/redact.js';
import { loadPolicy } from '../src/policy/load.js';
import { BOB, basePolicy, buildHarness } from './helpers.js';

const CLI = join(process.cwd(), 'bin', 'flare-agent.mjs');
const ESC = String.fromCharCode(0x1b);
let dir: string;

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const plainEnv = (env: Record<string, string> = {}, isTTY = false): StyleEnv => ({
  isTTY,
  columns: 100,
  env,
  platform: 'linux',
});

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'flare-welcome-'));
  if (!existsSync(join(process.cwd(), 'dist', 'cli', 'index.js'))) {
    throw new Error('dist/ is missing: run `npm run build` before this suite.');
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('flare-agent with no arguments', () => {
  it('prints the welcome screen, with no colour codes when piped', () => {
    const result = run([]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Start here');
    expect(result.stdout).toContain('flare-agent init');
    expect(result.stdout).toContain('flare-agent help');
    expect(result.stdout).not.toContain(ESC);
  });

  it('does not touch the network or create a store', () => {
    run([]);
    expect(existsSync(join(dir, '.flare-agent'))).toBe(false);
  });

  it('escapes a hostile --network value instead of printing it raw', () => {
    const text = renderWelcome(
      createStyler(plainEnv({}, true)),
      welcomeContext('0.1.1', `coston2${ESC}[2J`, './agent-policy.yaml', false, {}),
    );
    expect(text).not.toContain(`${ESC}[2J`);
    expect(text).toContain('\\u001b[2J');
  });

  it('reports signers from the environment without printing them', () => {
    const key = `0x${'ab'.repeat(32)}`;
    const text = renderWelcome(
      createStyler(plainEnv()),
      welcomeContext('0.1.1', 'coston2', './agent-policy.yaml', false, {
        FLARE_AGENT_EVM_PRIVATE_KEY: key,
      }),
    );
    expect(text).toContain('development key from the environment');
    expect(text).not.toContain(key);
  });
});

describe('flare-agent help', () => {
  it.each([['help'], ['--help'], ['status', '--help']])(
    '%s lists every command group',
    (...args) => {
      const result = run(args);
      expect(result.code).toBe(0);
      for (const needle of ['approvals approve <id>', 'x402 fetch', 'reconcile', 'init', 'mcp']) {
        expect(result.stdout).toContain(needle);
      }
    },
  );

  it('points to help on an unknown command', () => {
    const result = run(['nope']);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/Unknown command: nope/);
    expect(result.stderr).toMatch(/flare-agent help/);
  });
});

describe('flare-agent init', () => {
  it('writes a policy that loads, and refuses to overwrite it', () => {
    const first = run(['init']);
    expect(first.code).toBe(0);
    const path = join(dir, 'agent-policy.yaml');
    const policy = loadPolicy(path);
    expect(policy.networks).toEqual(['coston2']);
    expect(policy.contracts.default).toBe('deny');
    expect(policy.agent.expiresAt).toBeDefined();

    writeFileSync(path, '# owner edits\n' + readFileSync(path, 'utf8'));
    const second = run(['init']);
    expect(second.code).toBe(1);
    expect(`${second.stdout}${second.stderr}`).toMatch(/already exists/);
    expect(readFileSync(path, 'utf8')).toMatch(/^# owner edits/);

    expect(run(['init', '--force']).code).toBe(0);
    expect(readFileSync(path, 'utf8')).not.toMatch(/^# owner edits/);
  });

  it('writes to --policy and reports JSON under --json', () => {
    const result = run(['init', '--policy', 'owner/flare.yaml', '--network', 'flare', '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ written: 'owner/flare.yaml', network: 'flare' });
    expect(loadPolicy(join(dir, 'owner', 'flare.yaml')).networks).toEqual(['flare']);
  });

  it('rejects an unknown network before writing anything', () => {
    const result = run(['init', '--policy', 'bad.yaml', '--network', 'mainnet']);
    expect(result.code).toBe(1);
    expect(existsSync(join(dir, 'bad.yaml'))).toBe(false);
  });

  it('sets the expiry 30 days out', () => {
    const text = starterPolicy('coston2', new Date('2026-12-03T10:00:00Z'));
    expect(text).toContain('expiresAt: "2027-01-02T23:59:59Z"');
  });
});

describe('colour', () => {
  it('is off for pipes, NO_COLOR, FORCE_COLOR=0 and TERM=dumb', () => {
    expect(colorLevel(plainEnv({}, false))).toBe(0);
    expect(colorLevel(plainEnv({ NO_COLOR: '1' }, true))).toBe(0);
    expect(colorLevel(plainEnv({ FORCE_COLOR: '0' }, true))).toBe(0);
    expect(colorLevel(plainEnv({ TERM: 'dumb' }, true))).toBe(0);
  });

  it('is on for a terminal and when forced', () => {
    expect(colorLevel(plainEnv({ COLORTERM: 'truecolor' }, true))).toBe(3);
    expect(colorLevel(plainEnv({ TERM: 'xterm-256color' }, true))).toBe(2);
    expect(colorLevel(plainEnv({ FORCE_COLOR: '1' }, false))).toBe(1);
  });

  it('draws a wordmark with three rows of equal width', () => {
    const rows = wordmarkRows('flare agent');
    expect(new Set(rows.map((row) => row.length)).size).toBe(1);
  });
});

describe('readable amounts', () => {
  it.each([
    ['1500000000000000000', 18, '1.5'],
    ['1000000', 6, '1'],
    ['1', 18, '0.000000000000000001'],
    ['1234567000000', 6, '1,234,567'],
    ['0', 18, '0'],
    ['42', 0, '42'],
  ])('%s with %i decimals is %s', (amount, decimals, expected) => {
    expect(formatBaseUnits(amount, decimals)).toBe(expected);
  });

  it.each([
    ['1.5', 18],
    ['-1', 18],
    ['10', -1],
    ['10', 1.5],
    ['10', 99],
    [10, 18],
    ['10', undefined],
  ])('refuses %s with %s decimals', (amount, decimals) => {
    expect(formatBaseUnits(amount, decimals)).toBeNull();
  });

  it('shows an approval in coin units alongside the base units', async () => {
    const h = buildHarness(
      basePolicy({
        approval: {
          requireForActionTypes: ['native_transfer'],
          requiredAboveUnits: {},
          expiryMinutes: 30,
          requireWhenUnpriced: false,
        },
      }),
    );
    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston2',
      recipient: BOB,
      amount: '1500000000000000000',
    });
    const record = await h.approvals.create(action, await h.engine.evaluate(action));
    expect(record.summary['decimals']).toBe(18);
    expect(record.summary['symbol']).toBe('C2FLR');
    const field = (value: unknown) => String(value);
    expect(approvalAmount(record.summary, field)).toMatch(
      /^1\.5 C2FLR \(1500000000000000000 base units of coston2:native\)$/,
    );
  });

  it('falls back to base units for a record written before decimals were stored', () => {
    const field = (value: unknown) => String(value);
    expect(approvalAmount({ amount: '1000', asset: 'coston2:native' }, field)).toBe(
      '1000 base units of coston2:native',
    );
  });
});

describe('explorer links survive redaction', () => {
  const hash = `0x${'1f'.repeat(32)}`;

  it('keeps a transaction link under explorerUrl', () => {
    const url = `https://coston2-explorer.flare.network/tx/${hash}`;
    expect(redact({ explorerUrl: url })).toEqual({ explorerUrl: url });
  });

  it('still scrubs 32-byte hex anywhere else', () => {
    expect(redact({ note: `https://example.test/tx/${hash}` })['note']).toContain('[redacted]');
    expect(redact({ explorerUrl: `https://x.test/tx/${hash}?k=${hash}` })['explorerUrl']).toContain(
      '[redacted]',
    );
    expect(redact({ explorerUrl: `${hash}` })['explorerUrl']).toBe('[redacted]');
  });
});

describe('readable status', () => {
  it('escapes values that came from the network', () => {
    const text = renderStatus(
      createStyler(plainEnv({}, true)),
      {
        network: { displayName: `Evil${ESC}[2J`, chainId: 114, isTestnet: true },
        signers: {},
        policyAgent: 'dry-run',
        openActions: [{}, {}],
        store: 'sqlite',
        xrplNetwork: 'testnet',
      },
      '.flare-agent/runtime.db',
    );
    expect(text).not.toContain(`${ESC}[2J`);
    expect(text).toContain('2 actions not settled');
  });
});
