#!/usr/bin/env node
/**
 * Snapshot the official Flare periphery ABIs that this runtime depends on.
 *
 * Source: @flarenetwork/flare-wagmi-periphery-package, Flare's published typed
 * ABIs. It is not a dependency: the package is ~280 MB and pulls wagmi and
 * TypeScript 7, none of which this runtime needs. Instead this script fetches one
 * pinned tarball, checks it against the registry integrity hash below, reads the
 * ABI array literals without executing the package's code, and writes their
 * canonical function signatures to tests/fixtures/flare-periphery-abis.json.
 * tests/flare-periphery-conformance.test.ts then checks every function our
 * hand-extracted ABIs call against that snapshot.
 *
 * To move to a newer upstream version: update VERSION and INTEGRITY from
 * `npm view @flarenetwork/flare-wagmi-periphery-package@<v> dist.integrity`,
 * rerun `node scripts/sync-flare-periphery-abis.mjs`, then `npm test`.
 */

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { gunzipSync } from 'node:zlib';

const PACKAGE = '@flarenetwork/flare-wagmi-periphery-package';
const VERSION = '3.9.0';
const INTEGRITY =
  'sha512-iAXOI7DP3872WNSb4a8JjMpd1BgqqBdMuqHLKKhAbi9Obo6zhhZjrQWfeepr8P/pJGt6saShgxKxGMXVqtlaiA==';
const NETWORKS = ['coston2', 'flare'];
/** Upstream module name -> exported ABI constant. */
const CONTRACTS = {
  IAssetManager: 'iAssetManagerAbi',
  IMasterAccountController: 'iMasterAccountControllerAbi',
  IFlareContractRegistry: 'iFlareContractRegistryAbi',
  FtsoV2Interface: 'ftsoV2InterfaceAbi',
  // Targets of the Flare MCP server's transaction builders (src/flare/protocol-abi.ts).
  IWNat: 'iwNatAbi',
  IVPToken: 'ivpTokenAbi',
  IRewardManager: 'iRewardManagerAbi',
  IFdcHub: 'iFdcHubAbi',
  IFastUpdateIncentiveManager: 'iFastUpdateIncentiveManagerAbi',
  IMintingTagManager: 'iMintingTagManagerAbi',
};

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'tests', 'fixtures', 'flare-periphery-abis.json');

const url = `https://registry.npmjs.org/${PACKAGE}/-/${PACKAGE.split('/')[1]}-${VERSION}.tgz`;
const res = await fetch(url);
if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
const tgz = Buffer.from(await res.arrayBuffer());
const got = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
if (got !== INTEGRITY) throw new Error(`integrity mismatch for ${PACKAGE}@${VERSION}: got ${got}`);

/** Minimal ustar reader: path -> file contents. */
function untar(buf) {
  const files = new Map();
  for (let off = 0; off + 512 <= buf.length;) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start, len) =>
      header
        .subarray(start, start + len)
        .toString('utf8')
        .replace(/\0.*$/s, '');
    const name = field(0, 100);
    const prefix = field(345, 155);
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1);
    const path = prefix ? `${prefix}/${name}` : name;
    off += 512;
    if (type === '0' || type === '')
      files.set(path, buf.subarray(off, off + size).toString('utf8'));
    off += Math.ceil(size / 512) * 512;
  }
  return files;
}

/** Read `export const <name> = [ ... ];` as data, in an empty sandbox. */
function readAbi(source, constName) {
  const marker = `export const ${constName} = `;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`${constName} not found`);
  let i = start + marker.length;
  if (source[i] !== '[') throw new Error(`${constName} is not an array literal`);
  let depth = 0;
  let quote = null;
  const from = i;
  for (; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      depth--;
      if (depth === 0) break;
    }
  }
  const literal = source.slice(from, i + 1);
  if (/[()=]|=>/.test(literal.replace(/"(?:[^"\\]|\\.)*"/g, '""'))) {
    throw new Error(`${constName} contains code, refusing to evaluate`);
  }
  return runInNewContext(`(${literal})`, Object.create(null), { timeout: 2000 });
}

/** Canonical ABI type: tuples expanded, parameter names dropped. */
function canonType(p) {
  if (p.type.startsWith('tuple'))
    return `(${p.components.map(canonType).join(',')})${p.type.slice(5)}`;
  return p.type;
}

/** `name(inputs)->(outputs)|mutability`: what the wire and the call semantics depend on. */
export function functionSignature(item) {
  const ins = item.inputs.map(canonType).join(',');
  const outs = (item.outputs ?? []).map(canonType).join(',');
  return `${item.name}(${ins})->(${outs})|${item.stateMutability}`;
}

const files = untar(gunzipSync(tgz));
const networks = {};
for (const network of NETWORKS) {
  networks[network] = {};
  for (const [contract, constName] of Object.entries(CONTRACTS)) {
    const path = `package/dist/contracts/${network}/${contract}.js`;
    const source = files.get(path);
    if (!source) throw new Error(`missing ${path} in ${PACKAGE}@${VERSION}`);
    const abi = readAbi(source, constName);
    networks[network][contract] = [
      ...new Set(abi.filter((x) => x.type === 'function').map(functionSignature)),
    ].sort();
  }
}

const snapshot = { package: PACKAGE, version: VERSION, integrity: INTEGRITY, networks };
writeFileSync(out, `${JSON.stringify(snapshot, null, 2)}\n`);
const counts = NETWORKS.map(
  (n) =>
    `${n}: ${Object.entries(networks[n])
      .map(([c, s]) => `${c} ${s.length}`)
      .join(', ')}`,
);
console.log(`wrote ${out}\n${counts.join('\n')}`);
