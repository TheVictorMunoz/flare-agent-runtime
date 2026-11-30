/**
 * Live: the Flare MCP server builds, this runtime signs, on Coston2.
 *
 * Opt-in. `LIVE_FLARE_MCP_TESTS=true` runs the EVM half against the real
 * https://mcp.flare.network and Coston2; it needs a Coston2 key with a little
 * C2FLR (`FLARE_AGENT_EVM_PRIVATE_KEY` or `.flare-agent/coston2-test-key`).
 * `LIVE_FLARE_MCP_URL` points it at another build of the server, for example
 * a local `pnpm run start:http` (http://localhost:3000/mcp).
 * `LIVE_FLARE_MCP_MINT=true` adds the Core Vault mint, which funds a fresh XRPL
 * testnet wallet from the public faucet and waits for an executor to finalize.
 *
 * Every transaction here is produced by the Flare MCP server's own builders and
 * passed to the runtime unchanged, the way an agent would. The test asserts on
 * chain state read back through the Flare MCP server, not on return values.
 */

import { existsSync, readFileSync } from 'node:fs';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { privateKeyToAccount } from 'viem/accounts';
import { Client as XrplClient } from 'xrpl';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hex } from '../../src/core/types.js';
import { parsePolicy } from '../../src/policy/schema.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import { DevEvmSigner } from '../../src/signers/evm-dev.js';
import { DevXrplSigner } from '../../src/signers/xrpl-dev.js';

const FLARE_MCP = process.env['LIVE_FLARE_MCP_URL'] ?? 'https://mcp.flare.network';
const KEY_FILE = '.flare-agent/coston2-test-key';
const rawKey =
  process.env['FLARE_AGENT_EVM_PRIVATE_KEY'] ??
  (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, 'utf8').trim() : undefined);
const privateKey = rawKey ? ((rawKey.startsWith('0x') ? rawKey : `0x${rawKey}`) as Hex) : undefined;
const enabled = process.env['LIVE_FLARE_MCP_TESTS'] === 'true' && Boolean(privateKey);
const mintEnabled = enabled && process.env['LIVE_FLARE_MCP_MINT'] === 'true';
/** Finish an earlier Core Vault payment by self-execution, e.g. after a timeout. */
const executeTx = process.env['LIVE_FLARE_MCP_EXECUTE_TX'];
/** How long to wait for a third-party executor before self-executing. */
const EXECUTOR_WAIT_MS = Number(process.env['LIVE_FLARE_MCP_EXECUTOR_WAIT_MS'] ?? 5 * 60_000);
const suite = enabled ? describe : describe.skip;
const XRPL_TESTNET = 'wss://s.altnet.rippletest.net:51233';
const STRANGER = '0x000000000000000000000000000000000000dEaD';

/** A Flare MCP tool result: top-level fields are objects or values. */
type BuilderResult = Record<string, Record<string, unknown> | undefined>;

const log = (message: string, fields: Record<string, unknown> = {}): void => {
  process.stdout.write(`[flare-mcp-live] ${message} ${JSON.stringify(fields)}\n`);
};

suite('live: Flare MCP builds, the runtime signs (Coston2)', () => {
  let flare: McpClient;
  let runtime: FlareAgentRuntime;
  let wallet: `0x${string}`;
  let xrplSeed: string | undefined;

  /** Call a Flare MCP tool and return its JSON result, failing on a tool error. */
  async function build(name: string, args: Record<string, unknown>): Promise<BuilderResult> {
    const result = (await flare.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { type: string; text: string }[];
    };
    const text = result.content[0]?.text ?? '';
    if (result.isError) throw new Error(`${name} failed: ${text}`);
    return JSON.parse(text) as BuilderResult;
  }

  /** FAsset balance, keyed by symbol: FTestXRP on Coston2, FXRP on mainnet. */
  async function fassetBalance(): Promise<bigint> {
    const balance = await build('fassets_get_balance', { network: 'coston2', address: wallet });
    const symbol = Object.keys(balance).find((key) => /XRP$/.test(key));
    return BigInt((symbol ? balance[symbol]?.['raw'] : '0') as string);
  }

  /**
   * Finalize a Core Vault mint ourselves: every transaction is built by the
   * Flare MCP server and signed by the runtime under policy.
   */
  async function selfExecuteMint(xrplTxHash: string): Promise<void> {
    const prepared = await build('fdc_prepare_request', {
      network: 'coston2',
      attestationType: 'XRPPayment',
      transactionId: xrplTxHash,
    });
    const abiEncodedRequest = prepared['abiEncodedRequest'] as unknown as string;
    const request = await build('fdc_build_attestation_request', {
      network: 'coston2',
      abiEncodedRequest,
      from: wallet,
    });
    const requested = await runtime.execute((await runtime.actionFromTransaction(request)).action);
    expect(requested.status).toBe('confirmed');
    log('FDC attestation requested', { tx: requested.transactionHash });

    const deadline = Date.now() + 10 * 60_000;
    let proof: BuilderResult | undefined;
    while (Date.now() < deadline) {
      try {
        proof = await build('fdc_get_proof', {
          network: 'coston2',
          attestationType: 'XRPPayment',
          abiEncodedRequest,
          requestTxHash: requested.transactionHash,
        });
        if (proof['proof'] ?? proof['merkleProof']) break;
      } catch (error) {
        log('proof not ready', { error: String(error).slice(0, 160) });
      }
      await new Promise((resolve) => setTimeout(resolve, 20_000));
    }
    expect(proof).toBeDefined();
    const proofObject = (proof!['proof'] ?? proof) as unknown as Record<string, unknown>;

    const execute = await build('fassets_build_execute_minting', {
      network: 'coston2',
      proof: { merkleProof: proofObject['merkleProof'], data: proofObject['data'] },
      from: wallet,
    });
    const { action, target } = await runtime.actionFromTransaction(execute);
    log('execute minting', { target, signature: (action as { signature?: string }).signature });
    const executed = await runtime.execute(action);
    expect(executed.status).toBe('confirmed');
    log('mint executed', { tx: executed.transactionHash, explorer: executed.explorerUrl });
  }

  async function wrapped(): Promise<bigint> {
    const balance = await build('wnat_get_balance', { network: 'coston2', address: wallet });
    return BigInt(balance['wrapped']?.['raw'] as string);
  }

  beforeAll(async () => {
    wallet = privateKeyToAccount(privateKey as Hex).address;
    flare = new McpClient({ name: 'flare-agent-runtime-live', version: '0' });
    await flare.connect(new StreamableHTTPClientTransport(new URL(FLARE_MCP)));

    if (mintEnabled) {
      const faucet = new XrplClient(XRPL_TESTNET);
      await faucet.connect();
      const funded = await faucet.fundWallet();
      await faucet.disconnect();
      xrplSeed = funded.wallet.seed;
      log('funded XRPL testnet minter', { address: funded.wallet.address, xrp: funded.balance });
    }

    runtime = await createFlareAgentRuntime({
      network: 'coston2',
      logLevel: 'silent',
      store: { kind: 'sqlite', path: `.flare-agent/live-flare-mcp-${Date.now()}.db` },
      xrpl: { network: 'testnet' },
      evmSigner: new DevEvmSigner({ privateKey: privateKey as string }),
      ...(xrplSeed ? { xrplSigner: new DevXrplSigner({ seed: xrplSeed }) } : {}),
      // Testnet coins have no market price; pin them so limits read plainly.
      staticPrices: { 'coston2:native': '1', xrp: '1', 'xrpl:xrp': '1' },
      // The policy an owner would write for this pairing: protocol contracts by
      // registry name, deny everything else.
      policy: parsePolicy({
        agent: { name: 'live-flare-mcp' },
        networks: ['coston2'],
        spending: { perTransactionUsd: '25', dailyUsd: '50', perAsset: {} },
        contracts: {
          default: 'deny',
          allow: [
            { registry: 'WNat', methods: ['deposit()', 'withdraw(uint256)'] },
            {
              registry: 'RewardManager',
              methods: [
                'claim(address,address,uint24,bool,(bytes32[],(uint24,bytes20,uint120,uint8))[])',
              ],
            },
            // Self-executing a Core Vault mint: request the FDC proof, then
            // finalize with it.
            { registry: 'FdcHub', methods: ['requestAttestation(bytes)'] },
            {
              registry: ['AssetManagerFXRP', 'AssetManagerFTestXRP'],
              methods: [
                'executeDirectMinting((bytes32[],(bytes32,bytes32,uint64,uint64,(bytes32,address),(uint64,uint64,string,bytes32,bytes32,bytes32,int256,int256,int256,int256,bool,bytes,bool,uint256,uint8))))',
              ],
            },
          ],
          block: [],
          allowUndecodable: false,
        },
        xrpl: { enabled: true, maxAmountXrp: '25', allowedNetworks: ['testnet'] },
        approval: { requiredAboveUsd: '20', requireWhenUnpriced: true },
        simulation: { requireForEvmWrites: true, allowFailureOverride: false },
      }),
    });
    log('ready', { wallet, flareMcp: flare.getServerVersion() });
  }, 180_000);

  afterAll(async () => {
    await flare?.close();
    await runtime?.close();
  });

  it('wraps and unwraps C2FLR from Flare MCP builders, confirmed on chain', async () => {
    const amount = '0.01';
    const before = await wrapped();

    const wrap = await build('wnat_build_wrap', { network: 'coston2', amount, from: wallet });
    const preview = await runtime.actionFromTransaction(wrap['transaction']);
    expect(preview.target).toBe('WNat');
    expect((await runtime.evaluate(preview.action)).decision).toBe('ALLOW');
    const wrapped1 = await runtime.execute(preview.action);
    expect(wrapped1.status).toBe('confirmed');
    log('wrapped', { tx: wrapped1.transactionHash, explorer: wrapped1.explorerUrl });
    const afterWrap = await wrapped();
    expect(afterWrap - before).toBe(10_000_000_000_000_000n);

    const unwrap = await build('wnat_build_unwrap', { network: 'coston2', amount, from: wallet });
    const { action } = await runtime.actionFromTransaction(unwrap);
    const unwrapped = await runtime.execute(action);
    expect(unwrapped.status).toBe('confirmed');
    log('unwrapped', { tx: unwrapped.transactionHash });
    expect(await wrapped()).toBe(before);
  }, 240_000);

  it('refuses, without signing, a built claim that sends rewards to someone else', async () => {
    const claim = await build('rewards_build_claim', {
      network: 'coston2',
      from: wallet,
      rewardOwner: wallet,
      recipient: STRANGER,
    });
    const { action } = await runtime.actionFromTransaction(claim);
    const evaluation = await runtime.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/neither this agent's wallet/);
    log('claim to stranger denied', { reasons: evaluation.reasons });
  }, 120_000);

  it('refuses a built call the policy does not list', async () => {
    const undelegate = await build('delegation_build_undelegate_all', {
      network: 'coston2',
      from: wallet,
    });
    const { action } = await runtime.actionFromTransaction(undelegate);
    const evaluation = await runtime.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/undelegateAll\(\) is not allowed/);
  }, 120_000);

  (mintEnabled ? it : it.skip)(
    'mints FTestXRP through the Core Vault from a Flare MCP payment plan',
    async () => {
      // While FAssets is paused, the right outcome is a refusal before any XRP
      // leaves (Coston2 was under an emergency pause on 2026-11-26).
      const open = await runtime.fassets.assertMintingOpen().then(
        () => true,
        (error: unknown) => {
          log('FAssets paused; asserting the refusal instead of paying', { reason: String(error) });
          return false;
        },
      );
      if (!open) {
        const plan = await build('fassets_prepare_minting_payment', {
          network: 'coston2',
          recipient: wallet,
          netAmount: '10',
        });
        await expect(runtime.actionFromXrplPayment(plan)).rejects.toThrow(/pause/);
        return;
      }

      // A plan that mints to someone else is refused before anything is signed.
      const toStranger = await build('fassets_prepare_minting_payment', {
        network: 'coston2',
        recipient: STRANGER,
        netAmount: '10',
      });
      const strangerAction = await runtime.actionFromXrplPayment(toStranger);
      expect((await runtime.evaluate(strangerAction)).decision).toBe('DENY');

      const before = await fassetBalance().catch(() => 0n);

      const plan = await build('fassets_prepare_minting_payment', {
        network: 'coston2',
        recipient: wallet,
        netAmount: '10',
      });
      const action = await runtime.actionFromXrplPayment(plan);
      expect(action.directMinting?.recipient.toLowerCase()).toBe(wallet.toLowerCase());
      const paid = await runtime.execute(action);
      log('XRPL payment to the Core Vault', {
        hash: paid.transactionHash,
        status: paid.status,
        drops: action.amountDrops,
      });
      expect(paid.transactionHash).toBeTruthy();

      // An executor usually finalizes the mint on Flare. If none does in time,
      // finalize it ourselves through the same build-then-sign path.
      const deadline = Date.now() + EXECUTOR_WAIT_MS;
      let after = before;
      while (Date.now() < deadline) {
        after = await fassetBalance().catch(() => before);
        if (after > before) break;
        await new Promise((resolve) => setTimeout(resolve, 15_000));
      }
      if (after === before) {
        log('no executor finalized the mint; self-executing', { waitedMs: EXECUTOR_WAIT_MS });
        await selfExecuteMint(paid.transactionHash as string);
        after = await fassetBalance();
      }
      log('FTestXRP balance', { before: before.toString(), after: after.toString() });
      expect(after - before).toBe(10_000_000n);
    },
    30 * 60_000,
  );

  (executeTx ? it : it.skip)(
    'finalizes an earlier Core Vault payment by self-execution',
    async () => {
      const before = await fassetBalance();
      await selfExecuteMint(executeTx as string);
      const after = await fassetBalance();
      log('FTestXRP balance', { before: before.toString(), after: after.toString() });
      expect(after).toBeGreaterThan(before);
    },
    20 * 60_000,
  );
});
