/**
 * FAssets / FXRP.
 *
 * Before this file the FAssets module had no offline coverage at all: its only
 * test was `tests/live/coston2.test.ts`, which needs a network and is opt-in.
 * So every minting rule below was previously enforced only by reading the code.
 *
 * The focus is `prepareMintingPayment`, the step that turns a reservation into
 * a mint. Its three load-bearing details each have a way of failing that costs
 * the caller real money and produces no error at the time:
 *
 * - underpaying by omitting the agent's minting fee leaves the reservation
 *   unpaid until it expires, losing the reservation fee;
 * - a missing or malformed payment reference means the agent cannot attribute
 *   the payment, with the same outcome and the XRP gone too;
 * - paying a reservation that is no longer active sends XRP against nothing.
 *
 * Fixture values are the shapes returned by Coston2 on 2026-09-29: 6 minting
 * decimals, a 10_000_000 UBA lot, `AssetManager`
 * `0xc1Ca88b937d0b528842F95d5731ffB586f4fbDFA`.
 */

import { describe, expect, it } from 'vitest';
import { toFunctionSelector } from 'viem';
import { ASSET_MANAGER_ABI, FAssets } from '../src/fassets/index.js';
import { UnsupportedActionError } from '../src/core/errors.js';
import type { Address } from '../src/core/types.js';

const ASSET_MANAGER: Address = '0xc1Ca88b937d0b528842F95d5731ffB586f4fbDFA';
const FASSET: Address = '0x0b6A3645c240605887a5532109323A3E12273dc7';
const AGENT_VAULT: Address = '0x55c815260cBE6c45Fe5bFe5FF32E3C7D746f14dC';
const ZERO: Address = '0x0000000000000000000000000000000000000000';

/** The agent's XRPL address that a minter pays. */
const AGENT_XRPL = 'rEyj8nsHLdgt79KJWzXR5BgF7ZbaohbXwq';
/** The minter's own XRPL account. */
const MINTER_XRPL = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';

const PAYMENT_REFERENCE = `0x${'ab'.repeat(32)}` as const;

const RESERVATION = {
  collateralReservationId: 42n,
  agentVault: AGENT_VAULT,
  minter: '0x86Eb54288f0d86ebB6EF3883f62034D55e5459D9' as Address,
  paymentAddress: AGENT_XRPL,
  paymentReference: PAYMENT_REFERENCE,
  valueUBA: 10_000_000n,
  mintingFeeUBA: 25_000n,
  reservationFeeNatWei: 2_079_822_913_871_746_713n,
  firstUnderlyingBlock: 1_000n,
  lastUnderlyingBlock: 1_500n,
  lastUnderlyingTimestamp: 1_790_000_000n,
  executor: ZERO,
  executorFeeNatWei: 0n,
  status: 0,
};

type Overrides = Partial<typeof RESERVATION> & {
  assetMintingDecimals?: number;
  mintingPaused?: boolean;
  emergencyPaused?: boolean;
  emergencyPausedUntil?: bigint;
};

/** The Core Vault XRPL address on Coston2, as directMintingPaymentAddress() returns it. */
const CORE_VAULT = 'rDhpmiPq4BVBDWMVdSrmkgt8thKyRzGV1p';

/**
 * A `PublicClient` stub answering only the reads FAssets performs. Anything
 * unexpected throws rather than returning a plausible zero, so a test cannot
 * pass because a read silently returned nothing.
 */
function buildFAssets(overrides: Overrides = {}): FAssets {
  const decimals = overrides.assetMintingDecimals ?? 6;
  const reservation = { ...RESERVATION, ...overrides };

  const client = {
    async readContract({ functionName }: { functionName: string }): Promise<unknown> {
      switch (functionName) {
        case 'lotSize':
          return 10_000_000n;
        case 'assetMintingDecimals':
          return BigInt(decimals);
        case 'assetMintingGranularityUBA':
          return 1n;
        case 'fAsset':
          return FASSET;
        case 'mintingPaused':
          return overrides.mintingPaused ?? false;
        case 'emergencyPaused':
          return overrides.emergencyPaused ?? false;
        case 'emergencyPausedUntil':
          return overrides.emergencyPausedUntil ?? 0n;
        case 'directMintingPaymentAddress':
          return CORE_VAULT;
        case 'collateralReservationInfo':
          return reservation;
        case 'collateralReservationFee':
          return 2_079_822_913_871_746_713n;
        default:
          throw new Error(`unexpected read: ${functionName}`);
      }
    },
  } as unknown as ConstructorParameters<typeof FAssets>[0];

  const registry = {
    async address(): Promise<Address> {
      return ASSET_MANAGER;
    },
    async tryAddress(): Promise<Address> {
      return ASSET_MANAGER;
    },
    async addressOfFirst(): Promise<{ name: string; address: Address }> {
      return { name: 'AssetManagerFXRP', address: ASSET_MANAGER };
    },
  } as unknown as ConstructorParameters<typeof FAssets>[1];

  return new FAssets(client, registry, 'coston2');
}

describe('FAssets Core Vault minting', () => {
  const RECIPIENT: Address = '0xA0BB5d2b07D758325A0611b38067FC2E25b0a82c';

  it('pays the Core Vault with a 32-byte memo naming the recipient', async () => {
    const action = await buildFAssets().prepareDirectMintingPayment({
      account: MINTER_XRPL,
      amountDrops: '10200000',
      recipient: RECIPIENT,
    });
    expect(action).toMatchObject({
      type: 'xrpl_payment',
      destination: CORE_VAULT,
      amountDrops: '10200000',
      directMinting: { recipient: RECIPIENT },
    });
    // The exact memo the Coston2 executor and FDC proof saw on 2026-11-26.
    expect(action.memos).toEqual([
      { data: '464250526641001800000000A0BB5D2B07D758325A0611B38067FC2E25B0A82C' },
    ]);
  });

  it('refuses during an emergency pause, which mintingPaused() does not report', async () => {
    // Coston2 on 2026-11-26: emergencyPaused() true, mintingPaused() false, and
    // executeDirectMinting reverted with EmergencyPauseActive().
    const paused = buildFAssets({ emergencyPaused: true, emergencyPausedUntil: 1_795_811_529n });
    await expect(
      paused.prepareDirectMintingPayment({
        account: MINTER_XRPL,
        amountDrops: '10200000',
        recipient: RECIPIENT,
      }),
    ).rejects.toThrow(/emergency pause until 2026-11-27T20:32:09\.000Z/);
  });

  it('still mints through the Core Vault when only legacy minting is paused', async () => {
    // mintingPaused() guards collateral reservations only; executeDirectMinting
    // is gated by the emergency pause alone (DirectMintingFacet: notEmergencyPaused).
    const action = await buildFAssets({ mintingPaused: true }).prepareDirectMintingPayment({
      account: MINTER_XRPL,
      amountDrops: '10200000',
      recipient: RECIPIENT,
    });
    expect(action).toMatchObject({
      destination: CORE_VAULT,
      directMinting: { recipient: RECIPIENT },
    });
  });

  it('refuses a non-positive amount', async () => {
    await expect(
      buildFAssets().prepareDirectMintingPayment({
        account: MINTER_XRPL,
        amountDrops: '0',
        recipient: RECIPIENT,
      }),
    ).rejects.toBeInstanceOf(UnsupportedActionError);
  });
});

describe('FAssets minting payment', () => {
  it('pays the lot value plus the agent minting fee, not the value alone', async () => {
    const action = await buildFAssets().prepareMintingPayment({
      collateralReservationId: 42n,
      account: MINTER_XRPL,
    });

    // 10_000_000 UBA value + 25_000 UBA fee, and for FXRP 1 UBA is 1 drop.
    expect(action.amountDrops).toBe('10025000');
    expect(action.amountDrops).not.toBe('10000000');
    expect(action.destination).toBe(AGENT_XRPL);
    expect(action.account).toBe(MINTER_XRPL);
    expect(action.type).toBe('xrpl_payment');
  });

  it('carries the payment reference as bare uppercase hex with no 0x prefix', async () => {
    const action = await buildFAssets().prepareMintingPayment({
      collateralReservationId: 42n,
      account: MINTER_XRPL,
    });

    expect(action.memos).toHaveLength(1);
    const memo = action.memos?.[0];
    expect(memo?.data).toBe('AB'.repeat(32));
    expect(memo?.data.startsWith('0x')).toBe(false);
    expect(memo?.type).toBe('text/plain');
  });

  it('exposes the reservation deadlines so a caller can refuse a doomed payment', async () => {
    const action = await buildFAssets().prepareMintingPayment({
      collateralReservationId: 42n,
      account: MINTER_XRPL,
    });

    expect(action.fassetsMinting.lastUnderlyingBlock).toBe('1500');
    expect(action.fassetsMinting.lastUnderlyingTimestamp).toBe('1790000000');
    expect(action.fassetsMinting.collateralReservationId).toBe('42');
    expect(action.fassetsMinting.agentVault).toBe(AGENT_VAULT);
    expect(action.fassetsMinting.paymentReference).toBe(PAYMENT_REFERENCE);
  });

  it.each([
    ['successful', 1],
    ['defaulted', 2],
    ['expired', 3],
  ])('refuses to pay a reservation that is %s', async (_label, status) => {
    await expect(
      buildFAssets({ status }).prepareMintingPayment({
        collateralReservationId: 42n,
        account: MINTER_XRPL,
      }),
    ).rejects.toThrow(UnsupportedActionError);
  });

  it('defaults to XRPL testnet for Coston2 rather than mainnet', async () => {
    const action = await buildFAssets().prepareMintingPayment({
      collateralReservationId: 42n,
      account: MINTER_XRPL,
    });
    expect(action.xrplNetwork).toBe('testnet');
  });

  it('honours an explicit XRPL network', async () => {
    const action = await buildFAssets().prepareMintingPayment({
      collateralReservationId: 42n,
      account: MINTER_XRPL,
      xrplNetwork: 'devnet',
    });
    expect(action.xrplNetwork).toBe('devnet');
  });

  it('scales up when minting decimals are coarser than XRPL drops', async () => {
    const action = await buildFAssets({
      assetMintingDecimals: 3,
      valueUBA: 10_000n,
      mintingFeeUBA: 25n,
    }).prepareMintingPayment({ collateralReservationId: 42n, account: MINTER_XRPL });

    // 10_025 base units at 3 decimals is 10.025 units, which is 10_025_000 drops.
    expect(action.amountDrops).toBe('10025000');
  });

  it('fails loudly rather than truncating when drops cannot represent the amount', async () => {
    await expect(
      buildFAssets({
        assetMintingDecimals: 9,
        valueUBA: 10_000_000_001n,
        mintingFeeUBA: 0n,
      }).prepareMintingPayment({ collateralReservationId: 42n, account: MINTER_XRPL }),
    ).rejects.toThrow(/cannot be expressed exactly/);
  });

  it('passes an idempotency key through to the action', async () => {
    const action = await buildFAssets().prepareMintingPayment({
      collateralReservationId: 42n,
      account: MINTER_XRPL,
      idempotencyKey: 'mint-42',
      taskId: 'task-1',
    });
    expect(action.idempotencyKey).toBe('mint-42');
    expect(action.taskId).toBe('task-1');
  });
});

describe('FAssets reservation and redemption', () => {
  it('attaches the collateral reservation fee as native value', async () => {
    const action = await buildFAssets().prepareReserveCollateral({
      lots: 1n,
      agentVault: AGENT_VAULT,
    });

    expect(action.type).toBe('fasset_reserve_collateral');
    expect(action.assetManager).toBe(ASSET_MANAGER);
    expect(BigInt(action.value)).toBeGreaterThan(0n);
    expect(action.amount).toBe('10000000');
  });

  it('refuses to reserve while minting is paused', async () => {
    await expect(
      buildFAssets({ mintingPaused: true }).prepareReserveCollateral({ lots: 1n }),
    ).rejects.toThrow(UnsupportedActionError);
  });

  it('prepares a redemption for the requested lots', async () => {
    const action = await buildFAssets().prepareRedeem({
      lots: 2n,
      redeemerUnderlyingAddress: MINTER_XRPL,
    });

    expect(action.type).toBe('fasset_redeem');
    expect(action.assetManager).toBe(ASSET_MANAGER);
    expect(action.amount).toBe('20000000');
  });
});

describe('FAssets: every call binds its signature to its calldata', () => {
  type AbiParam = { name?: string; type: string; components?: readonly AbiParam[] };

  /** A zero value of the right shape for any ABI parameter. */
  function zero(param: AbiParam): unknown {
    if (param.type.endsWith('[]')) return [];
    if (param.type === 'tuple') {
      return Object.fromEntries((param.components ?? []).map((c) => [c.name ?? '', zero(c)]));
    }
    if (param.type === 'bool') return false;
    if (param.type === 'address') return ZERO;
    if (param.type === 'string') return '';
    if (param.type === 'bytes') return '0x';
    if (param.type.startsWith('bytes')) return `0x${'00'.repeat(Number(param.type.slice(5)))}`;
    return 0n;
  }

  it('builds a self-execute minting call whose selector matches its calldata', async () => {
    const fragment = ASSET_MANAGER_ABI.find(
      (entry) => entry.type === 'function' && entry.name === 'executeMinting',
    ) as { inputs: readonly AbiParam[] };
    const action = await buildFAssets().prepareExecuteMinting({
      collateralReservationId: 42n,
      payment: zero(fragment.inputs[0] as AbiParam),
      lots: 1n,
    });
    expect(action.data?.slice(0, 10)).toBe(action.selector);
    expect(toFunctionSelector(action.signature as string)).toBe(action.selector);
    expect(action.signature).toMatch(/^executeMinting\(\(bytes32\[\],\(/);
  });

  it('binds reserveCollateral the same way', async () => {
    const action = await buildFAssets().prepareReserveCollateral({
      lots: 1n,
      agentVault: AGENT_VAULT,
    });
    expect(action.data?.slice(0, 10)).toBe(action.selector);
    expect(toFunctionSelector(action.signature as string)).toBe(action.selector);
  });
});
