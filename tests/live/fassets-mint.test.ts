/**
 * Live FXRP mint on Coston2 and the XRPL testnet, end to end (closes I2).
 *
 * Opt in with `LIVE_FASSETS_MINT_TESTS=true`. This reserves collateral for one
 * lot on Coston2, pays the agent on the XRPL testnet from a faucet-funded
 * account, and waits for FXRP to arrive. Every step goes through the runtime:
 * policy, reservation, signing, broadcast and settlement.
 *
 * Funding: `FLARE_AGENT_EVM_PRIVATE_KEY` must hold about 2.1 C2FLR for the
 * collateral reservation fee plus gas. The public test key in
 * flare-foundation/flare-hardhat-starter's `.env.example` works when funded.
 * XRP comes from the testnet faucet, so nothing else is needed.
 *
 * The minter never submits an FDC proof here: the agent's own bot sees the
 * payment and executes the minting. If FXRP has not arrived within
 * `LIVE_FASSETS_MINT_TIMEOUT_MS` (default 60 minutes; the first real run took 30) the test fails and
 * prints the reservation so it can be followed up by hand.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, formatEther, http, pad, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Client, type Wallet } from 'xrpl';
import { parsePolicy } from '../../src/policy/schema.js';
import { DevEvmSigner } from '../../src/signers/evm-dev.js';
import { DevXrplSigner } from '../../src/signers/xrpl-dev.js';
import { FLARE_NETWORKS } from '../../src/flare/chains.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import type { Address, Hex } from '../../src/core/types.js';

const privateKey = process.env['FLARE_AGENT_EVM_PRIVATE_KEY'] as Hex | undefined;
const enabled = process.env['LIVE_FASSETS_MINT_TESTS'] === 'true' && Boolean(privateKey);
const suite = enabled ? describe : describe.skip;

const TESTNET = 'wss://s.altnet.rippletest.net:51233';
const MINT_TIMEOUT_MS = Number(process.env['LIVE_FASSETS_MINT_TIMEOUT_MS'] ?? 60 * 60_000);
const ERC20 = parseAbi(['function balanceOf(address owner) view returns (uint256)']);
/** Matches the `ACTIVE` status of `collateralReservationInfo`. */
const CR_STATUS_ACTIVE = 0;

const log = (message: string, fields: Record<string, unknown> = {}): void => {
  process.stdout.write(`[fassets-mint] ${message} ${JSON.stringify(fields)}\n`);
};

suite('live: FXRP mint on Coston2', () => {
  let runtime: FlareAgentRuntime;
  let minter: Address;
  let xrplWallet: Wallet;
  const pub = createPublicClient({
    chain: FLARE_NETWORKS.coston2.chain,
    transport: http(FLARE_NETWORKS.coston2.defaultRpcUrl),
  });

  beforeAll(async () => {
    minter = privateKeyToAccount(privateKey as Hex).address;
    const balance = await pub.getBalance({ address: minter });
    if (balance < 2_200_000_000_000_000_000n) {
      throw new Error(
        `Coston2 account ${minter} holds ${formatEther(balance)} C2FLR; one lot needs about 2.1 plus gas.`,
      );
    }

    const faucet = new Client(TESTNET);
    await faucet.connect();
    xrplWallet = (await faucet.fundWallet()).wallet;
    await faucet.disconnect();
    log('funded XRPL minter', { address: xrplWallet.address });

    runtime = await createFlareAgentRuntime({
      network: 'coston2',
      logLevel: 'silent',
      store: { kind: 'sqlite', path: `.flare-agent/live-fassets-mint-${Date.now()}.db` },
      xrpl: { network: 'testnet' },
      evmSigner: new DevEvmSigner({ privateKey: privateKey as string }),
      xrplSigner: new DevXrplSigner({ seed: xrplWallet.seed as string }),
      // C2FLR and testnet XRP have no market price; pin both so limits read plainly.
      staticPrices: { 'coston2:native': '1', xrp: '1', 'xrpl:xrp': '1' },
      policy: parsePolicy({
        agent: { name: 'live-fassets-mint' },
        networks: ['coston2'],
        spending: { perTransactionUsd: '50', dailyUsd: '100', perAsset: {} },
        contracts: { default: 'allow', allow: [], block: [], allowUndecodable: false },
        xrpl: {
          enabled: true,
          maxAmountXrp: '50',
          allowedNetworks: ['testnet'],
        },
        simulation: { requireForEvmWrites: true, allowFailureOverride: false },
      }),
    });
  }, 120_000);

  afterAll(async () => {
    await runtime?.close();
  });

  it(
    'reserves one lot, pays the agent on XRPL, and receives FXRP',
    async () => {
      const settings = await runtime.fassets.getSettings();
      expect(settings.mintingPaused).toBe(false);
      const fxrpBefore = (await pub.readContract({
        address: settings.fAsset,
        abi: ERC20,
        functionName: 'balanceOf',
        args: [minter],
      })) as bigint;

      // Step 1: reserve collateral, through policy, simulation and the signer.
      const reserve = await runtime.fassets.prepareReserveCollateral({ lots: 1n });
      const reserved = await runtime.execute(reserve);
      expect(reserved.status).toBe('confirmed');
      log('collateral reserved', {
        transactionHash: reserved.transactionHash,
        agentVault: reserve.agentVault,
        feeWei: reserve.value,
      });

      // The reservation id is the third indexed topic of the AssetManager event
      // whose second indexed topic is the minter.
      const receipt = await pub.getTransactionReceipt({ hash: reserved.transactionHash as Hex });
      const minterTopic = pad(minter.toLowerCase() as Hex, { size: 32 });
      const event = receipt.logs.find(
        (entry) =>
          entry.address.toLowerCase() === settings.assetManager.toLowerCase() &&
          entry.topics.length === 4 &&
          entry.topics[2]?.toLowerCase() === minterTopic.toLowerCase(),
      );
      expect(event, 'no CollateralReserved event for this minter').toBeDefined();
      const reservationId = BigInt(event?.topics[3] as Hex);
      const info = await runtime.fassets.collateralReservationInfo(reservationId);
      expect(info.minter.toLowerCase()).toBe(minter.toLowerCase());
      expect(info.status).toBe(CR_STATUS_ACTIVE);
      log('reservation', {
        reservationId: reservationId.toString(),
        paymentAddress: info.paymentAddress,
        valueUBA: info.valueUBA,
        mintingFeeUBA: info.mintingFeeUBA,
        lastUnderlyingTimestamp: info.lastUnderlyingTimestamp,
      });

      // Step 2: the XRPL payment, with the payment reference in the memo.
      const payment = await runtime.fassets.prepareMintingPayment({
        collateralReservationId: reservationId,
        account: xrplWallet.address,
        xrplNetwork: 'testnet',
      });
      const paid = await runtime.execute(payment);
      expect(paid.status).toBe('confirmed');
      log('agent paid on XRPL', { hash: paid.transactionHash, drops: payment.amountDrops });

      // Step 3: the agent's bot proves the payment and executes the minting.
      const expected = BigInt(info.valueUBA);
      const started = Date.now();
      let fxrpAfter = fxrpBefore;
      while (Date.now() - started < MINT_TIMEOUT_MS) {
        fxrpAfter = (await pub.readContract({
          address: settings.fAsset,
          abi: ERC20,
          functionName: 'balanceOf',
          args: [minter],
        })) as bigint;
        if (fxrpAfter - fxrpBefore >= expected) break;
        await new Promise((resolve) => setTimeout(resolve, 15_000));
      }
      const status = (await runtime.fassets.collateralReservationInfo(reservationId)).status;
      log('mint outcome', {
        reservationId: reservationId.toString(),
        fxrpReceivedUBA: (fxrpAfter - fxrpBefore).toString(),
        expectedUBA: expected.toString(),
        reservationStatus: status,
        waitedSeconds: Math.round((Date.now() - started) / 1000),
      });
      expect(fxrpAfter - fxrpBefore).toBe(expected);
    },
    MINT_TIMEOUT_MS + 180_000,
  );
});
