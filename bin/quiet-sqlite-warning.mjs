/**
 * Node 22 prints "ExperimentalWarning: SQLite is an experimental feature" the
 * first time `node:sqlite` loads. The runtime depends on it deliberately (no
 * native addon to build), so the notice is noise in a CLI and in MCP client
 * logs. Only that one warning is dropped; every other warning still prints.
 * Must run before anything imports `node:sqlite`.
 */
export function quietSqliteWarning() {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const message = typeof warning === 'string' ? warning : warning?.message;
    const type = typeof rest[0] === 'string' ? rest[0] : (rest[0]?.type ?? warning?.name);
    if (type === 'ExperimentalWarning' && /SQLite/.test(String(message))) return;
    return emitWarning.call(process, warning, ...rest);
  };
}
