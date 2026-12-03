/**
 * Secret redaction.
 *
 * Applied to everything that leaves the process: logs, audit records, tool
 * results and CLI output. It is a defence in depth measure, not the primary
 * control. The primary control is that signers never return key material at all.
 */

const SECRET_KEY_PATTERN =
  /(privatekey|private_key|secret|seed|mnemonic|passphrase|apikey|api_key|password|token|authorization|x-api-key|signature_key|signingkey)/i;

/** 32-byte hex, the shape of an EVM private key. */
const HEX32_PATTERN = /\b0x[0-9a-fA-F]{64}\b/g;
/** XRPL family seeds are base58 starting with `s`, 28-31 chars. */
const XRPL_SEED_PATTERN = /\bs[1-9A-HJ-NP-Za-km-z]{27,30}\b/g;
/** BIP-39 style mnemonics: 12 or 24 lowercase words. */
const MNEMONIC_PATTERN = /\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/g;

/**
 * Query parameter names whose *value* is a credential.
 *
 * Kept separate from `SECRET_KEY_PATTERN` because the tolerances differ. A bare
 * `key` or `sig` is far too broad for an object property (it would redact
 * `idempotencyKey` and `publicKey`), but as a query parameter it is almost
 * always an API key or a request signature.
 */
const SECRET_QUERY_PATTERN =
  /^(.*[-_])?(api[-_]?key|apikey|dkey|access[-_]?key|app[-_]?key|private[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth|authorization|token|secret|password|passwd|pwd|credential|session|sig|signature|key)([-_].*)?$/i;

/** Any absolute http(s) or ws(s) URL appearing inside free text. */
const URL_PATTERN = /(?:https?|wss?):\/\/[^\s"'<>()\][{}\\|^`]+/gi;

/**
 * A `URL: <url>` line, the form viem uses to name the transport endpoint in
 * every HTTP and RPC error. That URL is the configured RPC endpoint, whose path
 * often is the API key (Alchemy `/v2/<key>`, Ankr `/flare/<key>`, QuickNode
 * `/<token>/`), so only its origin is kept (D4).
 */
const URL_LINE_PATTERN = /(\bURL:\s*)((?:https?|wss?):\/\/[^\s"'<>]+)/gi;

/**
 * The origin of a URL: scheme, host and port. Nothing from the userinfo, path,
 * query or fragment survives, so a key carried in any of those cannot leak.
 * Returns `[invalid url]` for input that does not parse.
 */
export function urlOrigin(candidate: string): string {
  try {
    const url = new URL(candidate);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '[invalid url]';
  }
}

/**
 * Endpoints whose full URL must never leave the process: the RPC and XRPL
 * endpoints the runtime was configured with. Any occurrence in redacted text
 * is replaced with the origin alone. Endpoints with nothing past the origin
 * are not recorded, since there is nothing to hide.
 */
const SENSITIVE_ENDPOINTS = new Set<string>();

/** Register a configured endpoint so redaction reduces it to its origin. */
export function registerSensitiveEndpoint(endpoint: string): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return;
  }
  const origin = `${url.protocol}//${url.host}`;
  for (const form of [endpoint, url.href, url.href.replace(/\/$/, '')]) {
    if (form.length > `${origin}/`.length) {
      SENSITIVE_ENDPOINTS.add(form);
    }
  }
}

function scrubSensitiveEndpoints(input: string): string {
  if (SENSITIVE_ENDPOINTS.size === 0) return input;
  let output = input;
  // Longest first, so a registered URL is never left half-replaced by a
  // shorter registered prefix of itself.
  for (const endpoint of [...SENSITIVE_ENDPOINTS].sort((a, b) => b.length - a.length)) {
    if (output.includes(endpoint)) output = output.split(endpoint).join(urlOrigin(endpoint));
  }
  return output;
}

/**
 * `Authorization: Bearer <token>` and friends, wherever they appear: a header
 * value, a curl line in an error message, a serialized request record.
 */
const AUTH_SCHEME_PATTERN = /\b(Bearer|Basic|Token|ApiKey)\s+([A-Za-z0-9\-._~+/=]{8,})/gi;

/**
 * A bare `<name>=<value>` credential in free text, e.g. the tail of a shell
 * command or a form body that never went through URL parsing.
 */
const INLINE_ASSIGNMENT_PATTERN =
  /\b(api[-_]?key|access[-_]?token|refresh[-_]?token|authorization|token|secret|password)\b(\s*[:=]\s*)(["']?)([^\s"'&,;]{4,})\3/gi;

/**
 * Vendor API tokens that announce themselves with a prefix.
 *
 * A generic "long random string" rule cannot be used here: transaction hashes,
 * addresses, base64 memos and idempotency keys all look the same, and a
 * redactor that eats those gets switched off. These prefixes are specific
 * enough to be safe and cover the tokens most likely to be pasted into an agent
 * prompt or a request body.
 */
const VENDOR_TOKEN_PATTERN = new RegExp(
  [
    '\\b(?:sk|pk|rk|ak)_(?:live|test|prod)_[A-Za-z0-9]{8,}', // Stripe-style
    '\\bsk-[A-Za-z0-9-]{16,}', // OpenAI-style
    '\\bsk-ant-[A-Za-z0-9_-]{16,}', // Anthropic
    '\\bgh[pousr]_[A-Za-z0-9]{16,}', // GitHub
    '\\bglpat-[A-Za-z0-9_-]{16,}', // GitLab
    '\\bxox[baprs]-[A-Za-z0-9-]{10,}', // Slack
    '\\bAKIA[0-9A-Z]{16}', // AWS access key id
    '\\bASIA[0-9A-Z]{16}', // AWS temporary access key id
    '\\bAIza[0-9A-Za-z_-]{35}', // Google API key
    '\\bey[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}', // JWT
  ].join('|'),
  'g',
);

export const REDACTED = '[redacted]';

/**
 * Redact credentials carried in a URL.
 *
 * Two things go: the userinfo component, which is a password sitting in plain
 * sight, and any query value whose parameter name names a credential. The
 * origin and path are preserved because an audit record that cannot say *which
 * endpoint* was called is not much of an audit record.
 *
 * Returns the input unchanged if it does not parse, so a near-URL is still
 * handled by the pattern passes.
 */
function redactUrl(candidate: string): string {
  // Trailing punctuation usually belongs to the surrounding prose, not the URL.
  const trailing = /[.,;:!?)\]]+$/.exec(candidate)?.[0] ?? '';
  const core = trailing ? candidate.slice(0, -trailing.length) : candidate;

  let url: URL;
  try {
    url = new URL(core);
  } catch {
    return candidate;
  }

  if (url.username !== '' || url.password !== '') {
    if (url.username !== '') url.username = REDACTED;
    if (url.password !== '') url.password = REDACTED;
  }
  for (const name of [...url.searchParams.keys()]) {
    if (SECRET_QUERY_PATTERN.test(name)) url.searchParams.set(name, REDACTED);
  }

  // The fragment is where OAuth implicit flow and several SSO providers return
  // the access token, so it is the *most* likely place for a live credential in
  // a URL, and it was the one place redaction did not look. It is parsed the
  // same way as the query because it carries the same `a=b&c=d` shape.
  if (url.hash.length > 1) {
    const fragment = new URLSearchParams(url.hash.slice(1));
    let touched = false;
    for (const name of [...fragment.keys()]) {
      if (SECRET_QUERY_PATTERN.test(name)) {
        fragment.set(name, REDACTED);
        touched = true;
      }
    }
    if (touched) url.hash = `#${fragment.toString()}`;
  }
  // `URL` percent-encodes the redaction marker; put it back so the output reads
  // the same everywhere a reader might look for it.
  return url.toString().replace(/%5Bredacted%5D/gi, REDACTED) + trailing;
}

/** Redact secret-shaped substrings from free text. */
export function redactString(input: string): string {
  return scrubSensitiveEndpoints(input)
    .replace(URL_LINE_PATTERN, (_match, label: string, url: string) => `${label}${urlOrigin(url)}`)
    .replace(URL_PATTERN, redactUrl)
    .replace(AUTH_SCHEME_PATTERN, (_match, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(
      INLINE_ASSIGNMENT_PATTERN,
      (_match, name: string, separator: string, quote: string) =>
        `${name}${separator}${quote}${REDACTED}${quote}`,
    )
    .replace(VENDOR_TOKEN_PATTERN, REDACTED)
    .replace(HEX32_PATTERN, REDACTED)
    .replace(XRPL_SEED_PATTERN, REDACTED)
    .replace(MNEMONIC_PATTERN, REDACTED);
}

/**
 * Field names whose 32-byte hex value is public by definition: transaction,
 * action and operation hashes, x402 authorization nonces and payment
 * references. Redacting these (the 0x+64-hex rule cannot tell them from a
 * private key) left an agent unable to see the hash of its own transaction, or
 * the nonce it must reconcile (T6). The exemption applies only to an exact
 * 32-byte hex value under one of these names; free text is still scrubbed.
 */
const PUBLIC_HEX32_KEYS = new Set(
  [
    'hash',
    'transactionHash',
    'txHash',
    'blockHash',
    'actionHash',
    'userOperationHash',
    'paymentReference',
    'standardPaymentReference',
    'transactionId',
    'nonce',
    'operationId',
  ].map((key) => key.toLowerCase()),
);
const EXACT_HEX32 = /^0x[0-9a-fA-F]{64}$/;

/**
 * Explorer links the runtime builds for a confirmed transaction:
 * `https://<host>/tx/0x<64 hex>`. The hash in the path is public, and before
 * 0.1.1 the 0x+64-hex rule turned every link into `.../tx/[redacted]`. Only
 * this exact shape under an explorer key is kept; anything else in the field
 * is scrubbed as usual.
 */
const EXPLORER_KEYS = new Set(['explorerurl', 'explorertxurl']);
const EXPLORER_TX_URL = /^https:\/\/[a-z0-9.-]+(?::\d+)?\/tx\/0x[0-9a-fA-F]{64}$/;

/** True when a key name looks like it holds a secret. */
export function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

/**
 * Deep-redact a structure: drop values under secret-looking keys entirely and
 * scrub secret-shaped strings everywhere else.
 */
export function redact<T>(value: T, depth = 0): T {
  if (depth > 12) return REDACTED as unknown as T;
  if (typeof value === 'string') return redactString(value) as unknown as T;
  if (typeof value === 'bigint') return value.toString() as unknown as T;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((entry) => redact(entry, depth + 1)) as unknown as T;
  }
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message) } as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    out[key] = isSecretKey(key)
      ? REDACTED
      : typeof entry === 'string' &&
          ((PUBLIC_HEX32_KEYS.has(lower) && EXACT_HEX32.test(entry)) ||
            (EXPLORER_KEYS.has(lower) && EXPLORER_TX_URL.test(entry)))
        ? entry
        : redact(entry, depth + 1);
  }
  return out as unknown as T;
}
