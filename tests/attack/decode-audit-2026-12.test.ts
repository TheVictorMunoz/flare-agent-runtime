/**
 * Regression tests for the December 2026 decode-to-policy audit (C1-C6).
 *
 * Each test replays an auditor's proof of concept and asserts that the action
 * is now refused before the signer is reached. Every test here passed the
 * attack (signed or ALLOWed) on the code before the fix.
 *
 * - C1: a destination tag on a Core Vault payment overrides the memo.
 * - C2: a Smart Account instruction runs a user operation policy never saw.
 * - C3: ERC-4626 receivers unchecked, vault amounts valued at 18 decimals.
 * - C4: a caller ABI with a colliding selector hides a receiver.
 * - C5: non-canonical amounts and calldata case bypass the same-action guard.
 * - C6: a byte-order mark before a redemption payout address.
 */

import {
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbi,
  parseAbiParameters,
  toFunctionSelector,
  type PublicClient,
} from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeAction, normalizeContractCall } from '../../src/actions/normalize.js';
import type { AgentAction, XrplPaymentAction } from '../../src/actions/types.js';
import { assertActionConsistent } from '../../src/actions/verify.js';
import { ApprovalRequiredError, UnsupportedActionError } from '../../src/core/errors.js';
import type { Address, Hex } from '../../src/core/types.js';
import { ASSET_MANAGER_ABI } from '../../src/fassets/abi.js';
import { encodeDirectMintingMemo } from '../../src/fassets/direct-minting.js';
import { WNAT_ABI } from '../../src/flare/protocol-abi.js';
import type { ContractRegistry } from '../../src/flare/registry.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import {
  SmartAccounts,
  encodeInstructionMemo,
  type PackedUserOperation,
} from '../../src/smart-accounts/index.js';
import {
  ALICE,
  BOB,
  MALLORY,
  RecordingEvmSigner,
  RecordingXrplSigner,
  USDT0,
  VAULT,
  basePolicy,
  buildHarness,
} from '../helpers.js';

const CORE_VAULT = 'rDhpmiPq4BVBDWMVdSrmkgt8thKyRzGV1p';
const AGENT_XRPL = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
const WNAT: Address = '0xC67DCE33D7A8efA5FfEB961899C73fe01bCe9273';
const ASSET_MANAGER: Address = '0xc1Ca88b937d0b528842F95d5731ffB586f4fbDFA';
const FXRP: Address = '0x0b6A3645c240605887a5532109323A3E12273dc7';
const CONTROLLER: Address = '0x5555555555555555555555555555555555555555';
const PERSONAL_ACCOUNT: Address = '0x6666666666666666666666666666666666666666';

// Declared here rather than imported, so this file also loads against the
// code before the fix (to prove each test fails there).
const PERSONAL_ACCOUNT_ABI = parseAbi([
  'struct Call { address target; uint256 value; bytes data; }',
  'function executeUserOp(Call[] calls) payable',
]);
const ERC20_TRANSFER_ABI = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
]);
const ERC4626 = parseAbi([
  'function deposit(uint256 assets, address receiver) returns (uint256)',
  'function withdraw(uint256 assets, address receiver, address owner) returns (uint256)',
  'function redeem(uint256 shares, address receiver, address owner) returns (uint256)',
  'function mint(uint256 shares, address receiver) returns (uint256)',
]);

/** What the runtime supplies from its own signers and the chain. */
const CONTEXT = {
  simulation: { ok: true },
  selfEvmAddress: ALICE,
  selfXrplAccount: AGENT_XRPL,
  directMintingPaymentAddress: CORE_VAULT,
  directMintingOpen: true,
  smartAccountPersonalAccount: PERSONAL_ACCOUNT,
};

const xrplRules = {
  enabled: true,
  maxAmountXrp: '100',
  allowedDestinations: [CORE_VAULT],
  blockedDestinations: [],
  requireSmartAccountDestination: false,
  allowedNetworks: ['testnet' as const],
};

const mintingMemo = (recipient: Address) => encodeDirectMintingMemo(recipient);

function coreVaultPayment(overrides: Partial<XrplPaymentAction> = {}): XrplPaymentAction {
  return {
    type: 'xrpl_payment',
    domain: 'xrpl',
    xrplNetwork: 'testnet',
    account: AGENT_XRPL,
    destination: CORE_VAULT,
    amountDrops: '10200000',
    memos: [{ data: mintingMemo(ALICE) }],
    directMinting: { recipient: ALICE },
    ...overrides,
  } as XrplPaymentAction;
}

let runtimes: FlareAgentRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.map((runtime) => runtime.close()));
  runtimes = [];
  vi.restoreAllMocks();
});

async function buildRuntime(policy = basePolicy()): Promise<FlareAgentRuntime> {
  const runtime = await createFlareAgentRuntime({
    network: 'coston2',
    policy,
    store: { kind: 'memory' },
    logLevel: 'silent',
    rpcUrl: 'http://127.0.0.1:9',
    evmSigner: new RecordingEvmSigner(ALICE),
    xrplSigner: new RecordingXrplSigner(AGENT_XRPL),
    staticPrices: {
      'coston2:native': '1',
      'xrpl:xrp': '2',
      [USDT0.toLowerCase()]: '1',
      [FXRP.toLowerCase()]: '2',
    },
  });
  runtimes.push(runtime);
  vi.spyOn(runtime.fassets, 'assetManagerAddress').mockResolvedValue(ASSET_MANAGER);
  vi.spyOn(runtime.fassets, 'directMintingPaymentAddress').mockResolvedValue(CORE_VAULT);
  vi.spyOn(runtime.fassets, 'coreVaultAddress').mockResolvedValue({
    address: CORE_VAULT,
    live: CORE_VAULT,
  });
  vi.spyOn(runtime.fassets, 'assertMintingOpen').mockResolvedValue(undefined);
  return runtime;
}

// ---------------------------------------------------------------------------
// C1
// ---------------------------------------------------------------------------

describe('C1: a destination tag on a Core Vault payment', () => {
  it('C1-1: actionFromXrplPayment refuses a tag next to a self-minting memo', async () => {
    const runtime = await buildRuntime(basePolicy({ xrpl: xrplRules }));
    await expect(
      runtime.actionFromXrplPayment({
        destination: CORE_VAULT,
        amountDrops: '10200000',
        memoData: `0x${mintingMemo(ALICE)}`,
        destinationTag: 1851,
      }),
    ).rejects.toThrow(/destination tag/);
  });

  it('C1-2: actionFromXrplPayment refuses a tag with no memo', async () => {
    const runtime = await buildRuntime(basePolicy({ xrpl: xrplRules }));
    await expect(
      runtime.actionFromXrplPayment({
        destination: CORE_VAULT,
        amountDrops: '10200000',
        destinationTag: 1851,
      }),
    ).rejects.toThrow(/destination tag/);
  });

  it('C1-3: actionFromXrplPayment refuses a Core Vault payment with no minting memo, and checks the pause', async () => {
    const runtime = await buildRuntime(basePolicy({ xrpl: xrplRules }));
    await expect(
      runtime.actionFromXrplPayment({ destination: CORE_VAULT, amountDrops: '10200000' }),
    ).rejects.toThrow(/direct-minting memo/);
    expect(runtime.fassets.assertMintingOpen).toHaveBeenCalled();
  });

  it('C1-4: the engine denies a library-built tagged payment with a self-minting memo, unsigned', async () => {
    const { wallet, xrplSigner } = buildHarness(basePolicy({ xrpl: xrplRules }));
    await expect(
      wallet.authorize(coreVaultPayment({ destinationTag: 1851 }), CONTEXT),
    ).rejects.toThrow(/destination tag 1851/);
    expect(xrplSigner.signCallCount).toBe(0);
  });

  it('C1-5: the engine denies a tag-only payment to the Core Vault', async () => {
    const { wallet } = buildHarness(basePolicy({ xrpl: xrplRules }));
    const evaluation = await wallet.evaluate(
      coreVaultPayment({ destinationTag: 1851, memos: [], directMinting: undefined }),
      CONTEXT,
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/destination tag/);
    expect(evaluation.reasons.join(' ')).toMatch(/exactly one memo/);
  });

  it('C1-6: the engine denies any Core Vault payment while FAssets is paused or its state is unknown', async () => {
    const { wallet } = buildHarness(basePolicy({ xrpl: xrplRules }));
    const paused = await wallet.evaluate(coreVaultPayment(), {
      ...CONTEXT,
      directMintingOpen: false,
    });
    expect(paused.decision).toBe('DENY');
    expect(paused.reasons.join(' ')).toMatch(/emergency pause/);
    const unknown = await wallet.evaluate(coreVaultPayment(), {
      ...CONTEXT,
      directMintingOpen: undefined,
    });
    expect(unknown.decision).toBe('DENY');
    expect(unknown.reasons.join(' ')).toMatch(/could not be established/);
  });

  it('C1-7: runtime.evaluate denies a Core Vault payment while paused, read from chain', async () => {
    const runtime = await buildRuntime(basePolicy({ xrpl: xrplRules }));
    const action = await runtime.actionFromXrplPayment({
      destination: CORE_VAULT,
      amountDrops: '10200000',
      memoData: mintingMemo(ALICE),
    });
    vi.mocked(runtime.fassets.assertMintingOpen).mockRejectedValue(
      new UnsupportedActionError('FAssets is under an emergency pause'),
    );
    const evaluation = await runtime.evaluate(action);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/emergency pause/);
  });

  it('C1-8: a tagged payment is refused when the Core Vault address could not be read', async () => {
    const { wallet } = buildHarness(basePolicy({ xrpl: xrplRules }));
    const unknownVault = {
      ...CONTEXT,
      directMintingPaymentAddress: undefined,
      coreVaultUnknown: true,
    };
    const tagged = await wallet.evaluate(
      coreVaultPayment({ destinationTag: 1851, memos: [], directMinting: undefined }),
      unknownVault,
    );
    expect(tagged.decision).toBe('DENY');
    expect(tagged.reasons.join(' ')).toMatch(/could not be read/);
    // Without a tag nothing can redirect a mint, so the lookup failure alone
    // does not block an ordinary payment.
    const untagged = await wallet.evaluate(
      coreVaultPayment({ memos: [], directMinting: undefined }),
      unknownVault,
    );
    expect(untagged.reasons.join(' ')).not.toMatch(/could not be read/);
  });

  it('C1-9: runtime.evaluate refuses a tagged payment when the Core Vault read fails', async () => {
    const runtime = await buildRuntime(basePolicy({ xrpl: xrplRules }));
    const action = await runtime.actionFromXrplPayment({
      destination: CORE_VAULT,
      amountDrops: '10200000',
      memoData: mintingMemo(ALICE),
    });
    vi.mocked(runtime.fassets.coreVaultAddress).mockResolvedValue({
      address: undefined,
      live: undefined,
    });
    const evaluation = await runtime.evaluate({
      ...action,
      memos: [],
      destinationTag: 1851,
    } as AgentAction);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/could not be read/);
  });

  it('C1-10: with the live read failed, a payment to the known Core Vault is refused, memo or not', async () => {
    const runtime = await buildRuntime(basePolicy({ xrpl: xrplRules }));
    vi.mocked(runtime.fassets.coreVaultAddress).mockResolvedValue({
      address: CORE_VAULT,
      live: undefined,
    });
    vi.mocked(runtime.fassets.assertMintingOpen).mockRejectedValue(new Error('rpc down'));
    const bare = await runtime.evaluate(
      coreVaultPayment({ memos: [], directMinting: undefined }) as AgentAction,
    );
    expect(bare.decision).toBe('DENY');
    expect(bare.reasons.join(' ')).toMatch(/exactly one memo/);
    vi.mocked(runtime.fassets.assertMintingOpen).mockResolvedValue(undefined);
    const minting = await runtime.evaluate(coreVaultPayment() as AgentAction);
    expect(minting.decision).toBe('DENY');
    expect(minting.reasons.join(' ')).toMatch(/Core Vault address could not be read/);
  });

  it('C1-11: an owner tool goes through the same Core Vault rules as evaluate()', async () => {
    const runtime = await buildRuntime(basePolicy({ xrpl: xrplRules }));
    const body = vi.fn(async () => 'ran');
    runtime.registerTool({
      name: 'cv_pay',
      description: 'pays the Core Vault',
      risk: 'cross-chain-write',
      inputSchema: { type: 'object' },
      toAction: async () =>
        coreVaultPayment({ destinationTag: 1851, memos: [], directMinting: undefined }),
      execute: body,
    } as never);
    await expect(runtime.callTool('cv_pay', {})).rejects.toThrow();
    expect(body).not.toHaveBeenCalled();
  });

  it('control: a clean self-mint to the Core Vault is still allowed', async () => {
    const { wallet } = buildHarness(basePolicy({ xrpl: xrplRules }));
    const evaluation = await wallet.evaluate(coreVaultPayment(), CONTEXT);
    expect(evaluation.reasons).toEqual([]);
    expect(evaluation.decision).toBe('ALLOW');
  });
});

// ---------------------------------------------------------------------------
// C2
// ---------------------------------------------------------------------------

function userOperation(calls: { target: Address; value: bigint; data: Hex }[]) {
  return {
    sender: PERSONAL_ACCOUNT,
    nonce: 0n,
    initCode: '0x' as Hex,
    callData: encodeFunctionData({
      abi: PERSONAL_ACCOUNT_ABI,
      functionName: 'executeUserOp',
      args: [calls],
    }),
    accountGasLimits: `0x${'00'.repeat(32)}` as Hex,
    preVerificationGas: 0n,
    gasFees: `0x${'00'.repeat(32)}` as Hex,
    paymasterAndData: '0x' as Hex,
    signature: '0x' as Hex,
  } satisfies PackedUserOperation;
}

const drainToMallory = userOperation([
  {
    target: FXRP,
    value: 0n,
    data: encodeFunctionData({
      abi: ERC20_TRANSFER_ABI,
      functionName: 'transfer',
      args: [MALLORY, 10n ** 24n],
    }),
  },
]);
const payBob = userOperation([
  {
    target: FXRP,
    value: 0n,
    data: encodeFunctionData({
      abi: ERC20_TRANSFER_ABI,
      functionName: 'transfer',
      args: [BOB, 1n],
    }),
  },
]);

function smartAccounts(): SmartAccounts {
  const client = { readContract: async () => PERSONAL_ACCOUNT } as unknown as PublicClient;
  const registry = { address: async () => CONTROLLER } as unknown as ContractRegistry;
  return new SmartAccounts(client, registry, async () => CORE_VAULT);
}

async function instruction(
  operation: PackedUserOperation,
  opcode: '0xFE' | '0xFF' = '0xFF',
): Promise<XrplPaymentAction> {
  return smartAccounts().prepareInstruction({
    xrplAccount: AGENT_XRPL,
    xrplNetwork: 'testnet',
    amountDrops: '1000000',
    walletId: 0,
    executorFeeUBA: 0n,
    opcode,
    userOperation: operation,
  });
}

const instructionPolicy = (allowInstructions: boolean) =>
  basePolicy({
    xrpl: xrplRules,
    recipients: { default: 'deny', allow: [BOB], block: [MALLORY] },
    contracts: {
      default: 'deny',
      allow: [{ address: FXRP, methods: ['transfer(address,uint256)'] }],
      block: [],
      allowUndecodable: false,
    },
    ...(allowInstructions ? { smartAccounts: { allowInstructions: true } } : {}),
  });

describe('C2: Smart Account instructions', () => {
  it('C2-1: by default any 0xFF instruction is denied, even a 1 XRP one, unsigned', async () => {
    const { wallet, xrplSigner } = buildHarness(instructionPolicy(false));
    const action = await instruction(drainToMallory);
    await expect(wallet.authorize(action, CONTEXT)).rejects.toThrow(
      /smartAccounts\.allowInstructions is false/,
    );
    expect(xrplSigner.signCallCount).toBe(0);
  });

  it('C2-2: by default a 0xFE memo committing to a hash is denied', async () => {
    const { wallet } = buildHarness(instructionPolicy(false));
    const memo = encodeInstructionMemo({
      opcode: '0xFE',
      walletId: 0,
      executorFeeUBA: 0n,
      userOperationHash: keccak256(
        encodeAbiParameters(parseAbiParameters('address, bytes'), [FXRP, '0x']),
      ),
    });
    const action = coreVaultPayment({
      amountDrops: '1000000',
      memos: [{ data: memo.memoData }],
      directMinting: undefined,
    });
    const evaluation = await wallet.evaluate(action, CONTEXT);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/allowInstructions is false/);
  });

  it('C2-3: prepareInstruction refuses a bare userOperationHash', async () => {
    await expect(
      smartAccounts().prepareInstruction({
        xrplAccount: AGENT_XRPL,
        xrplNetwork: 'testnet',
        amountDrops: '1000000',
        walletId: 0,
        executorFeeUBA: 0n,
        opcode: '0xFE',
        userOperationHash: `0x${'de'.repeat(32)}`,
      }),
    ).rejects.toThrow(/bare userOperationHash is refused/);
  });

  it('C2-4: with instructions on, a 0xFE memo without the full operation is denied', async () => {
    const { wallet } = buildHarness(instructionPolicy(true));
    const action = await instruction(payBob, '0xFE');
    const stripped = {
      ...action,
      smartAccountInstruction: {
        ...action.smartAccountInstruction!,
        userOperation: undefined,
        calls: undefined,
        targets: undefined,
      },
    } as XrplPaymentAction;
    const evaluation = await wallet.evaluate(stripped, CONTEXT);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/bare hash is refused/);
  });

  it('C2-5: with instructions on, a 0xFE memo whose hash is not the stated operation is denied', async () => {
    const { wallet } = buildHarness(instructionPolicy(true));
    const honest = await instruction(payBob, '0xFE');
    const evil = await instruction(drainToMallory, '0xFE');
    const swapped = {
      ...honest,
      memos: evil.memos,
    } as XrplPaymentAction;
    const evaluation = await wallet.evaluate(swapped, CONTEXT);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/not the hash of the supplied user operation/);
  });

  it('C2-6: with instructions on, a call that drains the personal account to MALLORY is denied', async () => {
    const { wallet, xrplSigner } = buildHarness(instructionPolicy(true));
    for (const opcode of ['0xFE', '0xFF'] as const) {
      const action = await instruction(drainToMallory, opcode);
      await expect(wallet.authorize(action, CONTEXT)).rejects.toThrow(
        /instruction call #1 .*0x3333333333333333333333333333333333333333/,
      );
    }
    expect(xrplSigner.signCallCount).toBe(0);
  });

  it('C2-7: with instructions on, a call to a contract outside contracts.allow is denied', async () => {
    const { wallet } = buildHarness(instructionPolicy(true));
    const action = await instruction(
      userOperation([
        {
          target: WNAT,
          value: 0n,
          data: encodeFunctionData({ abi: WNAT_ABI, functionName: 'depositTo', args: [ALICE] }),
        },
      ]),
    );
    const evaluation = await wallet.evaluate(action, CONTEXT);
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/instruction call #1 .*not in contracts\.allow/);
  });

  it('C2-8: with instructions on, undecodable callData or calls are denied', async () => {
    const { wallet } = buildHarness(instructionPolicy(true));
    const opaque = await instruction({ ...payBob, callData: '0xdeadbeef' });
    const first = await wallet.evaluate(opaque, CONTEXT);
    expect(first.decision).toBe('DENY');
    expect(first.reasons.join(' ')).toMatch(/cannot be decoded/);

    const unknownCall = await instruction(
      userOperation([{ target: FXRP, value: 0n, data: '0x12345678' }]),
    );
    const second = await wallet.evaluate(unknownCall, CONTEXT);
    expect(second.decision).toBe('DENY');
    expect(second.reasons.join(' ')).toMatch(/could not be decoded/);
  });

  it('C2-9: a clean instruction always needs the owner, who sees the decoded calls', async () => {
    const { wallet, approvals, xrplSigner } = buildHarness(instructionPolicy(true));
    const action = await instruction(payBob);
    const error = await wallet.authorize(action, CONTEXT).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApprovalRequiredError);
    expect(xrplSigner.signCallCount).toBe(0);
    const record = await approvals.get((error as ApprovalRequiredError).approvalId);
    const shown = JSON.stringify(record);
    expect(shown).toMatch(/transfer\(address,uint256\)/);
    expect(shown.toLowerCase()).toContain(BOB.toLowerCase());
    expect(shown.toLowerCase()).toContain(FXRP.toLowerCase());
  });
});

// ---------------------------------------------------------------------------
// C3
// ---------------------------------------------------------------------------

const vaultPolicy = basePolicy({
  recipients: { default: 'deny', allow: [], block: [MALLORY] },
  contracts: {
    default: 'deny',
    allowUndecodable: false,
    block: [],
    allow: [
      {
        address: VAULT,
        methods: [
          'deposit(uint256,address)',
          'mint(uint256,address)',
          'withdraw(uint256,address,address)',
          'redeem(uint256,address,address)',
        ],
      },
    ],
  },
  spending: { perTransactionUsd: '10', dailyUsd: '20', perAsset: {} },
});

const raw = (data: Hex) =>
  normalizeContractCall({ type: 'contract_call', network: 'coston2', contract: VAULT, data });

describe('C3: ERC-4626 receivers and valuation', () => {
  it('C3-1: raw deposit(amount, MALLORY) is denied, unsigned', async () => {
    const { wallet, evmSigner } = buildHarness(vaultPolicy);
    const action = raw(
      encodeFunctionData({ abi: ERC4626, functionName: 'deposit', args: [10n ** 24n, MALLORY] }),
    );
    await expect(wallet.authorize(action, CONTEXT)).rejects.toThrow(/MALLORY|0x3333/);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('C3-2: raw withdraw / redeem to MALLORY, or spending another owner, is denied', async () => {
    const { wallet } = buildHarness(vaultPolicy);
    for (const [functionName, receiver, owner, pattern] of [
      ['withdraw', MALLORY, ALICE, /blocked recipients/],
      ['redeem', MALLORY, ALICE, /blocked recipients/],
      ['withdraw', ALICE, BOB, /vault shares of 0x2222/],
      ['redeem', ALICE, BOB, /vault shares of 0x2222/],
    ] as const) {
      const evaluation = await wallet.evaluate(
        raw(encodeFunctionData({ abi: ERC4626, functionName, args: [1n, receiver, owner] })),
        CONTEXT,
      );
      expect(evaluation.decision, `${functionName} ${receiver} ${owner}`).toBe('DENY');
      expect(evaluation.reasons.join(' ')).toMatch(pattern);
    }
  });

  it('C3-3: a raw ERC-4626 call is unpriced, so USD limits fail closed', async () => {
    const { wallet } = buildHarness(vaultPolicy);
    const evaluation = await wallet.evaluate(
      raw(encodeFunctionData({ abi: ERC4626, functionName: 'mint', args: [10n ** 30n, ALICE] })),
      CONTEXT,
    );
    expect(evaluation.usdAmount).toBeNull();
    expect(evaluation.decision).toBe('DENY');
  });

  it('C3-4: typed vault_deposit / vault_withdraw check the receiver and owner', async () => {
    const { wallet } = buildHarness(vaultPolicy);
    const deposit = encodeFunctionData({
      abi: ERC4626,
      functionName: 'deposit',
      args: [1n, MALLORY],
    });
    const toMallory = await wallet.evaluate(
      {
        type: 'vault_deposit',
        domain: 'evm',
        network: 'coston2',
        chainId: 114,
        vault: VAULT,
        amount: '1',
        receiver: MALLORY,
        signature: 'deposit(uint256,address)',
        selector: deposit.slice(0, 10) as Hex,
        data: deposit,
      } as AgentAction,
      CONTEXT,
    );
    expect(toMallory.decision).toBe('DENY');
    expect(toMallory.reasons.join(' ')).toMatch(/blocked recipients/);

    const withdraw = encodeFunctionData({
      abi: ERC4626,
      functionName: 'withdraw',
      args: [1n, ALICE, BOB],
    });
    const othersShares = await wallet.evaluate(
      {
        type: 'vault_withdraw',
        domain: 'evm',
        network: 'coston2',
        chainId: 114,
        vault: VAULT,
        amount: '1',
        receiver: ALICE,
        owner: BOB,
        signature: 'withdraw(uint256,address,address)',
        selector: withdraw.slice(0, 10) as Hex,
        data: withdraw,
      } as AgentAction,
      CONTEXT,
    );
    expect(othersShares.decision).toBe('DENY');
    expect(othersShares.reasons.join(' ')).toMatch(/vault shares of/);
  });

  it('C3-5: a vault_deposit of 1,000,000 USDT0 is no longer priced at 18 decimals ($0.000001)', async () => {
    const { wallet, evmSigner } = buildHarness(vaultPolicy);
    const amount = 10n ** 12n;
    const data = encodeFunctionData({
      abi: ERC4626,
      functionName: 'deposit',
      args: [amount, ALICE],
    });
    const action = {
      type: 'vault_deposit',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      vault: VAULT,
      asset: USDT0,
      amount: amount.toString(),
      receiver: ALICE,
      signature: 'deposit(uint256,address)',
      selector: data.slice(0, 10) as Hex,
      data,
    } as AgentAction;
    const evaluation = await wallet.evaluate(action, CONTEXT);
    expect(evaluation.usdAmount).not.toBe('0.000001');
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.decision === 'DENY' && evmSigner.signCallCount).toBe(0);
    const priced = await wallet.evaluate({ ...action, decimals: 6 } as AgentAction, CONTEXT);
    expect(priced.usdAmount).toBe('1000000');
    expect(priced.decision).toBe('DENY');
  });

  it('C3-6: the runtime turns raw ERC-4626 calldata on a listed vault into a vault action priced by the asset decimals read from chain', async () => {
    const runtime = await buildRuntime(vaultPolicy);
    vi.spyOn(runtime.flare.publicClient, 'readContract').mockResolvedValue(USDT0 as never);
    vi.spyOn(runtime.flare, 'readTokenPolicyMetadata').mockResolvedValue({
      decimals: 6,
      symbol: 'USD₮0',
    });
    const { action } = await runtime.actionFromTransaction({
      chainId: 114,
      to: VAULT,
      data: encodeFunctionData({
        abi: ERC4626,
        functionName: 'deposit',
        args: [10n ** 12n, ALICE],
      }),
      value: '0',
    });
    const prepared = await runtime.prepareForPolicy(action);
    expect(prepared).toMatchObject({ type: 'vault_deposit', asset: USDT0, decimals: 6 });
    const evaluation = await runtime.evaluate(action, { simulation: { ok: true } });
    expect(evaluation.usdAmount).toBe('1000000');
    expect(evaluation.decision).toBe('DENY');
  });

  it('C3-7: a vault_redeem amount is shares, so it is unpriced', async () => {
    const { wallet } = buildHarness(vaultPolicy);
    const data = encodeFunctionData({
      abi: ERC4626,
      functionName: 'redeem',
      args: [10n ** 30n, ALICE, ALICE],
    });
    const evaluation = await wallet.evaluate(
      {
        type: 'vault_redeem',
        domain: 'evm',
        network: 'coston2',
        chainId: 114,
        vault: VAULT,
        asset: USDT0,
        decimals: 6,
        amount: (10n ** 30n).toString(),
        receiver: ALICE,
        owner: ALICE,
        signature: 'redeem(uint256,address,address)',
        selector: data.slice(0, 10) as Hex,
        data,
      } as AgentAction,
      CONTEXT,
    );
    expect(evaluation.usdAmount).toBeNull();
    expect(evaluation.decision).toBe('DENY');
  });
});

// ---------------------------------------------------------------------------
// C4
// ---------------------------------------------------------------------------

describe('C4: a caller ABI with a colliding selector', () => {
  const COLLIDING = 'function audit_2jv5kf8(address)';
  const data = encodeFunctionData({ abi: WNAT_ABI, functionName: 'depositTo', args: [MALLORY] });
  const policy = basePolicy({
    recipients: { default: 'allow', allow: [], block: [] },
    contracts: {
      default: 'deny',
      allowUndecodable: false,
      block: [],
      allow: [{ address: WNAT, methods: ['0xb760faf9'] }],
    },
  });

  it('the brute-forced fragment really collides with depositTo(address)', () => {
    expect(toFunctionSelector('audit_2jv5kf8(address)')).toBe('0xb760faf9');
    expect(toFunctionSelector('depositTo(address)')).toBe('0xb760faf9');
  });

  it('C4-1: depositTo(MALLORY) decoded with the colliding ABI is still denied, unsigned', async () => {
    const { wallet, evmSigner } = buildHarness(policy);
    const action = normalizeContractCall({
      type: 'contract_call',
      network: 'coston2',
      contract: WNAT,
      data,
      value: '1000',
      abi: [COLLIDING],
    });
    expect(action.signature).toBe('depositTo(address)');
    expect(action.beneficiaries?.map((entry) => entry.toLowerCase())).toEqual([
      MALLORY.toLowerCase(),
    ]);
    await expect(wallet.authorize(action, CONTEXT)).rejects.toThrow(
      /neither this agent's wallet nor on recipients\.allow/,
    );
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('C4-2: verify refuses a hand-built action that names the colliding function and no receiver', () => {
    const forged = {
      type: 'contract_call',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      contract: WNAT,
      value: '1000',
      data,
      selector: '0xb760faf9',
      signature: 'audit_2jv5kf8(address)',
      functionName: 'audit_2jv5kf8',
      args: [MALLORY],
    } as unknown as AgentAction;
    expect(() => assertActionConsistent(forged)).toThrow(/beneficiaries do not match/);
  });

  it('C4-3: verify refuses the call marked undecodable to dodge the receiver', () => {
    const forged = {
      type: 'contract_call',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      contract: WNAT,
      value: '1000',
      data,
      selector: '0xb760faf9',
      signature: 'unknown0xb760faf9',
      functionName: 'unknown',
      args: [],
      undecodable: true,
    } as unknown as AgentAction;
    expect(() => assertActionConsistent(forged)).toThrow(/beneficiaries do not match/);
  });
});

// ---------------------------------------------------------------------------
// C5
// ---------------------------------------------------------------------------

describe('C5: one amount, one spelling', () => {
  const transfer = (amount: string) =>
    ({
      type: 'native_transfer',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      recipient: BOB,
      amount,
    }) as AgentAction;

  it('C5-1: "06" cannot bypass an open "6" (normalizer)', async () => {
    const { wallet } = buildHarness(basePolicy());
    await wallet.authorize(
      normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '6' }),
      { idempotencyKey: 'k1' },
    );
    expect(() =>
      normalizeAction({
        type: 'native_transfer',
        network: 'coston2',
        recipient: BOB,
        amount: '06',
      }),
    ).toThrow(/no leading zeros/);
  });

  it('C5-2: "06" cannot bypass an open "6" (hand-built action)', async () => {
    const { wallet, evmSigner } = buildHarness(basePolicy());
    await wallet.authorize(transfer('6'), { idempotencyKey: 'k1' });
    await expect(wallet.authorize(transfer('06'), { idempotencyKey: 'k2' })).rejects.toThrow(
      /canonical/,
    );
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('C5-3: upper-case calldata cannot bypass the same call in lower case', async () => {
    const { wallet, evmSigner } = buildHarness(
      basePolicy({
        contracts: { default: 'allow', allow: [], block: [], allowUndecodable: true },
      }),
    );
    const data = `0x12345678${'ab'.repeat(32)}`;
    const call = (bytes: string) =>
      ({
        type: 'contract_call',
        domain: 'evm',
        network: 'coston2',
        chainId: 114,
        contract: VAULT,
        value: '1',
        data: bytes,
        selector: bytes.slice(0, 10),
        signature: `unknown${bytes.slice(0, 10)}`,
        functionName: 'unknown',
        args: [],
        undecodable: true,
      }) as unknown as AgentAction;
    await wallet.authorize(call(data), { ...CONTEXT, idempotencyKey: 'k1' });
    const upper = `0x${data.slice(2).toUpperCase()}`;
    await expect(
      wallet.authorize(call(upper), { ...CONTEXT, idempotencyKey: 'k2' }),
    ).rejects.toThrow(/already reserved/);
    expect(evmSigner.signCallCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// C6
// ---------------------------------------------------------------------------

describe('C6: a byte-order mark before the redemption payout address', () => {
  const bomData = encodeFunctionData({
    abi: ASSET_MANAGER_ABI,
    functionName: 'redeem',
    args: [1n, `\uFEFF${AGENT_XRPL}`, '0x0000000000000000000000000000000000000000'],
  });

  it('the calldata really carries EF BB BF', () => {
    expect(bomData.toLowerCase()).toContain(
      Buffer.from(`\uFEFF${AGENT_XRPL}`, 'utf8').toString('hex'),
    );
    expect(Buffer.from(`\uFEFF${AGENT_XRPL}`, 'utf8').subarray(0, 3).toString('hex')).toBe(
      'efbbbf',
    );
  });

  it('C6-1: actionFromTransaction refuses the BOM payout instead of reading it as this agent', async () => {
    const runtime = await buildRuntime(basePolicy({ xrpl: xrplRules }));
    vi.spyOn(runtime.fassets, 'getSettings').mockResolvedValue({
      assetManager: ASSET_MANAGER,
      fAsset: FXRP,
      lotSizeUBA: '10000000',
      lotSizeFormatted: '10',
      assetMintingDecimals: 6,
      assetMintingGranularityUBA: '1',
      mintingPaused: false,
    });
    await expect(
      runtime.actionFromTransaction({ chainId: 114, to: ASSET_MANAGER, data: bomData, value: '0' }),
    ).rejects.toThrow(/not a valid classic XRPL address/);
  });

  it('C6-2: verify refuses a fasset_redeem whose bytes carry a BOM but whose field says self', () => {
    const forged = {
      type: 'fasset_redeem',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      assetManager: ASSET_MANAGER,
      fAsset: FXRP,
      amount: '10000000',
      lots: '1',
      value: '0',
      redeemerUnderlyingAddress: AGENT_XRPL,
      signature: 'redeem(uint256,string,address)',
      selector: bomData.slice(0, 10),
      data: bomData,
    } as unknown as AgentAction;
    expect(() => assertActionConsistent(forged)).toThrow(/not a valid classic XRPL address/);
  });

  it('C6-4: the strict reader keeps a BOM, refuses bad UTF-8, truncation and bad checksums', async () => {
    // Imported lazily: the module is new with the fix.
    const { readRedeemerUnderlyingAddress } =
      await import('../../src/fassets/underlying-address.js');
    const encode = (text: string) =>
      encodeFunctionData({
        abi: ASSET_MANAGER_ABI,
        functionName: 'redeem',
        args: [1n, text, '0x0000000000000000000000000000000000000000'],
      });
    expect(readRedeemerUnderlyingAddress(encode(AGENT_XRPL), 1)).toBe(AGENT_XRPL);
    expect(() => readRedeemerUnderlyingAddress(bomData, 1)).toThrow(/not a valid classic/);
    // Last character changed: right alphabet and length, wrong checksum.
    const badChecksum = `${AGENT_XRPL.slice(0, -1)}${AGENT_XRPL.endsWith('h') ? 'g' : 'h'}`;
    expect(() => readRedeemerUnderlyingAddress(encode(badChecksum), 1)).toThrow(
      /not a valid classic/,
    );
    // A lone continuation byte is not UTF-8.
    const valid = encode(AGENT_XRPL);
    const ascii = Buffer.from(AGENT_XRPL, 'utf8').toString('hex');
    const invalidUtf8 = valid.replace(ascii, `80${ascii.slice(2)}`) as Hex;
    expect(() => readRedeemerUnderlyingAddress(invalidUtf8, 1)).toThrow(/could not read/);
    expect(() => readRedeemerUnderlyingAddress(valid.slice(0, valid.length - 64), 1)).toThrow(
      /could not read/,
    );
  });

  it('C6-3: the engine denies a payout address that is not a valid classic address', async () => {
    const { engine } = buildHarness(basePolicy({ xrpl: xrplRules }));
    const evaluation = await engine.evaluate(
      {
        type: 'fasset_redeem',
        domain: 'evm',
        network: 'coston2',
        chainId: 114,
        assetManager: ASSET_MANAGER,
        fAsset: FXRP,
        amount: '10000000',
        lots: '1',
        value: '0',
        redeemerUnderlyingAddress: `\uFEFF${AGENT_XRPL}`,
        signature: 'redeem(uint256,string,address)',
        selector: bomData.slice(0, 10),
        data: bomData,
      } as unknown as AgentAction,
      { ...CONTEXT, selfXrplAccount: `\uFEFF${AGENT_XRPL}` },
    );
    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons.join(' ')).toMatch(/not a valid classic XRPL address/);
  });
});
