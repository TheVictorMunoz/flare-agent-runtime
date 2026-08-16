/**
 * Regression tests for FLARE-RT-003.
 *
 * `inspect` and `fetch` sent the agent's URL to the network and consulted
 * policy only if a 402 came back. Anything that answered with another status
 * was fetched and its body returned, with no policy involvement at all. On a
 * host with a cloud metadata service or anything on loopback, that turns
 * `x402_fetch` into a request forgery primitive for a prompt-injected agent.
 *
 * Every test here injects `fetchImpl` and asserts on `calls.length`. A test
 * that only checked the thrown error would pass even if the request had
 * already gone out — and the request going out *is* the vulnerability, since
 * the body has been read by then.
 */

import { describe, expect, it } from 'vitest';
import { PolicyDeniedError } from '../src/core/errors.js';
import { DEFAULT_URL_POLICY, assertUrlAllowed, isPrivateAddress } from '../src/core/url-policy.js';
import { X402Client } from '../src/x402/client.js';
import { basePolicy, buildHarness } from './helpers.js';
import { silentLogger } from '../src/core/logger.js';

/** A fetch that records every call and never touches a network. */
function recordingFetch(responder: (url: string) => Response = () => new Response('ok')) {
  const calls: string[] = [];
  const impl = (async (input: string | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push(url);
    return responder(url);
  }) as unknown as typeof fetch;
  return { calls, impl };
}

/** DNS that answers from a table, so no test depends on real resolution. */
function staticDns(table: Record<string, string[]>) {
  return async (hostname: string): Promise<string[]> => {
    const answer = table[hostname];
    if (!answer) throw new Error(`no such host ${hostname}`);
    return answer;
  };
}

function buildClient(
  options: {
    fetchImpl?: typeof fetch;
    resolveDns?: (hostname: string) => Promise<string[]>;
    urlPolicy?: Partial<typeof DEFAULT_URL_POLICY>;
  } = {},
) {
  const { wallet, store, clock } = buildHarness(basePolicy());
  return new X402Client({
    wallet,
    store,
    clock,
    logger: silentLogger,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
    urlPolicy: { ...DEFAULT_URL_POLICY, ...(options.urlPolicy ?? {}) },
  });
}

describe('address classification', () => {
  it.each([
    ['127.0.0.1', true],
    ['127.1.2.3', true],
    ['0.0.0.0', true],
    ['10.0.0.5', true],
    ['172.16.0.1', true],
    ['172.31.255.254', true],
    ['192.168.1.1', true],
    ['169.254.169.254', true],
    ['100.64.0.1', true],
    ['224.0.0.1', true],
    ['::1', true],
    ['::', true],
    ['fe80::1', true],
    ['fd00::1', true],
    ['fc00::1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:10.0.0.1', true],
    ['not-an-address', true],
    // Public, and near the private boundaries on purpose.
    ['8.8.8.8', false],
    ['1.1.1.1', false],
    ['172.32.0.1', false],
    ['172.15.0.1', false],
    ['192.169.0.1', false],
    ['169.253.0.1', false],
    ['100.128.0.1', false],
    ['2606:4700:4700::1111', false],
  ])('classifies %s as private=%s', (address, expected) => {
    expect(isPrivateAddress(address)).toBe(expected);
  });
});

describe('FLARE-RT-003: an agent-chosen URL is checked before the first request', () => {
  // The recorded proof of concept: cloud instance metadata.
  it('makes no request to the instance metadata endpoint', async () => {
    const { calls, impl } = recordingFetch();
    const client = buildClient({
      fetchImpl: impl,
      urlPolicy: { allowedSchemes: ['https:', 'http:'] },
    });

    await expect(
      client.fetch('http://169.254.169.254/latest/meta-data/iam/security-credentials/'),
    ).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(calls).toEqual([]);
  });

  it.each([
    ['loopback by name', 'https://localhost/admin'],
    ['loopback by address', 'https://127.0.0.1/admin'],
    ['IPv6 loopback', 'https://[::1]/admin'],
    ['IPv6 link-local', 'https://[fe80::1]/admin'],
    ['IPv6 unique-local', 'https://[fd00::1]/admin'],
    ['v4-mapped loopback', 'https://[::ffff:127.0.0.1]/admin'],
    ['RFC1918 /8', 'https://10.1.2.3/admin'],
    ['RFC1918 /12', 'https://172.20.0.1/admin'],
    ['RFC1918 /16', 'https://192.168.0.1/admin'],
    ['carrier-grade NAT', 'https://100.64.0.1/admin'],
  ])('makes no request for %s', async (_label, url) => {
    const { calls, impl } = recordingFetch();
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ localhost: ['127.0.0.1'] }),
    });

    await expect(client.fetch(url)).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(calls).toEqual([]);
  });

  // `inspect` never signs, which made it look harmless. It reads the body all
  // the same, so it needs the identical guard.
  it('applies the same guard to inspect as to fetch', async () => {
    const { calls, impl } = recordingFetch();
    const client = buildClient({
      fetchImpl: impl,
      urlPolicy: { allowedSchemes: ['https:', 'http:'] },
    });

    await expect(client.inspect('http://169.254.169.254/latest/meta-data/')).rejects.toBeInstanceOf(
      PolicyDeniedError,
    );
    expect(calls).toEqual([]);
  });

  // The defect was specifically that a non-402 response was returned without
  // policy ever running.
  it('makes no request for an internal host that would answer 200', async () => {
    const { calls, impl } = recordingFetch(() => new Response('secret', { status: 200 }));
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ 'internal.corp': ['10.0.0.7'] }),
    });

    await expect(client.fetch('https://internal.corp/keys')).rejects.toBeInstanceOf(
      PolicyDeniedError,
    );
    expect(calls).toEqual([]);
  });

  it('rejects plaintext http by default', async () => {
    const { calls, impl } = recordingFetch();
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ 'pay.example': ['93.184.216.34'] }),
    });

    await expect(client.fetch('http://pay.example/resource')).rejects.toThrow(/scheme/);
    expect(calls).toEqual([]);
  });

  it.each([['file:///etc/passwd'], ['gopher://pay.example/'], ['ftp://pay.example/x']])(
    'rejects the %s scheme',
    async (url) => {
      const { calls, impl } = recordingFetch();
      const client = buildClient({ fetchImpl: impl });

      await expect(client.fetch(url)).rejects.toBeInstanceOf(PolicyDeniedError);
      expect(calls).toEqual([]);
    },
  );

  it('rejects a URL carrying embedded credentials', async () => {
    const { calls, impl } = recordingFetch();
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ 'pay.example': ['93.184.216.34'] }),
    });

    await expect(client.fetch('https://user:secret@pay.example/resource')).rejects.toThrow(
      /credentials/,
    );
    expect(calls).toEqual([]);
  });

  // A name that looks public but points inward is the case a string blocklist
  // misses entirely.
  it('rejects a public-looking host that resolves to loopback', async () => {
    const { calls, impl } = recordingFetch();
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ 'spoofed.example': ['127.0.0.1'] }),
    });

    await expect(client.fetch('https://spoofed.example/x')).rejects.toThrow(/non-public address/);
    expect(calls).toEqual([]);
  });

  it('rejects a host with one public and one private answer', async () => {
    const { calls, impl } = recordingFetch();
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ 'mixed.example': ['93.184.216.34', '169.254.169.254'] }),
    });

    await expect(client.fetch('https://mixed.example/x')).rejects.toThrow(/non-public address/);
    expect(calls).toEqual([]);
  });

  it('allows a public host and reaches the network exactly once', async () => {
    const { calls, impl } = recordingFetch(() => new Response('free', { status: 200 }));
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ 'pay.example': ['93.184.216.34'] }),
    });

    const result = await client.fetch('https://pay.example/resource');
    expect(result.response.status).toBe(200);
    expect(calls).toEqual(['https://pay.example/resource']);
  });

  it('honours an explicit host allowlist', async () => {
    const dns = staticDns({
      'pay.example': ['93.184.216.34'],
      'evil.example': ['93.184.216.35'],
      'api.pay.example': ['93.184.216.36'],
    });
    const { calls, impl } = recordingFetch();
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: dns,
      urlPolicy: { allowedHosts: ['pay.example', '.pay.example'] },
    });

    await expect(client.fetch('https://evil.example/x')).rejects.toThrow(/allowlist/);
    expect(calls).toEqual([]);

    await client.fetch('https://api.pay.example/x');
    expect(calls).toEqual(['https://api.pay.example/x']);
  });

  // Enabling internal access has to be a deliberate owner decision, not the
  // default, and it has to actually work when chosen.
  it('permits internal destinations only under the explicit owner-approved mode', async () => {
    const { calls, impl } = recordingFetch(() => new Response('ok', { status: 200 }));
    const client = buildClient({
      fetchImpl: impl,
      urlPolicy: { allowPrivateNetworks: true, allowedSchemes: ['https:', 'http:'] },
    });

    await client.fetch('http://127.0.0.1:8080/facilitator');
    expect(calls).toEqual(['http://127.0.0.1:8080/facilitator']);
  });
});

describe('FLARE-RT-003: redirects cannot cross the policy boundary', () => {
  it('does not follow a public URL that redirects to instance metadata', async () => {
    const { calls, impl } = recordingFetch((url) =>
      url.startsWith('https://pay.example')
        ? new Response(null, {
            status: 302,
            headers: { location: 'http://169.254.169.254/latest/meta-data/' },
          })
        : new Response('secret', { status: 200 }),
    );
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ 'pay.example': ['93.184.216.34'] }),
    });

    await expect(client.fetch('https://pay.example/resource')).rejects.toBeInstanceOf(
      PolicyDeniedError,
    );
    // The first hop is legitimate and happens; the redirect target never does.
    expect(calls).toEqual(['https://pay.example/resource']);
  });

  it('does not follow a redirect to a private host named relatively', async () => {
    const { calls, impl } = recordingFetch((url) =>
      url === 'https://pay.example/a'
        ? new Response(null, { status: 307, headers: { location: 'https://10.0.0.9/b' } })
        : new Response('secret'),
    );
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ 'pay.example': ['93.184.216.34'] }),
    });

    await expect(client.fetch('https://pay.example/a')).rejects.toBeInstanceOf(PolicyDeniedError);
    expect(calls).toEqual(['https://pay.example/a']);
  });

  it('follows a permitted redirect and stops at the hop limit', async () => {
    const { calls, impl } = recordingFetch((url) =>
      url.includes('/final')
        ? new Response('arrived', { status: 200 })
        : new Response(null, {
            status: 302,
            headers: { location: 'https://pay.example/final' },
          }),
    );
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ 'pay.example': ['93.184.216.34'] }),
    });

    const result = await client.fetch('https://pay.example/start');
    expect(result.response.status).toBe(200);
    expect(calls).toEqual(['https://pay.example/start', 'https://pay.example/final']);
  });

  it('refuses to follow more hops than the policy allows', async () => {
    let hop = 0;
    const { calls, impl } = recordingFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: `https://pay.example/hop${(hop += 1)}` },
        }),
    );
    const client = buildClient({
      fetchImpl: impl,
      resolveDns: staticDns({ 'pay.example': ['93.184.216.34'] }),
      urlPolicy: { maxRedirects: 2 },
    });

    await expect(client.fetch('https://pay.example/start')).rejects.toThrow(
      /more than 2 redirects/,
    );
    expect(calls).toHaveLength(3);
  });

  // Re-resolving on each hop is the DNS-rebinding defence available here: a
  // name that answers public once and private later is caught, rather than
  // trusted forever because it passed at the start.
  it('re-resolves on every hop rather than trusting the first answer', async () => {
    let answered = 0;
    const rebinding = async (hostname: string): Promise<string[]> => {
      if (hostname !== 'rebind.example') throw new Error(`no such host ${hostname}`);
      answered += 1;
      return answered === 1 ? ['93.184.216.34'] : ['169.254.169.254'];
    };
    const { calls, impl } = recordingFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://rebind.example/second' },
        }),
    );
    const client = buildClient({ fetchImpl: impl, resolveDns: rebinding });

    await expect(client.fetch('https://rebind.example/first')).rejects.toThrow(
      /non-public address/,
    );
    expect(calls).toEqual(['https://rebind.example/first']);
    expect(answered).toBe(2);
  });
});

describe('assertUrlAllowed is usable on its own', () => {
  it('returns the resolved addresses for an allowed URL', async () => {
    const addresses = await assertUrlAllowed(
      'https://pay.example/x',
      DEFAULT_URL_POLICY,
      staticDns({ 'pay.example': ['93.184.216.34'] }),
    );
    expect(addresses).toEqual(['93.184.216.34']);
  });

  it('rejects a malformed URL rather than passing it to fetch', async () => {
    await expect(assertUrlAllowed('not a url')).rejects.toBeInstanceOf(PolicyDeniedError);
  });

  it('rejects a host that does not resolve', async () => {
    await expect(
      assertUrlAllowed('https://nowhere.example/x', DEFAULT_URL_POLICY, staticDns({})),
    ).rejects.toThrow(/could not be resolved/);
  });
});
