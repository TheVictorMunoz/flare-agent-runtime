/**
 * Unsigned transactions and payment plans built elsewhere, most often by the
 * Flare MCP server (https://mcp.flare.network).
 *
 * That server reads Flare and builds transactions but never signs: each
 * `*_build_*` tool returns `{ transaction: { chainId, to, data, value } }` and
 * `fassets_prepare_minting_payment` returns `{ payment: { destination,
 * amountDrops, memoData } }`, with the instruction to sign them "in your own
 * wallet". This runtime is that wallet for an agent. The shapes below accept
 * those objects exactly as returned, extra display fields included, and nothing
 * in them is trusted: the runtime re-derives what the bytes do and policy rules
 * on that.
 */

import { z } from 'zod';
import { UnsupportedActionError } from '../core/errors.js';

const hexAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x-prefixed 20-byte address');
// Canonical spelling only: "06" and "6" would otherwise be two actions (C5).
const baseUnits = z
  .string()
  .regex(/^(0|[1-9]\d*)$/, 'base units as an integer string with no leading zeros');

/** `transaction` from a Flare MCP `*_build_*` tool, or any unsigned EVM call. */
export const unsignedTransactionSchema = z
  .object({
    chainId: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
    to: hexAddress,
    data: z
      .string()
      .regex(/^0x([0-9a-fA-F]{2})*$/, 'must be whole-byte 0x hex')
      .optional(),
    value: baseUnits.optional(),
  })
  .loose();

export type UnsignedTransaction = z.input<typeof unsignedTransactionSchema>;

/** `payment` from Flare MCP `fassets_prepare_minting_payment`, or any XRP payment plan. */
export const xrplPaymentPlanSchema = z
  .object({
    destination: z
      .string()
      .regex(/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/, 'must be a classic XRPL address'),
    amountDrops: baseUnits,
    memoData: z
      .string()
      .regex(/^(0x)?([0-9a-fA-F]{2})*$/, 'must be whole-byte hex')
      .optional(),
    destinationTag: z.number().int().min(0).max(4_294_967_295).optional(),
  })
  .loose();

export type XrplPaymentPlan = z.input<typeof xrplPaymentPlanSchema>;

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, what: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new UnsupportedActionError(
      `${what} is malformed: ${issue ? `${issue.path.join('.') || '(root)'} ${issue.message}` : 'invalid'}`,
      { field: issue ? issue.path.join('.') : '' },
    );
  }
  return parsed.data;
}

/**
 * Accept either the bare transaction or the whole builder result that wraps it
 * in `transaction`, so an agent can pass the tool output through unchanged.
 */
export function parseUnsignedTransaction(
  input: unknown,
): z.output<typeof unsignedTransactionSchema> {
  const inner =
    input && typeof input === 'object' && 'transaction' in input
      ? (input as { transaction: unknown }).transaction
      : input;
  return parseOrThrow(unsignedTransactionSchema, inner, 'transaction');
}

/** Accept either the bare payment plan or the whole result that wraps it in `payment`. */
export function parseXrplPaymentPlan(input: unknown): z.output<typeof xrplPaymentPlanSchema> {
  const inner =
    input && typeof input === 'object' && 'payment' in input
      ? (input as { payment: unknown }).payment
      : input;
  return parseOrThrow(xrplPaymentPlanSchema, inner, 'payment');
}
