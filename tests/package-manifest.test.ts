/**
 * What a consumer's `npm install` actually gets: the manifest fields that
 * decide whether the package installs, resolves and publishes.
 *
 * Battle test T9 installed the packed tarball on Node 22.5, 22.12, 22.13, 22.23
 * and 24 on Linux and Windows. These pin the defects it found in the manifest
 * itself, so a later edit cannot quietly reintroduce them. See docs/reviews/battle/T9.md.
 */

import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Manifest {
  engines: { node: string };
  exports: Record<string, unknown>;
  bin: Record<string, string>;
  files: string[];
  repository?: { type?: string; url?: string } | string;
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as Manifest;

/** `>=22.13.0` -> [22, 13, 0]. Only the `>=x.y.z` shape is accepted. */
function floorOf(range: string): [number, number, number] {
  const match = /^>=\s*(\d+)\.(\d+)\.(\d+)$/.exec(range.trim());
  if (!match) throw new Error(`engines.node is not a plain >=x.y.z floor: ${range}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

describe('package manifest', () => {
  it('declares a Node floor the package can actually run on', () => {
    // Below 22.12 `xrpl` -> `@xrplf/isomorphic` require()s an ES module and the
    // first import dies with ERR_REQUIRE_ESM. On 22.12 `node:sqlite` still needs
    // a flag, so the durable store silently becomes the in-memory one.
    // 22.13.0 is the first release where both work without flags.
    const [major, minor] = floorOf(pkg.engines.node);
    expect(major > 22 || (major === 22 && minor >= 13)).toBe(true);
  });

  it('offers types only to importers, so TypeScript and Node agree that require() fails', () => {
    // A `types` condition beside `import` matches for every resolver, including
    // a CommonJS one. TypeScript under `nodenext` then accepted
    // `import { createFlareAgentRuntime } from 'flare-agent-runtime'` in a .cts
    // file, and Node threw ERR_PACKAGE_PATH_NOT_EXPORTED when it ran.
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      expect(Object.keys(target as object), subpath).toEqual(['import']);
      const conditions = (target as { import: Record<string, string> }).import;
      expect(Object.keys(conditions), subpath).toEqual(['types', 'default']);
      expect(conditions['types'], subpath).toMatch(/^\.\/dist\/.+\.d\.ts$/);
      expect(conditions['default'], subpath).toMatch(/^\.\/dist\/.+\.js$/);
      // Built output is not checked in; its source must exist.
      const source = conditions['default']!.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts');
      expect(existsSync(source), source).toBe(true);
    }
  });

  it('names the source repository, which npm provenance checks at publish', () => {
    // `npm publish --provenance` fails with E422 when repository.url does not
    // match the GitHub repository the attestation was minted in, and the
    // manifest had no repository field at all. Compared against the clone URL
    // README gives, so the two cannot drift apart.
    const readme = readFileSync('README.md', 'utf8');
    const clone = /git clone (https:\/\/github\.com\/[\w.-]+\/[\w.-]+?)(?:\.git)?\s/.exec(readme);
    expect(clone, 'README has a git clone line').not.toBeNull();
    const repository = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    expect(repository).toBe(`git+${clone![1]}.git`);
  });

  it('ships every bin target as a node script, in the form npm does not rewrite', () => {
    // A leading "./" made `npm publish` warn that it "cleaned" each bin entry.
    for (const [name, target] of Object.entries(pkg.bin)) {
      expect(target, name).toMatch(/^bin\/[\w-]+\.mjs$/);
      expect(pkg.files).toContain(target.split('/')[0]);
      expect(readFileSync(target, 'utf8').startsWith('#!/usr/bin/env node\n'), name).toBe(true);
    }
  });
});
