/**
 * The package version, read from package.json so the CLI and the MCP server
 * cannot drift from what npm published. `../package.json` resolves from both
 * `src/` and `dist/`, which sit one level below the package root.
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const VERSION: string = (require('../package.json') as { version: string }).version;
