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
import { createFlareAgentRuntime } from '../../src/runtime.js';
import { basePolicy } from '../helpers.js';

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
    const fassets = new FAssets(client.publicClient, client.registry, 'coston2');
    const smartAccounts = new SmartAccounts(client.publicClient, client.registry, () =>
      fassets.directMintingPaymentAddress(),
    );
    // Flare removed payment-reference provider wallets on Coston2 (2026-12-03):
    // the read is empty, not an error, and instructions go to direct minting.
    expect(await smartAccounts.getProviderWallets()).toEqual([]);
    const state = await smartAccounts.lookup('rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh');
    expect(state.directMintingAddress).toMatch(/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/);
    expect(state.providerWallets).toEqual([]);

    const personal = await smartAccounts.getPersonalAccount('rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh');
    expect(personal).toMatch(/^0x[0-9a-fA-F]{40}$/);
    // The mapping is deterministic, so a second read must agree.
    expect(await smartAccounts.getPersonalAccount('rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh')).toBe(
      personal,
    );
  });

  it('requireSmartAccountDestination accepts the direct-minting address and nothing else', async () => {
    const directMinting = await new FAssets(
      client.publicClient,
      client.registry,
      'coston2',
    ).directMintingPaymentAddress();
    expect(directMinting).toBeDefined();
    const runtime = await createFlareAgentRuntime({
      network: 'coston2',
      logLevel: 'silent',
      store: { kind: 'memory' },
      policy: basePolicy({
        xrpl: {
          enabled: true,
          maxAmountXrp: '100',
          allowedDestinations: [],
          blockedDestinations: [],
          requireSmartAccountDestination: true,
          allowedNetworks: ['testnet'],
        },
      }),
    });
    const payment = (destination: string) => ({
      type: 'xrpl_payment' as const,
      domain: 'xrpl' as const,
      xrplNetwork: 'testnet' as const,
      account: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
      destination,
      amountDrops: '1000',
    });

    const toDirectMinting = await runtime.evaluate(payment(directMinting!));
    // The destination rule passes. A bare payment is still denied by the Core
    // Vault memo rule, which is the only reason given.
    expect(toDirectMinting.reasons).toHaveLength(1);
    expect(toDirectMinting.reasons[0]).toContain(
      'a payment to the Core Vault must carry exactly one memo',
    );

    // The legacy Coston2 provider wallet is no longer a Smart Account destination.
    const toLegacy = await runtime.evaluate(payment('rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq'));
    expect(toLegacy.decision).toBe('DENY');
    expect(toLegacy.reasons.join(' ')).toContain('is not the Smart Account destination');
  });
});
