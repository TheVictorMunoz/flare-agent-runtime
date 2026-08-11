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

export const REDACTED = '[redacted]';

/** Redact secret-shaped substrings from free text. */
export function redactString(input: string): string {
  return input
    .replace(HEX32_PATTERN, REDACTED)
    .replace(XRPL_SEED_PATTERN, REDACTED)
    .replace(MNEMONIC_PATTERN, REDACTED);
}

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
    out[key] = isSecretKey(key) ? REDACTED : redact(entry, depth + 1);
  }
  return out as unknown as T;
}
