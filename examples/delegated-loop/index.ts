/**
 * Delegated loop on Coston2: authorize once, run several times, revoke.
 *
 * Two identities:
 *
 *   user      owns the tokens and signs the authorization and the revocation.
 *             In a real application this is the user's own wallet in a browser,
 *             and only the unsigned transactions printed below reach it.
 *   executor  the agent. A fresh key each run, and the only key FAR is given.
 *
 *   USER_PRIVATE_KEY=0x... npm run example:delegated-loop
 *
 * USER_PRIVATE_KEY needs about 6 C2FLR from https://faucet.flare.network/coston2.
 * Testnet only.
 */

import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  parseAbi,
  parseEther,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  DevEvmSigner,
  FLARE_NETWORKS,
  LOOP_DELEGATION_ABI,
  LOOP_DELEGATION_ADDRESS,
  LOOP_EXECUTE_SIGNATURE,
  createFlareAgentRuntime,
} from '../../src/index.js';

const userKey = process.env['USER_PRIVATE_KEY'] as Hex | undefined;
if (!userKey) {
  console.error('Set USER_PRIVATE_KEY to a Coston2 test account with about 6 C2FLR.');
  process.exit(1);
}

const { chain, defaultRpcUrl, explorerUrl } = FLARE_NETWORKS.coston2;
const transport = http(defaultRpcUrl);
const chainReader = createPublicClient({ chain, transport });

/** Stands in for a wallet: signs, sends, waits, and prints the result. */
async function signAndSend(
  key: Hex,
  label: string,
  tx: { to?: Address; data?: Hex; value?: bigint; gas?: bigint },
) {
  const wallet = createWalletClient({ account: privateKeyToAccount(key), chain, transport });
  const hash = await wallet.sendTransaction(tx);
  const receipt = await chainReader.waitForTransactionReceipt({ hash });
  console.log(`  ${receipt.status}: ${label}\n    ${explorerUrl}/tx/${hash}`);
  return receipt;
}

const user = privateKeyToAccount(userKey);
const executorKey = generatePrivateKey();
const executor = privateKeyToAccount(executorKey).address;
const recipient = privateKeyToAccount(generatePrivateKey()).address;
const payment = parseEther('0.01');

console.log('Setup');
const loop = LOOP_DELEGATION_ADDRESS;
await signAndSend(userKey, 'give the executor gas', { to: executor, value: parseEther('2') });

const runtime = await createFlareAgentRuntime({
  network: 'coston2',
  logLevel: 'warn',
  store: { kind: 'memory' },
  evmSigner: new DevEvmSigner({ privateKey: executorKey }),
  policy: {
    agent: { name: 'delegated-loop' },
    networks: ['coston2'],
    contracts: { default: 'deny', allow: [{ address: loop, methods: [LOOP_EXECUTE_SIGNATURE] }] },
  },
});
// The same address on every network. Anyone can deploy it, once.
if (!(await chainReader.getCode({ address: loop }))) {
  await signAndSend(userKey, 'deploy LoopDelegation', runtime.delegations.prepareDeployment());
}
const token = await runtime.flare.registry.address('WNat');
await signAndSend(userKey, 'wrap 0.03 C2FLR', {
  to: token,
  value: 3n * payment,
  data: encodeFunctionData({ abi: parseAbi(['function deposit() payable']) }),
});

console.log('\n1. The user authorizes a budget of 0.03 WC2FLR, 0.01 per execution');
const now = Number((await chainReader.getBlock()).timestamp);
const { grantId, transactions } = await runtime.delegations.prepareAuthorization({
  contract: loop,
  user: user.address,
  executor,
  token,
  budget: 3n * payment,
  maxPerExecution: payment,
  expiresAt: now + 3600,
  minIntervalSeconds: 5,
  operations: [{ kind: 'transfer', recipient }],
  allowance: 3n * payment,
});
for (const tx of transactions) await signAndSend(userKey, tx.description, tx);

console.log('\n2. The agent executes twice. The user signs nothing');
for (let run = 0; run < 2; run += 1) {
  // Wait for the interval the user set, by chain time.
  for (;;) {
    const grant = await runtime.delegations.readGrant(loop, grantId);
    if (grant.nonce === String(run) && grant.blockTimestamp >= grant.nextExecutionAt) break;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  const action = await runtime.delegations.prepareExecution({
    contract: loop,
    grantId,
    operationIndex: 0,
    amount: payment,
  });
  const result = await runtime.execute(action);
  console.log(`  ${result.status}: execution ${run + 1}\n    ${result.explorerUrl}`);
}

console.log('\n3. The executor key is used directly, without FAR, for twice the limit');
const abuse = {
  to: loop,
  data: encodeFunctionData({
    abi: LOOP_DELEGATION_ABI,
    functionName: 'executeLoop',
    args: [grantId, 0n, 2n * payment, 2n],
  }),
  gas: 300_000n, // fixed, so the refused transaction is mined and visible
};
await signAndSend(executorKey, 'refused by the contract', abuse);

console.log('\n4. The user revokes');
for (const tx of runtime.delegations.prepareRevocation({
  contract: loop,
  grantId,
  clearAllowanceOf: token,
})) {
  await signAndSend(userKey, tx.description, tx);
}
const after = await runtime.delegations.prepareExecution({
  contract: loop,
  grantId,
  operationIndex: 0,
  amount: payment,
});
await runtime.execute(after).then(
  () => {
    throw new Error('an execution ran after revocation');
  },
  (error: Error) => console.log(`  refused by FAR: ${error.message}`),
);
await runtime.close();
