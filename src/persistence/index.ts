/** Store selection. */

import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/logger.js';
import { MemoryStore } from './memory.js';
import type { Store } from './types.js';

export * from './types.js';
export * from './accounting.js';
export { MemoryStore } from './memory.js';

export type StoreConfig =
  { kind: 'memory' } | { kind: 'sqlite'; path: string } | { kind: 'custom'; store: Store };

/**
 * Open a store.
 *
 * SQLite is loaded dynamically so that a Node build without `node:sqlite` still
 * gets a working runtime — with a warning, because cumulative limits then only
 * hold for the lifetime of the process.
 *
 * Only a missing module falls back. An error opening or initialising the
 * database throws: a process that silently swapped a locked database for an
 * empty in-memory ledger would enforce limits against a private budget (F1).
 */
export async function openStore(
  config: StoreConfig,
  options: { clock?: Clock; logger?: Logger } = {},
): Promise<Store> {
  if (config.kind === 'custom') {
    await config.store.init();
    return config.store;
  }

  if (config.kind === 'sqlite') {
    let module: typeof import('./sqlite.js') | undefined;
    try {
      module = await import('./sqlite.js');
    } catch (error) {
      options.logger?.warn(
        'node:sqlite unavailable, falling back to the in-memory store. Cumulative spending limits hold only within this process and will not survive a restart.',
        { error: error instanceof Error ? error.message : String(error) },
      );
    }
    if (module) {
      const store = new module.SqliteStore(
        config.path,
        options.clock ? { clock: options.clock } : {},
      );
      try {
        await store.init();
      } catch (error) {
        await store.close().catch(() => undefined);
        throw error;
      }
      return store;
    }
  } else {
    options.logger?.warn(
      'Using the in-memory store. Cumulative spending limits hold only within this process and will not survive a restart.',
    );
  }

  const store = new MemoryStore(options.clock ? { clock: options.clock } : {});
  await store.init();
  return store;
}
