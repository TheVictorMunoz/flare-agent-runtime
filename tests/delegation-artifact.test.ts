/**
 * The committed contract artifact is what contracts/LoopDelegation.sol compiles
 * to. The runtime trusts a deployed contract by this code hash, so an artifact
 * that drifted from the reviewed source would move that trust silently.
 */

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
// @ts-expect-error build script without type declarations
import { ARTIFACT_PATH, renderArtifact } from '../scripts/compile-contracts.mjs';

it('the Loop artifact matches its source; run npm run contracts:build if not', () => {
  const committed = readFileSync(ARTIFACT_PATH as string, 'utf8').replaceAll('\r\n', '\n');
  expect(committed === (renderArtifact() as string)).toBe(true);
}, 60_000);
