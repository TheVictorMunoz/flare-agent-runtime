/**
 * Live Coston2 reads.
 *
 * Opt-in. Set `LIVE_COSTON2_TESTS=true` to run. These are read-only and cost
 * nothing: no signer is used and no transaction is sent. `npm test` never runs
 * this project.
 */

import { describe, expect, it } from 'vitest';
import { FlareClient } from '../../src/flare/client.js';
import { SmartAccounts } from '../../src/smart-accounts/index.js';
import { FAssets } from '../../src/fassets/index.js';

const enabled = process.env['LIVE_COSTON2_TESTS'] === 'true';
const suite = enabled ? describe : describe.skip;

suite('live: Coston2 reads', () => {
  const client = new FlareClient('coston2');

  it('reaches the RPC and reports network information', async () => {
    const info = await client.networkInfo();
    expect(info.chainId).toBe(114);
    expect(BigInt(info.blockNumber)).toBeGreaterThan(0n);
  });

  it('resolves protocol contracts through FlareContractRegistry', async () => {
    for (const name of ['FtsoV2', 'AssetManagerFXRP', 'MasterAccountController', 'WNat']) {
      const address = await client.registry.address(name);
      expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    }
  });

  it('reads live FTSO feeds', async () => {
    const feed = await client.ftso.getFeed('FLR/USD');
    expect(feed.value).toBeGreaterThan(0n);
    expect(feed.timestamp).toBeGreaterThan(0);
    expect(Number(feed.price)).toBeGreaterThan(0);
  });

  it('reads FAssets settings and available agents', async () => {
    const fassets = new FAssets(client.publicClient, client.registry, 'coston2');
    const settings = await fassets.getSettings();
    expect(BigInt(settings.lotSizeUBA)).toBeGreaterThan(0n);
    expect(settings.fAsset).toMatch(/^0x[0-9a-fA-F]{40}$/);

    const agents = await fassets.availableAgents(0n, 5n);
    expect(Array.isArray(agents)).toBe(true);
  });

  it('resolves a Smart Account for an XRPL address', async () => {
    const smartAccounts = new SmartAccounts(client.publicClient, client.registry);
    const wallets = await smartAccounts.getProviderWallets();
    expect(wallets.length).toBeGreaterThan(0);

    const personal = await smartAccounts.getPersonalAccount('rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh');
    expect(personal).toMatch(/^0x[0-9a-fA-F]{40}$/);
    // The mapping is deterministic, so a second read must agree.
    expect(await smartAccounts.getPersonalAccount('rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh')).toBe(
      personal,
    );
  });
});
