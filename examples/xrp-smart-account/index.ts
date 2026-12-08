/**
 * XRP authority.
 *
 * Demonstrates the prepare-only path: the agent reads live Smart Account and
 * FAssets state on Coston2, builds the exact XRPL transaction that would carry a
 * Smart Account instruction, runs it through policy, and stops. No XRPL signer
 * is needed and nothing is submitted.
 *
 * Run:  npm run example:xrp
 *
 * To exercise the signing path, set FLARE_AGENT_XRPL_SEED for a funded XRPL
 * testnet account and pass --submit. See docs/xrp-smart-accounts.md for what
 * still has to happen off-chain (the executor role) for minting to complete.
 */

import { createFlareAgentRuntime } from '../../src/runtime.js';
import { isRuntimeError } from '../../src/core/errors.js';
import { encodeFunctionData } from 'viem';
import { MEMO_OPCODE, PERSONAL_ACCOUNT_ABI } from '../../src/smart-accounts/index.js';

const SUBMIT = process.argv.includes('--submit');
const XRPL_ACCOUNT = process.env['EXAMPLE_XRPL_ACCOUNT'] ?? 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';

async function main(): Promise<void> {
  const runtime = await createFlareAgentRuntime({
    network: 'coston2',
    policy: './examples/xrp-smart-account/policy.yaml',
    store: { kind: 'memory' },
    logLevel: 'warn',
    xrpl: { network: 'testnet' },
  });

  try {
    console.log('--- 1. Smart Account state (live Coston2 read) ---');
    const state = await runtime.smartAccounts.lookup(XRPL_ACCOUNT);
    console.log({
      xrplAccount: state.xrplAccount,
      personalAccount: state.personalAccount,
      deployed: state.deployed,
      masterAccountController: state.masterAccountController,
      fXrpBalance: state.fXrp.balance,
      nonce: state.nonce,
      executor: state.executor,
      directMintingAddress: state.directMintingAddress,
    });

    console.log('\n--- 2. FAssets state (live Coston2 read) ---');
    const settings = await runtime.fassets.getSettings();
    console.log({
      assetManager: settings.assetManager,
      fAsset: settings.fAsset,
      lotSizeUBA: settings.lotSizeUBA,
      lotSizeXrp: settings.lotSizeFormatted,
      mintingPaused: settings.mintingPaused,
    });

    const agents = await runtime.fassets.availableAgents(0n, 3n);
    console.log(
      `${agents.length} agent(s) currently available; cheapest fee ${agents[0]?.feeBIPS ?? '-'} BIPS`,
    );

    console.log('\n--- 3. prepare an FXRP collateral reservation on Flare ---');
    const reserve = await runtime.fassets.prepareReserveCollateral({ lots: 1n });
    const reserveEvaluation = await runtime.evaluate(reserve);
    console.log({
      function: reserve.signature,
      assetManager: reserve.assetManager,
      agentVault: reserve.agentVault,
      lots: reserve.lots,
      fxrpBaseUnits: reserve.amount,
      reservationFeeWei: reserve.value,
      decision: reserveEvaluation.decision,
      reasons: reserveEvaluation.reasons,
    });

    console.log('\n--- 4. prepare a Smart Account instruction carried by an XRPL payment ---');
    // Policy needs the full operation, never a bare hash: it decodes the
    // executeUserOp batch and checks every call. This stand-in batch is empty;
    // a real instruction lists the Flare calls to make.
    const instruction = await runtime.smartAccounts.prepareInstruction({
      xrplAccount: XRPL_ACCOUNT,
      xrplNetwork: 'testnet',
      amountDrops: '10000000', // 10 XRP
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
      // Stand-ins; use the originating wallet's id and the executor's quoted fee.
      walletId: 0,
      executorFeeUBA: 0n,
      userOperation: {
        sender: state.personalAccount,
        nonce: BigInt(state.nonce),
        initCode: '0x',
        callData: encodeFunctionData({
          abi: PERSONAL_ACCOUNT_ABI,
          functionName: 'executeUserOp',
          args: [[]],
        }),
        accountGasLimits: `0x${'00'.repeat(32)}`,
        preVerificationGas: 100_000n,
        gasFees: `0x${'00'.repeat(32)}`,
        paymasterAndData: '0x',
        signature: '0x',
      },
    });

    console.log({
      destination: instruction.destination,
      amountDrops: instruction.amountDrops,
      memo: instruction.memos?.[0]?.data.slice(0, 18) + '…',
      opcode: instruction.smartAccountInstruction?.opcode,
      userOperationHash: instruction.smartAccountInstruction?.userOperationHash,
    });

    console.log('\n--- 5. policy evaluates the XRP movement ---');
    const prepared = await runtime.prepareXrplPayment(instruction);
    console.log({
      decision: prepared.evaluation.decision,
      riskClass: prepared.evaluation.riskClass,
      xrpDrops: prepared.evaluation.assetAmount,
      usd: prepared.evaluation.usdAmount,
      reasons: prepared.evaluation.reasons,
      approvalReasons: prepared.evaluation.approvalReasons,
      feeDrops: prepared.fee,
      actionHash: prepared.actionHash,
    });
    console.log('\nUnsigned transaction ready for an external wallet:');
    console.log(prepared.transaction);

    if (!SUBMIT) {
      console.log(
        '\nPrepare-only run complete. Nothing was signed or submitted.\n' +
          'Pass --submit with FLARE_AGENT_XRPL_SEED set to sign and submit on XRPL testnet.',
      );
      return;
    }

    if (!runtime.wallet.hasXrplSigner()) {
      console.log('\n--submit was passed but no XRPL signer is configured. Stopping.');
      return;
    }

    console.log('\n--- 6. sign and submit (policy runs first) ---');
    const result = await runtime.execute(instruction, { idempotencyKey: `sa-${Date.now()}` });
    console.log(result);
  } catch (error) {
    if (isRuntimeError(error)) {
      console.error('\nRuntime stopped:', error.code, '-', error.message);
      console.error('recommended next action:', error.recommendedNextAction);
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    await runtime.close();
  }
}

await main();
