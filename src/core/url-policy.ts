/**
 * Outbound URL policy.
 *
 * An agent chooses the URL it fetches. On a host with a cloud metadata service,
 * a Docker network or anything bound to loopback, that makes an ordinary
 * `x402_fetch` into a request forgery primitive: a prompt-injected agent asks
 * for `http://169.254.169.254/latest/meta-data/iam/security-credentials/` and
 * the runtime returns the body.
 *
 * The x402 client used to reach the network first and consult policy only after
 * a 402 came back, so a target that answered anything other than 402 was
 * fetched and returned with no policy involvement at all (FLARE-RT-003). This
 * module is the check that has to happen *before* the first request, and it is
 * shared by every outbound path so `inspect` and `fetch` cannot drift apart.
 *
 * The defence is deliberately not a blocklist of strings. A hostname is
 * resolved to addresses and every address is classified, because
 * `http://spoofed.example` can resolve to 127.0.0.1 just as easily as
 * `http://localhost` does, and `http://[::ffff:127.0.0.1]` and
 * `http://2130706433/` are the same address written differently.
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { DEFAULT_MAX_RESPONSE_BYTES } from './bounded-body.js';
import { PolicyDeniedError } from './errors.js';

export interface UrlPolicy {
  /**
   * Schemes that may be requested. HTTPS only by default: an agent-chosen
   * plaintext URL is both interceptable and the usual shape of an internal
   * service call.
   */
  readonly allowedSchemes: readonly string[];
  /**
   * Hosts that may be requested, as exact hostnames or `.suffix` patterns. An
   * empty list means any public host is allowed, which is the open-web default
   * for a client whose whole purpose is paying arbitrary endpoints. Setting it
   * is what turns this into an allowlist.
   */
  readonly allowedHosts: readonly string[];
  /**
   * Whether private, loopback, link-local and other non-public destinations may
   * be requested. Off by default. This is the switch the audit asked to be an
   * explicit owner decision rather than an accident of deployment.
   */
  readonly allowPrivateNetworks: boolean;
  /** Maximum redirect hops. Every hop is re-checked from scratch. */
  readonly maxRedirects: number;
  /**
   * Largest response body, in bytes, a client reads before cancelling the
   * stream. Optional so a hand-built policy keeps working; the default is
   * `DEFAULT_MAX_RESPONSE_BYTES` (4 MiB).
   */
  readonly maxResponseBytes?: number;
}

export const DEFAULT_URL_POLICY: UrlPolicy = {
  allowedSchemes: ['https:'],
  allowedHosts: [],
  allowPrivateNetworks: false,
  maxRedirects: 3,
  maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
};

/** Resolve a hostname to addresses. Injectable so tests never touch DNS. */
export type DnsResolver = (hostname: string) => Promise<string[]>;

const systemResolver: DnsResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
};

/**
 * Is this address outside the public internet?
 *
 * Covers the ranges that make SSRF worth doing: loopback, the link-local block
 * that carries cloud instance metadata, RFC1918, carrier-grade NAT, and the
 * IPv6 equivalents including v4-mapped forms.
 */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateIpv4(address);
  if (version === 6) return isPrivateIpv6(address);
  // Not an address at all. Treat as private rather than guess.
  return true;
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // "this network", and 0.0.0.0 routes to localhost on some stacks
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC6598 carrier-grade NAT
  if (a === 169 && b === 254) return true; // link-local, incl. cloud instance metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0) return true; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function isPrivateIpv6(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0] ?? '';
  if (normalized === '::' || normalized === '::1') return true; // unspecified, loopback
  // ::ffff:127.0.0.1 and ::ffff:7f00:1 are IPv4 wearing an IPv6 hat.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (mapped?.[1]) return isPrivateIpv4(mapped[1]);
  if (/^::ffff:/.test(normalized)) return true;
  if (/^f[cd]/.test(normalized)) return true; // fc00::/7 unique local
  if (/^fe[89ab]/.test(normalized)) return true; // fe80::/10 link-local
  if (/^ff/.test(normalized)) return true; // multicast
  if (/^64:ff9b:/.test(normalized)) return true; // NAT64, can map to private v4
  return false;
}

function hostAllowed(hostname: string, allowedHosts: readonly string[]): boolean {
  if (allowedHosts.length === 0) return true;
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return allowedHosts.some((entry) => {
    const pattern = entry.toLowerCase().replace(/\.$/, '');
    if (pattern.startsWith('.')) return host === pattern.slice(1) || host.endsWith(pattern);
    return host === pattern;
  });
}

/**
 * Check one URL and return the addresses it resolved to.
 *
 * Throws `PolicyDeniedError` rather than returning a boolean so a caller cannot
 * forget to look at the result.
 */
export async function assertUrlAllowed(
  url: string,
  policy: UrlPolicy = DEFAULT_URL_POLICY,
  resolve: DnsResolver = systemResolver,
): Promise<string[]> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PolicyDeniedError(`${url} is not a valid absolute URL`, { url });
  }

  const deny = (reason: string, details: Record<string, string> = {}): never => {
    throw new PolicyDeniedError(
      `Refusing to request ${parsed.origin}${parsed.pathname}: ${reason}`,
      {
        host: parsed.hostname,
        protocol: parsed.protocol,
        ...details,
      },
    );
  };

  if (!policy.allowedSchemes.includes(parsed.protocol)) {
    deny(
      `the ${parsed.protocol} scheme is not allowed (allowed: ${policy.allowedSchemes.join(', ')})`,
    );
  }

  // Credentials in a URL are sent as an Authorization header on every hop,
  // including across a redirect to a host the owner never named.
  if (parsed.username !== '' || parsed.password !== '') {
    deny('the URL carries embedded credentials');
  }

  if (!hostAllowed(parsed.hostname, policy.allowedHosts)) {
    deny('the host is not in the configured allowlist');
  }

  if (policy.allowPrivateNetworks) {
    // The owner has opted into internal destinations; nothing left to resolve.
    return [];
  }

  // A bracketed IPv6 literal arrives with the brackets still attached.
  const literal = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) !== 0) {
    if (isPrivateAddress(literal)) deny('the address is not a public destination', { literal });
    return [literal];
  }

  // `localhost` and friends are the obvious case, but the check below is what
  // actually decides: a public-looking name that resolves inward is rejected on
  // the resolved address, not on how it is spelled.
  let addresses: string[];
  try {
    addresses = await resolve(literal);
  } catch (error) {
    deny(`the host could not be resolved (${error instanceof Error ? error.message : 'unknown'})`);
    return [];
  }

  if (addresses.length === 0) deny('the host resolved to no addresses');
  for (const address of addresses) {
    if (isPrivateAddress(address)) {
      deny('the host resolves to a non-public address', { resolved: address });
    }
  }
  return addresses;
}

/** The request `guardedFetch` actually sent on its last hop. */
export interface GuardedRequest {
  url: string;
  method: string;
  /** Caller headers, or none once a hop crossed to another origin. */
  headers: Record<string, string>;
  body?: string;
}

export interface GuardedFetchResult {
  response: Response;
  /** The URL that produced `response`, after any redirects. */
  url: string;
  /** What was sent to `url`, so a follow-up can go there directly. */
  request: GuardedRequest;
  /** True when at least one redirect was followed. */
  redirected: boolean;
}

export interface GuardedFetchOptions {
  /**
   * `'error'` returns a 3xx response as it is instead of following it. The
   * paid x402 request uses this: a redirect after signing is an unknown
   * outcome, never a reason to deliver the signature somewhere else.
   */
  redirect?: 'follow' | 'error';
}

/** Header names that are body metadata and must not outlive the body. */
const BODY_HEADERS = new Set(['content-type', 'content-length', 'content-encoding']);

/**
 * Follow a request manually so every redirect hop is policy-checked.
 *
 * The platform `fetch` follows redirects itself, which means a public URL that
 * 302s to `http://169.254.169.254/` defeats a check performed only on the URL
 * the caller supplied. Hops are taken one at a time with `redirect: 'manual'`
 * and each new location goes through `assertUrlAllowed` again.
 *
 * A redirect never carries the caller's request to another origin. On a
 * cross-origin hop every caller-supplied header (including `Authorization` and
 * any payment header) and the body are dropped, and they stay dropped for the
 * rest of the chain. A 301, 302 or 303 continues as a GET without a body; a
 * 307 or 308 keeps the method and body only on the same origin, and a
 * cross-origin 307/308 of a request with a body is refused rather than
 * replayed empty.
 *
 * Re-resolving on every hop is also the DNS-rebinding defence available at this
 * layer: a name that answered with a public address during the check and a
 * private one at connect time is caught on the next hop rather than never. The
 * residual single-hop rebinding window is a limitation of resolving and
 * connecting separately, and is documented in `docs/security.md`.
 */
export async function guardedFetchFollow(
  fetchImpl: typeof fetch,
  url: string,
  request: Omit<GuardedRequest, 'url'> & { signal?: AbortSignal },
  policy: UrlPolicy = DEFAULT_URL_POLICY,
  resolve?: DnsResolver,
  options: GuardedFetchOptions = {},
): Promise<GuardedFetchResult> {
  const { signal } = request;
  let current: GuardedRequest = {
    url,
    method: request.method.toUpperCase(),
    headers: { ...request.headers },
    ...(request.body !== undefined ? { body: request.body } : {}),
  };
  let redirected = false;

  for (let hop = 0; hop <= policy.maxRedirects; hop += 1) {
    await assertUrlAllowed(current.url, policy, resolve);
    const response = await fetchImpl(current.url, {
      method: current.method,
      headers: current.headers,
      ...(current.body !== undefined ? { body: current.body } : {}),
      ...(signal ? { signal } : {}),
      redirect: 'manual',
    });

    const isRedirect = response.status >= 300 && response.status < 400;
    const location = response.headers.get('location');
    if (!isRedirect || !location || options.redirect === 'error') {
      // The WHATWG-normalised form, so the URL that is stored, priced and shown
      // to the owner is the one the parser fetched, never a raw spelling that
      // still carries characters the parser drops.
      return { response, url: new URL(current.url).href, request: current, redirected };
    }

    // The redirect's own body is never read.
    await response.body?.cancel().catch(() => {});

    if (hop === policy.maxRedirects) {
      throw new PolicyDeniedError(
        `Refusing to follow more than ${policy.maxRedirects} redirects from ${url}`,
        { url, redirects: String(policy.maxRedirects) },
      );
    }

    let next: URL;
    try {
      next = new URL(location, current.url);
    } catch {
      throw new PolicyDeniedError(`Redirect from ${url} has an invalid location`, { url });
    }
    const sameOrigin = next.origin === new URL(current.url).origin;
    const keepsMethod = response.status === 307 || response.status === 308;

    let method = current.method;
    let body = current.body;
    let headers = sameOrigin ? { ...current.headers } : {};

    if (!keepsMethod) {
      // 301/302/303: the follow-up is a GET (HEAD stays HEAD) with no body.
      if (method !== 'HEAD') method = 'GET';
      body = undefined;
    } else if (!sameOrigin && (body !== undefined || !['GET', 'HEAD'].includes(method))) {
      throw new PolicyDeniedError(
        `Refusing to replay a ${method} request across origins on a ${response.status} redirect from ${url}`,
        { url, location: `${next.origin}${next.pathname}` },
      );
    }
    if (body === undefined) {
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) => !BODY_HEADERS.has(name.toLowerCase())),
      );
    }

    current = {
      url: next.toString(),
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    };
    redirected = true;
  }

  // Unreachable: the loop either returns or throws.
  throw new PolicyDeniedError(`Redirect handling failed for ${url}`, { url });
}

/**
 * `guardedFetchFollow`, returning only the response.
 *
 * Kept for callers that do not need the final URL. Headers given as anything
 * other than a plain record are not supported; the body must be a string.
 */
export async function guardedFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  policy: UrlPolicy = DEFAULT_URL_POLICY,
  resolve?: DnsResolver,
): Promise<Response> {
  const headers =
    init.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : Array.isArray(init.headers)
        ? Object.fromEntries(init.headers)
        : { ...(init.headers ?? {}) };
  if (init.body !== undefined && init.body !== null && typeof init.body !== 'string') {
    throw new TypeError('guardedFetch only supports string request bodies');
  }
  const result = await guardedFetchFollow(
    fetchImpl,
    url,
    {
      method: init.method ?? 'GET',
      headers,
      ...(typeof init.body === 'string' ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    },
    policy,
    resolve,
  );
  return result.response;
}

/**
 * Drop trailing slashes from a base URL. A loop rather than `/\/+$/`, which
 * backtracks quadratically on a long run of slashes followed by another
 * character (CodeQL js/polynomial-redos).
 */
export function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
}
