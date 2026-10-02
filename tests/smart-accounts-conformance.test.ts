/**
 * Smart Account memo conformance.
 *
 * Our encoder is checked byte for byte against Flare's own
 * `@flarenetwork/smart-accounts-encoder`, so a drift in the wire format fails
 * here rather than as an instruction the MasterAccountController ignores. The
 * first version of this encoder omitted the walletId and executor fee header,
 * and fixture tests written from the same assumption could not catch it.
 */

import {
  MemoFieldUserOpCustomInstruction,
  UserOpCustomInstruction,
  decodeInstruction,
} from '@flarenetwork/smart-accounts-encoder';
import { describe, expect, it } from 'vitest';
import type { Hex } from '../src/core/types.js';
import {
  MEMO_OPCODE,
  encodeInstructionMemo,
  encodePackedUserOperation,
  userOperationHash,
  type PackedUserOperation,
} from '../src/smart-accounts/index.js';

const OPERATION: PackedUserOperation = {
  sender: '0x1111111111111111111111111111111111111111',
  nonce: 3n,
  initCode: '0x',
  callData: '0xdeadbeef',
  accountGasLimits: `0x${'01'.repeat(32)}`,
  preVerificationGas: 21_000n,
  gasFees: `0x${'02'.repeat(32)}`,
  paymasterAndData: '0x',
  signature: '0x',
};

/** walletId and fee pairs that exercise both ends of each field. */
const HEADERS: readonly { walletId: number; executorFeeUBA: bigint }[] = [
  { walletId: 0, executorFeeUBA: 0n },
  { walletId: 42, executorFeeUBA: 1_000_000n },
  { walletId: 255, executorFeeUBA: 2n ** 64n - 1n },
];

const prefixed = (memoData: string): Hex => `0x${memoData.toLowerCase()}` as Hex;

describe('smart accounts: memo conformance with @flarenetwork/smart-accounts-encoder', () => {
  for (const header of HEADERS) {
    it(`0xFE matches UserOpCustomInstruction (walletId ${header.walletId})`, () => {
      const ours = encodeInstructionMemo({
        opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
        ...header,
        userOperation: OPERATION,
      });
      const theirs = new UserOpCustomInstruction({
        ...header,
        userOperationHash: userOperationHash(OPERATION),
      }).encode();

      expect(prefixed(ours.memoData)).toBe(theirs.toLowerCase());
      const decoded = UserOpCustomInstruction.decode(prefixed(ours.memoData)).data;
      expect(decoded.walletId).toBe(header.walletId);
      expect(decoded.executorFeeUBA).toBe(header.executorFeeUBA);
      expect(decoded.userOperationHash.toLowerCase()).toBe(userOperationHash(OPERATION));
    });

    it(`0xFF matches MemoFieldUserOpCustomInstruction (walletId ${header.walletId})`, () => {
      const ours = encodeInstructionMemo({
        opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_INLINE,
        ...header,
        userOperation: OPERATION,
      });
      const theirs = new MemoFieldUserOpCustomInstruction({
        ...header,
        packedUserOperation: encodePackedUserOperation(OPERATION),
      }).encode();

      expect(prefixed(ours.memoData)).toBe(theirs.toLowerCase());
      const decoded = MemoFieldUserOpCustomInstruction.decode(prefixed(ours.memoData)).data;
      expect(decoded.walletId).toBe(header.walletId);
      expect(decoded.executorFeeUBA).toBe(header.executorFeeUBA);
    });
  }

  it('the generic decoder routes our memos to the right instruction', () => {
    const hashMemo = encodeInstructionMemo({
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_HASH,
      walletId: 1,
      executorFeeUBA: 5n,
      userOperation: OPERATION,
    });
    const inlineMemo = encodeInstructionMemo({
      opcode: MEMO_OPCODE.CUSTOM_INSTRUCTION_INLINE,
      walletId: 1,
      executorFeeUBA: 5n,
      userOperation: OPERATION,
    });
    expect(decodeInstruction(prefixed(hashMemo.memoData))).toBeInstanceOf(UserOpCustomInstruction);
    expect(decodeInstruction(prefixed(inlineMemo.memoData))).toBeInstanceOf(
      MemoFieldUserOpCustomInstruction,
    );
  });

  it('the official decoder rejects the old 33-byte layout', () => {
    const old = `0xfe${userOperationHash(OPERATION).slice(2)}` as Hex;
    expect(() => UserOpCustomInstruction.decode(old)).toThrow(/42 bytes/);
  });
});
