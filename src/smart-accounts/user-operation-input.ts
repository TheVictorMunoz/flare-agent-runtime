/**
 * Input validation for a PackedUserOperation supplied as JSON, shared by the
 * MCP tools and the CLI so both accept exactly the same shape.
 *
 * A bare user-operation hash is not accepted anywhere: policy must decode the
 * operation's executeUserOp calls to check them.
 */

import { z } from 'zod';
import type { Address, Hex } from '../core/types.js';
import type { PackedUserOperation } from './index.js';

// Canonical spelling only: "06" and "6" would otherwise be two different actions.
const uintSchema = z.string().regex(/^(0|[1-9]\d*)$/, 'an integer string with no leading zeros');
const hexBytesSchema = z.string().regex(/^0x([0-9a-fA-F]{2})*$/, 'must be whole-byte 0x hex');
const bytes32Schema = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'must be 32 bytes of 0x hex');

export const userOperationInputSchema = z
  .object({
    sender: z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x-prefixed 20-byte address'),
    nonce: uintSchema,
    initCode: hexBytesSchema,
    callData: hexBytesSchema.describe('ABI-encoded PersonalAccount executeUserOp(Call[]) call'),
    accountGasLimits: bytes32Schema,
    preVerificationGas: uintSchema,
    gasFees: bytes32Schema,
    paymasterAndData: hexBytesSchema,
    signature: hexBytesSchema,
  })
  .strict()
  .describe('The full PackedUserOperation; integers as decimal strings');

export type UserOperationInput = z.infer<typeof userOperationInputSchema>;

export function toPackedUserOperation(input: UserOperationInput): PackedUserOperation {
  return {
    sender: input.sender as Address,
    nonce: BigInt(input.nonce),
    initCode: input.initCode as Hex,
    callData: input.callData as Hex,
    accountGasLimits: input.accountGasLimits as Hex,
    preVerificationGas: BigInt(input.preVerificationGas),
    gasFees: input.gasFees as Hex,
    paymasterAndData: input.paymasterAndData as Hex,
    signature: input.signature as Hex,
  };
}

/** Parse and validate untrusted JSON text into a PackedUserOperation. */
export function parseUserOperationJson(text: string): PackedUserOperation {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `user operation is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = userOperationInputSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `invalid user operation: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`,
    );
  }
  return toPackedUserOperation(parsed.data);
}
