#!/usr/bin/env node
/**
 * Guard against a cross-platform node_modules.
 *
 * This repository lives on a Windows drive that is also visible to WSL at
 * /mnt/c. If npm is run from both sides, each install writes native bindings for
 * its own platform and removes the other's. The next command from the other side
 * then dies with "Cannot find native binding", which points at npm's optional
 * dependency bug rather than at the real cause. That happened twice on
 * 2026-08-11 and cost a working session each time.
 *
 * This turns the cryptic failure into an accurate one.
 */
import { existsSync, readdirSync } from 'node:fs';

const ROLLDOWN = 'node_modules/@rolldown';
if (!existsSync(ROLLDOWN)) process.exit(0);

const bindings = readdirSync(ROLLDOWN).filter((name) => name.startsWith('binding-'));
if (bindings.length === 0) process.exit(0);

const want = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
const matching = bindings.filter((name) => name.includes(want));

if (matching.length === 0) {
  const installedFor = bindings
    .map((name) => name.replace('binding-', '').split('-')[0])
    .filter((value, index, all) => all.indexOf(value) === index)
    .join(', ');

  console.error(`
node_modules was installed for a different platform.

  running on : ${process.platform}
  installed  : ${installedFor}
  bindings   : ${bindings.join(', ')}

This repo is on a Windows drive that WSL also sees at /mnt/c. Running npm from
both sides overwrites the other's native binaries.

Fix:
  rm -rf node_modules package-lock.json && npm install

Then keep to one side. If an agent needs to run npm here, run it from Windows;
WSL access over /mnt/c is both slower and the cause of this clash.
`);
  process.exit(1);
}
