#!/usr/bin/env node
import { quietSqliteWarning } from './quiet-sqlite-warning.mjs';

quietSqliteWarning();
const { runCli } = await import('../dist/cli/index.js');

const code = await runCli(process.argv.slice(2));
process.exit(code);
