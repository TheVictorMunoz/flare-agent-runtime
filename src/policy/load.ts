/** Policy loading from YAML or JSON on disk, or from an in-memory object. */

import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ConfigurationError } from '../core/errors.js';
import { parsePolicy, type Policy, type PolicyInput } from './schema.js';

export type PolicySource = string | PolicyInput | Policy;

function formatIssues(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'issues' in error) {
    const issues = (error as { issues: { path: (string | number)[]; message: string }[] }).issues;
    return issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
  }
  return error instanceof Error ? error.message : String(error);
}

/** Load and validate a policy. A path is read from disk; anything else is
 * validated as a literal policy object. */
export function loadPolicy(source: PolicySource): Policy {
  if (typeof source !== 'string') {
    try {
      return parsePolicy(source);
    } catch (error) {
      throw new ConfigurationError(`Invalid policy object: ${formatIssues(error)}`);
    }
  }

  const path = resolve(source);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ConfigurationError(
      `Cannot read policy file ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { path },
    );
  }

  const extension = extname(path).toLowerCase();
  let parsed: unknown;
  try {
    parsed = extension === '.json' ? JSON.parse(raw) : parseYaml(raw);
  } catch (error) {
    throw new ConfigurationError(
      `Cannot parse policy file ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { path },
    );
  }

  try {
    return parsePolicy(parsed);
  } catch (error) {
    throw new ConfigurationError(`Invalid policy file ${path}: ${formatIssues(error)}`, { path });
  }
}

/** A permissive-network, deny-everything-else starting point used by dry runs
 * and by the CLI when no policy file is supplied. */
export function defaultDryRunPolicy(
  network: 'flare' | 'coston2' | 'songbird' | 'coston' = 'coston2',
): Policy {
  return parsePolicy({
    agent: { name: 'dry-run' },
    networks: [network],
    spending: { perAsset: {} },
    contracts: { default: 'deny', allow: [], block: [], allowUndecodable: false },
    approval: { requireForActionTypes: [], requiredAboveUnits: {}, expiryMinutes: 30 },
  } satisfies PolicyInput);
}
