/**
 * Policy loading.
 *
 * `src/policy/load.ts` had no test at all. It is the code that turns an
 * owner's YAML file into the object every other control in this runtime
 * consults, so a defect here is not a bad error message, it is the wrong
 * policy being enforced silently.
 *
 * The cases that matter are the ones where a mistake could read as *more*
 * permissive than the owner wrote: an unknown key that is ignored rather than
 * rejected, a typo'd section that quietly falls back to a default, a numeric
 * limit parsed from YAML as something other than a number.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigurationError } from '../src/core/errors.js';
import { defaultDryRunPolicy, loadPolicy } from '../src/policy/load.js';

let dir: string;
const write = (name: string, contents: string): string => {
  const path = join(dir, name);
  writeFileSync(path, contents, 'utf8');
  return path;
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'flare-policy-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const MINIMAL = `
agent:
  name: test
networks:
  - coston2
`;

describe('loading a policy from disk', () => {
  it('loads YAML', () => {
    const policy = loadPolicy(write('p.yaml', MINIMAL));
    expect(policy.agent.name).toBe('test');
    expect(policy.networks).toEqual(['coston2']);
  });

  it('loads YAML from a .yml extension', () => {
    expect(loadPolicy(write('p.yml', MINIMAL)).agent.name).toBe('test');
  });

  it('loads JSON', () => {
    const path = write('p.json', JSON.stringify({ agent: { name: 'json' }, networks: ['flare'] }));
    expect(loadPolicy(path).agent.name).toBe('json');
  });

  it('applies the documented defaults to an unspecified section', () => {
    const policy = loadPolicy(write('defaults.yaml', MINIMAL));
    // The non-null gas defaults are load-bearing: before B3-02, unset meant
    // unbounded. Their presence is a security property, not a convenience.
    expect(BigInt(policy.gas.maxFeePerGasWei)).toBeGreaterThan(0n);
    expect(BigInt(policy.gas.maxGasLimit)).toBeGreaterThan(0n);
    expect(BigInt(policy.xrpl.maxFeeDrops)).toBeGreaterThan(0n);
    expect(policy.http.allowPrivateNetworks).toBe(false);
    expect(policy.http.allowedSchemes).toEqual(['https:']);
    expect(policy.simulation.requireForEvmWrites).toBe(true);
  });
});

describe('rejecting a policy that would silently be weaker than written', () => {
  // The schema is `.strict()`. This test is what makes that guarantee visible:
  // a typo'd key must fail loudly, because the alternative is an owner who
  // believes they configured a limit that was never read.
  it('rejects an unknown top-level key rather than ignoring it', () => {
    const path = write('typo.yaml', `${MINIMAL}\nspendng:\n  perAsset: {}\n`);
    expect(() => loadPolicy(path)).toThrow(ConfigurationError);
    expect(() => loadPolicy(path)).toThrow(/spendng/);
  });

  it('rejects an unknown key inside a section', () => {
    const path = write('typo2.yaml', `${MINIMAL}\ngas:\n  maxFeePerGasWie: '1'\n`);
    expect(() => loadPolicy(path)).toThrow(ConfigurationError);
  });

  it('rejects a misspelled xrpl fee cap instead of falling back to the default', () => {
    const path = write('typo3.yaml', `${MINIMAL}\nxrpl:\n  maxFeeDrps: '10'\n`);
    expect(() => loadPolicy(path)).toThrow(ConfigurationError);
  });

  it('names the offending path in the error', () => {
    const path = write('bad-network.yaml', `agent:\n  name: t\nnetworks: notalist\n`);
    expect(() => loadPolicy(path)).toThrow(/networks/);
  });

  it('rejects a negative or non-numeric limit', () => {
    const path = write('bad-gas.yaml', `${MINIMAL}\ngas:\n  maxGasLimit: '-5'\n`);
    expect(() => loadPolicy(path)).toThrow(ConfigurationError);
  });

  it('rejects an http section that is not a known scheme', () => {
    const path = write('bad-http.yaml', `${MINIMAL}\nhttp:\n  allowedSchemes: ['gopher:']\n`);
    expect(() => loadPolicy(path)).toThrow(ConfigurationError);
  });
});

describe('surfacing file problems as configuration errors', () => {
  it('reports a missing file with its resolved path', () => {
    expect(() => loadPolicy(join(dir, 'nope.yaml'))).toThrow(ConfigurationError);
    expect(() => loadPolicy(join(dir, 'nope.yaml'))).toThrow(/Cannot read policy file/);
  });

  it('reports malformed YAML rather than a parser stack trace', () => {
    const path = write('broken.yaml', 'agent:\n  name: "unterminated\n');
    expect(() => loadPolicy(path)).toThrow(/Cannot parse policy file/);
  });

  it('reports malformed JSON', () => {
    const path = write('broken.json', '{"agent":');
    expect(() => loadPolicy(path)).toThrow(/Cannot parse policy file/);
  });

  it('reports an empty file as invalid rather than loading nothing', () => {
    expect(() => loadPolicy(write('empty.yaml', ''))).toThrow(ConfigurationError);
  });
});

describe('loading a policy from an object', () => {
  it('accepts a literal object', () => {
    expect(loadPolicy({ agent: { name: 'lit' }, networks: ['coston2'] }).agent.name).toBe('lit');
  });

  it('rejects an invalid literal object with field detail', () => {
    expect(() => loadPolicy({ agent: {}, networks: [] } as never)).toThrow(/Invalid policy object/);
  });

  it('is idempotent on an already-parsed policy', () => {
    const once = loadPolicy({ agent: { name: 'x' }, networks: ['coston2'] });
    expect(loadPolicy(once)).toEqual(once);
  });
});

describe('the dry-run policy', () => {
  it('denies contracts by default', () => {
    expect(defaultDryRunPolicy().contracts.default).toBe('deny');
  });

  it('does not permit undecodable calldata', () => {
    expect(defaultDryRunPolicy().contracts.allowUndecodable).toBe(false);
  });

  it('defaults to a testnet, never to mainnet', () => {
    expect(defaultDryRunPolicy().networks).toEqual(['coston2']);
  });

  it('carries the same non-null fee and URL ceilings as any other policy', () => {
    const policy = defaultDryRunPolicy();
    expect(BigInt(policy.gas.maxTransactionFeeWei)).toBeGreaterThan(0n);
    expect(policy.http.allowPrivateNetworks).toBe(false);
  });

  it('honours an explicit network', () => {
    expect(defaultDryRunPolicy('flare').networks).toEqual(['flare']);
  });
});

describe('the shipped agent-policy.yaml is valid', () => {
  // The file the README tells people to copy. If it stops parsing, the
  // quickstart is broken and no other test would notice.
  it('parses and denies by default', () => {
    const policy = loadPolicy('agent-policy.yaml');
    expect(policy.agent.name).toBeTruthy();
    expect(policy.contracts.default).toBe('deny');
  });

  it('does not expire within 90 days', () => {
    // A copied example that has already expired denies every write with no
    // obvious cause. This fails first, so the date is moved before users hit it.
    const policy = loadPolicy('agent-policy.yaml');
    const expiresAt = Date.parse(String(policy.agent.expiresAt));
    expect(expiresAt - Date.now()).toBeGreaterThan(90 * 24 * 60 * 60 * 1000);
  });
});
