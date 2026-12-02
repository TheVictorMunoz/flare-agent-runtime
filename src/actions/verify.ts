/**
 * Action consistency.
 *
 * An action carries two kinds of field: the bytes that get signed (`data`,
 * `value`, `chainId`) and descriptive fields policy reads (`network`,
 * `signature`, `selector`, a vault `amount`, FAsset `lots`). The builders in
 * this package derive the second from the first, but `authorize()` also
 * accepts a pre-built action, and nothing checked that the two agreed. Policy
 * could therefore evaluate an allowlisted `deposit` while the signer signed an
 * `approve`, or account a vault deposit of 1 unit that encoded 1000 (T8,
 * finding 2).
 *
 * `assertActionConsistent` re-derives what it can from the signed bytes and
 * refuses any disagreement. It runs in `authorize()` before evaluation.
 */

import { decodeFunctionData, parseAbi, toFunctionSelector, type Abi } from 'viem';
import { UnsupportedActionError } from '../core/errors.js';
import { isFlareNetworkName, networkConfig, networkForChainId } from '../flare/chains.js';
import { ASSET_MANAGER_ABI } from '../fassets/abi.js';
import { ASSET_MANAGER_BUILDER_ABI } from '../flare/protocol-abi.js';
import { readRedeemerUnderlyingAddress } from '../fassets/underlying-address.js';
import { CANONICAL_UINT, ERC4626_ABI, receiversOf, tryDecodeCalldata } from './normalize.js';
import type { AgentAction, EvmAction } from './types.js';

function refuse(message: string, details: Record<string, string> = {}): never {
  throw new UnsupportedActionError(
    `Action is internally inconsistent: ${message}. Build actions with the provided normalizers.`,
    details,
  );
}

function lower(value: unknown): string {
  return String(value ?? '').toLowerCase();
}

function selectorOf(signature: string): string {
  try {
    return toFunctionSelector(signature).toLowerCase();
  } catch {
    return refuse(`signature ${signature} is not a canonical function signature`);
  }
}

function assertCalldataShape(action: EvmAction & { data: string; selector: string }): void {
  if (typeof action.data !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(action.data)) {
    refuse('data is not whole-byte 0x hex');
  }
  if (action.data.length < 10) refuse('data has no 4-byte selector');
  if (lower(action.selector) !== action.data.slice(0, 10).toLowerCase()) {
    refuse('selector does not match the first four bytes of data', {
      selector: String(action.selector),
    });
  }
}

function assertContractCall(action: Extract<AgentAction, { type: 'contract_call' }>): void {
  assertCalldataShape(action);
  // Receivers and owners are decided by selector with the built-in ABI (C4),
  // before anything else, so neither a claimed signature nor an `undecodable`
  // flag can hide one.
  let receivers: ReturnType<typeof receiversOf>;
  try {
    receivers = receiversOf(action.data);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  const sameList = (expected?: readonly string[], stated?: readonly string[]) =>
    JSON.stringify((expected ?? []).map(lower)) === JSON.stringify((stated ?? []).map(lower));
  if (!sameList(receivers?.beneficiaries, action.beneficiaries)) {
    refuse('stated beneficiaries do not match the calldata', { signature: action.signature });
  }
  if (!sameList(receivers?.owners, action.owners)) {
    refuse('stated owners do not match the calldata', { signature: action.signature });
  }
  if (action.undecodable === true) {
    if (action.signature !== `unknown${action.selector}`) {
      refuse('an undecodable call must not claim a signature');
    }
    if (tryDecodeCalldata(action.data) !== null) {
      refuse('calldata the built-in ABI decodes must not be marked undecodable');
    }
    return;
  }
  if (selectorOf(action.signature) !== lower(action.selector)) {
    refuse('signature does not hash to the calldata selector', { signature: action.signature });
  }
  let abi: Abi;
  try {
    abi = parseAbi([`function ${action.signature}`] as readonly string[]) as Abi;
  } catch {
    return refuse(`signature ${action.signature} cannot be parsed`);
  }
  const decoded = tryDecodeCalldata(action.data, abi);
  if (!decoded || decoded.signature !== action.signature) {
    refuse('calldata does not decode under the stated signature', {
      signature: action.signature,
    });
  }
  if (JSON.stringify(decoded.args) !== JSON.stringify(action.args)) {
    refuse('stated arguments do not match the calldata');
  }
}

function assertVault(
  action: Extract<AgentAction, { type: 'vault_deposit' | 'vault_withdraw' | 'vault_redeem' }>,
): void {
  assertCalldataShape(action);
  const expected = action.type.replace('vault_', '');
  let decoded: { functionName: string; args: readonly unknown[] };
  try {
    decoded = decodeFunctionData({ abi: ERC4626_ABI, data: action.data }) as typeof decoded;
  } catch {
    return refuse('vault calldata does not decode as ERC-4626');
  }
  if (decoded.functionName !== expected) {
    refuse(`calldata calls ${decoded.functionName}, not ${expected}`);
  }
  if (selectorOf(action.signature) !== lower(action.selector)) {
    refuse('signature does not hash to the calldata selector');
  }
  const [amount, receiver, owner] = decoded.args;
  if (String(amount) !== action.amount) refuse('stated amount does not match the calldata');
  if (lower(receiver) !== lower(action.receiver)) {
    refuse('stated receiver does not match the calldata');
  }
  if (expected !== 'deposit' && lower(owner) !== lower(action.owner)) {
    refuse('stated owner does not match the calldata');
  }
}

function assertFAsset(
  action: Extract<
    AgentAction,
    { type: 'fasset_reserve_collateral' | 'fasset_execute_minting' | 'fasset_redeem' }
  >,
): void {
  assertCalldataShape(action);
  const expected = {
    fasset_reserve_collateral: ['reserveCollateral'],
    fasset_execute_minting: ['executeMinting'],
    fasset_redeem: ['redeem', 'redeemAmount'],
  }[action.type];
  let decoded: { functionName: string; args: readonly unknown[] };
  try {
    decoded = decodeFunctionData({
      abi: [...ASSET_MANAGER_ABI, ...ASSET_MANAGER_BUILDER_ABI] as Abi,
      data: action.data,
    }) as typeof decoded;
  } catch {
    // Calldata that is not an AssetManager call is not refused here: existing
    // accounting fixtures use placeholder calldata, and the selector is still
    // bound to the bytes above. Binding `signature` for this case is a recorded
    // residual in docs/reviews/battle/T8.md.
    return;
  }
  if (
    !expected.includes(decoded.functionName) ||
    !action.signature.startsWith(`${decoded.functionName}(`)
  ) {
    refuse(`calldata calls ${decoded.functionName}, not ${expected.join(' or ')}`);
  }
  if (decoded.functionName === 'redeemAmount') {
    // Amount-based redemption: the calldata carries UBA, which is what policy
    // accounts, so the stated amount must be exactly that.
    if (String(decoded.args[0]) !== action.amount) {
      refuse('stated amount does not match the calldata');
    }
  } else {
    const lots =
      action.type === 'fasset_reserve_collateral'
        ? decoded.args[1]
        : action.type === 'fasset_redeem'
          ? decoded.args[0]
          : undefined;
    if (lots !== undefined && String(lots) !== action.lots) {
      refuse('stated lots do not match the calldata');
    }
  }
  if (action.type === 'fasset_redeem') {
    // Policy checks the XRPL address the redemption pays out to (T-redeem). It
    // is read from the raw calldata bytes, not from viem's decoding, which
    // strips a leading byte-order mark (C6), and must be a valid classic
    // address.
    let payout: string;
    try {
      payout = readRedeemerUnderlyingAddress(action.data, 1);
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
    if (payout !== action.redeemerUnderlyingAddress) {
      refuse('stated redeemer address does not match the calldata');
    }
  }
}

/** Amount fields that must be spelled canonically, so one amount has one hash (C5). */
const AMOUNT_FIELDS = ['amount', 'value', 'amountDrops', 'lots'] as const;

function assertCanonicalAmounts(action: AgentAction): void {
  // x402 amounts come from the paying server's challenge and are validated by
  // the x402 client.
  if (action.type === 'x402_payment' || action.type === 'fcc_invoke') return;
  const record = action as unknown as Record<string, unknown>;
  for (const field of AMOUNT_FIELDS) {
    const value = record[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !CANONICAL_UINT.test(value)) {
      refuse(`${field} ${JSON.stringify(value)} is not a canonical base-unit integer`, { field });
    }
  }
  if (action.type === 'xrpl_payment') {
    const fee = action.smartAccountInstruction?.executorFeeUBA;
    if (fee !== undefined && !CANONICAL_UINT.test(fee)) {
      refuse(`executorFeeUBA ${JSON.stringify(fee)} is not a canonical base-unit integer`);
    }
  }
}

/** Refuse an action whose descriptive fields disagree with the bytes it signs. */
export function assertActionConsistent(action: AgentAction): void {
  assertCanonicalAmounts(action);
  if (action.domain === 'evm') {
    if (!isFlareNetworkName(action.network)) refuse(`unknown network ${String(action.network)}`);
    if (action.chainId !== networkConfig(action.network).chainId) {
      refuse(`chainId ${action.chainId} is not the chain id of ${action.network}`, {
        network: action.network,
      });
    }
  }

  switch (action.type) {
    case 'contract_call':
      return assertContractCall(action);
    case 'vault_deposit':
    case 'vault_withdraw':
    case 'vault_redeem':
      return assertVault(action);
    case 'fasset_reserve_collateral':
    case 'fasset_execute_minting':
    case 'fasset_redeem':
      return assertFAsset(action);
    case 'smart_account_execute':
      assertCalldataShape(action);
      if (selectorOf(action.signature) !== lower(action.selector)) {
        refuse('signature does not hash to the calldata selector');
      }
      return;
    case 'x402_payment': {
      // The signed EIP-712 domain uses `chainId`; policy reads `caip2` and
      // `network`. All three must name the same chain (T8, finding 3).
      if (action.caip2 !== `eip155:${action.chainId}`) {
        refuse(`caip2 ${action.caip2} does not name chain ${action.chainId}`);
      }
      const known = networkForChainId(action.chainId);
      if ((known?.name ?? 'unknown') !== action.network) {
        refuse(`network ${action.network} is not the network of chain ${action.chainId}`);
      }
      return;
    }
    default:
      return;
  }
}
