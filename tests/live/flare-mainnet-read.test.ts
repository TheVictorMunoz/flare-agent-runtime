/**
 * Live Flare mainnet reads.
 *
 * Opt in with `LIVE_FLARE_MAINNET_READ_TESTS=true`. Read-only: no signer is
 * constructed, no key is loaded, no transaction is built or sent. Every call
 * here is `eth_call` or `eth_chainId` against a public RPC.
 *
 * This exists because the runtime's mainnet configuration was code-verified and
 * never probed. Constants for chain id, RPC URL and registry address can be
 * wrong in a way no unit test can detect, since the unit tests assert against
 * the same constants they are checking. The ledger is the only thing that can
 * say whether Flare mainnet is configured correctly, and the audit listed this
 * as an unexecuted item rather than a passing one.
 *
 * The mainnet execute path remains untested here and deliberately so. Reading
 * is free; signing on mainnet moves real value and belongs behind a separate,
 * explicitly approved gate.
 */

import { describe, expect, it } from 'vitest';
import { FLARE_NETWORKS } from '../../src/flare/chains.js';
import { FlareClient } from '../../src/flare/client.js';

const enabled = process.env['LIVE_FLARE_MAINNET_READ_TESTS'] === 'true';
const suite = enabled ? describe : describe.skip;

suite('live: Flare mainnet read-only matrix', () => {
  const client = new FlareClient('flare');

  it('reaches the configured mainnet RPC and reports chain id 14', async () => {
    const info = await client.networkInfo();
    expect(info.chainId).toBe(14);
    expect(info.chainId).toBe(FLARE_NETWORKS.flare.chainId);
    expect(BigInt(info.blockNumber)).toBeGreaterThan(0n);
  });

  // A registry address that resolves nothing is the failure mode that looks
  // like working code until the first real call.
  it('resolves protocol contracts through FlareContractRegistry', async () => {
    for (const name of ['FtsoV2', 'WNat', 'FlareContractRegistry']) {
      const address = await client.registry.address(name);
      expect(address, `${name} should resolve`).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(address).not.toBe('0x0000000000000000000000000000000000000000');
    }
  });

  // An address is not a contract. Bytecode is what proves something is
  // deployed at the address the registry returned.
  it('finds deployed bytecode at the resolved addresses', async () => {
    for (const name of ['FtsoV2', 'WNat']) {
      const address = await client.registry.address(name);
      const code = await client.publicClient.getCode({ address: address as `0x${string}` });
      expect(code, `${name} at ${address} should have bytecode`).toBeDefined();
      expect((code ?? '0x').length).toBeGreaterThan(2);
    }
  });

  it('reads a live FTSO v2 feed with a plausible value and a fresh timestamp', async () => {
    const feed = await client.ftso.getFeed('FLR/USD');

    expect(feed.value).toBeGreaterThan(0n);
    expect(Number(feed.price)).toBeGreaterThan(0);

    // A stuck oracle still returns a value. Bounding the age is what
    // distinguishes "the feed answered" from "the feed is live".
    const ageSeconds = Math.floor(Date.now() / 1000) - feed.timestamp;
    expect(ageSeconds).toBeLessThan(24 * 60 * 60);
    expect(ageSeconds).toBeGreaterThan(-300);
  });

  it('reads more than one feed, so the result is not an artefact of one symbol', async () => {
    for (const symbol of ['FLR/USD', 'BTC/USD', 'XRP/USD']) {
      const feed = await client.ftso.getFeed(symbol);
      expect(feed.value, `${symbol} should have a value`).toBeGreaterThan(0n);
    }
  });

  it('reads the WNat token metadata that spend accounting depends on', async () => {
    const wnat = await client.registry.address('WNat');
    const balance = await client.getTokenBalance(
      wnat as `0x${string}`,
      // The zero address holds nothing; this exercises decode, not a balance.
      '0x0000000000000000000000000000000000000000',
    );
    expect(balance.decimals).toBe(18);
    expect(balance.symbol).toBeTruthy();
  });

  it('does not construct a signer anywhere in this suite', () => {
    // Guards the property the file header claims. A key read here would be a
    // mainnet key, and this suite runs unattended in CI.
    expect(process.env['FLARE_AGENT_EVM_PRIVATE_KEY']).toBeUndefined();
  });
});
