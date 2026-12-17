/**
 * Attacks on receivers that a protocol call names indirectly.
 *
 * Signing what the Flare MCP server builds means signing calldata and memos an
 * agent did not write field by field. Three Flare flows carry the receiver of
 * value inside those bytes rather than in a field policy reads directly: an
 * argument of `RewardManager.claim` / `WNat.depositTo` /
 * `MintingTagManager.setMintingRecipient`, the recipient inside a Core Vault
 * minting memo, and the XRPL payout address of a redemption. Each attack below
 * points that receiver at someone else, by every route that reaches the wallet,
 * and asserts the signer is never called.
 */

import { encodeFunctionData } from 'viem';
import { describe, expect, it } from 'vitest';
import { normalizeContractCall } from '../../src/actions/normalize.js';
import type { AgentAction, XrplPaymentAction } from '../../src/actions/types.js';
import { PolicyDeniedError, UnsupportedActionError } from '../../src/core/errors.js';
import type { Address } from '../../src/core/types.js';
import { ASSET_MANAGER_ABI } from '../../src/fassets/abi.js';
import { encodeDirectMintingMemo } from '../../src/fassets/direct-minting.js';
import {
  ASSET_MANAGER_BUILDER_ABI,
  MINTING_TAG_MANAGER_ABI,
  REWARD_MANAGER_ABI,
  WNAT_ABI,
} from '../../src/flare/protocol-abi.js';
import { ALICE, MALLORY, basePolicy, buildHarness } from '../helpers.js';

const WNAT: Address = '0xC67DCE33D7A8efA5FfEB961899C73fe01bCe9273';
const REWARD_MANAGER: Address = '0xB4f43E342c5c77e6fe060c0481Fe313Ff2503454';
const ASSET_MANAGER: Address = '0xc1Ca88b937d0b528842F95d5731ffB586f4fbDFA';
const TAG_MANAGER: Address = '0x094511737909b626391106bBc21B25feb2D67B96';
const CORE_VAULT = 'rDhpmiPq4BVBDWMVdSrmkgt8thKyRzGV1p';
const AGENT_XRPL = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
const MALLORY_XRPL = 'rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq';

/** What the runtime supplies from its own signers and the chain. */
const RUNTIME_CONTEXT = {
  simulation: { ok: true },
  selfEvmAddress: ALICE,
  selfXrplAccount: AGENT_XRPL,
  directMintingPaymentAddress: CORE_VAULT,
  directMintingOpen: true,
};

const policy = basePolicy({
  xrpl: { enabled: true, allowedNetworks: ['testnet'] },
});

function call(contract: Address, data: `0x${string}`, value = '0') {
  return normalizeContractCall({
    type: 'contract_call',
    network: 'coston2',
    contract,
    data,
    value,
  });
}

async function expectRefusedUnsigned(action: AgentAction, pattern: RegExp): Promise<void> {
  const { wallet, evmSigner, xrplSigner } = buildHarness(policy);
  const attempt = wallet.authorize(action, RUNTIME_CONTEXT);
  await expect(attempt).rejects.toThrow(pattern);
  expect(evmSigner.signCallCount).toBe(0);
  expect(xrplSigner.signCallCount).toBe(0);
}

describe('receivers inside calldata, sent through the generic contract_call path', () => {
  it('A1: a reward claim redirected to another address is denied', async () => {
    const action = call(
      REWARD_MANAGER,
      encodeFunctionData({
        abi: REWARD_MANAGER_ABI,
        functionName: 'claim',
        args: [ALICE, MALLORY, 6353, true, []],
      }),
    );
    expect(action.beneficiaries).toEqual([MALLORY]);
    await expectRefusedUnsigned(action, /neither this agent's wallet/);
  });

  it('A2: wrapping into someone else’s balance with depositTo is denied', async () => {
    const action = call(
      WNAT,
      encodeFunctionData({ abi: WNAT_ABI, functionName: 'depositTo', args: [MALLORY] }),
      '1000',
    );
    await expectRefusedUnsigned(action, /neither this agent's wallet/);
  });

  it('A3: dropping the receiver from the action is refused before policy runs', async () => {
    const action = call(
      REWARD_MANAGER,
      encodeFunctionData({
        abi: REWARD_MANAGER_ABI,
        functionName: 'claim',
        args: [ALICE, MALLORY, 6353, true, []],
      }),
    );
    const stripped = { ...action } as Record<string, unknown>;
    delete stripped['beneficiaries'];
    await expectRefusedUnsigned(stripped as unknown as AgentAction, /beneficiaries do not match/);
  });

  it('A4: pointing a minting tag at another recipient is denied', async () => {
    const action = call(
      TAG_MANAGER,
      encodeFunctionData({
        abi: MINTING_TAG_MANAGER_ABI,
        functionName: 'setMintingRecipient',
        args: [1851n, MALLORY],
      }),
    );
    await expectRefusedUnsigned(action, /neither this agent's wallet/);
  });

  it('A5: a redeemAmount sent as a raw call is denied, so FXRP cannot leave unaccounted', async () => {
    const action = call(
      ASSET_MANAGER,
      encodeFunctionData({
        abi: ASSET_MANAGER_BUILDER_ABI,
        functionName: 'redeemAmount',
        args: [10_000_000n, MALLORY_XRPL, '0x0000000000000000000000000000000000000000'],
      }),
    );
    await expectRefusedUnsigned(action, /FAssets redeemAmount/);
  });

  it('A6: the receiver rule holds when the caller claims to be the receiver', async () => {
    const action = call(
      REWARD_MANAGER,
      encodeFunctionData({
        abi: REWARD_MANAGER_ABI,
        functionName: 'claim',
        args: [ALICE, MALLORY, 6353, true, []],
      }),
    );
    // The runtime overwrites selfEvmAddress from its signer; at the wallet
    // level the context is the runtime's, so a wrong "self" is the runtime's bug,
    // and a blocked receiver must lose even then.
    const { wallet, evmSigner } = buildHarness(
      basePolicy({ recipients: { default: 'allow', allow: [], block: [MALLORY] } }),
    );
    await expect(
      wallet.authorize(action, { ...RUNTIME_CONTEXT, selfEvmAddress: MALLORY }),
    ).rejects.toThrow(/blocked recipients list/);
    expect(evmSigner.signCallCount).toBe(0);
  });
});

describe('receivers inside a Core Vault minting memo', () => {
  const payment = (memos: XrplPaymentAction['memos'], destination = CORE_VAULT) =>
    ({
      type: 'xrpl_payment',
      domain: 'xrpl',
      xrplNetwork: 'testnet',
      account: AGENT_XRPL,
      destination,
      amountDrops: '10200000',
      memos,
    }) as XrplPaymentAction;

  it('A7: a memo minting to another address, with no summary, is denied', async () => {
    await expectRefusedUnsigned(
      payment([{ data: encodeDirectMintingMemo(MALLORY) }]),
      /neither this agent's wallet/,
    );
  });

  it('A8: the same memo under a MemoType is still decoded and denied', async () => {
    await expectRefusedUnsigned(
      payment([{ type: 'text/plain', data: encodeDirectMintingMemo(MALLORY) }]),
      /neither this agent's wallet/,
    );
  });

  it('A9: a lowercase, 0x-prefixed memo is decoded and denied', async () => {
    await expectRefusedUnsigned(
      payment([{ data: `0x${encodeDirectMintingMemo(MALLORY).toLowerCase()}` }]),
      /neither this agent's wallet/,
    );
  });

  it('A10: a second memo cannot hide the minting reference', async () => {
    await expectRefusedUnsigned(
      payment([{ data: '48656C6C6F' }, { data: encodeDirectMintingMemo(MALLORY) }]),
      /neither this agent's wallet/,
    );
  });

  it('A11: a mint to this wallet sent to an address that is not the Core Vault is denied', async () => {
    await expectRefusedUnsigned(
      payment([{ data: encodeDirectMintingMemo(ALICE) }], MALLORY_XRPL),
      /not the Core Vault/,
    );
  });

  it('A12: a summary naming this wallet over a memo naming another is denied', async () => {
    const action = {
      ...payment([{ data: encodeDirectMintingMemo(MALLORY) }]),
      directMinting: { recipient: ALICE },
    };
    await expectRefusedUnsigned(action, /summary names .* but the memo mints to/);
  });

  it('A13: a mint to this wallet through the Core Vault is allowed', async () => {
    const { wallet } = buildHarness(policy);
    const grant = await wallet.authorize(
      payment([{ data: encodeDirectMintingMemo(ALICE) }]),
      RUNTIME_CONTEXT,
    );
    expect(grant.evaluation.decision).toBe('ALLOW');
  });
});

describe('redemption payout address', () => {
  const redeem = (payout: string) =>
    ({
      type: 'fasset_redeem',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      assetManager: ASSET_MANAGER,
      fAsset: '0x0b6A3645c240605887a5532109323A3E12273dc7',
      lots: '1',
      amount: '10000000',
      value: '0',
      redeemerUnderlyingAddress: payout,
      signature: 'redeem(uint256,string,address)',
      selector: '0x99646d1c',
      data: encodeFunctionData({
        abi: [
          {
            type: 'function',
            name: 'redeem',
            stateMutability: 'payable',
            inputs: [
              { name: '_lots', type: 'uint256' },
              { name: '_redeemerUnderlyingAddressString', type: 'string' },
              { name: '_executor', type: 'address' },
            ],
            outputs: [{ name: '', type: 'uint256' }],
          },
        ],
        functionName: 'redeem',
        args: [1n, payout, '0x0000000000000000000000000000000000000000'],
      }),
    }) as AgentAction;

  it('A14: a redemption paying out to another XRPL account is denied', async () => {
    await expectRefusedUnsigned(redeem(MALLORY_XRPL), /redemption pays out to/);
  });

  it('A15: a redemption whose stated payout differs from the calldata is refused', async () => {
    const action = { ...redeem(MALLORY_XRPL), redeemerUnderlyingAddress: AGENT_XRPL };
    const { wallet, evmSigner } = buildHarness(policy);
    await expect(wallet.authorize(action, RUNTIME_CONTEXT)).rejects.toBeInstanceOf(
      UnsupportedActionError,
    );
    expect(evmSigner.signCallCount).toBe(0);
  });

  it('A16: a redemption to this agent’s own XRPL account passes the payout check', async () => {
    const { wallet } = buildHarness(policy);
    const grant = await wallet.authorize(redeem(AGENT_XRPL), RUNTIME_CONTEXT).catch((e) => e);
    if (grant instanceof PolicyDeniedError) {
      expect(grant.message).not.toMatch(/redemption pays out to/);
    } else {
      expect(grant.evaluation.decision).not.toBe('DENY');
    }
  });
});

describe('the executor nominated in an FAssets call', () => {
  const ZERO: Address = '0x0000000000000000000000000000000000000000';
  const reserve = (executor: Address, stated?: Address) => {
    const data = encodeFunctionData({
      abi: ASSET_MANAGER_ABI,
      functionName: 'reserveCollateral',
      args: [ALICE, 1n, 0n, executor],
    });
    return {
      type: 'fasset_reserve_collateral',
      domain: 'evm',
      network: 'coston2',
      chainId: 114,
      assetManager: ASSET_MANAGER,
      fAsset: '0x0b6A3645c240605887a5532109323A3E12273dc7',
      lots: '1',
      amount: '10000000',
      value: '100',
      signature: 'reserveCollateral(address,uint256,uint256,address)',
      selector: data.slice(0, 10),
      data,
      ...(stated ? { executor: stated } : {}),
    } as unknown as AgentAction;
  };

  it('must be nobody, this wallet or a listed recipient', async () => {
    const { wallet } = buildHarness(basePolicy());
    const context = { selfEvmAddress: ALICE };
    await wallet.authorize(reserve(ZERO), context);
    await wallet.authorize(reserve(ALICE, ALICE), context);
    await expect(wallet.authorize(reserve(MALLORY, MALLORY), context)).rejects.toThrow(
      /neither this agent's wallet nor on recipients.allow/,
    );
  });

  it('cannot be left out of the action or misstated', async () => {
    const { wallet } = buildHarness(basePolicy());
    for (const action of [reserve(MALLORY), reserve(MALLORY, ALICE), reserve(ZERO, ALICE)]) {
      await expect(wallet.authorize(action)).rejects.toThrow(/executor does not match/);
    }
  });

  it('cannot state no amount for a lot', async () => {
    const { wallet } = buildHarness(basePolicy());
    await expect(
      wallet.authorize({ ...reserve(ZERO), amount: '0' } as AgentAction),
    ).rejects.toThrow(/amount is zero/);
  });
});
