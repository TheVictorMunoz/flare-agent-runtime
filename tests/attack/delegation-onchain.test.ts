/**
 * A compromised executor against the LoopDelegation contract.
 *
 * Every transaction here is signed with the executor's real key, or by a
 * stranger, and sent straight to the node. FAR's policy engine, wallet and
 * simulation are not involved, so whatever is refused is refused by the chain.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  encodeFunctionData,
  parseAbi,
  toFunctionSelector,
  type Abi,
  type PrivateKeyAccount,
} from 'viem';
import { LOOP_DELEGATION_ABI } from '../../src/delegation/loop-artifact.js';
import type { Address, Hex } from '../../src/core/types.js';
import { TOKEN_ABI, revertNameOf, startLoopChain, type LoopChain } from '../evm-chain.js';

const TRANSFER_ABI = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);

let c: LoopChain;
let executor: PrivateKeyAccount;

beforeAll(async () => {
  c = await startLoopChain();
  executor = await c.account();
}, 60_000);
afterAll(() => c?.stop());

/** Assert both the node's reason and that the mined transaction failed. */
async function refused(
  who: PrivateKeyAccount,
  grantId: Hex,
  [index, amount, nonce]: [number, bigint, bigint],
  reason: string,
) {
  const name = await revertNameOf(c, who.address, 'executeLoop', [
    grantId,
    BigInt(index),
    amount,
    nonce,
  ]);
  expect(name).toBe(reason);
  expect((await c.executeRaw(who, grantId, index, amount, nonce)).status).toBe('reverted');
}

describe('spending limits with FAR bypassed', () => {
  it('allows several operations from one authorization, then stops at the budget', async () => {
    const { user, recipient, grantId } = await c.authorize(executor.address);
    const userNonce = await c.pub.getTransactionCount({ address: user.address });

    expect((await c.executeRaw(executor, grantId, 0, 40n, 0n)).status).toBe('success');
    expect((await c.executeRaw(executor, grantId, 1, 40n, 1n)).status).toBe('success');
    await refused(executor, grantId, [0, 21n, 2n], 'BudgetExceeded');
    expect((await c.executeRaw(executor, grantId, 0, 20n, 2n)).status).toBe('success');
    await refused(executor, grantId, [0, 1n, 3n], 'BudgetExceeded');

    expect(await c.balance(user.address)).toBe(900n);
    expect(await c.balance(recipient)).toBe(60n);
    expect(await c.balance(user.address, c.vault)).toBe(40n);
    // The user signed nothing after authorizing.
    expect(await c.pub.getTransactionCount({ address: user.address })).toBe(userNonce);
    // The contract keeps no tokens and leaves the vault no allowance.
    expect(await c.balance(c.loop)).toBe(0n);
    expect(
      await c.pub.readContract({
        address: c.token,
        abi: TOKEN_ABI,
        functionName: 'allowance',
        args: [c.loop, c.vault],
      }),
    ).toBe(0n);
  });

  it('refuses more than the per-execution limit, zero, and integer extremes', async () => {
    const { grantId } = await c.authorize(executor.address);
    await refused(executor, grantId, [0, 41n, 0n], 'AmountOutOfBounds');
    await refused(executor, grantId, [0, 0n, 0n], 'AmountOutOfBounds');
    await refused(executor, grantId, [0, 2n ** 256n - 1n, 0n], 'AmountOutOfBounds');
    // Truncates to 1 in a uint128.
    await refused(executor, grantId, [0, 2n ** 128n + 1n, 0n], 'AmountOutOfBounds');
  });

  it('is also bounded by the allowance, which is the budget and not unlimited', async () => {
    const { user, grantId } = await c.authorize(executor.address, { allowance: 10n });
    expect((await c.executeRaw(executor, grantId, 0, 11n, 0n)).status).toBe('reverted');
    expect(await c.balance(user.address)).toBe(1_000n);
    expect((await c.executeRaw(executor, grantId, 0, 10n, 0n)).status).toBe('success');
  });

  it('enforces the interval between executions', async () => {
    const { grantId } = await c.authorize(executor.address, { minIntervalSeconds: 600 });
    expect((await c.executeRaw(executor, grantId, 0, 1n, 0n)).status).toBe('success');
    await refused(executor, grantId, [0, 1n, 1n], 'TooSoon');
    await c.test.increaseTime({ seconds: 601 });
    expect((await c.executeRaw(executor, grantId, 0, 1n, 1n)).status).toBe('success');
  });
});

describe('who may act', () => {
  it('refuses a stranger and the user as executor', async () => {
    const { user, grantId } = await c.authorize(executor.address);
    await refused(await c.account(), grantId, [0, 1n, 0n], 'NotExecutor');
    await refused(user, grantId, [0, 1n, 0n], 'NotExecutor');
  });

  it("refuses one user's executor on another user's grant", async () => {
    const other = await c.account();
    await c.authorize(other.address);
    const victim = await c.authorize(executor.address);
    await refused(other, victim.grantId, [0, 1n, 0n], 'NotExecutor');
  });

  it('gives the executor no direct use of the allowance', async () => {
    const { user } = await c.authorize(executor.address);
    const receipt = await c.write(executor, c.token, TOKEN_ABI, 'transferFrom', [
      user.address,
      executor.address,
      1n,
    ]);
    expect(receipt.status).toBe('reverted');
  });

  it('does not let the executor revoke, re-create or widen a grant', async () => {
    const { user, grantId } = await c.authorize(executor.address);
    expect(await revertNameOf(c, executor.address, 'revoke', [grantId])).toBe('NotOwner');
    const { terms } = (
      await c.pub.readContract({
        address: c.loop,
        abi: LOOP_DELEGATION_ABI,
        functionName: 'getGrant',
        args: [grantId],
      })
    )[0];
    const salt = `0x${'07'.repeat(32)}` as Hex;
    // A grant the executor makes is over the executor's own tokens, not the user's.
    const id = await c.pub.readContract({
      address: c.loop,
      abi: LOOP_DELEGATION_ABI,
      functionName: 'grantIdOf',
      args: [executor.address, salt],
    });
    const helper = await c.account();
    const operation = {
      target: c.token,
      selector: '0x23b872dd' as Hex,
      beneficiary: helper.address as Address,
      minSharesPerAsset: 0n,
    };
    await c.write(executor, c.loop, LOOP_DELEGATION_ABI, 'authorize', [
      salt,
      { ...terms, executor: (await c.account()).address },
      [operation],
    ]);
    const [grant] = await c.pub.readContract({
      address: c.loop,
      abi: LOOP_DELEGATION_ABI,
      functionName: 'getGrant',
      args: [id],
    });
    expect(grant.owner).toBe(executor.address);
    expect(await c.balance(user.address)).toBe(1_000n);
  });

  it('has no function beyond the six reviewed ones', () => {
    const names = LOOP_DELEGATION_ABI.filter((entry) => entry.type === 'function').map(
      (entry) => `${entry.name}:${entry.stateMutability}`,
    );
    expect(names.sort()).toEqual([
      'MAX_DURATION:view',
      'MAX_OPERATIONS:view',
      'authorize:nonpayable',
      'executeLoop:nonpayable',
      'getGrant:view',
      'grantIdOf:view',
      'revoke:nonpayable',
    ]);
  });
});

describe('replay and concurrency', () => {
  it('accepts each nonce once, in order', async () => {
    const { grantId } = await c.authorize(executor.address);
    expect((await c.executeRaw(executor, grantId, 0, 5n, 0n)).status).toBe('success');
    await refused(executor, grantId, [0, 5n, 0n], 'BadNonce');
    await refused(executor, grantId, [0, 5n, 2n], 'BadNonce');
  });

  it('does not accept the same signed transaction twice', async () => {
    const { recipient, grantId } = await c.authorize(executor.address);
    const fees = await c.pub.estimateFeesPerGas();
    const raw = await executor.signTransaction({
      type: 'eip1559',
      chainId: 114,
      to: c.loop,
      gas: 500_000n,
      ...fees,
      nonce: await c.pub.getTransactionCount({ address: executor.address }),
      data: encodeFunctionData({
        abi: LOOP_DELEGATION_ABI,
        functionName: 'executeLoop',
        args: [grantId, 0n, 5n, 0n],
      }),
    });
    const hash = await c.pub.sendRawTransaction({ serializedTransaction: raw });
    await c.pub.waitForTransactionReceipt({ hash });
    await expect(c.pub.sendRawTransaction({ serializedTransaction: raw })).rejects.toThrow();
    expect(await c.balance(recipient)).toBe(5n);
  });

  it('lets one of several executions racing in one block through', async () => {
    const { recipient, grantId } = await c.authorize(executor.address);
    const fees = await c.pub.estimateFeesPerGas();
    const base = await c.pub.getTransactionCount({ address: executor.address });
    const signed = await Promise.all(
      [40n, 39n, 38n].map((amount, index) =>
        executor.signTransaction({
          type: 'eip1559',
          chainId: 114,
          to: c.loop,
          gas: 500_000n,
          ...fees,
          nonce: base + index,
          data: encodeFunctionData({
            abi: LOOP_DELEGATION_ABI,
            functionName: 'executeLoop',
            args: [grantId, 0n, amount, 0n],
          }),
        }),
      ),
    );
    const hashes = await Promise.all(
      signed.map((serializedTransaction) => c.pub.sendRawTransaction({ serializedTransaction })),
    );
    const receipts = await Promise.all(
      hashes.map((hash) => c.pub.waitForTransactionReceipt({ hash })),
    );
    expect(receipts.map((receipt) => receipt.status)).toEqual(['success', 'reverted', 'reverted']);
    expect(await c.balance(recipient)).toBe(40n);
  });
});

describe('revocation and expiry', () => {
  it('stops at once when the user revokes, permanently', async () => {
    const { user, grantId } = await c.authorize(executor.address);
    expect((await c.executeRaw(executor, grantId, 0, 5n, 0n)).status).toBe('success');
    for (const tx of c.delegations.prepareRevocation({ contract: c.loop, grantId })) {
      expect((await c.send(user, tx)).status).toBe('success');
    }
    await refused(executor, grantId, [0, 5n, 1n], 'GrantRevoked');
    expect(await c.balance(user.address)).toBe(995n);
  });

  it('cannot be reopened with the same salt', async () => {
    const salt = `0x${'01'.repeat(32)}` as Hex;
    const { user, grantId } = await c.authorize(executor.address, { salt });
    await c.send(user, c.delegations.prepareRevocation({ contract: c.loop, grantId })[0]!);
    const again = await c.delegations.prepareAuthorization({
      contract: c.loop,
      user: user.address,
      executor: executor.address,
      token: c.token,
      budget: 100n,
      maxPerExecution: 40n,
      expiresAt: (await c.now()) + 3600,
      minIntervalSeconds: 0,
      operations: [{ kind: 'vault_deposit', vault: c.vault }],
      allowance: 100n,
      salt,
    });
    expect(again.grantId).toBe(grantId);
    expect((await c.send(user, again.transactions[1])).status).toBe('reverted');
  });

  it('also stops when the user only clears the token allowance', async () => {
    const { user, grantId } = await c.authorize(executor.address);
    await c.write(user, c.token, TOKEN_ABI, 'approve', [c.loop, 0n]);
    expect((await c.executeRaw(executor, grantId, 0, 5n, 0n)).status).toBe('reverted');
  });

  it('refuses before the start and from the expiry second on', async () => {
    const start = (await c.now()) + 1_000;
    const { grantId } = await c.authorize(executor.address, {
      startsAt: start,
      expiresAt: start + 1_000,
    });
    await refused(executor, grantId, [0, 1n, 0n], 'GrantNotStarted');
    await c.test.setNextBlockTimestamp({ timestamp: BigInt(start) });
    expect((await c.executeRaw(executor, grantId, 0, 1n, 0n)).status).toBe('success');
    await c.test.setNextBlockTimestamp({ timestamp: BigInt(start + 1_000) });
    expect((await c.executeRaw(executor, grantId, 0, 1n, 1n)).status).toBe('reverted');
    await refused(executor, grantId, [0, 1n, 1n], 'GrantExpired');
  });
});

describe('malicious calldata', () => {
  it('refuses an operation index outside the grant', async () => {
    const { grantId } = await c.authorize(executor.address);
    await refused(executor, grantId, [2, 1n, 0n], 'InvalidOperation');
  });

  it('refuses an unknown grant', async () => {
    await refused(executor, `0x${'99'.repeat(32)}`, [0, 1n, 0n], 'UnknownGrant');
  });

  it('refuses a selector it does not implement, and native value', async () => {
    const { user } = await c.authorize(executor.address);
    // approve(address,uint256), transferFrom(...) and a multicall aimed at the contract itself.
    for (const selector of ['0x095ea7b3', '0x23b872dd', '0xac9650d8']) {
      const data = `${selector}${'00'.repeat(96)}` as Hex;
      expect((await c.send(executor, { to: c.loop, data })).status).toBe('reverted');
    }
    expect(await c.balance(user.address)).toBe(1_000n);
    await expect(
      c.pub.call({ account: executor.address, to: c.loop, value: 1n }),
    ).rejects.toThrow();
  });

  it('refuses to store any operation outside the closed set', async () => {
    const user = await c.account();
    const other = (await c.account()).address;
    const transferFrom = '0x23b872dd';
    const deposit = '0x6e553f65';
    const expiresAt = BigInt((await c.now()) + 3600);
    const terms = {
      executor: executor.address,
      token: c.token,
      maxPerExecution: 1n,
      budget: 1n,
      startsAt: 0n,
      expiresAt,
      minInterval: 0n,
    };
    const attempt = (operation: object, change: object = {}) =>
      revertNameOf(c, user.address, 'authorize', [
        `0x${'02'.repeat(32)}`,
        { ...terms, ...change },
        [operation],
      ]);
    const bad = [
      // The executor or the user as recipient of a transfer, the contract, zero.
      {
        target: c.token,
        selector: transferFrom,
        beneficiary: executor.address,
        minSharesPerAsset: 0n,
      },
      { target: c.token, selector: transferFrom, beneficiary: user.address, minSharesPerAsset: 0n },
      { target: c.token, selector: transferFrom, beneficiary: c.loop, minSharesPerAsset: 0n },
      {
        target: c.token,
        selector: transferFrom,
        beneficiary: `0x${'00'.repeat(20)}`,
        minSharesPerAsset: 0n,
      },
      // Another token than the one the budget counts.
      { target: c.vault, selector: transferFrom, beneficiary: other, minSharesPerAsset: 0n },
      // Vault shares to anyone but the user.
      { target: c.vault, selector: deposit, beneficiary: other, minSharesPerAsset: 1n },
      { target: c.token, selector: deposit, beneficiary: user.address, minSharesPerAsset: 1n },
      { target: other, selector: deposit, beneficiary: user.address, minSharesPerAsset: 1n },
      // approve, transfer and withdraw are not delegable at all.
      { target: c.token, selector: '0x095ea7b3', beneficiary: other, minSharesPerAsset: 0n },
      { target: c.token, selector: '0xa9059cbb', beneficiary: other, minSharesPerAsset: 0n },
      { target: c.vault, selector: '0xb460af94', beneficiary: user.address, minSharesPerAsset: 0n },
    ];
    for (const operation of bad) expect(await attempt(operation)).toBe('InvalidOperation');

    const good = {
      target: c.token,
      selector: transferFrom,
      beneficiary: other,
      minSharesPerAsset: 0n,
    };
    expect(await attempt(good)).toBe('did not revert');
    for (const change of [
      { executor: user.address },
      { executor: `0x${'00'.repeat(20)}` },
      { token: other },
      { maxPerExecution: 0n },
      { maxPerExecution: 2n },
      { expiresAt: 1n },
      { startsAt: expiresAt },
      { expiresAt: expiresAt + 400n * 86_400n },
      { minInterval: 2n ** 64n - 1n },
    ]) {
      expect(await attempt(good, change), JSON.stringify(Object.keys(change))).toBe('InvalidTerms');
    }
  });
});

describe('hostile tokens and vaults', () => {
  it('refuses a vault for a different asset', async () => {
    const other = (await c.deploy('TestToken')).address;
    const foreign = (await c.deploy('TestVault', [other])).address;
    await expect(
      c.authorize(executor.address, {
        operations: [{ kind: 'vault_deposit', vault: foreign, minSharesPerAsset: 1n }],
      }),
    ).rejects.toThrow(/reverted/);
  });

  it('refuses a token that debits more than the amount, or moves nothing', async () => {
    for (const name of ['OverdebitToken', 'FalseToken']) {
      const token = (await c.deploy(name)).address;
      const recipient = (await c.account()).address;
      const { user, grantId } = await c.authorize(executor.address, {
        token,
        operations: [{ kind: 'transfer', recipient }],
      });
      expect((await c.executeRaw(executor, grantId, 0, 5n, 0n)).status, name).toBe('reverted');
      expect(await c.balance(user.address, token)).toBe(1_000n);
    }
  });

  it('refuses a vault deposit of a fee-on-transfer token', async () => {
    const token = (await c.deploy('FeeToken')).address;
    const vault = (await c.deploy('TestVault', [token])).address;
    const { user, grantId } = await c.authorize(executor.address, {
      token,
      budget: 400n,
      maxPerExecution: 200n,
      operations: [{ kind: 'vault_deposit', vault, minSharesPerAsset: 1n }],
    });
    expect((await c.executeRaw(executor, grantId, 0, 200n, 0n)).status).toBe('reverted');
    expect(await c.balance(user.address, token)).toBe(1_000n);
  });

  it('survives a vault that is also the executor and misbehaves', async () => {
    const evil = await c.deploy('EvilVault', [c.token, c.loop]);
    const { user, grantId } = await c.authorize(evil.address, {
      operations: [
        { kind: 'vault_deposit', vault: evil.address, minSharesPerAsset: 95n * 10n ** 16n },
      ],
    });
    const anyone = await c.account();
    // KeepNothing, TakePartial, MintNothing, Reenter, OverPull.
    for (const mode of [0, 1, 2, 3, 4]) {
      await c.write(anyone, evil.address, evil.abi, 'set', [mode, grantId]);
      const receipt = await c.write(anyone, evil.address, evil.abi, 'start', [10n, 0n]);
      expect(receipt.status, `mode ${mode}`).toBe('reverted');
    }
    expect(await c.balance(user.address)).toBe(1_000n);
    expect(await c.balance(c.loop)).toBe(0n);

    // Reentry is stopped by the guard itself, not only by the checks behind it.
    await c.write(anyone, evil.address, evil.abi, 'set', [3, grantId]);
    const guard = toFunctionSelector('ReentrancyGuardReentrantCall()');
    const data = encodeFunctionData({ abi: evil.abi, functionName: 'start', args: [10n, 0n] });
    const raw = await c.pub
      .request({
        method: 'eth_call',
        params: [{ from: anyone.address, to: evil.address, data }, 'latest'],
      })
      .catch((error: unknown) => JSON.stringify(error, Object.getOwnPropertyNames(error)));
    expect(raw).toContain(guard.slice(2));
  });
});

describe('share price manipulation by the executor', () => {
  /** The executor owns the first share, then donates so one share costs a fortune. */
  async function inflate(vault: { address: Address; abi: Abi }, donation: bigint) {
    await c.write(executor, c.token, TOKEN_ABI, 'mint', [executor.address, donation + 1n]);
    await c.write(executor, c.token, TOKEN_ABI, 'approve', [vault.address, 1n]);
    await c.write(executor, vault.address, vault.abi, 'deposit', [1n, executor.address]);
    await c.write(executor, c.token, TRANSFER_ABI, 'transfer', [vault.address, donation]);
  }

  it('cannot make the user buy shares above the price they signed', async () => {
    const vault = await c.deploy('ClassicVault', [c.token]);
    const { user, grantId } = await c.authorize(executor.address, {
      operations: [
        { kind: 'vault_deposit', vault: vault.address, minSharesPerAsset: 95n * 10n ** 16n },
      ],
    });
    // One share now costs 21, so a deposit of 40 would buy one share of 1/2 of 61.
    await inflate(vault, 20n);
    await refused(executor, grantId, [0, 40n, 0n], 'TooFewShares');
    await refused(executor, grantId, [0, 21n, 0n], 'TooFewShares');
    await refused(executor, grantId, [0, 1n, 0n], 'TooFewShares');
    expect(await c.balance(user.address)).toBe(1_000n);
  });

  it('profits without that floor, which is why one is required', async () => {
    const vault = await c.deploy('ClassicVault', [c.token]);
    const { user, grantId } = await c.authorize(executor.address, {
      operations: [{ kind: 'vault_deposit', vault: vault.address, minSharesPerAsset: 1n }],
    });
    await inflate(vault, 20n);
    expect((await c.executeRaw(executor, grantId, 0, 40n, 0n)).status).toBe('success');
    const before = await c.balance(executor.address);
    await c.write(executor, vault.address, vault.abi, 'redeem', [
      1n,
      executor.address,
      executor.address,
    ]);
    // Put in 21, took out 30 of the 61: the user paid for it.
    expect((await c.balance(executor.address)) - before).toBe(30n);
    expect(await c.balance(user.address, vault.address)).toBe(1n);
  });

  it('is checked for share amounts that do not fit in 128 bits', async () => {
    const vault = await c.deploy('FineVault', [c.token]);
    const { grantId } = await c.authorize(executor.address, {
      operations: [
        { kind: 'vault_deposit', vault: vault.address, minSharesPerAsset: 2n ** 128n - 1n },
      ],
    });
    // 40 units must buy at least 40 * (2**128 - 1) / 1e18 shares.
    const fair = (2n ** 128n - 1n) / 10n ** 18n + 1n;
    await c.write(executor, vault.address, vault.abi, 'setRate', [fair / 2n]);
    await refused(executor, grantId, [0, 40n, 0n], 'TooFewShares');
    await c.write(executor, vault.address, vault.abi, 'setRate', [fair]);
    expect((await c.executeRaw(executor, grantId, 0, 10n, 0n)).status).toBe('success');
    // Far past 2**128: more shares than any signed rate can ask for.
    await c.write(executor, vault.address, vault.abi, 'setRate', [2n ** 240n]);
    expect((await c.executeRaw(executor, grantId, 0, 10n, 1n)).status).toBe('success');
  });

  it('does not count shares the vault says the deposit did not buy', async () => {
    const vault = await c.deploy('EvilVault', [c.token, c.loop]);
    const { grantId } = await c.authorize(executor.address, {
      operations: [
        { kind: 'vault_deposit', vault: vault.address, minSharesPerAsset: 95n * 10n ** 16n },
      ],
    });
    await c.write(executor, vault.address, vault.abi, 'set', [5, grantId]);
    await refused(executor, grantId, [0, 10n, 0n], 'TooFewShares');
  });

  it('cannot be authorized without a floor, or with one on a transfer', async () => {
    const operation = { selector: toFunctionSelector('deposit(uint256,address)'), target: c.vault };
    const now = await c.now();
    const user = await c.account();
    const terms = {
      executor: executor.address,
      token: c.token,
      maxPerExecution: 1n,
      budget: 1n,
      startsAt: 0n,
      expiresAt: BigInt(now + 3600),
      minInterval: 0n,
    };
    const salt = `0x${'01'.repeat(32)}`;
    for (const bad of [
      { ...operation, beneficiary: user.address, minSharesPerAsset: 0n },
      {
        target: c.token,
        selector: toFunctionSelector('transferFrom(address,address,uint256)'),
        beneficiary: `0x${'77'.repeat(20)}`,
        minSharesPerAsset: 1n,
      },
    ]) {
      expect(await revertNameOf(c, user.address, 'authorize', [salt, terms, [bad]])).toBe(
        'InvalidOperation',
      );
    }
  });
});
