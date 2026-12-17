/**
 * Delegated execution through the ordinary FAR pipeline, against a real EVM.
 *
 * The runtime holds only the executor's key. The user's key signs the two
 * authorization transactions and the revocation, outside the runtime.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BaseError, encodeFunctionData, toFunctionSelector } from 'viem';
import { normalizeAction } from '../src/actions/normalize.js';
import type { FAssetAction } from '../src/actions/types.js';
import { Delegations } from '../src/delegation/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/server.js';
import {
  ApprovalRequiredError,
  PolicyDeniedError,
  ReconciliationRequiredError,
} from '../src/core/errors.js';
import type { Address, Hex } from '../src/core/types.js';
import { LOOP_DELEGATION_ABI, LOOP_DELEGATION_CODE_HASH } from '../src/delegation/loop-artifact.js';
import { LOOP_EXECUTE_SIGNATURE, VAULT_DEPOSIT_SIGNATURE } from '../src/delegation/mechanism.js';
import type { PolicyInput } from '../src/policy/schema.js';
import {
  createFlareAgentRuntime,
  type CreateRuntimeOptions,
  type FlareAgentRuntime,
} from '../src/runtime.js';
import { DevEvmSigner } from '../src/signers/evm-dev.js';
import { TOKEN_ABI, startLoopChain, type LoopChain } from './evm-chain.js';

let c: LoopChain;
const executorKey = generatePrivateKey();
const executor = privateKeyToAccount(executorKey);
const open: FlareAgentRuntime[] = [];

beforeAll(async () => {
  c = await startLoopChain();
  await c.test.setBalance({ address: executor.address, value: 10n ** 21n });
}, 60_000);
afterAll(async () => {
  await Promise.all(open.map((runtime) => runtime.close()));
  await c?.stop();
});

async function runtimeWith(
  policy: Partial<PolicyInput> = {},
  options: Partial<CreateRuntimeOptions> = {},
): Promise<FlareAgentRuntime> {
  const runtime = await createFlareAgentRuntime({
    network: 'coston2',
    rpcUrl: c.rpcUrl,
    logLevel: 'silent',
    store: { kind: 'memory' },
    evmSigner: new DevEvmSigner({ privateKey: executorKey }),
    // $1 per whole token, 6 decimals.
    staticPrices: { [c.token.toLowerCase()]: '1' },
    policy: {
      agent: { name: 'loop' },
      networks: ['coston2'],
      contracts: {
        default: 'deny',
        allow: [
          { address: c.loop, methods: [LOOP_EXECUTE_SIGNATURE] },
          { address: c.vault, methods: [VAULT_DEPOSIT_SIGNATURE] },
        ],
      },
      ...policy,
    },
    ...options,
  });
  open.push(runtime);
  return runtime;
}

const assetKey = () => `coston2:${c.token.toLowerCase()}`;

describe('delegated execution', () => {
  it('runs several operations after one authorization, with no further user signature', async () => {
    const runtime = await runtimeWith();
    const { user, recipient, grantId } = await c.authorize(executor.address);
    const userTransactions = await c.pub.getTransactionCount({ address: user.address });

    for (const [operationIndex, amount] of [
      [0, 30n],
      [1, 40n],
      [0, 20n],
    ] as const) {
      const action = await runtime.delegations.prepareExecution({
        contract: c.loop,
        grantId,
        operationIndex,
        amount,
      });
      const result = await runtime.execute(action);
      expect(result.status).toBe('confirmed');
      const tx = await c.pub.getTransaction({ hash: result.transactionHash as Hex });
      expect(tx.from.toLowerCase()).toBe(executor.address.toLowerCase());
    }

    expect(await c.balance(user.address)).toBe(910n);
    expect(await c.balance(recipient)).toBe(50n);
    expect(await c.balance(user.address, c.vault)).toBe(40n);
    expect(await c.pub.getTransactionCount({ address: user.address })).toBe(userTransactions);

    const grant = await runtime.delegations.readGrant(c.loop, grantId);
    expect(grant).toMatchObject({ spent: '90', remaining: '10', nonce: '3', revoked: false });

    // One ledger and one audit trail, the same as for any other action.
    const spend = await runtime.store.listSpend({});
    expect(spend.map((record) => [record.assetKey.toLowerCase(), record.assetAmount])).toEqual(
      expect.arrayContaining([
        [assetKey(), '30'],
        [assetKey(), '40'],
        [assetKey(), '20'],
      ]),
    );
    expect(spend.every((record) => record.state === 'confirmed')).toBe(true);
    const audit = await runtime.audit.list(10);
    expect(
      audit.filter((entry) => entry.record['actionType'] === 'delegated_execute'),
    ).toHaveLength(3);
  }, 60_000);

  it('stops when the user revokes, with the reason', async () => {
    const runtime = await runtimeWith();
    const { user, grantId } = await c.authorize(executor.address);
    const input = { contract: c.loop, grantId, operationIndex: 0, amount: 5n };
    const before = await runtime.delegations.prepareExecution(input);
    await c.send(user, runtime.delegations.prepareRevocation({ contract: c.loop, grantId })[0]!);
    // Both an action built before the revocation and a new one.
    await expect(runtime.execute(before)).rejects.toThrow(/the user revoked this grant/);
    await expect(
      runtime.execute(await runtime.delegations.prepareExecution(input)),
    ).rejects.toThrow(/the user revoked this grant/);
  });

  it("counts the user's tokens against FAR's own limits, which can be tighter", async () => {
    const runtime = await runtimeWith({
      spending: { perAsset: { [assetKey()]: { perTransactionUnits: '30', dailyUnits: '50' } } },
    });
    const { grantId } = await c.authorize(executor.address);
    const run = async (amount: bigint) =>
      runtime.execute(
        await runtime.delegations.prepareExecution({
          contract: c.loop,
          grantId,
          operationIndex: 0,
          amount,
        }),
      );
    await expect(run(31n)).rejects.toThrow(/perTransactionUnits/);
    await run(30n);
    await expect(run(21n)).rejects.toBeInstanceOf(PolicyDeniedError);
    await run(20n);
  }, 60_000);

  it('prices the token from chain decimals for USD limits', async () => {
    const runtime = await runtimeWith({ spending: { perTransactionUsd: '0.00003' } });
    const { grantId } = await c.authorize(executor.address);
    const prepare = (amount: bigint) =>
      runtime.delegations.prepareExecution({
        contract: c.loop,
        grantId,
        operationIndex: 0,
        amount,
      });
    expect((await runtime.evaluate(await prepare(30n))).decision).toBe('ALLOW');
    expect((await runtime.evaluate(await prepare(31n))).decision).toBe('DENY');
  });

  it('holds an execution for owner approval, bound to that exact execution', async () => {
    const runtime = await runtimeWith({
      approval: { requireForActionTypes: ['delegated_execute'] },
    });
    const { recipient, grantId } = await c.authorize(executor.address);
    const action = await runtime.delegations.prepareExecution({
      contract: c.loop,
      grantId,
      operationIndex: 0,
      amount: 5n,
    });
    const raised = (await runtime
      .execute(action)
      .catch((error: unknown) => error)) as ApprovalRequiredError;
    expect(raised).toBeInstanceOf(ApprovalRequiredError);
    const { approvalId } = raised;
    expect(JSON.stringify(await runtime.approvals.get(approvalId))).toContain(recipient);
    await runtime.owner.approvals.approve(approvalId);
    const larger = await runtime.delegations.prepareExecution({
      contract: c.loop,
      grantId,
      operationIndex: 0,
      amount: 6n,
    });
    await expect(runtime.execute(larger, { approvalId })).rejects.toThrow(/action hash/);
    expect((await runtime.execute(action, { approvalId })).status).toBe('confirmed');
  }, 60_000);

  it('accepts ready-made calldata as the same checked action', async () => {
    const runtime = await runtimeWith();
    const { recipient, grantId } = await c.authorize(executor.address);
    const transaction = {
      chainId: 114,
      to: c.loop,
      data: encodeFunctionData({
        abi: LOOP_DELEGATION_ABI,
        functionName: 'executeLoop',
        args: [grantId, 0n, 5n, 0n],
      }),
    };
    const { action } = await runtime.actionFromTransaction(transaction);
    expect(action).toMatchObject({
      type: 'delegated_execute',
      amount: '5',
      operation: { beneficiary: recipient },
    });
    expect((await runtime.execute(action)).status).toBe('confirmed');
    await expect(
      runtime.actionFromTransaction({ ...transaction, data: `${transaction.data}00` }),
    ).rejects.toThrow(/canonical/);
  });
});

describe('over MCP', () => {
  it('reads a grant and executes it, and a retry with the same key does not run twice', async () => {
    const runtime = await runtimeWith();
    const { recipient, grantId } = await c.authorize(executor.address);
    const server = createMcpServer({ runtime });
    const client = new Client({ name: 'test', version: '0.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: result.isError === true, text: JSON.stringify(result.content) };
    };
    try {
      const grant = await call('delegation_get_grant', { contract: c.loop, grantId });
      expect(grant.text).toContain(recipient);
      const args = {
        contract: c.loop,
        grantId,
        operationIndex: 0,
        amount: '5',
        idempotencyKey: 'rent-2026-12',
      };
      const first = await call('delegation_execute', args);
      expect(first.text).toContain('confirmed');
      const retry = await call('delegation_execute', args);
      expect(retry.isError).toBe(true);
      expect(retry.text).toContain('RECONCILIATION_REQUIRED');
      expect(await c.balance(recipient)).toBe(5n);
      const over = await call('delegation_execute', {
        ...args,
        amount: '41',
        idempotencyKey: 'other',
      });
      expect(over.isError).toBe(true);
      expect(over.text).toContain('per-execution limit');
    } finally {
      await client.close();
      await server.close();
    }
  }, 60_000);
});

describe('concurrent execution', () => {
  const prepared = async () => {
    const runtime = await runtimeWith();
    const { recipient, grantId } = await c.authorize(executor.address);
    const action = await runtime.delegations.prepareExecution({
      contract: c.loop,
      grantId,
      operationIndex: 0,
      amount: 40n,
    });
    return { runtime, recipient, grantId, action };
  };

  it('moves one amount when the same execution is started twice', async () => {
    const { runtime, recipient, action } = await prepared();
    const results = await Promise.allSettled([runtime.execute(action), runtime.execute(action)]);
    const confirmed = results.filter(
      (result) => result.status === 'fulfilled' && result.value.status === 'confirmed',
    );
    expect(confirmed).toHaveLength(1);
    expect(await c.balance(recipient)).toBe(40n);
  });

  it('refuses to sign the same execution while the first is in flight', async () => {
    const { runtime, recipient, action } = await prepared();
    const simulation = await runtime.simulate(action);
    const options = { waitForReceipt: false, simulation };
    await c.test.setAutomine(false);
    await c.test.setIntervalMining({ interval: 0 });
    try {
      expect((await runtime.execute(action, options)).status).toBe('submitted');
      await expect(runtime.execute(action, options)).rejects.toThrow(ReconciliationRequiredError);
    } finally {
      await c.test.mine({ blocks: 1 });
      await c.test.setIntervalMining({ interval: 1 });
      await c.test.setAutomine(true);
    }
    expect(await c.balance(recipient)).toBe(40n);
  });

  it('reverts the same execution when its grant was read before the first was mined', async () => {
    const { runtime, recipient, grantId, action } = await prepared();
    const simulation = await runtime.simulate(action);
    const stale = await runtime.delegations.readGrant(c.loop, grantId);
    expect((await runtime.execute(action)).status).toBe('confirmed');
    // What a slow process holds: checks that were true when it made them.
    vi.spyOn(runtime.delegations, 'readGrant').mockResolvedValueOnce(stale);
    expect((await runtime.execute(action, { simulation })).status).toBe('failed');
    expect(await c.balance(recipient)).toBe(40n);
  });

  it('moves one amount when two different executions race for the same nonce', async () => {
    const runtime = await runtimeWith();
    const { recipient, grantId } = await c.authorize(executor.address);
    const prepare = (amount: bigint) =>
      runtime.delegations.prepareExecution({
        contract: c.loop,
        grantId,
        operationIndex: 0,
        amount,
      });
    const [first, second] = [await prepare(40n), await prepare(39n)];
    const results = await Promise.allSettled([runtime.execute(first), runtime.execute(second)]);
    // The loser is refused before signing or, if both were signed, reverts on chain
    // and resolves as `failed`. Which one depends on timing.
    const confirmed = results.filter(
      (result) => result.status === 'fulfilled' && result.value.status === 'confirmed',
    );
    expect(confirmed).toHaveLength(1);
    const moved = await c.balance(recipient);
    expect([39n, 40n]).toContain(moved);
    expect((await runtime.delegations.readGrant(c.loop, grantId)).nonce).toBe('1');
  }, 60_000);

  it('reverts the second of two signed executions that share a nonce', async () => {
    const runtime = await runtimeWith();
    const { recipient, grantId } = await c.authorize(executor.address);
    const prepare = (amount: bigint) =>
      runtime.delegations.prepareExecution({
        contract: c.loop,
        grantId,
        operationIndex: 0,
        amount,
      });
    const actions = [await prepare(40n), await prepare(39n)];
    // Both are simulated before either is sent, and no block is mined until both are
    // in the pool, so both pass every check before signing.
    const simulations = [await runtime.simulate(actions[0]!), await runtime.simulate(actions[1]!)];
    expect(simulations.map((simulation) => simulation.ok)).toEqual([true, true]);
    await c.test.setAutomine(false);
    await c.test.setIntervalMining({ interval: 0 });
    const sent = [];
    try {
      for (const [i, action] of actions.entries()) {
        sent.push(
          await runtime.execute(action, { waitForReceipt: false, simulation: simulations[i]! }),
        );
      }
      expect(sent.map((result) => result.status)).toEqual(['submitted', 'submitted']);
    } finally {
      await c.test.mine({ blocks: 1 });
      await c.test.setIntervalMining({ interval: 1 });
      await c.test.setAutomine(true);
    }
    const receipts = await Promise.all(
      sent.map(({ transactionHash }) =>
        c.pub.waitForTransactionReceipt({ hash: transactionHash as Hex }),
      ),
    );
    expect(receipts.map((receipt) => receipt.status)).toEqual(['success', 'reverted']);
    expect(await c.balance(recipient)).toBe(40n);
    expect((await runtime.delegations.readGrant(c.loop, grantId)).nonce).toBe('1');
  }, 60_000);
});

describe('failing closed', () => {
  it('refuses a contract whose code it does not recognise', async () => {
    // The vault is a real contract, just not a Loop; a lying getGrant would look the same.
    const runtime = await runtimeWith();
    const grantId = `0x${'11'.repeat(32)}` as Hex;
    await expect(runtime.delegations.readGrant(c.vault, grantId)).rejects.toThrow(
      /not a delegation contract/,
    );
    await expect(runtime.delegations.readGrant(executor.address, grantId)).rejects.toThrow(
      /not a delegation contract/,
    );
    await expect(runtime.delegations.readGrant(c.loop, grantId)).rejects.toThrow(/no grant/);
  });

  it('denies when the grant can no longer be verified at execution', async () => {
    const trusting = await runtimeWith();
    const { grantId } = await c.authorize(executor.address);
    const action = await trusting.delegations.prepareExecution({
      contract: c.loop,
      grantId,
      operationIndex: 0,
      amount: 5n,
    });
    const strict = await runtimeWith(
      { simulation: { requireForEvmWrites: false } },
      { delegation: { trustedContracts: [] } },
    );
    await expect(strict.execute(action)).rejects.toThrow(/could not be verified/);
    // A caller-supplied "verified" grant does not stand in for the chain's.
    const forged = await trusting.delegations.readGrant(c.loop, grantId);
    await expect(strict.execute(action, { delegation: forged })).rejects.toThrow(
      /could not be verified/,
    );
  });

  it('requires the owner to list the Loop contract even under contracts.default allow', async () => {
    const runtime = await runtimeWith({ contracts: { default: 'allow' } });
    const { grantId } = await c.authorize(executor.address);
    const action = await runtime.delegations.prepareExecution({
      contract: c.loop,
      grantId,
      operationIndex: 0,
      amount: 5n,
    });
    await expect(runtime.execute(action)).rejects.toThrow(/must be listed/);
  });

  it('refuses a grant made out to somebody else', async () => {
    const runtime = await runtimeWith();
    const { grantId } = await c.authorize((await c.account()).address);
    const action = await runtime.delegations.prepareExecution({
      contract: c.loop,
      grantId,
      operationIndex: 0,
      amount: 5n,
    });
    await expect(runtime.execute(action)).rejects.toThrow(/not this agent's wallet/);
  });
});

describe('what the caller says about a token or FXRP', () => {
  it('is dropped when the chain does not confirm it', async () => {
    const runtime = await runtimeWith({
      assets: { allowed: ['USDC'] },
      spending: { perTransactionUsd: '0.000001' },
    });
    const sink = (await c.deploy('Sink')).address; // no decimals(), no symbol()
    const { grantId } = await c.authorize(executor.address);
    const honest = await runtime.delegations.prepareExecution({
      contract: c.loop,
      grantId,
      operationIndex: 0,
      amount: 5n,
    });
    const claims = { token: sink, decimals: 60, symbol: 'USDC' };
    for (const action of [
      { ...honest, ...claims },
      normalizeAction({
        type: 'token_transfer',
        network: 'coston2',
        recipient: executor.address,
        amount: '5',
        ...claims,
      }),
    ]) {
      const prepared = await runtime.prepareForPolicy(action);
      expect(prepared).not.toHaveProperty('decimals');
      expect(prepared).not.toHaveProperty('symbol');
      expect((await runtime.evaluate(action)).decision).toBe('DENY');
    }
  });

  it('takes the FXRP amount of a lot-based call from its lots', async () => {
    const runtime = await runtimeWith();
    const settings = { assetManager: c.vault, fAsset: c.token, lotSizeUBA: '10000000' };
    vi.spyOn(runtime.fassets, 'getSettings').mockResolvedValue(settings as never);
    const redeem = {
      type: 'fasset_redeem',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      assetManager: c.vault,
      fAsset: c.vault,
      lots: '1000',
      amount: '1',
      value: '0',
      signature: 'redeem(uint256,string,address)',
      selector: toFunctionSelector('redeem(uint256,string,address)'),
      data: '0x',
    } as unknown as FAssetAction;
    expect(await runtime.prepareForPolicy(redeem)).toMatchObject({
      amount: '10000000000',
      fAsset: c.token,
    });
    await expect(runtime.prepareForPolicy({ ...redeem, assetManager: c.loop })).rejects.toThrow(
      /not the FXRP AssetManager/,
    );
  });
});

describe('one network per runtime', () => {
  it('refuses to evaluate or sign for a network it is not connected to', async () => {
    const runtime = await runtimeWith({ networks: ['coston2', 'coston'] });
    const action = normalizeAction({
      type: 'native_transfer',
      network: 'coston',
      recipient: c.vault,
      amount: '1',
    });
    await expect(runtime.execute(action)).rejects.toThrow(/connected to coston2, not coston/);
    await expect(runtime.evaluate(action)).rejects.toThrow(/connected to coston2, not coston/);
    expect(await runtime.store.listSpend({})).toEqual([]);
  });

  it('does not put the signed transaction in a broadcast error', async () => {
    const runtime = await runtimeWith();
    const { grantId } = await c.authorize(executor.address);
    const action = await runtime.delegations.prepareExecution({
      contract: c.loop,
      grantId,
      operationIndex: 0,
      amount: 5n,
    });
    // A node that answers like a real one, quoting nothing; viem adds the request.
    let signed = '';
    vi.spyOn(runtime.flare.publicClient, 'sendRawTransaction').mockImplementation(
      async ({ serializedTransaction }) => {
        signed = serializedTransaction;
        throw new BaseError('Transaction creation failed.', {
          details: 'nonce too low',
          metaMessages: [`Request body: ${serializedTransaction}`],
        });
      },
    );
    const error = (await runtime.execute(action).catch((caught: unknown) => caught)) as Error;
    expect(signed).toMatch(/^0x02/);
    expect(error.message).toContain('nonce too low');
    expect(error.message).not.toContain(signed);
  });
});

describe('the user-side transactions', () => {
  const base = async (user: Address) => ({
    contract: c.loop,
    user,
    executor: executor.address,
    token: c.token,
    budget: '100',
    maxPerExecution: '40',
    expiresAt: (await c.now()) + 3600,
    minIntervalSeconds: 0,
    operations: [{ kind: 'vault_deposit' as const, vault: c.vault }],
  });

  it('refuses a contract with the genuine code but forged storage', async () => {
    // Creation code can write any slot, a grant from the victim included, and
    // still leave exactly this code behind.
    const victim = (await c.authorize(executor.address)).user;
    const runtimeCode = (await c.pub.getCode({ address: c.loop }))!;
    const forged = (
      await c.deploy('ForgedLoop', [
        runtimeCode,
        [`0x${'01'.repeat(32)}`],
        [`0x${'02'.repeat(32)}`],
      ])
    ).address;
    expect(await c.pub.getCode({ address: forged })).toBe(runtimeCode);
    const input = { ...(await base(victim.address)), contract: forged };
    await expect(c.delegations.prepareAuthorization(input)).rejects.toThrow(
      /not a delegation contract this runtime trusts/,
    );
    await expect(c.delegations.readGrant(forged, `0x${'11'.repeat(32)}`)).rejects.toThrow(
      /not a delegation contract/,
    );
    // Nor an ordinary wallet, which would simply receive the allowance.
    await expect(
      c.delegations.prepareAuthorization({ ...input, contract: executor.address }),
    ).rejects.toThrow(/not a delegation contract/);
  });

  it('checks the code of a contract the owner listed', async () => {
    const listed = new Delegations(c.pub, 'coston2', [
      { address: c.vault, codeHash: LOOP_DELEGATION_CODE_HASH },
    ]);
    const { user } = await c.authorize(executor.address);
    await expect(
      listed.prepareAuthorization({ ...(await base(user.address)), contract: c.vault }),
    ).rejects.toThrow(/does not run the expected delegation code/);
  });

  it('describes every term the user signs', async () => {
    const user = (await c.account()).address;
    const input = { ...(await base(user)), minIntervalSeconds: 60 };
    const { transactions } = await c.delegations.prepareAuthorization({
      ...input,
      operations: [
        ...input.operations,
        { kind: 'transfer', recipient: c.loop, allowContractRecipient: true },
      ],
    });
    const text = transactions[1].description;
    for (const part of [
      input.executor,
      input.token,
      'at most 100 base units',
      'at most 40 per execution',
      'at least 60 seconds apart',
      new Date(input.expiresAt * 1000).toISOString(),
      `vault ${c.vault} for ${user}, for at least 950000000000000000 shares`,
      `transfer to ${c.loop}`,
    ]) {
      expect(text).toContain(part);
    }
  });

  it('will not take a share rate from an empty or coarse vault', async () => {
    const input = await base((await c.account()).address);
    const vault = await c.deploy('ClassicVault', [c.token]);
    const prepare = () =>
      c.delegations.prepareAuthorization({
        ...input,
        operations: [{ kind: 'vault_deposit', vault: vault.address }],
      });
    await expect(prepare()).rejects.toThrow(/empty or its shares are too coarse/);
    // The only holder inflates the share before the user signs.
    const holder = await c.account();
    await c.write(holder, c.token, TOKEN_ABI, 'mint', [holder.address, 10n ** 10n]);
    await c.write(holder, c.token, TOKEN_ABI, 'approve', [vault.address, 1n]);
    await c.write(holder, vault.address, vault.abi, 'deposit', [1n, holder.address]);
    await c.write(holder, c.token, TOKEN_ABI, 'transfer', [vault.address, 10n ** 9n]);
    await expect(prepare()).rejects.toThrow(/empty or its shares are too coarse/);
  });

  it('asks before listing a contract as recipient', async () => {
    const input = await base((await c.account()).address);
    const operations = [{ kind: 'transfer' as const, recipient: c.vault }];
    await expect(c.delegations.prepareAuthorization({ ...input, operations })).rejects.toThrow(
      /allowContractRecipient/,
    );
  });

  it('will not silently replace an existing allowance', async () => {
    const { user } = await c.authorize(executor.address);
    const input = await base(user.address);
    await expect(c.delegations.prepareAuthorization(input)).rejects.toThrow(/already allows/);
    const { transactions } = await c.delegations.prepareAuthorization({
      ...input,
      allowance: '200',
    });
    expect(transactions[0].description).toContain('at most 200');
  });

  it('can revoke and clear the allowance together', async () => {
    const { user, grantId } = await c.authorize(executor.address);
    const transactions = c.delegations.prepareRevocation({
      contract: c.loop,
      grantId,
      clearAllowanceOf: c.token,
    });
    for (const tx of transactions) expect((await c.send(user, tx)).status).toBe('success');
    // No `allowance` needed any more: it reads zero.
    await c.delegations.prepareAuthorization(await base(user.address));
  });
});
