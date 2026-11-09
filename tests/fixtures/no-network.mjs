/**
 * Network guard for subprocesses in the secret-scan suite (T7).
 *
 * Loaded with `node --import`. Every outbound TCP or TLS connection to a
 * non-loopback host is rewritten to 127.0.0.1 on a port nothing listens on, so
 * it fails with ECONNREFUSED instead of reaching the internet. DNS lookups of
 * non-loopback names fail the same way. Each redirected destination is appended
 * to `T7_NET_LOG` so the test can report what the runtime tried to reach.
 *
 * This is needed because not every endpoint can be pointed at a closed port by
 * configuration: the XRPL client and the ProofRails client have no environment
 * override, and the test must make no network connection at all.
 */

import { appendFileSync } from 'node:fs';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

const CLOSED_PORT = Number(process.env.T7_CLOSED_PORT ?? '9');
const LOG = process.env.T7_NET_LOG;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function note(destination) {
  if (LOG) {
    try {
      appendFileSync(LOG, `${destination}\n`);
    } catch {
      // Logging is evidence, not a control; the redirect still happens.
    }
  }
}

function rewrite(options) {
  if (!options || typeof options !== 'object' || options.path) return;
  const host = String(options.host ?? 'localhost');
  if (LOOPBACK.has(host)) return;
  note(`${host}:${String(options.port)}`);
  options.host = '127.0.0.1';
  options.port = CLOSED_PORT;
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const first = args[0];
  if (Array.isArray(first)) rewrite(first[0]);
  else if (first && typeof first === 'object') rewrite(first);
  else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    const host = typeof args[1] === 'string' ? args[1] : 'localhost';
    if (!LOOPBACK.has(host)) {
      note(`${host}:${String(first)}`);
      args[0] = CLOSED_PORT;
      args[1] = '127.0.0.1';
    }
  }
  return connect.apply(this, args);
};

function refused(hostname) {
  note(`dns:${hostname}`);
  const error = new Error(`getaddrinfo ENOTFOUND ${hostname} (blocked by the T7 network guard)`);
  error.code = 'ENOTFOUND';
  return error;
}

const lookup = dns.lookup;
dns.lookup = function guardedLookup(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  if (!LOOPBACK.has(String(hostname)) && net.isIP(String(hostname)) === 0) {
    process.nextTick(() => cb(refused(hostname)));
    return {};
  }
  return lookup.call(this, hostname, options, callback);
};

const promisesLookup = dns.promises.lookup;
dns.promises.lookup = async function guardedPromisesLookup(hostname, options) {
  if (!LOOPBACK.has(String(hostname)) && net.isIP(String(hostname)) === 0) {
    throw refused(hostname);
  }
  return promisesLookup.call(this, hostname, options);
};

// ESM named imports of builtins (`import { lookup } from 'node:dns/promises'`) only see
// the patched functions after this.
syncBuiltinESMExports();
