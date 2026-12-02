/**
 * Signing what the Flare MCP server builds.
 *
 * The Flare MCP server (https://mcp.flare.network) is read-only: its
 * `*_build_*` tools return an unsigned `transaction` and its
 * `fassets_prepare_minting_payment` returns an XRPL `payment`, both to be signed
 * "in your own wallet". This runtime is that wallet. The fixtures in
 * tests/fixtures/flare-mcp-builders.json are real outputs of that server on
 * Coston2 (2026-11-26), so these tests pin the runtime to the shapes and
 * calldata the server actually produces, not to a description of them.
 *
 * What must hold:
 * - every builder's transaction is attributed to the function it calls, with
 *   no undecodable calldata, and the action passes the consistency check;
 * - value-moving calls become the typed action whose rules apply (FXRP
 *   transfers, redemptions, reservations), never a bare contract call;
 * - a receiver hidden in calldata or a minting memo must be this wallet or one
 *   the owner listed, and cannot be dropped or rewritten;
 * - a transaction built for another chain is refused;
 * - policy can allow protocol contracts by registry name.
 */

import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { encodeFunctionData } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertActionConsistent } from '../src/actions/verify.js';
import type { AgentAction } from '../src/actions/types.js';
import { ConfigurationError, UnsupportedActionError } from '../src/core/errors.js';
import type { Address } from '../src/core/types.js';
import { decodeDirectMintingMemo, encodeDirectMintingMemo } from '../src/fassets/direct-minting.js';
import { REWARD_MANAGER_ABI } from '../src/flare/protocol-abi.js';
import { createMcpServer, SERVER_INSTRUCTIONS } from '../src/mcp/server.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { StaticPriceResolver } from '../src/policy/price.js';
import { resolveRegistryRules } from '../src/policy/registry-rules.js';
import { parsePolicy } from '../src/policy/schema.js';
import { FixedClock } from '../src/core/clock.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../src/runtime.js';
import { ALICE, BOB, RecordingEvmSigner, RecordingXrplSigner, basePolicy } from './helpers.js';

interface BuilderOutput {
  function?: string;
  transaction?: { chainId: number; to: string; data: string; value: string };
  payment?: { destination: string; amountDrops: string; memoData: string };
}

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/flare-mcp-builders.json', import.meta.url), 'utf8'),
) as { from: string; builders: Record<string, BuilderOutput> };
const BUILT = fixture.builders;
const BUILDER_FROM = fixture.from as Address;

// Coston2 addresses, as FlareContractRegistry and the AssetManager return them.
const WNAT: Address = '0xC67DCE33D7A8efA5FfEB961899C73fe01bCe9273';
const REWARD_MANAGER: Address = '0xB4f43E342c5c77e6fe060c0481Fe313Ff2503454';
const FDC_HUB: Address = '0x48aC463d7975828989331F4De43341627b9c5f1D';
const FAST_UPDATE_INCENTIVE_MANAGER: Address = '0xC71C1C6E6FB31eF6D948B2C074fA0d38a07D4f68';
const ASSET_MANAGER: Address = '0xc1Ca88b937d0b528842F95d5731ffB586f4fbDFA';
const MINTING_TAG_MANAGER: Address = '0x094511737909b626391106bBc21B25feb2D67B96';
const FTEST_XRP: Address = '0x0b6A3645c240605887a5532109323A3E12273dc7';
const CORE_VAULT = 'rDhpmiPq4BVBDWMVdSrmkgt8thKyRzGV1p';
const AGENT_XRPL = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
const STRANGER_XRPL = 'rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq';

const REGISTRY = {
  names: ['WNat', 'RewardManager', 'FdcHub', 'FastUpdateIncentiveManager', 'AssetManagerFXRP'],
  addresses: [WNAT, REWARD_MANAGER, FDC_HUB, FAST_UPDATE_INCENTIVE_MANAGER, ASSET_MANAGER],
};

let runtime: FlareAgentRuntime;

async function buildRuntime(policy = basePolicy()): Promise<FlareAgentRuntime> {
  const built = await createFlareAgentRuntime({
    network: 'coston2',
    policy,
    store: { kind: 'memory' },
    logLevel: 'silent',
    rpcUrl: 'http://127.0.0.1:9',
    evmSigner: new RecordingEvmSigner(ALICE),
    xrplSigner: new RecordingXrplSigner(AGENT_XRPL),
    staticPrices: { 'coston2:native': '1', [FTEST_XRP.toLowerCase()]: '2', 'xrpl:xrp': '2' },
  });
  vi.spyOn(built.flare.registry, 'all').mockResolvedValue(REGISTRY);
  vi.spyOn(built.fassets, 'assetManagerAddress').mockResolvedValue(ASSET_MANAGER);
  vi.spyOn(built.fassets, 'mintingTagManagerAddress').mockResolvedValue(MINTING_TAG_MANAGER);
  vi.spyOn(built.fassets, 'directMintingPaymentAddress').mockResolvedValue(CORE_VAULT);
  vi.spyOn(built.fassets, 'coreVaultAddress').mockResolvedValue({
    address: CORE_VAULT,
    live: CORE_VAULT,
  });
  vi.spyOn(built.fassets, 'assertMintingOpen').mockResolvedValue(undefined);
  vi.spyOn(built.fassets, 'getSettings').mockResolvedValue({
    assetManager: ASSET_MANAGER,
    fAsset: FTEST_XRP,
    lotSizeUBA: '10000000',
    lotSizeFormatted: '10',
    assetMintingDecimals: 6,
    assetMintingGranularityUBA: '1',
    mintingPaused: false,
  });
  vi.spyOn(built.flare, 'readTokenPolicyMetadata').mockResolvedValue({
    decimals: 6,
    symbol: 'FTestXRP',
  });
  return built;
}

beforeAll(async () => {
  runtime = await buildRuntime();
});

afterAll(async () => {
  await runtime?.close();
});

const OK = { simulation: { ok: true } };

function txOf(name: string) {
  const tx = BUILT[name]?.transaction;
  if (!tx) throw new Error(`fixture ${name} has no transaction`);
  return tx;
}

describe('every Flare MCP transaction builder is attributed to what it calls', () => {
  it.each([
    ['wnat_build_wrap', 'contract_call', 'deposit()', 'WNat'],
    ['wnat_build_unwrap', 'contract_call', 'withdraw(uint256)', 'WNat'],
    ['delegation_build_delegate', 'contract_call', 'batchDelegate(address[],uint256[])', 'WNat'],
    ['delegation_build_undelegate_all', 'contract_call', 'undelegateAll()', 'WNat'],
    [
      'rewards_build_claim',
      'contract_call',
      'claim(address,address,uint24,bool,(bytes32[],(uint24,bytes20,uint120,uint8))[])',
      'RewardManager',
    ],
    [
      'ftso_build_volatility_incentive',
      'contract_call',
      'offerIncentive((uint256,uint256))',
      'FastUpdateIncentiveManager',
    ],
    ['fdc_build_attestation_request', 'contract_call', 'requestAttestation(bytes)', 'FdcHub'],
    ['fassets_build_reserve_minting_tag', 'contract_call', 'reserve()', 'MintingTagManager'],
    ['fassets_build_redeem', 'fasset_redeem', 'redeem(uint256,string,address)', 'AssetManagerFXRP'],
    [
      'fassets_build_legacy_reserve_collateral',
      'fasset_reserve_collateral',
      'reserveCollateral(address,uint256,uint256,address)',
      'AssetManagerFXRP',
    ],
  ])('%s -> %s %s on %s', async (builder, type, signature, target) => {
    const tx = txOf(builder);
    const result = await runtime.actionFromTransaction(tx);
    const action = result.action as AgentAction & { signature?: string; undecodable?: boolean };
    expect(action.type).toBe(type);
    expect(action.signature).toBe(signature);
    expect(action.undecodable).toBeUndefined();
    expect(result.target).toBe(target);
    // The bytes that get signed are exactly the builder's.
    expect((action as { data: string }).data).toBe(tx.data);
    expect((action as { value: string }).value).toBe(tx.value);
    expect(() => assertActionConsistent(action)).not.toThrow();
  });

  it('an FXRP transfer becomes a token_transfer, so asset and recipient rules apply', async () => {
    const { action, target } = await runtime.actionFromTransaction(txOf('fassets_build_transfer'));
    expect(action).toMatchObject({
      type: 'token_transfer',
      token: FTEST_XRP,
      recipient: '0x1111111111111111111111111111111111111111',
      amount: '1000000',
    });
    expect(target).toBe('FAsset token');
  });

  it('a redemption carries the FXRP amount and the XRPL payout address', async () => {
    const { action } = await runtime.actionFromTransaction(txOf('fassets_build_redeem'));
    expect(action).toMatchObject({
      type: 'fasset_redeem',
      lots: '1',
      amount: '10000000',
      redeemerUnderlyingAddress: CORE_VAULT,
    });
  });

  it('accepts the whole builder result, not only its transaction', async () => {
    const { action } = await runtime.actionFromTransaction(BUILT['wnat_build_wrap']);
    expect(action).toMatchObject({
      type: 'contract_call',
      contract: WNAT,
      functionName: 'deposit',
    });
  });

  it('refuses a transaction built for another chain', async () => {
    await expect(
      runtime.actionFromTransaction({ ...txOf('wnat_build_wrap'), chainId: 14 }),
    ).rejects.toThrow(/built for chain 14.*coston2/);
  });

  it('refuses malformed input with a field-level message', async () => {
    await expect(
      runtime.actionFromTransaction({ chainId: 114, to: 'not-an-address', data: '0x' }),
    ).rejects.toBeInstanceOf(UnsupportedActionError);
    await expect(
      runtime.actionFromTransaction({ chainId: 114, to: WNAT, data: '0xabc' }),
    ).rejects.toThrow(/data/);
  });

  it('refuses a minting tag transfer, whose selector is the ERC-20 transfer selector', async () => {
    const data = encodeFunctionData({
      abi: [
        {
          type: 'function',
          name: 'transfer',
          stateMutability: 'nonpayable',
          inputs: [
            { name: 'to', type: 'address' },
            { name: 'tag', type: 'uint256' },
          ],
          outputs: [],
        },
      ],
      functionName: 'transfer',
      args: [BOB, 1851n],
    });
    await expect(
      runtime.actionFromTransaction({ chainId: 114, to: MINTING_TAG_MANAGER, data, value: '0' }),
    ).rejects.toThrow(/minting tag/);
  });

  it('empty calldata is a native transfer to the target', async () => {
    const { action } = await runtime.actionFromTransaction({
      chainId: 114,
      to: BOB,
      data: '0x',
      value: '5',
    });
    expect(action).toMatchObject({ type: 'native_transfer', recipient: BOB, amount: '5' });
  });
});

describe('receivers hidden in calldata', () => {
  const claimTo = (recipient: Address) => ({
    chainId: 114,
    to: REWARD_MANAGER,
    data: encodeFunctionData({
      abi: REWARD_MANAGER_ABI,
      functionName: 'claim',
      args: [ALICE, recipient, 6353, false, []],
    }),
    value: '0',
  });

  it('a reward claim to this wallet is allowed', async () => {
    const { action } = await runtime.actionFromTransaction(claimTo(ALICE));
    expect(action).toMatchObject({ beneficiaries: [ALICE] });
    const evaluation = await runtime.evaluate(action, OK);
    expect(evaluation.reasons).toEqual([]);
    expect(evaluation.decision).toBe('ALLOW');
  });

  it('a reward claim to anyone else is denied, even with recipients.default allow', async () => {
    const { action } = await runtime.actionFromTransaction(claimTo(BOB));
    const evaluation = await runtime.evaluate(action, OK);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(
      /neither this agent's wallet nor on recipients.allow/,
    );
  });

  it('the builder fixture, which claims to its own from address, is denied for this wallet', async () => {
    const { action } = await runtime.actionFromTransaction(txOf('rewards_build_claim'));
    expect(action).toMatchObject({ beneficiaries: [BUILDER_FROM] });
    const evaluation = await runtime.evaluate(action, OK);
    expect(evaluation.decision).toBe('DENY');
  });

  it('an owner-listed receiver is allowed', async () => {
    const listed = await buildRuntime(
      basePolicy({ recipients: { default: 'allow', allow: [BOB], block: [] } }),
    );
    try {
      const { action } = await listed.actionFromTransaction(claimTo(BOB));
      expect((await listed.evaluate(action, OK)).decision).toBe('ALLOW');
    } finally {
      await listed.close();
    }
  });

  it('a receiver cannot be dropped from the action', async () => {
    const { action } = await runtime.actionFromTransaction(claimTo(BOB));
    const stripped = { ...action } as Record<string, unknown>;
    delete stripped['beneficiaries'];
    expect(() => assertActionConsistent(stripped as unknown as AgentAction)).toThrow(
      /beneficiaries do not match/,
    );
    const swapped = { ...action, beneficiaries: [ALICE] } as AgentAction;
    expect(() => assertActionConsistent(swapped)).toThrow(/beneficiaries do not match/);
  });

  it('a caller cannot make itself "self" through execute options', async () => {
    const { action } = await runtime.actionFromTransaction(claimTo(BOB));
    await expect(runtime.execute(action, { ...OK, selfEvmAddress: BOB } as never)).rejects.toThrow(
      /neither this agent's wallet/,
    );
  });
});

describe('FAssets calls sent as raw contract calls', () => {
  it('a redeem sent through the generic contract_call path is denied', async () => {
    const tx = txOf('fassets_build_redeem');
    const action = runtime.prepare({
      type: 'contract_call',
      network: 'coston2',
      contract: tx.to,
      data: tx.data,
      value: tx.value,
    });
    const evaluation = await runtime.evaluate(action, OK);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/FAssets redeem\(uint256,string,address\)/);
  });

  it('a redemption to an XRPL address that is not this agent is denied', async () => {
    const { action } = await runtime.actionFromTransaction(txOf('fassets_build_redeem'));
    const evaluation = await runtime.evaluate(action, OK);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/redemption pays out to/);
  });

  it('a redemption to this agent is not refused for its payout address', async () => {
    const tx = txOf('fassets_build_redeem');
    const own = { ...tx, data: tx.data.replace(asHex(CORE_VAULT), asHex(AGENT_XRPL)) };
    const { action } = await runtime.actionFromTransaction(own);
    expect(action).toMatchObject({ redeemerUnderlyingAddress: AGENT_XRPL });
    const evaluation = await runtime.evaluate(action, OK);
    expect(evaluation.reasons.join(' ')).not.toMatch(/redemption pays out to/);
  });
});

function asHex(text: string): string {
  return Buffer.from(text, 'utf8').toString('hex');
}

describe('Core Vault minting payments', () => {
  const payment = () => BUILT['fassets_prepare_minting_payment']!.payment!;
  const mintTo = (recipient: Address, destination = CORE_VAULT) => ({
    destination,
    amountDrops: '10200000',
    memoData: `0x${encodeDirectMintingMemo(recipient)}`,
  });

  it('decodes the Flare MCP memo to its recipient', async () => {
    const action = await runtime.actionFromXrplPayment(payment());
    expect(action).toMatchObject({
      type: 'xrpl_payment',
      account: AGENT_XRPL,
      destination: CORE_VAULT,
      amountDrops: '10200000',
      directMinting: { recipient: '0x000000000000000000000000000000000000dEaD' },
    });
    expect(action.memos).toEqual([
      { data: '464250526641001800000000000000000000000000000000000000000000DEAD' },
    ]);
  });

  it('minting to this wallet through the Core Vault is allowed', async () => {
    const action = await runtime.actionFromXrplPayment(mintTo(ALICE));
    const evaluation = await runtime.evaluate(action);
    expect(evaluation.reasons).toEqual([]);
    expect(evaluation.decision).toBe('ALLOW');
  });

  it('minting to anyone else is denied', async () => {
    const action = await runtime.actionFromXrplPayment(payment());
    const evaluation = await runtime.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/0x000000000000000000000000000000000000dEaD/);
  });

  it('a minting memo sent anywhere but the Core Vault is denied', async () => {
    const action = await runtime.actionFromXrplPayment(mintTo(ALICE, STRANGER_XRPL));
    const evaluation = await runtime.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/not the Core Vault/);
  });

  it('fails closed when the Core Vault address cannot be read', async () => {
    const action = await runtime.actionFromXrplPayment(mintTo(ALICE));
    // The live read fails; the runtime still knows the address from the pinned
    // fallback, which is enough to recognise the vault but not to pay it.
    vi.mocked(runtime.fassets.coreVaultAddress).mockResolvedValueOnce({
      address: CORE_VAULT,
      live: undefined,
    });
    const evaluation = await runtime.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/Core Vault address could not be read/);
  });

  it('a summary that understates the recipient cannot get past policy', async () => {
    const action = await runtime.actionFromXrplPayment(payment());
    const lying = { ...action, directMinting: { recipient: ALICE } };
    const evaluation = await runtime.evaluate(lying);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/summary names .* but the memo mints to/);
  });

  it('refuses to sign a mint while FAssets is paused', async () => {
    vi.mocked(runtime.fassets.assertMintingOpen).mockRejectedValueOnce(
      new UnsupportedActionError(
        'FAssets is under an emergency pause until 2026-11-27T20:32:09.000Z',
      ),
    );
    await expect(runtime.actionFromXrplPayment(mintTo(ALICE))).rejects.toThrow(/emergency pause/);
  });

  it('refuses a non-minting memo to the Core Vault (Smart Account instructions have their own tools)', async () => {
    await expect(
      runtime.actionFromXrplPayment({
        destination: CORE_VAULT,
        amountDrops: '1',
        memoData: `FF${'00'.repeat(31)}`,
      }),
    ).rejects.toThrow(/not a direct-minting reference/);
  });

  it('refuses a memo that claims the minting tag but has the wrong length', async () => {
    await expect(
      runtime.actionFromXrplPayment({
        destination: CORE_VAULT,
        amountDrops: '1',
        memoData: '4642505266410018000000',
      }),
    ).rejects.toThrow(/exactly 32 bytes/);
  });
});

describe('direct-minting memo codec', () => {
  it('matches the Flare MCP 48-byte encoding with an executor', () => {
    // fassets_encode_minting_memo, recipient 0x…dEaD, executor 0x1111…, 2026-11-26.
    const fromServer =
      '0x4642505266410021000000000000000000000000000000000000dead1111111111111111111111111111111111111111';
    const executor: Address = '0x1111111111111111111111111111111111111111';
    expect(decodeDirectMintingMemo(fromServer)).toEqual({
      recipient: '0x000000000000000000000000000000000000dEaD',
      executor,
    });
    expect(
      `0x${encodeDirectMintingMemo('0x000000000000000000000000000000000000dEaD', executor)}`,
    ).toBe(fromServer.toUpperCase().replace('0X', '0x'));
  });

  it('round-trips the 32-byte form and ignores unrelated memos', () => {
    expect(decodeDirectMintingMemo(encodeDirectMintingMemo(ALICE))).toEqual({ recipient: ALICE });
    expect(decodeDirectMintingMemo('48656c6c6f')).toBeUndefined();
  });

  it('a legacy reservation payment to an agent is not mistaken for a direct mint', async () => {
    // Shape of fassets.prepareMintingPayment(): reference memo typed text/plain,
    // paid to the agent's own XRPL address, not the Core Vault.
    const evaluation = await runtime.evaluate({
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: 'testnet',
      account: AGENT_XRPL,
      destination: STRANGER_XRPL,
      amountDrops: '10025000',
      memos: [{ type: 'text/plain', data: `4642505266410001${'00'.repeat(22)}2A` }],
    });
    expect(evaluation.reasons.join(' ')).not.toMatch(/Core Vault|direct-minting|receiver/);
  });

  it('treats other FAssets references (legacy minting 0x0001) as ordinary memos', () => {
    // A legacy reservation's payment reference: same FBPRfA tag, type 0x0001.
    expect(decodeDirectMintingMemo(`4642505266410001${'00'.repeat(22)}2a`)).toBeUndefined();
  });
});

describe('policy rules by registry name', () => {
  const resolver = {
    registry: {
      addressOfFirst: async (names: readonly string[]) => {
        for (const name of names) {
          const index = REGISTRY.names.indexOf(name);
          if (index >= 0) return { name, address: REGISTRY.addresses[index]! };
        }
        throw new Error(`none of ${names.join(', ')}`);
      },
    },
    mintingTagManager: async () => MINTING_TAG_MANAGER,
  };

  let engine: PolicyEngine;
  beforeEach(async () => {
    const policy = await resolveRegistryRules(
      parsePolicy(
        basePolicy({
          contracts: {
            default: 'deny',
            allow: [
              { registry: 'WNat', methods: ['deposit()', 'batchDelegate(address[],uint256[])'] },
              { registry: ['AssetManagerFTestXRP', 'AssetManagerFXRP'], methods: ['*'] },
              { registry: 'MintingTagManager', methods: ['reserve()'] },
            ],
            block: [],
            allowUndecodable: false,
          },
        }),
      ),
      resolver,
    );
    engine = new PolicyEngine(
      policy,
      new StaticPriceResolver({ 'coston2:native': '1' }),
      new FixedClock(Date.parse('2026-11-26T12:00:00Z')),
    );
  });

  it('allows the listed method on the resolved contract', async () => {
    const { action } = await runtime.actionFromTransaction(txOf('wnat_build_wrap'));
    expect((await engine.evaluate(action, OK)).reasons).toEqual([]);
  });

  it('denies an unlisted method on the same contract', async () => {
    const { action } = await runtime.actionFromTransaction(txOf('wnat_build_unwrap'));
    const evaluation = await engine.evaluate(action, OK);
    expect(evaluation.reasons.join(' ')).toMatch(/method withdraw\(uint256\) is not allowed/);
  });

  it('resolves the first registry name present and the MintingTagManager pseudo-name', async () => {
    const tag = await runtime.actionFromTransaction(txOf('fassets_build_reserve_minting_tag'));
    expect((await engine.evaluate(tag.action, OK)).reasons).not.toContainEqual(
      expect.stringMatching(/not in contracts.allow/),
    );
  });

  it('denies a contract no rule names', async () => {
    const { action } = await runtime.actionFromTransaction(txOf('fdc_build_attestation_request'));
    expect((await engine.evaluate(action, OK)).reasons.join(' ')).toMatch(/not in contracts.allow/);
  });

  it('a name that does not resolve stops startup with a configuration error', async () => {
    await expect(
      resolveRegistryRules(
        parsePolicy(
          basePolicy({
            contracts: {
              default: 'deny',
              allow: [{ registry: 'RewardManagr', methods: ['*'] }],
              block: [],
              allowUndecodable: false,
            },
          }),
        ),
        resolver,
      ),
    ).rejects.toBeInstanceOf(ConfigurationError);
  });

  it('a rule needs exactly one of address or registry', () => {
    expect(() =>
      parsePolicy(
        basePolicy({
          contracts: {
            default: 'deny',
            allow: [{ registry: 'WNat', address: WNAT, methods: ['*'] }],
            block: [],
            allowUndecodable: false,
          },
        }),
      ),
    ).toThrow(/exactly one of/);
  });

  it('an unresolved registry rule matches nothing', async () => {
    const unresolved = new PolicyEngine(
      parsePolicy(
        basePolicy({
          contracts: {
            default: 'deny',
            allow: [{ registry: 'WNat', methods: ['*'] }],
            block: [],
            allowUndecodable: false,
          },
        }),
      ),
      new StaticPriceResolver({ 'coston2:native': '1' }),
      new FixedClock(Date.parse('2026-11-26T12:00:00Z')),
    );
    const { action } = await runtime.actionFromTransaction(txOf('wnat_build_wrap'));
    expect((await unresolved.evaluate(action, OK)).reasons.join(' ')).toMatch(
      /not in contracts.allow/,
    );
  });
});

describe('MCP surface', () => {
  let client: Client;
  beforeAll(async () => {
    const server = createMcpServer({ runtime });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    client = new Client({ name: 'flare-mcp-builders', version: '0' });
    await client.connect(clientSide);
  });
  afterAll(async () => {
    await client?.close();
  });

  it('points agents at the Flare MCP server for reads and building', () => {
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(SERVER_INSTRUCTIONS).toMatch(/https:\/\/mcp\.flare\.network/);
  });

  it('lists the signing tools and none of the duplicated reads', async () => {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of [
      'flare_evaluate_transaction',
      'flare_execute_transaction',
      'xrpl_evaluate_payment',
      'xrpl_execute_payment',
    ]) {
      expect(names).toContain(name);
    }
    for (const name of [
      'flare_read_ftso',
      'flare_network_info',
      'flare_resolve_contract',
      'fassets_get_state',
      'fassets_prepare_mint',
      'fassets_prepare_minting_payment',
      'fassets_prepare_redeem',
    ]) {
      expect(names).not.toContain(name);
    }
  });

  it('flare_evaluate_transaction takes a builder transaction unchanged', async () => {
    const result = (await client.callTool({
      name: 'flare_evaluate_transaction',
      arguments: { transaction: { ...txOf('wnat_build_wrap'), valueFormatted: '0.01 C2FLR' } },
    })) as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0]!.text) as {
      target: string;
      action: { functionName: string };
      evaluation: { decision: string };
    };
    expect(body.target).toBe('WNat');
    expect(body.action.functionName).toBe('deposit');
  });
});
