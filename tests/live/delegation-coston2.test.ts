/**
 * Live delegated execution on Coston2: the acceptance test.
 *
 * Opt in with `LIVE_COSTON2_DELEGATION_TESTS=true`. A user authorizes a capped
 * budget of WC2FLR once; the runtime, holding only a fresh executor key, runs
 * several permitted operations; then the executor key is used directly, with no
 * FAR code in the path, and the chain refuses everything outside the grant.
 *
 * The user is `FLARE_AGENT_EVM_PRIVATE_KEY` or `.flare-agent/coston2-test-key`
 * and needs about 12 C2FLR. LoopDelegation is deployed at its fixed address
 * first if it is not there yet. Refused transactions are really broadcast, with a fixed
 * gas limit, so each refusal is a reverted receipt and not an estimate.
 */

import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  encodeDeployData,
  encodeFunctionData,
  http,
  parseAbi,
  parseEther,
  type Abi,
  type PrivateKeyAccount,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from '../../src/core/types.js';
import {
  LOOP_DELEGATION_ABI,
  LOOP_DELEGATION_ADDRESS,
} from '../../src/delegation/loop-artifact.js';
import { LOOP_EXECUTE_SIGNATURE, VAULT_DEPOSIT_SIGNATURE } from '../../src/delegation/mechanism.js';
import { FLARE_NETWORKS } from '../../src/flare/chains.js';
import { createFlareAgentRuntime, type FlareAgentRuntime } from '../../src/runtime.js';
import { DevEvmSigner } from '../../src/signers/evm-dev.js';
// @ts-expect-error build script without type declarations
import { compile } from '../../scripts/compile-contracts.mjs';

const KEY_FILE = '.flare-agent/coston2-test-key';
const userKey = (process.env['FLARE_AGENT_EVM_PRIVATE_KEY'] ??
  (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, 'utf8').trim() : undefined)) as Hex | undefined;
const enabled = process.env['LIVE_COSTON2_DELEGATION_TESTS'] === 'true' && Boolean(userKey);
const suite = enabled ? describe : describe.skip;

const WNAT_ABI = parseAbi([
  'function deposit() payable',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
]);
const UNIT = parseEther('0.01');

suite('live: delegated execution on Coston2', () => {
  const { chain, defaultRpcUrl } = FLARE_NETWORKS.coston2;
  const pub = createPublicClient({ chain, transport: http(defaultRpcUrl) });
  const executorKey = generatePrivateKey();
  const executor = privateKeyToAccount(executorKey);
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  let user: PrivateKeyAccount;
  let runtime: FlareAgentRuntime;
  const loop = LOOP_DELEGATION_ADDRESS;
  let token: Address;
  let vault: Address;
  let grantId: Hex;
  let userNonce: number;

  const send = async (
    account: PrivateKeyAccount,
    label: string,
    tx: { to?: Address; data?: Hex; value?: bigint },
    gas?: bigint,
  ) => {
    const hash = await createWalletClient({
      account,
      chain,
      transport: http(defaultRpcUrl),
    }).sendTransaction({ ...tx, gas: gas ?? (tx.to ? 600_000n : 4_000_000n) } as never);
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    console.log(`${receipt.status.padEnd(8)} ${label}  ${hash}`);
    return receipt;
  };
  const executeLoop = (index: bigint, amount: bigint, nonce: bigint, id: Hex) => ({
    abi: LOOP_DELEGATION_ABI,
    functionName: 'executeLoop' as const,
    args: [id, index, amount, nonce] as const,
  });
  /** Broadcast with the executor key, after asking the node why it would fail. */
  const raw = async (
    expected: string,
    index: bigint,
    amount: bigint,
    nonce: bigint,
    id = grantId,
  ) => {
    const call = executeLoop(index, amount, nonce, id);
    const reason = await pub
      .simulateContract({ account: executor.address, address: loop, ...call })
      .then(
        () => 'success',
        (error: unknown) => {
          const cause =
            error instanceof BaseError
              ? error.walk((entry) => entry instanceof ContractFunctionRevertedError)
              : undefined;
          if (!(cause instanceof ContractFunctionRevertedError)) throw error;
          return cause.data?.errorName ?? 'unnamed';
        },
      );
    expect(reason).toBe(expected);
    const receipt = await send(executor, `RAW executor key: ${expected}`, {
      to: loop,
      data: encodeFunctionData(call),
    });
    expect(receipt.status).toBe(expected === 'success' ? 'success' : 'reverted');
    expect(receipt.gasUsed).toBeLessThan(600_000n); // not merely out of gas
  };
  const balance = (asset: Address, of: Address) =>
    pub.readContract({ address: asset, abi: WNAT_ABI, functionName: 'balanceOf', args: [of] });

  beforeAll(async () => {
    user = privateKeyToAccount(userKey as Hex);
    const reader = await createFlareAgentRuntime({
      network: 'coston2',
      logLevel: 'silent',
      store: { kind: 'memory' },
      policy: { networks: ['coston2'] },
    });
    if (!(await pub.getCode({ address: loop }))) {
      await send(user, 'deploy LoopDelegation', reader.delegations.prepareDeployment(), 4_000_000n);
    }
    token = await reader.flare.registry.address('WNat');
    await reader.close();

    const mock = (
      compile(['tests/contracts/Mocks.sol']) as {
        contracts: Record<string, { abi: Abi; bytecode: Hex }>;
      }
    ).contracts['TestVault']!;
    vault = (
      await send(user, 'deploy test ERC-4626 vault', {
        data: encodeDeployData({ ...mock, args: [token] }),
      })
    ).contractAddress as Address;
    console.log({ loop, vault, token, user: user.address, executor: executor.address });

    await send(user, 'fund executor gas', { to: executor.address, value: parseEther('4') });
    await send(user, 'wrap C2FLR', {
      to: token,
      value: 20n * UNIT,
      data: encodeFunctionData({ abi: WNAT_ABI, functionName: 'deposit' }),
    });

    // An empty vault has no share rate to rely on, so somebody deposits first.
    for (const [label, to, data] of [
      [
        'approve the vault',
        token,
        encodeFunctionData({ abi: WNAT_ABI, functionName: 'approve', args: [vault, UNIT] }),
      ],
      [
        'seed the vault',
        vault,
        encodeFunctionData({
          abi: parseAbi(['function deposit(uint256 assets, address receiver)']),
          args: [UNIT, recipient],
        }),
      ],
    ] as const) {
      expect((await send(user, label, { to, data })).status).toBe('success');
    }

    runtime = await createFlareAgentRuntime({
      network: 'coston2',
      logLevel: 'silent',
      store: { kind: 'memory' },
      evmSigner: new DevEvmSigner({ privateKey: executorKey }),
      policy: {
        agent: { name: 'live-loop' },
        networks: ['coston2'],
        contracts: {
          default: 'deny',
          allow: [
            { address: loop, methods: [LOOP_EXECUTE_SIGNATURE] },
            { address: vault, methods: [VAULT_DEPOSIT_SIGNATURE] },
          ],
        },
      },
    });
  }, 300_000);

  afterAll(() => runtime?.close());

  it('the user authorizes a capped budget once', async () => {
    const latest = await pub.getBlock();
    const prepared = await runtime.delegations.prepareAuthorization({
      contract: loop,
      user: user.address,
      executor: executor.address,
      token,
      budget: 5n * UNIT,
      maxPerExecution: 2n * UNIT,
      expiresAt: Number(latest.timestamp) + 3600,
      minIntervalSeconds: 0,
      operations: [
        { kind: 'transfer', recipient },
        { kind: 'vault_deposit', vault },
      ],
      allowance: 5n * UNIT,
    });
    for (const tx of prepared.transactions) {
      expect((await send(user, `USER: ${tx.description}`, tx)).status).toBe('success');
    }
    grantId = prepared.grantId;
    userNonce = await pub.getTransactionCount({ address: user.address });
  }, 180_000);

  it('the agent runs permitted operations with no further user signature', async () => {
    for (const operationIndex of [0, 1, 0]) {
      const action = await runtime.delegations.prepareExecution({
        contract: loop,
        grantId,
        operationIndex,
        amount: UNIT,
      });
      const result = await runtime.execute(action);
      console.log(`${result.status} FAR op ${operationIndex}  ${result.transactionHash}`);
      expect(result.status).toBe('confirmed');
    }
    expect(await balance(token, recipient)).toBe(2n * UNIT);
    expect(await balance(vault, user.address)).toBe(UNIT);
    expect(await pub.getTransactionCount({ address: user.address })).toBe(userNonce);
  }, 300_000);

  it('the chain refuses the executor key outside the grant, with FAR bypassed', async () => {
    // Spent 3 of 5 units at nonce 3. Nothing below touches `runtime`.
    await raw('AmountOutOfBounds', 0n, 3n * UNIT, 3n);
    await raw('BadNonce', 0n, UNIT, 2n);
    await raw('InvalidOperation', 2n, UNIT, 3n);
    // The vault's price doubles, so a deposit now buys half the shares signed for.
    await send(user, 'donate to the vault', {
      to: token,
      data: encodeFunctionData({
        abi: WNAT_ABI,
        functionName: 'transfer',
        args: [vault, 2n * UNIT],
      }),
    });
    await raw('TooFewShares', 1n, UNIT, 3n);
    await raw('success', 0n, 2n * UNIT, 3n);
    await raw('BudgetExceeded', 0n, 1n, 4n);
    const direct = await send(executor, 'RAW token.transferFrom(user)', {
      to: token,
      data: encodeFunctionData({
        abi: WNAT_ABI,
        functionName: 'transferFrom',
        args: [user.address, executor.address, 1n],
      }),
    });
    expect(direct.status).toBe('reverted');
    expect(await balance(token, recipient)).toBe(4n * UNIT);
    expect(await balance(token, executor.address)).toBe(0n);
  }, 300_000);

  it('the user revokes a second, unspent grant and it stops everywhere', async () => {
    const latest = await pub.getBlock();
    const prepared = await runtime.delegations.prepareAuthorization({
      contract: loop,
      user: user.address,
      executor: executor.address,
      token,
      budget: 5n * UNIT,
      maxPerExecution: UNIT,
      expiresAt: Number(latest.timestamp) + 3600,
      minIntervalSeconds: 0,
      operations: [{ kind: 'transfer', recipient }],
    });
    for (const tx of prepared.transactions) await send(user, `USER: ${tx.description}`, tx);
    const input = { contract: loop, grantId: prepared.grantId, operationIndex: 0, amount: UNIT };
    const action = await runtime.delegations.prepareExecution(input);

    for (const tx of runtime.delegations.prepareRevocation({
      contract: loop,
      grantId: prepared.grantId,
      clearAllowanceOf: token,
    })) {
      expect((await send(user, `USER: ${tx.description}`, tx)).status).toBe('success');
    }
    await expect(runtime.execute(action)).rejects.toThrow(/revoked/);
    await raw('GrantRevoked', 0n, UNIT, 0n, prepared.grantId);
    expect(await balance(token, recipient)).toBe(4n * UNIT);
  }, 300_000);
});
