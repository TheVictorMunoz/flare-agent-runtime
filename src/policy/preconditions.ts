/**
 * On-chain preconditions.
 *
 * A precondition names a view function that must return `true` before the
 * agent may move value: "pay only while this unit is verified", "lend only
 * while the reserve attestation holds". The owner writes the contract, the
 * function and its arguments; the agent supplies nothing.
 *
 * The engine reads every precondition itself, through a reader injected at
 * construction, on every evaluation of an action that moves value. There is no
 * cache and no evaluation-context field for a reading, so a caller cannot hand
 * the engine a result and a reading taken for one action is never reused for
 * the next. A read that fails, reverts or returns anything other than exactly
 * one ABI-encoded `bool` counts as "does not hold".
 *
 * Preconditions apply to every value-moving action under the grant, on every
 * settlement domain. They are not scoped to a recipient or asset: a scope the
 * engine could only partly see (a transfer nested in a Smart Account
 * instruction, a receiver inside calldata) would be a way around the rule.
 * Narrow the grant instead.
 */

import {
  decodeFunctionResult,
  encodeFunctionData,
  parseAbiItem,
  toFunctionSignature,
  type AbiFunction,
} from 'viem';
import { ConfigurationError } from '../core/errors.js';
import { redactString } from '../core/redact.js';
import type { Address, FlareNetworkName, Hex } from '../core/types.js';
import type { Policy } from './schema.js';

/**
 * Reads contract state for the engine. Supplied by the runtime, never by the
 * agent. `call` must settle: evaluation waits for it, so a custom reader needs
 * its own timeout. The runtime's reader is bounded by its RPC client's.
 */
export interface PreconditionReader {
  /** The network every read goes to. */
  readonly network: FlareNetworkName;
  /** Plain `eth_call` against the latest block. Resolves the raw return data. */
  call(request: { to: Address; data: Hex }): Promise<Hex>;
}

/** A precondition with its calldata encoded once, when the engine is built. */
export interface CompiledPrecondition {
  readonly label: string;
  readonly contract: Address;
  readonly method: string;
  readonly abi: AbiFunction;
  readonly data: Hex;
}

/** Why a method or its arguments cannot be encoded, and which field is at fault. */
export class PreconditionCallError extends Error {
  constructor(
    message: string,
    /** Undefined when the method itself is at fault, otherwise the argument's index. */
    readonly argumentIndex?: number,
  ) {
    super(message);
    this.name = 'PreconditionCallError';
  }
}

/** A name, then a parenthesised list with no nested parentheses (no tuples). */
const METHOD_SHAPE = /^[A-Za-z_$][A-Za-z0-9_$]*\([^()]*\)$/;
const INTEGER_TYPE = /^u?int(\d*)$/;
const BYTES_TYPE = /^bytes(\d*)$/;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const HEX_DIGITS = /^0x[0-9a-fA-F]*$/;
/** Exactly one 32-byte ABI word, written out in full. */
const ONE_WORD = /^0x[0-9a-fA-F]{64}$/;
/** A revert reason is contract-controlled text, and denial reasons reach the agent. */
const MAX_FAILURE_TEXT = 200;

/**
 * Encode a call to `method` with `args`, or throw a {@link PreconditionCallError}.
 *
 * `method` is a canonical signature, as `contracts.allow` takes them:
 * `isVerified(string)`, not `isVerified(string unitId)` and not
 * `balanceOf(uint)`. Only elementary parameter types are accepted, written as
 * strings: decimal integers, `true`/`false`, `0x` hex for bytes and addresses.
 */
export function encodePreconditionCall(
  method: string,
  args: readonly string[],
): { abi: AbiFunction; data: Hex } {
  if (!METHOD_SHAPE.test(method)) {
    throw new PreconditionCallError(
      `${method} is not a function signature with elementary parameter types, e.g. isVerified(string)`,
    );
  }

  let abi: AbiFunction;
  try {
    abi = parseAbiItem(`function ${method} view returns (bool)`) as AbiFunction;
  } catch {
    throw new PreconditionCallError(`${method} is not a valid function signature`);
  }
  const canonical = toFunctionSignature(abi);
  if (canonical !== method) {
    throw new PreconditionCallError(`${method} is not canonical; write ${canonical}`);
  }
  const expected = abi.inputs.length;
  if (args.length !== expected) {
    throw new PreconditionCallError(
      `${method} expects ${expected} ${expected === 1 ? 'argument' : 'arguments'}, ${args.length} given`,
    );
  }

  // The lengths are equal, checked above.
  const values = abi.inputs.map((input, index) => coerceArgument(input.type, args[index]!, index));
  try {
    return { abi, data: encodeFunctionData({ abi: [abi], args: values }) };
  } catch (error) {
    throw new PreconditionCallError(
      `arguments do not encode for ${method}: ${error instanceof Error ? firstLine(error.message) : String(error)}`,
    );
  }
}

function coerceArgument(type: string, value: string, index: number): unknown {
  const reject = (requirement: string): never => {
    throw new PreconditionCallError(`argument ${index} (${type}) ${requirement}`, index);
  };
  if (type === 'string') return value;
  if (type === 'bool') {
    if (value === 'true') return true;
    if (value === 'false') return false;
    return reject('must be "true" or "false"');
  }
  if (type === 'address') {
    return /^0x[0-9a-fA-F]{40}$/.test(value) ? value : reject('must be a 0x address');
  }
  if (INTEGER_TYPE.test(type)) {
    const pattern = type.startsWith('u') ? /^\d+$/ : /^-?\d+$/;
    return pattern.test(value) ? BigInt(value) : reject('must be a decimal integer');
  }
  if (BYTES_TYPE.test(type)) {
    return HEX_BYTES.test(value) ? value : reject('must be 0x-prefixed hex bytes');
  }
  return reject('is not supported; use elementary types only');
}

/**
 * Encode every precondition in the policy and check it can be read here.
 *
 * Runs when the engine is built, so a precondition that cannot be read stops
 * the runtime at startup instead of denying every action later.
 */
export function compilePreconditions(
  policy: Policy,
  reader: PreconditionReader | undefined,
): CompiledPrecondition[] {
  return policy.preconditions.map((entry, index) => {
    const label = entry.description ?? `preconditions[${index}]`;
    if (reader === undefined) {
      throw new ConfigurationError(
        `precondition "${label}" needs a chain reader, and the policy engine was built without one`,
        { index },
      );
    }
    if (entry.network !== reader.network) {
      throw new ConfigurationError(
        `precondition "${label}" reads ${entry.network}, but this runtime reads ${reader.network}`,
        { index, network: entry.network },
      );
    }
    // The schema has already encoded this once; a failure here means the
    // policy object did not come from `parsePolicy`.
    let call: { abi: AbiFunction; data: Hex };
    try {
      call = encodePreconditionCall(entry.method, entry.args);
    } catch (error) {
      throw new ConfigurationError(
        `precondition "${label}": ${error instanceof Error ? error.message : String(error)}`,
        { index },
      );
    }
    return { label, contract: entry.contract as Address, method: entry.method, ...call };
  });
}

/**
 * Read one precondition. Resolves `undefined` when it holds and the denial
 * reason when it does not or cannot be read. Never throws.
 */
export async function checkPrecondition(
  precondition: CompiledPrecondition,
  reader: PreconditionReader,
): Promise<string | undefined> {
  const { label, contract, method } = precondition;
  const unreadable = (detail: string) =>
    `precondition "${label}" could not be read: ${method} on ${contract} ${detail}`;

  let returned: unknown;
  try {
    returned = await reader.call({
      to: contract.toLowerCase() as Address,
      data: precondition.data,
    });
  } catch (error) {
    const message = error instanceof Error ? firstLine(error.message) : String(error);
    return unreadable(`failed: ${truncate(redactString(message))}`);
  }

  // Exactly one ABI word, all 64 digits. A longer return is a different
  // function from the one the owner described, and its first word must not be
  // read as the answer; a shorter or odd-length one is not ABI data at all.
  if (typeof returned !== 'string' || !HEX_DIGITS.test(returned)) {
    return unreadable('returned something other than hex data');
  }
  if (!ONE_WORD.test(returned)) {
    return unreadable(`returned ${returned.length - 2} hex digits, not one ABI-encoded bool`);
  }
  let decoded: unknown;
  try {
    decoded = decodeFunctionResult({ abi: [precondition.abi], data: returned as Hex });
  } catch {
    return unreadable('did not return a bool');
  }
  return decoded === true
    ? undefined
    : `precondition "${label}" does not hold: ${method} on ${contract} returned false`;
}

function firstLine(message: string): string {
  const [first = ''] = message.split('\n', 1);
  return first.trim();
}

function truncate(text: string): string {
  return text.length <= MAX_FAILURE_TEXT ? text : `${text.slice(0, MAX_FAILURE_TEXT)}…`;
}
