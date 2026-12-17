/**
 * A real EVM for tests: a local anvil process on chain id 114, with the Loop
 * contract deployed from the committed artifact and test tokens compiled from
 * tests/contracts/Mocks.sol. Offline. If anvil cannot start the tests fail;
 * they never skip, because a skipped on-chain test proves nothing.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeDeployData,
  encodeFunctionData,
  BaseError,
  ContractFunctionRevertedError,
  http,
  parseAbi,
  type Abi,
  type PrivateKeyAccount,
  type PublicClient,
  type TestClient,
  type TransactionReceipt,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from '../src/core/types.js';
import { Delegations, type AuthorizationInput } from '../src/delegation/index.js';
import { LOOP_DELEGATION_ABI, LOOP_DELEGATION_ADDRESS } from '../src/delegation/loop-artifact.js';
import { FLARE_NETWORKS } from '../src/flare/chains.js';
// @ts-expect-error build script without type declarations
import { compile } from '../scripts/compile-contracts.mjs';

/** Anvil's first published development key. It holds nothing on any real chain. */
const FUNDER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

export const TOKEN_ABI = parseAbi([
  'function mint(address to, uint256 amount)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);

const VAULT_ABI = parseAbi(['function deposit(uint256 assets, address receiver)']);

const chain = FLARE_NETWORKS.coston2.chain;

function anvilBinary(): string {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const suffix = process.platform === 'win32' ? '.exe' : '';
  return createRequire(import.meta.url).resolve(
    `@foundry-rs/anvil-${process.platform}-${arch}/bin/anvil${suffix}`,
  );
}

type AuthorizeOverrides = Partial<Omit<AuthorizationInput, 'contract' | 'user' | 'executor'>>;

export interface LoopChain {
  rpcUrl: string;
  pub: PublicClient;
  test: TestClient<'anvil'>;
  loop: Address;
  token: Address;
  vault: Address;
  delegations: Delegations;
  send(who: PrivateKeyAccount, tx: { to?: Address; data: Hex }): Promise<TransactionReceipt>;
  write(
    who: PrivateKeyAccount,
    address: Address,
    abi: Abi,
    functionName: string,
    args: readonly unknown[],
  ): Promise<TransactionReceipt>;
  deploy(name: string, args?: readonly unknown[]): Promise<{ address: Address; abi: Abi }>;
  /** A new account with native coin for gas. */
  account(): Promise<PrivateKeyAccount>;
  now(): Promise<number>;
  balance(of: Address, asset?: Address): Promise<bigint>;
  /** A funded user who has signed the two authorization transactions. */
  authorize(
    executor: Address,
    overrides?: AuthorizeOverrides,
  ): Promise<{ user: PrivateKeyAccount; recipient: Address; grantId: Hex }>;
  /** Call the contract directly as `who`: no FAR policy, no FAR signer. */
  executeRaw(
    who: PrivateKeyAccount,
    grantId: Hex,
    operationIndex: number,
    amount: bigint,
    nonce: bigint,
  ): Promise<TransactionReceipt>;
  stop(): Promise<void>;
}

export async function startLoopChain(): Promise<LoopChain> {
  // Blocks on demand and every second: the runtime waits for the head to pass
  // its own last write before it estimates gas.
  const child = spawn(
    anvilBinary(),
    // prettier-ignore
    ['--port', '0', '--chain-id', '114', '--hardfork', 'cancun', '--block-time', '1', '--mixed-mining'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const rpcUrl = await new Promise<string>((resolve, reject) => {
    let output = '';
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = /Listening on (127\.0\.0\.1:\d+)/.exec(output);
      if (match) resolve(`http://${match[1]}`);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`anvil exited with ${code}: ${output}`)));
  });

  const transport = http(rpcUrl);
  const pub = createPublicClient({ chain, transport, pollingInterval: 50 }) as PublicClient;
  const test = createTestClient({
    chain,
    transport,
    mode: 'anvil',
  }) as unknown as TestClient<'anvil'>;
  const funder = privateKeyToAccount(FUNDER);

  const send = async (account: PrivateKeyAccount, tx: { to?: Address; data: Hex }) => {
    const hash = await createWalletClient({ account, chain, transport }).sendTransaction({
      ...tx,
      // Fixed gas, so a call that will revert is still mined: the tests need the
      // chain's own verdict, not an estimate's.
      gas: 5_000_000n,
    } as never);
    return pub.waitForTransactionReceipt({ hash });
  };
  const write = async (
    account: PrivateKeyAccount,
    address: Address,
    abi: Abi,
    functionName: string,
    args: readonly unknown[],
  ) => {
    return send(account, {
      to: address,
      data: encodeFunctionData({ abi, functionName, args } as never),
    });
  };

  const mocks = (
    compile(['tests/contracts/Mocks.sol']) as {
      contracts: Record<string, { abi: Abi; bytecode: Hex }>;
    }
  ).contracts;
  const deploy = async (name: string, args: readonly unknown[] = []) => {
    const { abi, bytecode } = mocks[name]!;
    const receipt = await send(funder, { data: encodeDeployData({ abi, bytecode, args }) });
    if (receipt.status !== 'success') throw new Error(`deploying ${name} failed`);
    return { address: receipt.contractAddress as Address, abi };
  };

  const account = async () => {
    const created = privateKeyToAccount(generatePrivateKey());
    await test.setBalance({ address: created.address, value: 10n ** 21n });
    return created;
  };

  const loop = LOOP_DELEGATION_ADDRESS;
  const token = (await deploy('TestToken')).address;
  const vault = (await deploy('TestVault', [token])).address;
  // Somebody else already uses the vault: an empty one has no rate to rely on.
  const seed = 10n ** 9n;
  await write(funder, token, TOKEN_ABI, 'mint', [funder.address, seed]);
  await write(funder, token, TOKEN_ABI, 'approve', [vault, seed]);
  await write(funder, vault, VAULT_ABI, 'deposit', [seed, funder.address]);
  const delegations = new Delegations(pub, 'coston2');
  await send(funder, delegations.prepareDeployment());
  const now = async () => Number((await pub.getBlock()).timestamp);
  const balance = (of: Address, asset: Address = token) =>
    pub.readContract({ address: asset, abi: TOKEN_ABI, functionName: 'balanceOf', args: [of] });

  const authorize = async (executor: Address, overrides: AuthorizeOverrides = {}) => {
    const user = await account();
    const recipient = privateKeyToAccount(generatePrivateKey()).address;
    const asset = overrides.token ?? token;
    await write(user, asset, TOKEN_ABI, 'mint', [user.address, 1_000n]);
    const prepared = await delegations.prepareAuthorization({
      contract: loop,
      user: user.address,
      executor,
      token: asset,
      budget: 100n,
      maxPerExecution: 40n,
      expiresAt: (await now()) + 3600,
      minIntervalSeconds: 0,
      operations: [
        { kind: 'transfer', recipient },
        { kind: 'vault_deposit', vault },
      ],
      ...overrides,
    });
    for (const tx of prepared.transactions) {
      const receipt = await send(user, tx);
      if (receipt.status !== 'success') throw new Error(`reverted: ${tx.description}`);
    }
    return { user, recipient, grantId: prepared.grantId };
  };

  const executeRaw = (
    who: PrivateKeyAccount,
    grantId: Hex,
    operationIndex: number,
    amount: bigint,
    nonce: bigint,
  ) =>
    write(who, loop, LOOP_DELEGATION_ABI, 'executeLoop', [
      grantId,
      BigInt(operationIndex),
      amount,
      nonce,
    ]);

  return {
    rpcUrl,
    pub,
    test,
    send,
    write,
    deploy,
    account,
    loop,
    token,
    vault,
    delegations,
    now,
    balance,
    authorize,
    executeRaw,
    stop: async () => {
      child.removeAllListeners('exit');
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    },
  };
}

/** The custom error a direct call reverts with, read from the node. */
export async function revertNameOf(
  chainUnderTest: LoopChain,
  from: Address,
  functionName: string,
  args: readonly unknown[],
): Promise<string> {
  try {
    await chainUnderTest.pub.simulateContract({
      account: from,
      address: chainUnderTest.loop,
      abi: LOOP_DELEGATION_ABI,
      functionName,
      args,
    } as never);
  } catch (error) {
    const cause =
      error instanceof BaseError
        ? error.walk((entry) => entry instanceof ContractFunctionRevertedError)
        : undefined;
    if (cause instanceof ContractFunctionRevertedError) {
      return cause.data?.errorName ?? cause.reason ?? cause.signature ?? 'unnamed';
    }
    throw error;
  }
  return 'did not revert';
}
