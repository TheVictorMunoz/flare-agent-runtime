/**
 * FlareClient.waitPastOwnWrite: gas is not estimated in the block of our own
 * last write, where per-block checkpoints make it look cheaper than it is.
 */

import type { TransactionReceipt } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { FlareClient } from '../src/flare/client.js';

const SENDER = '0x00000000000000000000000000000000000000a1';
const OTHER = '0x00000000000000000000000000000000000000b2';

function stubbedClient(heads: bigint[]): {
  client: FlareClient;
  getBlockNumber: ReturnType<typeof vi.fn>;
} {
  const client = new FlareClient('coston2', { rpcUrl: 'http://127.0.0.1:1' });
  let i = 0;
  const getBlockNumber = vi.fn(async () => heads[Math.min(i++, heads.length - 1)]!);
  Object.assign(client.publicClient, {
    getBlockNumber,
    waitForTransactionReceipt: vi.fn(
      async () =>
        ({ from: SENDER, blockNumber: 100n, status: 'success' }) as unknown as TransactionReceipt,
    ),
  });
  return { client, getBlockNumber };
}

describe('FlareClient.waitPastOwnWrite', () => {
  it('does not touch the chain before any write of ours', async () => {
    const { client, getBlockNumber } = stubbedClient([100n]);
    await client.waitPastOwnWrite(SENDER);
    expect(getBlockNumber).not.toHaveBeenCalled();
  });

  it('waits until the head is past the block of our last receipt', async () => {
    const { client, getBlockNumber } = stubbedClient([100n, 100n, 101n]);
    await client.waitForReceipt('0x01');
    await client.waitPastOwnWrite(SENDER.toUpperCase().replace('0X', '0x') as typeof SENDER);
    expect(getBlockNumber).toHaveBeenCalledTimes(3);
  });

  it('does not wait for another sender', async () => {
    const { client, getBlockNumber } = stubbedClient([100n]);
    await client.waitForReceipt('0x01');
    await client.waitPastOwnWrite(OTHER);
    expect(getBlockNumber).not.toHaveBeenCalled();
  });

  it('gives up at the timeout, and at once when the head cannot be read', async () => {
    const { client } = stubbedClient([100n]);
    await client.waitForReceipt('0x01');
    const started = Date.now();
    await client.waitPastOwnWrite(SENDER, 600);
    expect(Date.now() - started).toBeLessThan(2_000);

    Object.assign(client.publicClient, {
      getBlockNumber: vi.fn(async () => {
        throw new Error('rpc down');
      }),
    });
    const again = Date.now();
    await client.waitPastOwnWrite(SENDER);
    expect(Date.now() - again).toBeLessThan(200);
  });
});
