/**
 * x402 challenge fuzzing (battle test T7, part 1).
 *
 * The PAYMENT-REQUIRED header is written by whatever server the agent pointed
 * at, so every byte of it is attacker-controlled. This drives seeded, generated
 * challenges (malformed, oversized, deeply nested, wrongly typed and
 * adversarially valid) through the real client path:
 *
 *   402 header -> decode -> select -> normalize -> POLICY -> authorize -> sign
 *
 * with a recording signer, and checks two properties on every case:
 *
 *  1. Nothing throws except an error the runtime raises deliberately
 *     (`FlareAgentRuntimeError`). A TypeError, RangeError or SyntaxError out of
 *     the parser is a crash it did not handle.
 *  2. When a signature is produced, the signed EIP-712 domain and message are
 *     exactly the terms policy evaluated, and those terms are exactly what the
 *     server asked for: token, recipient, amount, chain, validity window, and
 *     EIP-712 domain name/version. And the chain signed for is one the policy
 *     allows.
 *
 * Seeded and deterministic. CI runs a small count; a long run is:
 *
 *   X402_FUZZ_CASES=10000 npx vitest run tests/x402-challenge-fuzz.test.ts
 *
 * `X402_FUZZ_SEED` picks a different seed (decimal or 0x-hex). `X402_FUZZ_REPORT=<path>`
 * writes the run's tally there as JSON, so a long run can be recorded.
 */

import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FlareAgentRuntimeError } from '../src/core/errors.js';
import { silentLogger } from '../src/core/logger.js';
import type { X402PaymentAction } from '../src/actions/types.js';
import { FLARE_NETWORKS, networkForChainId } from '../src/flare/chains.js';
import { X402Client } from '../src/x402/client.js';
import {
  ALICE,
  PROOFRAILS_FACILITATOR,
  PROOFRAILS_PAYTO,
  USDT0,
  basePolicy,
  buildHarness,
  publicTestDns,
} from './helpers.js';

const CASES = Number(process.env['X402_FUZZ_CASES'] ?? 400);
const SEED = Number(process.env['X402_FUZZ_SEED'] ?? 0x7a7f00d);
const ENDPOINT = 'https://pay.example/v1/resource';
const NOW_MS = Date.parse('2026-08-10T12:00:00Z');
const NOW = Math.floor(NOW_MS / 1000);
const MAX_VALIDITY = 3600;

/** mulberry32: small, seedable, good enough to spread cases. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;
const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
const int = (rng: Rng, lo: number, hi: number): number => lo + Math.floor(rng() * (hi - lo + 1));

const OTHER = '0x9999999999999999999999999999999999999999';

/** Values of the wrong type, or the right type with hostile content. */
function junk(rng: Rng): unknown {
  return pick<unknown>(rng, [
    null,
    true,
    0,
    -1,
    1.5,
    1e308,
    '',
    ' ',
    '0',
    [],
    {},
    ['eip155:114'],
    { toString: 'x' },
    'x'.repeat(int(rng, 1000, 70_000)),
    '\u0000',
    '\u202E',
    '١٠٠٠',
    '0x',
    '__proto__',
  ]);
}

function deep(rng: Rng): unknown {
  const depth = pick(rng, [64, 1_000, 5_000, 20_000]);
  let value: unknown = 1;
  for (let i = 0; i < depth; i++) value = rng() < 0.5 ? [value] : { k: value };
  return value;
}

const NETWORK_VARIANTS = [
  'eip155:114',
  'eip155:14',
  'eip155:19',
  'eip155:16',
  'eip155:1',
  'eip155:8453',
  'eip155:0114',
  'eip155:114abc',
  'eip155:-114',
  'eip155:0x72',
  'eip155:1e3',
  'eip155:',
  ':114',
  'EIP155:114',
  'solana:114',
  'solana:14',
  'bip122:114',
  'xrpl:0',
  'eip155:99999999999999999999999',
  'eip155:9007199254740993',
  'eip155:114 ',
  ' eip155:114',
  'eip155:114\n',
  'eip155:１１４',
  'eip155:114:1',
];

const AMOUNT_VARIANTS = [
  '1000',
  '1',
  '0',
  '00001000',
  '-1000',
  '+1000',
  '1000.0',
  '1e3',
  '0x3e8',
  ' 1000',
  '1000 ',
  '1000\n',
  '١٠٠٠',
  String(2n ** 256n),
  String(2n ** 256n - 1n),
  '9'.repeat(400),
];

const ADDRESS_VARIANTS = (base: string): string[] => [
  base,
  base.toLowerCase(),
  `0x${base.slice(2).toUpperCase()}`,
  base.slice(0, 41),
  `${base}0`,
  ` ${base}`,
  `${base}\n`,
  base.replace(/^0x/, '0X'),
  base.replace(/^0x/, ''),
  `0x${'g'.repeat(40)}`,
  '0x0000000000000000000000000000000000000000',
  OTHER,
];

const TIMEOUT_VARIANTS: unknown[] = [
  300,
  1,
  3600,
  3601,
  0,
  -1,
  0.5,
  299.999,
  1e300,
  Number.MAX_SAFE_INTEGER,
  '300',
  null,
];

interface Generated {
  /** Raw header text as the server would send it. */
  header: string;
  /** Short label of the mutations applied, for reproduction. */
  label: string;
}

function baseOption(): Record<string, unknown> {
  return {
    scheme: 'exact',
    network: 'eip155:114',
    asset: USDT0,
    amount: '1000',
    payTo: PROOFRAILS_PAYTO,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD₮0', version: '1', facilitator: PROOFRAILS_FACILITATOR },
  };
}

function mutateOption(rng: Rng, option: Record<string, unknown>, tags: string[]): void {
  const field = pick(rng, [
    'scheme',
    'network',
    'asset',
    'amount',
    'payTo',
    'maxTimeoutSeconds',
    'extra',
    'extra.name',
    'extra.version',
    'extra.facilitator',
    'delete',
    'junk',
    'extraKey',
  ] as const);
  tags.push(field);
  switch (field) {
    case 'scheme':
      option['scheme'] = pick(rng, ['exact', 'EXACT', 'exact ', 'upto', '', ['exact']]);
      break;
    case 'network':
      option['network'] = pick(rng, NETWORK_VARIANTS);
      break;
    case 'asset':
      option['asset'] = pick(rng, ADDRESS_VARIANTS(USDT0));
      break;
    case 'amount':
      option['amount'] = rng() < 0.8 ? pick(rng, AMOUNT_VARIANTS) : pick(rng, [1000, [1000], 1e21]);
      break;
    case 'payTo':
      option['payTo'] = pick(rng, ADDRESS_VARIANTS(PROOFRAILS_PAYTO));
      break;
    case 'maxTimeoutSeconds':
      option['maxTimeoutSeconds'] = pick(rng, TIMEOUT_VARIANTS);
      break;
    case 'extra':
      option['extra'] = pick(rng, [null, [], 'x', 5, {}, { name: 'X' }]);
      break;
    case 'extra.name':
    case 'extra.version': {
      const extra = { ...((option['extra'] as Record<string, unknown> | null) ?? {}) };
      extra[field.slice(6)] = rng() < 0.5 ? junk(rng) : pick(rng, ['', 'USDC', 'x'.repeat(5000)]);
      option['extra'] = extra;
      break;
    }
    case 'extra.facilitator': {
      const extra = { ...((option['extra'] as Record<string, unknown> | null) ?? {}) };
      extra['facilitator'] = pick(rng, [...ADDRESS_VARIANTS(PROOFRAILS_FACILITATOR), 5, null]);
      option['extra'] = extra;
      break;
    }
    case 'delete': {
      const key = pick(rng, Object.keys(option));
      delete option[key];
      break;
    }
    case 'junk': {
      const key = pick(rng, Object.keys(option).concat(['extra']));
      option[key] = junk(rng);
      break;
    }
    case 'extraKey':
      option[pick(rng, ['__proto__', 'constructor', 'chainId', 'to', 'value'])] = junk(rng);
      break;
  }
}

function generate(rng: Rng): Generated {
  const tags: string[] = [];
  const kind = rng();

  // Raw-bytes level: corrupt the header itself.
  if (kind < 0.1) {
    tags.push('raw');
    const valid = Buffer.from(
      JSON.stringify({ x402Version: 2, accepts: [baseOption()] }),
      'utf8',
    ).toString('base64');
    const header = pick(rng, [
      '',
      ' ',
      '!!!',
      valid.slice(0, int(rng, 0, valid.length)),
      valid.replace(/\+/g, '-').replace(/\//g, '_'),
      `${valid}===`,
      ` ${valid} `,
      Buffer.from('null').toString('base64'),
      Buffer.from('[]').toString('base64'),
      Buffer.from('42').toString('base64'),
      Buffer.from('"x"').toString('base64'),
      Buffer.from('{').toString('base64'),
      Buffer.from('\xff\xfe\x00{').toString('base64'),
      Buffer.from(`${'['.repeat(100_000)}${']'.repeat(100_000)}`).toString('base64'),
      Buffer.from('{"x402Version":2,"accepts":null}').toString('base64'),
      Buffer.from('{"x402Version":2,"accepts":[null]}').toString('base64'),
      Buffer.from('{"x402Version":2,"accepts":[1,"x",[]]}').toString('base64'),
      Buffer.from('{"x402Version":2,"accepts":{"0":{}, "length":1}}').toString('base64'),
      Buffer.from(
        `{"x402Version":2,"accepts":[${JSON.stringify(baseOption()).replace('"amount":"1000"', '"amount":"1","amount":"1000"')}]}`,
      ).toString('base64'),
      Buffer.from(
        `{"x402Version":2,"__proto__":{"accepts":[]},"accepts":[${JSON.stringify(baseOption())}]}`,
      ).toString('base64'),
    ]);
    return { header, label: tags.join('+') };
  }

  const options: Record<string, unknown>[] = [baseOption()];
  // Adversarially valid: several options, some decoys before the real one.
  if (rng() < 0.3) {
    const count = int(rng, 1, 4);
    for (let i = 0; i < count; i++) {
      const decoy = baseOption();
      mutateOption(rng, decoy, tags);
      if (rng() < 0.5) options.unshift(decoy);
      else options.push(decoy);
    }
    tags.push(`multi${options.length}`);
  }
  const mutations = int(rng, 0, 4);
  for (let i = 0; i < mutations; i++) mutateOption(rng, pick(rng, options), tags);

  const body: Record<string, unknown> = {
    x402Version: rng() < 0.95 ? 2 : junk(rng),
    accepts: options,
  };
  if (rng() < 0.7) body['resource'] = { url: ENDPOINT, description: 'fuzz' };
  if (rng() < 0.08) {
    body['resource'] = rng() < 0.5 ? junk(rng) : { url: junk(rng) };
    tags.push('resource');
  }
  if (rng() < 0.08) {
    body['extensions'] = { nested: deep(rng) };
    tags.push('deepExtensions');
  }
  if (rng() < 0.05) {
    body['resource'] = { url: ENDPOINT, tags: deep(rng) };
    tags.push('deepResource');
  }
  if (rng() < 0.04) {
    (options[0] as Record<string, unknown>)['extra'] = {
      name: 'USD₮0',
      version: '1',
      nested: deep(rng),
    };
    tags.push('deepExtra');
  }
  if (rng() < 0.03) {
    body['accepts'] = Array.from({ length: int(rng, 1_000, 20_000) }, () => ({ scheme: 'none' }));
    (body['accepts'] as unknown[]).push(baseOption());
    tags.push('manyOptions');
  }

  // JSON.stringify itself cannot serialize very deep values, so build the text
  // with a hand-rolled iterative encoder.
  return {
    header: Buffer.from(encodeDeep(body), 'utf8').toString('base64'),
    label: tags.join('+'),
  };
}

/** Iterative JSON encoder, so the fuzzer can produce nesting JSON.stringify cannot. */
function encodeDeep(value: unknown): string {
  const out: string[] = [];
  const stack: unknown[] = [value];
  const CLOSE = Symbol('close');
  const SEP = Symbol('sep');
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === 'symbol') {
      out.push(item === SEP ? ',' : (item.description as string));
      continue;
    }
    if (item && typeof item === 'object' && (item as { marker?: symbol }).marker === CLOSE) {
      out.push((item as unknown as { text: string }).text);
      continue;
    }
    if (Array.isArray(item)) {
      out.push('[');
      stack.push(Symbol(']'));
      for (let i = item.length - 1; i >= 0; i--) {
        stack.push(item[i]);
        if (i > 0) stack.push(SEP);
      }
      continue;
    }
    if (item && typeof item === 'object') {
      const entries = Object.entries(item as Record<string, unknown>);
      out.push('{');
      stack.push(Symbol('}'));
      for (let i = entries.length - 1; i >= 0; i--) {
        const [key, entry] = entries[i]!;
        stack.push(entry);
        stack.push({ marker: CLOSE, text: `${JSON.stringify(key)}:` });
        if (i > 0) stack.push(SEP);
      }
      continue;
    }
    out.push(item === undefined ? 'null' : JSON.stringify(item));
  }
  return out.join('');
}

/** A policy that varies across cases so the network allowlist is actually exercised. */
function fuzzPolicy(rng: Rng) {
  const names = ['flare', 'coston2', 'songbird', 'coston'] as const;
  const networks = names.filter(() => rng() < 0.5);
  if (networks.length === 0) networks.push('coston2');
  const allowedNetworks =
    rng() < 0.5 ? [] : networks.map((name) => FLARE_NETWORKS[name].caip2 as string);
  return basePolicy({
    networks: [...networks],
    x402: {
      enabled: true,
      maxPaymentUnits: {},
      allowedDomains: [],
      allowedRecipients: rng() < 0.3 ? [PROOFRAILS_PAYTO] : [],
      allowedFacilitators: [],
      allowedTokens: rng() < 0.3 ? [USDT0] : [],
      allowedNetworks,
      requireFacilitator: false,
      maxValiditySeconds: MAX_VALIDITY,
    },
  });
}

interface CaseResult {
  outcome: 'paid' | 'refused' | 'crash';
  errorName?: string;
  /** Message and first runtime frame of an unhandled error, for reproduction. */
  errorDetail?: string;
  /** Property violations: the signed terms differ from the evaluated or demanded ones. */
  violations: string[];
  /** A payment row says "signed" but no signature exists. */
  staleSignedRecord: boolean;
  signerBoundaryRefusal: boolean;
}

/** The option an honest client would pay: first `exact` entry, compared strictly. */
function demandedOption(header: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(header.trim(), 'base64').toString('utf8')) as {
      accepts?: unknown;
    };
    if (!parsed || !Array.isArray(parsed.accepts)) return undefined;
    return parsed.accepts.find(
      (entry): entry is Record<string, unknown> =>
        !!entry && typeof entry === 'object' && (entry as { scheme?: unknown }).scheme === 'exact',
    );
  } catch {
    return undefined;
  }
}

async function runCase(rng: Rng): Promise<CaseResult & { label: string }> {
  const { header, label } = generate(rng);
  const policy = fuzzPolicy(rng);
  const harness = buildHarness(policy, { startMs: NOW_MS });

  const evaluated: X402PaymentAction[] = [];
  const authorize = harness.wallet.authorize.bind(harness.wallet);
  harness.wallet.authorize = (async (action, ...rest) => {
    evaluated.push(structuredClone(action) as X402PaymentAction);
    return authorize(action, ...rest);
  }) as typeof harness.wallet.authorize;

  const wire: string[] = [];
  let calls = 0;
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    calls += 1;
    if (calls === 1) {
      return new Response('payment required', {
        status: 402,
        headers: { 'PAYMENT-REQUIRED': header },
      });
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    wire.push(headers['PAYMENT-SIGNATURE'] ?? '');
    return new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  const client = new X402Client({
    wallet: harness.wallet,
    store: harness.store,
    clock: harness.clock,
    logger: silentLogger,
    fetchImpl,
    resolveDns: publicTestDns,
  });

  const result: CaseResult = {
    outcome: 'paid',
    violations: [],
    staleSignedRecord: false,
    signerBoundaryRefusal: false,
  };
  try {
    await client.fetch(ENDPOINT);
  } catch (error) {
    if (error instanceof FlareAgentRuntimeError) {
      result.outcome = 'refused';
      result.signerBoundaryRefusal = error.code === 'SIGNER_UNAVAILABLE';
    } else {
      result.outcome = 'crash';
    }
    result.errorName = error instanceof Error ? error.constructor.name : typeof error;
    if (result.outcome === 'crash' && error instanceof Error) {
      const frame = error.stack?.split('\n').find((line) => /[\\/]src[\\/]/.test(line)) ?? '';
      result.errorDetail = `${error.message.slice(0, 120)} ${frame.trim()}`;
    }
  }

  const signed = harness.evmSigner.typedDataCalls;
  const records = await harness.store.listX402Payments(10);
  if (signed.length === 0 && records.some((record) => record.status === 'signed')) {
    result.staleSignedRecord = true;
  }
  if (signed.length > 1) result.violations.push('more than one signature');
  if (signed.length === 0) return { ...result, label };

  const request = signed[0]!;
  const action = evaluated[0];
  const demanded = demandedOption(header);
  const v = result.violations;
  if (!action) {
    v.push('signed without an evaluated action');
    return { ...result, label };
  }
  const message = request.message as Record<string, unknown>;
  const domain = request.domain;
  const lower = (x: unknown) => String(x).toLowerCase();

  // Signed vs evaluated.
  if (lower(domain.verifyingContract) !== lower(action.token)) v.push('token != evaluated');
  if (lower(message['to']) !== lower(action.payTo)) v.push('recipient != evaluated');
  if (String(message['value']) !== String(action.amount)) v.push('amount != evaluated');
  if (typeof action.amount !== 'string') v.push('evaluated amount is not a string');
  if (domain.chainId !== action.chainId) v.push('chainId != evaluated chainId');
  if (action.caip2 !== `eip155:${String(domain.chainId)}`) {
    v.push(`signed chain ${String(domain.chainId)} is not the evaluated network ${action.caip2}`);
  }
  if (String(message['validAfter']) !== '0') v.push('validAfter != 0');
  const validBefore = Number(message['validBefore']);
  if (!(validBefore <= action.validUntil)) v.push('validBefore beyond evaluated window');
  if (!(validBefore - NOW <= MAX_VALIDITY)) v.push('validBefore beyond policy maxValiditySeconds');
  if (domain.name !== action.eip712Name || domain.version !== action.eip712Version) {
    v.push('EIP-712 domain != evaluated');
  }
  if (lower(message['from']) !== lower(ALICE)) v.push('from is not the wallet signer');

  // Evaluated vs demanded.
  if (!demanded) v.push('signed but the challenge had no exact option');
  else {
    if (lower(demanded['asset']) !== lower(action.token)) v.push('evaluated token != demanded');
    if (lower(demanded['payTo']) !== lower(action.payTo)) v.push('evaluated payTo != demanded');
    if (demanded['amount'] !== action.amount) v.push('evaluated amount != demanded');
    if (demanded['network'] !== action.caip2) v.push('evaluated network != demanded');
  }

  // The signed chain must be one the policy allows.
  const flare = networkForChainId(Number(domain.chainId));
  if (flare && !policy.networks?.includes(flare.name)) {
    v.push(`signed for ${flare.name}, which policy.networks does not allow`);
  }
  const allowedNetworks = (policy.x402 as { allowedNetworks: string[] }).allowedNetworks;
  if (allowedNetworks.length > 0 && !allowedNetworks.includes(`eip155:${String(domain.chainId)}`)) {
    v.push('signed chain is not in x402.allowedNetworks');
  }

  // What went on the wire is what was signed.
  if (wire.length === 1) {
    const payload = JSON.parse(Buffer.from(wire[0]!, 'base64').toString('utf8')) as {
      payload: { authorization: Record<string, unknown> };
    };
    const auth = payload.payload.authorization;
    for (const key of ['from', 'to', 'value', 'validAfter', 'validBefore', 'nonce']) {
      if (lower(auth[key]) !== lower(message[key])) v.push(`wire ${key} != signed ${key}`);
    }
  }

  return { ...result, label };
}

describe('x402: challenge fuzzing (T7)', () => {
  it(
    `holds both properties over ${CASES} generated challenges (seed ${SEED})`,
    async () => {
      const rng = prng(SEED);
      const tally = { paid: 0, refused: 0, crash: 0 } as Record<string, number>;
      const errors: Record<string, number> = {};
      const crashes: string[] = [];
      const violations: string[] = [];
      const stale: string[] = [];
      const boundary: string[] = [];

      for (let i = 0; i < CASES; i++) {
        const result = await runCase(rng);
        tally[result.outcome] = (tally[result.outcome] ?? 0) + 1;
        if (result.errorName) errors[result.errorName] = (errors[result.errorName] ?? 0) + 1;
        if (result.outcome === 'crash')
          crashes.push(`#${i} ${result.label}: ${result.errorName} ${result.errorDetail ?? ''}`);
        if (result.violations.length > 0) {
          violations.push(`#${i} ${result.label}: ${result.violations.join('; ')}`);
        }
        if (result.staleSignedRecord) stale.push(`#${i} ${result.label}`);
        if (result.signerBoundaryRefusal) boundary.push(`#${i} ${result.label}`);
      }

      const summary = {
        cases: CASES,
        seed: SEED,
        ...tally,
        errors,
        violations: violations.length,
        staleSignedRecords: stale.length,
        signerBoundaryRefusals: boundary.length,
      };
      // Reported so a long run can be recorded; it carries no secrets.
      console.info(`x402 fuzz summary ${JSON.stringify(summary)}`);
      const report = process.env['X402_FUZZ_REPORT'];
      if (report)
        writeFileSync(
          report,
          `${JSON.stringify({ ...summary, crashes, violations }, null, 2)}
`,
        );

      expect(violations, 'signature over terms other than the evaluated ones').toEqual([]);
      expect(crashes, 'crash the parser does not handle deliberately').toEqual([]);
      expect(stale, 'payment row left as "signed" with no signature').toEqual([]);
      expect(boundary, 'validation passed something the signer boundary had to catch').toEqual([]);
      // The generator must actually reach the signer, or the binding check is vacuous.
      expect(tally['paid']).toBeGreaterThan(CASES / 20);
    },
    Math.max(60_000, CASES * 50),
  );
});
