/**
 * Live Smart Account memo instruction on Coston2, end to end (closes the I1
 * residual: "no live executor has accepted a memo from this runtime").
 *
 * Opt in with `LIVE_SMART_ACCOUNT_MEMO_TESTS=true`. Needs nothing but the XRPL
 * testnet faucet: the payment itself funds the smart account.
 *
 * The route is FAssets direct minting, read from the deployed contracts rather
 * than assumed. An XRPL payment to the AssetManager's direct-minting address,
 * with no destination tag and a first memo that is an `0xFF` instruction, mints
 * FXRP into the sender's personal account. `MemoInstructionsFacet` then decodes
 * the memo and calls the account with the user operation's `callData`.
 *
 * The user operation here is harmless and observable: the personal account
 * sends 1 UBA of its freshly minted FXRP to a sink address nobody else knows.
 * The test passes when the account's memo nonce has moved and the sink holds
 * exactly 1 UBA.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, encodeFunctionData, http, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Client, type Wallet } from 'xrpl';
import { parsePolicy } from '../../src/policy/schema.js';
import { DevXrplSigner } from '../../src/signers/xrpl-dev.js';
import { FLARE_NETWORKS } from '../../src/flare/chains.js';
import { ApprovalRequiredError } from '../../src/core/errors.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import type { Address } from '../../src/core/types.js';

const enabled = process.env['LIVE_SMART_ACCOUNT_MEMO_TESTS'] === 'true';
const suite = enabled ? describe : describe.skip;

const TESTNET = 'wss://s.altnet.rippletest.net:51233';
const TIMEOUT_MS = Number(process.env['LIVE_SMART_ACCOUNT_MEMO_TIMEOUT_MS'] ?? 60 * 60_000);

const PERSONAL_ACCOUNT_ABI = parseAbi([
  'struct Call { address target; uint256 value; bytes data; }',
  'function executeUserOp(Call[] calls) payable',
]);
const ERC20_ABI = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
]);
const ASSET_MANAGER_ABI = parseAbi([
  'function getDirectMintingExecutorFeeUBA() view returns (uint256)',
]);
const MEMO_FACET_ABI = parseAbi([
  'function getNonce(address personalAccount) view returns (uint256)',
]);

const log = (message: string, fields: Record<string, unknown> = {}): void => {
  process.stdout.write(`[smart-account-memo] ${message} ${JSON.stringify(fields)}\n`);
};

suite('live: Smart Account 0xFF memo instruction on Coston2', () => {
  let runtime: FlareAgentRuntime;
  let wallet: Wallet;
  const pub = createPublicClient({
    chain: FLARE_NETWORKS.coston2.chain,
    transport: http(FLARE_NETWORKS.coston2.defaultRpcUrl),
  });

  beforeAll(async () => {
    const faucet = new Client(TESTNET);
    await faucet.connect();
    wallet = (await faucet.fundWallet()).wallet;
    await faucet.disconnect();
    log('funded XRPL account', { address: wallet.address });
  }, 120_000);

  afterAll(async () => {
    await runtime?.close();
  });

  it(
    'executes a user operation carried inline in a direct-minting memo',
    async () => {
      const bootstrap = await createFlareAgentRuntime({
        network: 'coston2',
        logLevel: 'silent',
        store: { kind: 'memory' },
        policy: parsePolicy({ agent: { name: 'bootstrap' }, networks: ['coston2'] }),
      });
      const destination = await bootstrap.fassets.directMintingPaymentAddress();
      const settings = await bootstrap.fassets.getSettings();
      const controller = await bootstrap.smartAccounts.controllerAddress();
      const personalAccount = await bootstrap.smartAccounts.getPersonalAccount(wallet.address);
      await bootstrap.close();
      expect(destination, 'this AssetManager has no direct-minting address').toBeDefined();

      const nonce = (await pub.readContract({
        address: controller,
        abi: MEMO_FACET_ABI,
        functionName: 'getNonce',
        args: [personalAccount],
      })) as bigint;
      const executorFeeUBA = (await pub.readContract({
        address: settings.assetManager,
        abi: ASSET_MANAGER_ABI,
        functionName: 'getDirectMintingExecutorFeeUBA',
      })) as bigint;
      const sink: Address = privateKeyToAccount(generatePrivateKey()).address;
      log('target', {
        personalAccount,
        nonce: nonce.toString(),
        destination,
        executorFeeUBA: executorFeeUBA.toString(),
        sink,
      });

      runtime = await createFlareAgentRuntime({
        network: 'coston2',
        logLevel: 'silent',
        store: { kind: 'memory' },
        xrpl: { network: 'testnet' },
        xrplSigner: new DevXrplSigner({ seed: wallet.seed as string }),
        policy: parsePolicy({
          agent: { name: 'live-smart-account-memo' },
          networks: ['coston2'],
          xrpl: {
            enabled: true,
            maxAmountXrp: '20',
            allowedDestinations: [destination as string],
            allowedNetworks: ['testnet'],
          },
          // Instructions are off by default. On, policy decodes the operation's
          // calls and checks each one: the FXRP transfer below needs the token
          // and method listed and the sink on recipients.allow.
          smartAccounts: { allowInstructions: true },
          contracts: {
            default: 'deny',
            allow: [{ address: settings.fAsset, methods: ['transfer(address,uint256)'] }],
          },
          recipients: { default: 'deny', allow: [sink] },
        }),
      });

      const callData = encodeFunctionData({
        abi: PERSONAL_ACCOUNT_ABI,
        functionName: 'executeUserOp',
        args: [
          [
            {
              target: settings.fAsset,
              value: 0n,
              data: encodeFunctionData({
                abi: ERC20_ABI,
                functionName: 'transfer',
                args: [sink, 1n],
              }),
            },
          ],
        ],
      });

      const action = await runtime.smartAccounts.prepareInstruction({
        xrplAccount: wallet.address,
        xrplNetwork: 'testnet',
        destination: destination as string,
        amountDrops: '10000000',
        opcode: '0xFF',
        walletId: 0,
        executorFeeUBA,
        userOperation: {
          sender: personalAccount,
          nonce,
          initCode: '0x',
          callData,
          accountGasLimits: `0x${'00'.repeat(32)}`,
          preVerificationGas: 0n,
          gasFees: `0x${'00'.repeat(32)}`,
          paymasterAndData: '0x',
          signature: '0x',
        },
      });
      // Every instruction needs the owner, even one whose calls all pass.
      const raised = await runtime.execute(action).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(raised).toBeInstanceOf(ApprovalRequiredError);
      const approvalId = (raised as ApprovalRequiredError).approvalId;
      const pending = await runtime.owner.approvals.get(approvalId);
      expect(JSON.stringify(pending)).toMatch(/transfer\(address,uint256\)/);
      await runtime.owner.approvals.approve(approvalId, 'test-owner');
      const paid = await runtime.execute(action, { approvalId });
      expect(paid.status).toBe('confirmed');
      log('XRPL payment with 0xFF memo confirmed', {
        hash: paid.transactionHash,
        memoBytes: (action.memos?.[0]?.data.length ?? 0) / 2,
      });

      const started = Date.now();
      let after = nonce;
      let sinkBalance = 0n;
      while (Date.now() - started < TIMEOUT_MS) {
        after = (await pub.readContract({
          address: controller,
          abi: MEMO_FACET_ABI,
          functionName: 'getNonce',
          args: [personalAccount],
        })) as bigint;
        sinkBalance = (await pub.readContract({
          address: settings.fAsset,
          abi: ERC20_ABI,
          functionName: 'balanceOf',
          args: [sink],
        })) as bigint;
        if (after > nonce) break;
        await new Promise((resolve) => setTimeout(resolve, 20_000));
      }
      log('outcome', {
        nonceBefore: nonce.toString(),
        nonceAfter: after.toString(),
        sinkFxrpUBA: sinkBalance.toString(),
        waitedSeconds: Math.round((Date.now() - started) / 1000),
      });
      expect(after).toBe(nonce + 1n);
      expect(sinkBalance).toBe(1n);
    },
    TIMEOUT_MS + 300_000,
  );
});
