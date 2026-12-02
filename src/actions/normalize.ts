/**
 * Normalization of caller input into `AgentAction`.
 *
 * This is the only supported way to build an action. The advanced raw-transaction
 * path lives here too: it is decoded as far as it can be, and anything that
 * cannot be decoded is marked `undecodable` so the policy engine can fail closed.
 */

import {
  decodeFunctionData,
  encodeFunctionData,
  toFunctionSelector,
  toFunctionSignature,
  parseAbi,
  type Abi,
  type AbiFunction,
} from 'viem';
import { UnsupportedActionError } from '../core/errors.js';
import type { Address, Hex } from '../core/types.js';
import type {
  AgentAction,
  ContractCallAction,
  EvmAction,
  NativeTransferAction,
  TokenApproveAction,
  TokenTransferAction,
} from './types.js';
import { chainIdFor, type FlareNetworkName } from '../flare/chains.js';
import { FLARE_PROTOCOL_ABI, RECEIVER_ARGUMENTS } from '../flare/protocol-abi.js';

export const ERC20_ABI = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
]);

export const ERC4626_ABI = parseAbi([
  'function asset() view returns (address)',
  'function deposit(uint256 assets, address receiver) returns (uint256)',
  'function withdraw(uint256 assets, address receiver, address owner) returns (uint256)',
  'function redeem(uint256 shares, address receiver, address owner) returns (uint256)',
  'function mint(uint256 shares, address receiver) returns (uint256)',
  'function previewDeposit(uint256 assets) view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
]);

/**
 * A base-unit amount in its one canonical spelling: digits, no sign, no leading
 * zeros except `0` itself.
 *
 * The same-action guard compares action hashes, and `"06"` and `"6"` hash
 * differently while meaning the same amount, so a non-canonical spelling let a
 * second copy of an open payment through (C5).
 */
export const CANONICAL_UINT = /^(0|[1-9]\d*)$/;

export function requireDecimalString(value: string | bigint, field: string): string {
  const text = typeof value === 'bigint' ? value.toString() : value.trim();
  if (!CANONICAL_UINT.test(text)) {
    throw new UnsupportedActionError(
      `Field ${field} must be a non-negative integer in base units with no leading zeros, got ${JSON.stringify(value)}`,
      { field },
    );
  }
  return text;
}

function requireAddress(value: string, field: string): Address {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new UnsupportedActionError(`Field ${field} must be a 20-byte 0x address`, { field });
  }
  return value as Address;
}

export interface NativeTransferInput {
  type: 'native_transfer';
  network: FlareNetworkName;
  recipient: string;
  amount: string | bigint;
  from?: string;
  taskId?: string;
  idempotencyKey?: string;
}

export interface TokenTransferInput {
  type: 'token_transfer';
  network: FlareNetworkName;
  token: string;
  recipient: string;
  amount: string | bigint;
  decimals?: number;
  symbol?: string;
  from?: string;
  taskId?: string;
  idempotencyKey?: string;
}

export interface TokenApproveInput {
  type: 'token_approve';
  network: FlareNetworkName;
  token: string;
  spender: string;
  amount: string | bigint;
  decimals?: number;
  symbol?: string;
  from?: string;
  taskId?: string;
  idempotencyKey?: string;
}

export interface ContractCallInput {
  type: 'contract_call';
  network: FlareNetworkName;
  contract: string;
  /** Human-readable ABI fragments, e.g. `['function deposit(uint256,address)']`. */
  abi?: readonly string[] | Abi;
  functionName?: string;
  args?: readonly unknown[];
  /** Pre-encoded calldata. Used when `abi`/`functionName` are absent. */
  data?: string;
  value?: string | bigint;
  from?: string;
  taskId?: string;
  idempotencyKey?: string;
}

export type ActionInput =
  NativeTransferInput | TokenTransferInput | TokenApproveInput | ContractCallInput;

function baseEvm(input: {
  network: FlareNetworkName;
  from?: string;
  taskId?: string;
  idempotencyKey?: string;
}) {
  return {
    domain: 'evm' as const,
    network: input.network,
    chainId: chainIdFor(input.network),
    ...(input.from ? { from: requireAddress(input.from, 'from') } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
  };
}

export function normalizeNativeTransfer(input: NativeTransferInput): NativeTransferAction {
  return {
    type: 'native_transfer',
    ...baseEvm(input),
    recipient: requireAddress(input.recipient, 'recipient'),
    amount: requireDecimalString(input.amount, 'amount'),
  };
}

export function normalizeTokenTransfer(input: TokenTransferInput): TokenTransferAction {
  return {
    type: 'token_transfer',
    ...baseEvm(input),
    token: requireAddress(input.token, 'token'),
    recipient: requireAddress(input.recipient, 'recipient'),
    amount: requireDecimalString(input.amount, 'amount'),
    ...(input.decimals !== undefined ? { decimals: input.decimals } : {}),
    ...(input.symbol ? { symbol: input.symbol } : {}),
  };
}

export function normalizeTokenApprove(input: TokenApproveInput): TokenApproveAction {
  return {
    type: 'token_approve',
    ...baseEvm(input),
    token: requireAddress(input.token, 'token'),
    spender: requireAddress(input.spender, 'spender'),
    amount: requireDecimalString(input.amount, 'amount'),
    ...(input.decimals !== undefined ? { decimals: input.decimals } : {}),
    ...(input.symbol ? { symbol: input.symbol } : {}),
  };
}

/**
 * ABI fragments the runtime always attempts when decoding unknown calldata:
 * ERC-20, ERC-4626 and the Flare protocol functions behind the Flare MCP
 * server's transaction builders. Decoding only attributes bytes to a function;
 * whether that function may be called on that contract is policy's decision.
 */
const WELL_KNOWN_ABI: Abi = [...ERC20_ABI, ...ERC4626_ABI, ...FLARE_PROTOCOL_ABI] as Abi;

/**
 * The built-in fragment for each selector the runtime knows. First entry wins,
 * and no two built-in functions share a selector.
 */
const WELL_KNOWN_BY_SELECTOR: ReadonlyMap<string, AbiFunction> = (() => {
  const map = new Map<string, AbiFunction>();
  for (const entry of WELL_KNOWN_ABI) {
    if (entry.type !== 'function') continue;
    const selector = toFunctionSelector(entry).toLowerCase();
    if (!map.has(selector)) map.set(selector, entry);
  }
  return map;
})();

/** True when the runtime's built-in ABI defines this 4-byte selector. */
export function isWellKnownSelector(selector: string): boolean {
  return WELL_KNOWN_BY_SELECTOR.has(selector.toLowerCase());
}

/** Addresses a call names as receivers of value, and whose holdings it spends. */
export interface CallReceivers {
  readonly beneficiaries?: readonly Address[];
  readonly owners?: readonly Address[];
}

function addressArg(value: unknown, signature: string): Address {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new UnsupportedActionError(
      `could not read the receiver argument of ${signature} from the calldata`,
      { signature },
    );
  }
  return value as Address;
}

/**
 * Receivers and owners named in calldata, decided by selector alone (C4).
 *
 * The selector is what the contract dispatches on, so the classification must
 * not depend on any name a caller attached to it. The arguments are decoded
 * only with the built-in fragment for that selector. Calldata whose selector
 * names a receiver but does not decode under the built-in fragment is refused,
 * never treated as naming no receiver.
 */
export function receiversOf(data: Hex): CallReceivers | undefined {
  const selector = data.slice(0, 10).toLowerCase();
  const entry = RECEIVER_ARGUMENTS.get(selector);
  if (!entry) return undefined;
  const fragment = WELL_KNOWN_BY_SELECTOR.get(selector);
  let args: readonly unknown[];
  try {
    if (!fragment) throw new Error('no built-in fragment');
    args = decodeFunctionData({ abi: [fragment], data }).args ?? [];
  } catch {
    throw new UnsupportedActionError(
      `could not read the receiver argument of ${entry.signature} from the calldata`,
      { signature: entry.signature },
    );
  }
  const beneficiaries = entry.receivers.map((index) => addressArg(args[index], entry.signature));
  const owners = entry.owners.map((index) => addressArg(args[index], entry.signature));
  return {
    ...(beneficiaries.length > 0 ? { beneficiaries } : {}),
    ...(owners.length > 0 ? { owners } : {}),
  };
}

export interface DecodedCall {
  functionName: string;
  signature: string;
  args: readonly string[];
}

function stringifyArg(value: unknown): string {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return `[${value.map(stringifyArg).join(',')}]`;
  if (value === null || value === undefined) return '';
  if (typeof value === 'object')
    return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
  return String(value);
}

function decodeWith(fragment: AbiFunction, data: Hex): DecodedCall | null {
  try {
    const decoded = decodeFunctionData({ abi: [fragment], data });
    return {
      functionName: fragment.name,
      signature: toFunctionSignature(fragment),
      args: (decoded.args ?? []).map(stringifyArg),
    };
  } catch {
    return null;
  }
}

/**
 * Attribute calldata to a function. Returns null when it cannot be.
 *
 * A selector the built-in ABI (ERC-20, ERC-4626, Flare protocol) defines is
 * decoded only with the built-in fragment, whatever ABI the caller supplied.
 * Before C4 the caller's ABI was tried first, so a fragment with a colliding
 * selector (`audit_2jv5kf8(address)` for `depositTo(address)`) renamed the call
 * and hid its receiver. A caller ABI is used only for selectors the runtime does
 * not know, and is matched by selector, never by name.
 */
export function tryDecodeCalldata(data: Hex, abi?: Abi): DecodedCall | null {
  const selector = data.slice(0, 10).toLowerCase();
  const builtIn = WELL_KNOWN_BY_SELECTOR.get(selector);
  if (builtIn) return decodeWith(builtIn, data);
  if (!abi) return null;
  for (const entry of abi) {
    if (entry.type !== 'function') continue;
    let entrySelector: string;
    try {
      entrySelector = toFunctionSelector(entry).toLowerCase();
    } catch {
      continue;
    }
    if (entrySelector !== selector) continue;
    const decoded = decodeWith(entry, data);
    if (decoded) return decoded;
  }
  return null;
}

function toAbi(abi: ContractCallInput['abi']): Abi | undefined {
  if (!abi) return undefined;
  if (Array.isArray(abi) && abi.every((entry) => typeof entry === 'string')) {
    return parseAbi(abi as readonly string[]) as Abi;
  }
  return abi as Abi;
}

export function normalizeContractCall(input: ContractCallInput): ContractCallAction {
  const abi = toAbi(input.abi);
  let data: Hex;

  if (input.data) {
    if (!/^0x([0-9a-fA-F]{2})*$/.test(input.data)) {
      throw new UnsupportedActionError('Field data must be 0x-prefixed hex with whole bytes', {
        field: 'data',
      });
    }
    // One spelling per calldata, so letter case cannot change the action hash (C5).
    data = input.data.toLowerCase() as Hex;
  } else {
    if (!abi || !input.functionName) {
      throw new UnsupportedActionError(
        'contract_call needs either `data`, or `abi` plus `functionName`',
      );
    }
    data = encodeFunctionData({
      abi,
      functionName: input.functionName,
      args: (input.args ?? []) as never,
    });
  }

  if (data.length < 10) {
    throw new UnsupportedActionError('contract_call calldata must include a 4-byte selector', {
      dataLength: data.length,
    });
  }

  const selector = data.slice(0, 10) as Hex;
  const decoded = tryDecodeCalldata(data, abi);
  // Decided by selector and the built-in ABI, even when the call is otherwise
  // undecodable, so a receiver can never be hidden behind a caller's ABI (C4).
  const receivers = receiversOf(data);
  const beneficiaries = receivers?.beneficiaries;
  const owners = receivers?.owners;

  return {
    type: 'contract_call',
    ...baseEvm(input),
    contract: requireAddress(input.contract, 'contract'),
    functionName: decoded?.functionName ?? input.functionName ?? 'unknown',
    signature: decoded?.signature ?? `unknown${selector}`,
    selector,
    data,
    value: requireDecimalString(input.value ?? '0', 'value'),
    args: decoded?.args ?? [],
    ...(decoded ? {} : { undecodable: true }),
    ...(beneficiaries ? { beneficiaries } : {}),
    ...(owners ? { owners } : {}),
  };
}

/**
 * Entry point used by the runtime and the MCP server.
 *
 * Overloaded so a caller that passes a concrete input type gets the concrete
 * action type back, rather than having to narrow the union again.
 */
export function normalizeAction(input: NativeTransferInput): NativeTransferAction;
export function normalizeAction(input: TokenTransferInput): TokenTransferAction;
export function normalizeAction(input: TokenApproveInput): TokenApproveAction;
export function normalizeAction(input: ContractCallInput): ContractCallAction;
export function normalizeAction(input: ActionInput): EvmAction;
export function normalizeAction(input: ActionInput): AgentAction {
  switch (input.type) {
    case 'native_transfer':
      return normalizeNativeTransfer(input);
    case 'token_transfer':
      return normalizeTokenTransfer(input);
    case 'token_approve':
      return normalizeTokenApprove(input);
    case 'contract_call':
      return normalizeContractCall(input);
    default: {
      const unknownInput = input as { type?: string };
      throw new UnsupportedActionError(`Unknown action type ${String(unknownInput.type)}`, {
        type: String(unknownInput.type),
      });
    }
  }
}

/** Selector for a canonical signature, e.g. `deposit(uint256,address)`. */
export function selectorFor(signature: string): Hex {
  return toFunctionSelector(signature);
}
