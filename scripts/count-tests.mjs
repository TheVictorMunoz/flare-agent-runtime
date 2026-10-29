/**
 * Count the test inventory and check the figures quoted in README.md.
 *
 * The audit found README claiming 44 attack tests against a suite that
 * contained 46. Nobody wrote a false number on purpose — the suite grew and the
 * prose did not. A number in documentation that nothing checks is a number that
 * drifts, so this runs inside `npm run verify` and fails the build when the
 * README and the suite disagree.
 *
 * Counting is done by running vitest and reading its reported totals, not by
 * grepping for `it(` — a regex would count commented-out tests, miss
 * `it.each` expansion, and disagree with what actually ran.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolved to the CLI's own entry point and run under `process.execPath`.
// Spawning `npx.cmd` without a shell is EINVAL on Windows, and spawning it
// *with* one would put the argument list through cmd.exe quoting.
// `vitest/vitest.mjs` is the package's `bin`, not an export, so it is located
// from the package manifest rather than through module resolution.
const VITEST_CLI = fileURLToPath(
  new URL(
    JSON.parse(
      readFileSync(new URL('../node_modules/vitest/package.json', import.meta.url), 'utf8'),
    ).bin.vitest,
    new URL('../node_modules/vitest/', import.meta.url),
  ),
);

/** Run a vitest project and return the number of tests that passed. */
function countTests(args) {
  // vitest 5 writes the JSON report to a file rather than stdout, so name one.
  const dir = mkdtempSync(join(tmpdir(), 'count-tests-'));
  const outputFile = join(dir, 'report.json');
  try {
    execFileSync(
      process.execPath,
      [
        VITEST_CLI,
        'run',
        '--project',
        'unit',
        '--reporter',
        'json',
        '--outputFile',
        outputFile,
        ...args,
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'ignore', 'ignore'] },
    );
    const report = JSON.parse(readFileSync(outputFile, 'utf8'));
    return report.numTotalTests;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const total = countTests([]);
const attack = countTests(['tests/attack/']);

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const row = /\|\s*Automated tests\s*\|([^|]*)\|/.exec(readme);
if (!row) {
  console.error('Could not find the "Automated tests" row in README.md.');
  process.exit(1);
}

const quoted = [...row[1].matchAll(/\*\*(\d+)\*\*/g)].map((match) => Number(match[1]));
const [quotedTotal, quotedAttack] = quoted;

if (quotedTotal !== total || quotedAttack !== attack) {
  console.error(
    [
      'README.md test counts have drifted from the suite.',
      `  README says: ${quotedTotal} total, ${quotedAttack} attack`,
      `  Suite has:   ${total} total, ${attack} attack`,
      '',
      'Update the "Automated tests" row in README.md to the measured figures.',
    ].join('\n'),
  );
  process.exit(1);
}

console.log(`test inventory: ${total} total, ${attack} attack — README matches`);
