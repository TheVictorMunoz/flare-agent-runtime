/**
 * Fail if anything a consumer installs runs a lifecycle script.
 *
 * `npm install` executes preinstall/install/postinstall from every package in
 * the tree, which is the most direct supply-chain path there is: a compromised
 * transitive dependency gets arbitrary code execution on a developer machine
 * and in CI before a single line of the application runs.
 *
 * Production dependencies only. Dev tooling legitimately needs install scripts
 * (esbuild and fsevents both ship prebuilt binaries that way), it is never
 * distributed, and CI installs with `--ignore-scripts` regardless. What must
 * stay true is that installing *this package* runs nothing, because that is the
 * tree a consumer gets and the one they did not choose.
 */

import { readFileSync } from 'node:fs';

const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));

const offenders = Object.entries(lock.packages ?? {})
  // `dev: true` marks a package reachable only through devDependencies.
  // `devOptional` means it is dev-only here but optional elsewhere; it is still
  // not installed by a consumer of this package.
  .filter(([name, entry]) => name !== '' && !entry.dev && !entry.devOptional)
  .filter(([, entry]) => entry.hasInstallScript)
  .map(([name, entry]) => `${name.replace(/^node_modules\//, '')}@${entry.version}`);

const self = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
for (const phase of ['preinstall', 'install', 'postinstall', 'prepare']) {
  if (self.scripts?.[phase]) {
    offenders.push(`${self.name} (own "${phase}" script)`);
  }
}

if (offenders.length > 0) {
  console.error('Production dependencies that execute code on install:');
  for (const offender of offenders) console.error(`  ${offender}`);
  console.error('\nA consumer running `npm install` would execute these. Replace the');
  console.error('dependency, or move it to devDependencies if it is not needed at runtime.');
  process.exit(1);
}

console.log('install scripts: none in the production dependency tree');
