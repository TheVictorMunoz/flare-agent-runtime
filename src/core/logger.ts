/**
 * Structured logging.
 *
 * Every record passes through `redact` before it is emitted. Logs go to stderr
 * because stdout is the MCP stdio transport and must stay pure JSON-RPC.
 */

import { terminalSafe } from '../cli/terminal.js';
import { redact } from './redact.js';
import { safeStringify } from './json.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Where a formatted line is written. Defaults to stderr. */
  sink?: (line: string) => void;
  bindings?: Record<string, unknown>;
}

function defaultSink(line: string): void {
  process.stderr.write(`${line}\n`);
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? (process.env['FLARE_AGENT_LOG_LEVEL'] as LogLevel) ?? 'info';
  const sink = options.sink ?? defaultSink;
  const bindings = options.bindings ?? {};
  const threshold = LEVEL_ORDER[level] ?? LEVEL_ORDER.info;

  function emit(logLevel: LogLevel, message: string, fields?: Record<string, unknown>): void {
    if (LEVEL_ORDER[logLevel] < threshold) return;
    const record = redact({
      ts: new Date().toISOString(),
      level: logLevel,
      msg: message,
      ...bindings,
      ...(fields ?? {}),
    });
    // JSON already escapes C0 controls. C1 controls and bidi/format characters
    // pass through JSON raw, and log lines carry agent-supplied text into the
    // owner's terminal, so they are escaped too (as JSON \uXXXX escapes).
    sink(terminalSafe(safeStringify(record)));
  }

  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (extra) =>
      createLogger({ ...options, level, sink, bindings: { ...bindings, ...extra } }),
  };
}

/** Discards everything. Useful in tests and when embedding the runtime. */
export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};
