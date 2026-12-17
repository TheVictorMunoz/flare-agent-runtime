/**
 * Attempts to move value while an on-chain precondition does not hold.
 *
 * A precondition is only worth writing if nothing on the agent's side can
 * route around it: not another action type or settlement domain, not an
 * approval obtained earlier, and not a read that fails or answers in a shape
 * the engine might misread as `true`.
 */

import { createServer, type Server } from 'node:http';
import { ASSET_MANAGER_ABI } from '../../src/fassets/abi.js';
import {
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionData,
  parseAbi,
  toFunctionSelector,
  toFunctionSignature,
} from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeAction } from '../../src/actions/normalize.js';
import {
  VALUE_MOVING_ACTIONS,
  type AgentAction,
  type AgentActionType,
} from '../../src/actions/types.js';
import { ApprovalRequiredError, PolicyDeniedError } from '../../src/core/errors.js';
import type { Address, Hex } from '../../src/core/types.js';
import type { PolicyInput } from '../../src/policy/schema.js';
import { createFlareAgentRuntime } from '../../src/runtime.js';
import {
  ABI_FALSE,
  ABI_TRUE,
  ALICE,
  BOB,
  PROOFRAILS_PAYTO,
  ScriptedChainReader,
  USDT0,
  VAULT,
  basePolicy,
  buildHarness,
} from '../helpers.js';
import { LOOP, actionFor, state } from '../delegation-fixture.js';

const GATE: Address = '0x6666666666666666666666666666666666666666';
const XRPL_ACCOUNT = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
const XRPL_DESTINATION = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe';

const LAPSED = 'precondition "unit KP-0001 verified" does not hold';

function gatedPolicy(overrides: Partial<PolicyInput> = {}): PolicyInput {
  return basePolicy({
    preconditions: [
      {
        description: 'unit KP-0001 verified',
        network: 'coston2',
        contract: GATE,
        method: 'isVerified(string)',
        args: ['KP-0001'],
      },
    ],
    // So that every fixture below is allowed while the precondition holds.
    xrpl: {
      enabled: true,
      allowedNetworks: ['testnet'],
      allowedDestinations: [XRPL_DESTINATION, XRPL_ACCOUNT],
    },
    fcc: { enabled: true },
    // A delegation contract is never covered by the default.
    contracts: { default: 'allow', allow: [{ address: LOOP, methods: ['*'] }] },
    ...overrides,
  });
}

/** Signature, selector, and the bare selector as calldata. */
function call(signature: string): { signature: string; selector: Hex; data: Hex } {
  const selector = toFunctionSelector(signature);
  return { signature, selector, data: selector };
}

function fassetCall(name: string, args: readonly unknown[]) {
  const fragment = ASSET_MANAGER_ABI.find((item) => item.name === name)!;
  const data = encodeFunctionData({ abi: [fragment], args } as never);
  return {
    signature: toFunctionSignature(fragment as never),
    selector: data.slice(0, 10) as Hex,
    data,
  };
}

const ZERO = `0x${'00'.repeat(32)}` as Hex;
const NOBODY = `0x${'00'.repeat(20)}`;
const MINTING_PROOF = {
  merkleProof: [],
  data: {
    attestationType: ZERO,
    sourceId: ZERO,
    votingRound: 0n,
    lowestUsedTimestamp: 0n,
    requestBody: { transactionId: ZERO, inUtxo: 0n, utxo: 0n },
    responseBody: {
      blockNumber: 0n,
      blockTimestamp: 0n,
      sourceAddressHash: ZERO,
      sourceAddressesRoot: ZERO,
      receivingAddressHash: ZERO,
      intendedReceivingAddressHash: ZERO,
      spentAmount: 0n,
      intendedSpentAmount: 0n,
      receivedAmount: 0n,
      intendedReceivedAmount: 0n,
      standardPaymentReference: ZERO,
      oneToOne: true,
      status: 0,
    },
  },
};

const evm = { domain: 'evm', network: 'coston2', chainId: 114 } as const;

/**
 * One action of every type that moves value. The first test fails when a type
 * is added to VALUE_MOVING_ACTIONS without an entry here.
 */
const VALUE_MOVING: Record<string, AgentAction> = {
  native_transfer: normalizeAction({
    type: 'native_transfer',
    network: 'coston2',
    recipient: BOB,
    amount: '1',
  }),
  token_transfer: normalizeAction({
    type: 'token_transfer',
    network: 'coston2',
    token: USDT0,
    recipient: BOB,
    amount: '1',
    decimals: 6,
  }),
  token_approve: normalizeAction({
    type: 'token_approve',
    network: 'coston2',
    token: USDT0,
    spender: BOB,
    amount: '1',
    decimals: 6,
  }),
  contract_call: {
    type: 'contract_call',
    ...evm,
    contract: VAULT,
    functionName: 'settle',
    ...call('settle(uint256)'),
    value: '0',
    args: ['1'],
  },
  vault_deposit: {
    type: 'vault_deposit',
    ...evm,
    vault: VAULT,
    amount: '1',
    receiver: ALICE,
    ...call('deposit(uint256,address)'),
  },
  vault_withdraw: {
    type: 'vault_withdraw',
    ...evm,
    vault: VAULT,
    amount: '1',
    receiver: ALICE,
    owner: ALICE,
    ...call('withdraw(uint256,address,address)'),
  },
  vault_redeem: {
    type: 'vault_redeem',
    ...evm,
    vault: VAULT,
    amount: '1',
    receiver: ALICE,
    owner: ALICE,
    ...call('redeem(uint256,address,address)'),
  },
  x402_payment: {
    type: 'x402_payment',
    domain: 'http',
    caip2: 'eip155:114',
    chainId: 114,
    network: 'coston2',
    scheme: 'exact',
    token: USDT0,
    amount: '1000',
    decimals: 6,
    payTo: PROOFRAILS_PAYTO,
    endpoint: 'https://api.example/resource',
    domainName: 'api.example',
    validUntil: Math.floor(Date.parse('2026-08-10T12:10:00Z') / 1000),
    eip712Name: 'Test Token',
    eip712Version: '1',
  },
  xrpl_payment: {
    type: 'xrpl_payment',
    domain: 'xrpl',
    xrplNetwork: 'testnet',
    account: XRPL_ACCOUNT,
    destination: XRPL_DESTINATION,
    amountDrops: '1000000',
  },
  fasset_reserve_collateral: {
    type: 'fasset_reserve_collateral',
    ...evm,
    assetManager: VAULT,
    fAsset: USDT0,
    lots: '1',
    amount: '10000000',
    agentVault: ALICE,
    ...fassetCall('reserveCollateral', [ALICE, 1n, 0n, NOBODY]),
    value: '0',
  },
  fasset_execute_minting: {
    type: 'fasset_execute_minting',
    ...evm,
    assetManager: VAULT,
    fAsset: USDT0,
    lots: '1',
    amount: '10000000',
    ...fassetCall('executeMinting', [MINTING_PROOF, 1n]),
    value: '0',
  },
  fasset_redeem: {
    type: 'fasset_redeem',
    ...evm,
    assetManager: VAULT,
    fAsset: USDT0,
    lots: '1',
    amount: '10000000',
    ...fassetCall('redeem', [1n, XRPL_ACCOUNT, NOBODY]),
    value: '0',
    redeemerUnderlyingAddress: XRPL_ACCOUNT,
  },
  smart_account_execute: {
    type: 'smart_account_execute',
    ...evm,
    masterAccountController: VAULT,
    xrplAccount: XRPL_ACCOUNT,
    personalAccount: ALICE,
    signature: 'reserveCollateral(string,bytes32,bytes32)',
    selector: toFunctionSelector('reserveCollateral(string,bytes32,bytes32)'),
    data: encodeFunctionData({
      abi: parseAbi(['function reserveCollateral(string a, bytes32 b, bytes32 c)']),
      args: [XRPL_ACCOUNT, ZERO, ZERO],
    }),
    value: '0',
    targets: [],
  },
  delegated_execute: actionFor(),
};

const PAID_FCC: AgentAction = {
  type: 'fcc_invoke',
  domain: 'http',
  extension: '0x01',
  method: 'verify',
  endpoint: 'https://fcc.example/invoke',
  domainName: 'fcc.example',
  payloadHash: `0x${'00'.repeat(32)}`,
  paid: true,
};

/** Evaluate with the precondition true, then false. */
async function decisionsFor(action: AgentAction, policy: PolicyInput = gatedPolicy()) {
  const chain = new ScriptedChainReader();
  const { wallet } = buildHarness(policy, { preconditionReader: chain });
  // The runtime supplies the agent's own address; ALICE is the agent here.
  // So does the grant behind a delegated execution.
  const context = { selfEvmAddress: ALICE, delegation: state };
  const holding = await wallet.evaluate(action, context);
  chain.answer = ABI_FALSE;
  const lapsed = await wallet.evaluate(action, context);
  return { holding, lapsed };
}

const transfer = () =>
  normalizeAction({ type: 'native_transfer', network: 'coston2', recipient: BOB, amount: '1' });

describe('attack: moving value while a precondition does not hold', () => {
  it('has a case for every value-moving action type', () => {
    expect(new Set(Object.keys(VALUE_MOVING))).toEqual(
      new Set<AgentActionType>(VALUE_MOVING_ACTIONS),
    );
  });

  it.each([...Object.entries(VALUE_MOVING), ['fcc_invoke (paid)', PAID_FCC] as const])(
    'gates %s',
    async (_type, action) => {
      const { holding, lapsed } = await decisionsFor(action);

      expect(holding.reasons).toEqual([]);
      expect(holding.decision).toBe('ALLOW');
      expect(lapsed.decision).toBe('DENY');
      expect(lapsed.reasons).toEqual([expect.stringContaining(LAPSED)]);
    },
  );

  it('still reads, and reports, when another rule already denies', async () => {
    const { holding, lapsed } = await decisionsFor(
      transfer(),
      gatedPolicy({ recipients: { default: 'allow', allow: [], block: [BOB] } }),
    );

    expect(holding.reasons).not.toContainEqual(expect.stringContaining('precondition'));
    expect(lapsed.reasons).toContainEqual(expect.stringContaining(LAPSED));
  });

  it.each([
    ['the read throws', new Error('execution reverted')],
    ['no data, as from an address without code', '0x' as Hex],
    [
      'two words, as from a function returning (bool,uint256)',
      `${ABI_TRUE}${'00'.repeat(32)}` as Hex,
    ],
    ['a word that is not 0 or 1', encodeAbiParameters([{ type: 'uint256' }], [2n])],
    ['a short word', '0x01' as Hex],
    ['an odd number of digits that ends in 1', `0x${'0'.repeat(62)}1` as Hex],
    ['a value that is not hex', 'true' as Hex],
  ])('denies, never allows, when %s', async (_case, answer) => {
    const chain = new ScriptedChainReader();
    chain.answer = answer;
    const { wallet, evmSigner } = buildHarness(gatedPolicy(), { preconditionReader: chain });

    const evaluation = await wallet.evaluate(transfer());

    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons[0]).toContain('could not be read');
    await expect(wallet.authorize(transfer())).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('never reaches the signer or reserves spend when the precondition does not hold', async () => {
    const chain = new ScriptedChainReader();
    chain.answer = ABI_FALSE;
    const { wallet, evmSigner, store } = buildHarness(gatedPolicy(), { preconditionReader: chain });

    await expect(wallet.authorize(transfer())).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(evmSigner.signCallCount).toBe(0);
    expect(await store.listSpend()).toHaveLength(0);
  });

  it('refuses an approval granted while the precondition held once it has lapsed', async () => {
    const chain = new ScriptedChainReader();
    const { wallet, approvals, evmSigner } = buildHarness(
      gatedPolicy({ approval: { requireForActionTypes: ['native_transfer'] } }),
      { preconditionReader: chain },
    );

    const required = await wallet.authorize(transfer()).catch((cause: unknown) => cause);
    expect(required).toBeInstanceOf(ApprovalRequiredError);
    const approvalId = (required as ApprovalRequiredError).approvalId;
    await approvals.approve(approvalId, 'owner');

    chain.answer = ABI_FALSE;

    await expect(wallet.authorize(transfer(), { approvalId })).rejects.toBeInstanceOf(
      PolicyDeniedError,
    );
    expect(evmSigner.signCallCount).toBe(0);
  });
});

/**
 * The runtime's own reader, against a JSON-RPC stub. A gate contract can answer
 * `eth_call` with an EIP-3668 OffchainLookup revert naming any URL; a reader
 * that followed it would let whoever controls the contract make the runtime
 * host fetch that URL, and supply the answer from there.
 */
describe('attack: through the runtime', () => {
  let rpc: Server;
  let gateway: Server;
  let rpcUrl = '';
  let gatewayHits = 0;
  let reply: { result: Hex } | { error: { code: number; message: string; data?: Hex } } = {
    result: ABI_TRUE,
  };
  /** An OffchainLookup revert naming the gateway, set once the gateway listens. */
  let offchainLookup: Hex = '0x';

  async function listen(server: Server): Promise<string> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  }

  beforeAll(async () => {
    gateway = createServer((_req, res) => {
      gatewayHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: ABI_TRUE }));
    });
    const gatewayUrl = await listen(gateway);

    rpc = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body) as { id: number; method: string };
      const answer =
        parsed.method === 'eth_chainId'
          ? { result: '0x72' }
          : parsed.method === 'eth_call'
            ? reply
            : { error: { code: -32601, message: `stub has no ${parsed.method}` } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, ...answer }));
    });
    rpcUrl = await listen(rpc);

    offchainLookup = encodeErrorResult({
      abi: parseAbi([
        'error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)',
      ]),
      errorName: 'OffchainLookup',
      args: [GATE, [`${gatewayUrl}/{sender}/{data}.json`], '0x', '0x12345678', '0x'],
    });
  });

  afterAll(async () => {
    await Promise.all(
      [rpc, gateway].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  });

  async function evaluateThroughRuntime() {
    const runtime = await createFlareAgentRuntime({
      network: 'coston2',
      rpcUrl,
      logLevel: 'silent',
      store: { kind: 'memory' },
      policy: gatedPolicy({ simulation: { requireForEvmWrites: false } }),
    });
    return runtime.evaluate(transfer());
  }

  it('reads the precondition through its RPC endpoint', async () => {
    reply = { result: ABI_TRUE };
    expect((await evaluateThroughRuntime()).decision).toBe('ALLOW');

    reply = { result: ABI_FALSE };
    const lapsed = await evaluateThroughRuntime();
    expect(lapsed.decision).toBe('DENY');
    expect(lapsed.reasons).toContainEqual(expect.stringContaining(LAPSED));
  });

  it('treats an OffchainLookup revert as a failed read and fetches nothing', async () => {
    reply = { error: { code: 3, message: 'execution reverted', data: offchainLookup } };
    gatewayHits = 0;

    const evaluation = await evaluateThroughRuntime();

    expect(evaluation.decision).toBe('DENY');
    expect(evaluation.reasons[0]).toContain('could not be read');
    expect(gatewayHits).toBe(0);
  });
});
