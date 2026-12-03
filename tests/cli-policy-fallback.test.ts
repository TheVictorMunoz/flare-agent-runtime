/**
 * What the CLI does when there is no policy file.
 *
 * `defaultDryRunPolicy` documented itself as what the CLI falls back to, and the
 * CLI never called it: both call sites hard-coded `./agent-policy.yaml`, so the
 * first command anyone ran in a fresh directory failed with ENOENT. Fixing that
 * introduced a worse bug than the one it fixed, which is why these tests exist.
 *
 * The dry-run policy is *not* safe for everything. `contracts.default: 'deny'`
 * governs contract calls, not native transfers, and `spending: { perAsset: {} }`
 * is "no configured limit" rather than "a limit of zero". A 1 FLR native
 * transfer evaluates to ALLOW under it. So the fallback is restricted to
 * read-only commands, and the test that matters most below is the one asserting
 * a write-capable command still refuses to run.
 *
 * These drive the real binary as a subprocess, because the property under test is
 * the behaviour a developer gets on their first command, not the behaviour of a
 * function called with hand-made arguments.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI = join(process.cwd(), 'bin', 'flare-agent.mjs');
let dir: string;

/**
 * Run the CLI in a directory and capture both streams.
 *
 * `spawnSync` rather than `execFileSync`, because the latter returns stdout only
 * and the first version of this helper hardcoded `stderr: ''` on success. That
 * made the "warns on stderr" test fail against working code, which is a good
 * reminder that a test helper is code too.
 */
function run(args: string[], cwd = dir): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'flare-cli-'));

  // `bin/flare-agent.mjs` imports from `dist/`, so this suite needs a build.
  // Without an explicit check the failure is a Node ESM resolution stack trace
  // repeated fourteen times, which is what CI produced when `verify` still ran
  // tests before the build. `verify` now builds first; this makes a bare
  // `npm test` on a clean checkout say why rather than making someone read a
  // module-resolution error.
  const built = join(process.cwd(), 'dist', 'cli', 'index.js');
  if (!existsSync(CLI) || !existsSync(built)) {
    throw new Error(
      `This suite drives the built CLI and ${built} is missing. Run \`npm run build\` first, or \`npm run verify\`, which builds before testing.`,
    );
  }
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('a write-capable command still requires an explicit policy', () => {
  const action = () => {
    const path = join(dir, 'action.json');
    writeFileSync(
      path,
      JSON.stringify({
        type: 'native_transfer',
        network: 'coston2',
        recipient: '0x2222222222222222222222222222222222222222',
        amount: '1000000000000000000',
      }),
      'utf8',
    );
    return path;
  };

  // The regression that matters. Falling back for these would mean a fresh
  // directory silently evaluates a 1 FLR transfer as ALLOW.
  it.each(['evaluate', 'simulate', 'execute'])(
    '%s refuses to run with no policy file',
    (command) => {
      const result = run([command, '--file', action()]);
      expect(result.code).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toMatch(/Cannot read policy file/);
    },
  );

  it('does not fall back for an unrecognised command', () => {
    // The command allowlist must fail closed, so anything new is treated as
    // capable of moving value until someone classifies it.
    const result = run(['definitely-not-a-command']);
    expect(result.code).not.toBe(0);
  });
});

describe('a read-only command works with no policy file', () => {
  it('prints the resolved policy without one on disk', () => {
    const result = run(['policy', 'show']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('dry-run');
  });

  it('says on stderr that it fell back, so the state is never a surprise', () => {
    const result = run(['policy', 'show']);
    expect(result.stderr).toMatch(/No \.\/agent-policy\.yaml here, so running read-only/);
    expect(result.stderr).toMatch(/cannot move value/);
  });

  it('keeps stdout clean for machine consumption under --json', () => {
    const result = run(['--json', 'policy', 'show']);
    expect(result.code).toBe(0);
    // The warning must not contaminate parseable output.
    expect(() => JSON.parse(result.stdout)).not.toThrow();
    expect(result.stdout).not.toMatch(/agent-policy\.yaml here/);
  });

  it('uses a testnet, never mainnet, when falling back', () => {
    const parsed = JSON.parse(run(['--json', 'policy', 'show']).stdout) as {
      networks?: string[];
    };
    expect(parsed.networks).toEqual(['coston2']);
  });
});

describe('an explicit --policy is always honoured', () => {
  it('errors rather than falling back when the named file is missing', () => {
    // Asking for a specific policy and silently getting a different one would be
    // worse than failing.
    const result = run(['--policy', 'nope.yaml', 'policy', 'show']);
    expect(result.code).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/Cannot read policy file/);
  });

  it('uses a policy file that is present instead of the fallback', () => {
    const withPolicy = mkdtempSync(join(tmpdir(), 'flare-cli-pol-'));
    writeFileSync(
      join(withPolicy, 'agent-policy.yaml'),
      'agent:\n  name: from-file\nnetworks:\n  - coston2\n',
      'utf8',
    );
    try {
      const result = run(['--json', 'policy', 'show'], withPolicy);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('from-file');
      expect(result.stderr).not.toMatch(/No \.\/agent-policy\.yaml found/);
    } finally {
      rmSync(withPolicy, { recursive: true, force: true });
    }
  });
});

describe('flag parsing does not swallow the command', () => {
  // `--json` is documented as a global option, so putting it first is natural.
  // The parser used to treat any flag followed by a non-flag token as taking a
  // value, so `--json ftso FLR/USD` set json='ftso' and left command
  // ['FLR/USD']: exit 1, nothing on stdout, no explanation.
  it('accepts a boolean flag before the command', () => {
    const result = run(['--json', 'policy', 'show']);
    expect(result.code).toBe(0);
    expect(() => JSON.parse(result.stdout)).not.toThrow();
  });

  it('accepts a boolean flag after the command', () => {
    const result = run(['policy', 'show', '--json']);
    expect(result.code).toBe(0);
    expect(() => JSON.parse(result.stdout)).not.toThrow();
  });

  it('still lets a value flag take its value', () => {
    const result = run(['--policy', 'nope.yaml', 'policy', 'show']);
    expect(`${result.stdout}${result.stderr}`).toMatch(/nope\.yaml/);
  });

  it('accepts --flag=value form', () => {
    const result = run(['--policy=nope.yaml', 'policy', 'show']);
    expect(`${result.stdout}${result.stderr}`).toMatch(/nope\.yaml/);
  });
});

describe('--version', () => {
  it('prints the version from package.json, also as JSON', async () => {
    const { version } = (await import('../package.json', { with: { type: 'json' } })).default;
    const plain = run(['--version']);
    expect(plain.code).toBe(0);
    expect(plain.stdout.trim()).toBe(version);
    expect(JSON.parse(run(['--version', '--json']).stdout)).toEqual({ version });
  }, 60_000); // two cold CLI starts, which take several seconds each on Windows
});
