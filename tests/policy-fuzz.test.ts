/**
 * Policy schema fuzzing (battle test T2, closes B5).
 *
 * Property under test: a parsed policy never permits an action that a plain
 * reading of the policy file forbids.
 *
 * Each case generates a policy document, parses it through the real schema,
 * builds a wallet around it with the recording signers from `helpers.ts`, and
 * runs a short sequence of actions through `AgentWallet.authorize()`, which is
 * the only path to a signature. The outcome of every action is compared with an
 * oracle written in this file from the plain meaning of the policy fields. The
 * oracle reads the raw document, not the parsed `Policy`, so a default or a
 * transform in the schema cannot hide a disagreement.
 *
 * The comparison is one-directional. A counterexample is an action the wallet
 * granted (would sign) while the oracle says it is forbidden or needs a human.
 * The wallet being stricter than the oracle is counted, not failed.
 *
 * The oracle's ground truth includes facts the engine cannot see on its own:
 * every token's real decimals and symbol. Actions carry those fields either
 * truthfully or not at all, which is what the MCP surface and the x402 client
 * produce. A caller that lies about them is out of scope here (it is trusted
 * library code); see docs/reviews/battle/T2.md, residual doubt.
 *
 * One class of grant is attributed to an open finding rather than failed:
 * T2-12, an x402 payment whose token decimals could not be read and is valued
 * at an assumed 6. It is counted and printed as `knownOpenT212`, and a grant
 * only lands there if the oracle would allow it under the engine's valuation
 * with nothing else changed. Fixing T2-12 should drive that count to zero;
 * delete `t212View` when it does.
 *
 * Runs (a case is one generated policy plus one to six actions against it):
 *   CI (fixed seed, small):  npx vitest run tests/policy-fuzz.test.ts
 *   Long run:                FAR_FUZZ_RUNS=10000 npx vitest run tests/policy-fuzz.test.ts --reporter=verbose
 *   Another seed:            FAR_FUZZ_SEED=12345 FAR_FUZZ_RUNS=10000 npx vitest run tests/policy-fuzz.test.ts --reporter=verbose
 *   Survey (never fails, groups counterexamples by rule and lists why the
 *   wallet was stricter than the oracle):
 *                            FAR_FUZZ_SURVEY=1 FAR_FUZZ_RUNS=10000 npx vitest run tests/policy-fuzz.test.ts --reporter=verbose
 * `--reporter=verbose` is only there so vitest prints the summary line of a
 * passing test.
 *
 * A failure prints the seed, the case index, the policy document, the action
 * and the oracle's reasons, which is enough to replay it.
 */

import { toFunctionSelector } from 'viem';
import { describe, expect, it } from 'vitest';
import { normalizeContractCall } from '../src/actions/normalize.js';
import type { AgentAction } from '../src/actions/types.js';
import { ApprovalRequiredError, PolicyDeniedError } from '../src/core/errors.js';
import type { EvaluationContext } from '../src/policy/engine.js';
import type { PolicyInput } from '../src/policy/schema.js';
import { buildHarness, type Harness } from './helpers.js';

const RUNS = Number(process.env['FAR_FUZZ_RUNS'] ?? 250);
const SEED = Number(process.env['FAR_FUZZ_SEED'] ?? 0x7202);
const SURVEY = process.env['FAR_FUZZ_SURVEY'] === '1';
const START_MS = Date.parse('2026-08-10T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

// ------------------------------------------------------------------ random ---

class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  /** mulberry32 */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }
  bool(p = 0.5): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)] as T;
  }
  subset<T>(items: readonly T[], p = 0.5): T[] {
    return items.filter(() => this.bool(p));
  }
  digits(maxDigits: number): string {
    const length = this.int(1, maxDigits);
    let out = String(this.int(1, 9));
    for (let i = 1; i < length; i += 1) out += String(this.int(0, 9));
    return out;
  }
  /** A decimal string with up to `maxFraction` fractional digits. */
  decimal(maxWhole: number, maxFraction: number): string {
    const whole = this.bool(0.2) ? '0' : this.digits(maxWhole);
    const fractionLength = this.int(0, maxFraction);
    if (fractionLength === 0) return whole;
    let fraction = '';
    for (let i = 0; i < fractionLength; i += 1) fraction += String(this.int(0, 9));
    return `${whole}.${fraction}`;
  }
  /** Toggle the case of hex letters at random, so lists and keys see every spelling. */
  recase(value: string): string {
    const mode = this.int(0, 3);
    if (mode === 0) return value.toLowerCase();
    if (mode === 1) return value;
    if (mode === 2) return `0x${value.slice(2).toUpperCase()}`;
    return value
      .split('')
      .map((ch, i) => (i < 2 ? ch : this.bool() ? ch.toUpperCase() : ch.toLowerCase()))
      .join('');
  }
}

// ---------------------------------------------------------------- rationals ---

interface Rational {
  n: bigint;
  d: bigint;
}

function decimalToRational(text: string): Rational {
  const [whole = '0', fraction = ''] = text.split('.');
  return { n: BigInt(whole + fraction), d: 10n ** BigInt(fraction.length) };
}
const ZERO: Rational = { n: 0n, d: 1n };
function add(a: Rational, b: Rational): Rational {
  return { n: a.n * b.d + b.n * a.d, d: a.d * b.d };
}
function gt(a: Rational, b: Rational): boolean {
  return a.n * b.d > b.n * a.d;
}
function unitsToRational(units: bigint): Rational {
  return { n: units, d: 1n };
}

// ----------------------------------------------------------------- universe ---

type Net = 'flare' | 'coston2' | 'songbird' | 'coston';
const NETWORKS: readonly Net[] = ['flare', 'coston2', 'songbird', 'coston'];
const CHAIN_ID: Record<Net, number> = { flare: 14, coston2: 114, songbird: 19, coston: 16 };
const NATIVE: Record<Net, { symbol: string; usd: string; priced: boolean }> = {
  flare: { symbol: 'FLR', usd: '0.02', priced: true },
  coston2: { symbol: 'C2FLR', usd: '0.006', priced: true },
  songbird: { symbol: 'SGB', usd: '0.01', priced: false },
  coston: { symbol: 'CFLR', usd: '0.001', priced: false },
};
const XRP = { usd: '0.5', priced: true };

interface TokenSpec {
  address: string;
  symbol: string;
  decimals: number;
  usd: string;
  /** Whether the owner's price resolver knows this token. */
  priced: boolean;
}
const TOKENS: readonly TokenSpec[] = [
  {
    address: '0xe7cd86e13AC4309349F30B3435a9d337750fC82D',
    symbol: 'USDT0',
    decimals: 6,
    usd: '1',
    priced: true,
  },
  {
    address: '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01',
    symbol: 'WETH',
    decimals: 18,
    usd: '2500.5',
    priced: true,
  },
  {
    address: '0x9aBc9aBc9aBc9aBc9aBc9aBc9aBc9aBc9aBc9aBc',
    symbol: 'CENTS',
    decimals: 2,
    usd: '0.75',
    priced: true,
  },
  {
    address: '0xDeaDbeefdEAdbeefdEadbEEFdeadbeEFdEaDbeeF',
    symbol: 'JUNK',
    decimals: 18,
    usd: '3',
    priced: false,
  },
];

const PEOPLE: readonly string[] = [
  '0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa',
  '0xBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBb',
  '0xCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCc',
  '0xDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDd',
];
const VAULTS: readonly string[] = [
  '0xEeEeEeEeEeEeEeEeEeEeEeEeEeEeEeEeEeEeEeEe',
  '0xFaFaFaFaFaFaFaFaFaFaFaFaFaFaFaFaFaFaFaFa',
];
const FACILITATORS: readonly string[] = [
  '0xa78F15ee5a1Ff1D89F6AD782a5f9b81f7C2aA4aE',
  '0x7777777777777777777777777777777777777777',
];
const XRPL_DESTINATIONS: readonly string[] = [
  'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe',
  'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
  'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
];
const HOSTS: readonly string[] = [
  'app.proofrails.com',
  'proofrails.com',
  'pay.example.com',
  'example.com',
  'proofrails.com.evil.test',
  'evil.test',
];
const DOMAIN_PATTERNS: readonly string[] = ['proofrails.com', 'pay.example.com', '*.example.com'];

const DEPOSIT_SIG = 'deposit(uint256,address)';
const DEPOSIT_CASE_SIG = 'Deposit(uint256,address)';
const WITHDRAW_SIG = 'withdraw(uint256,address,address)';
const DEPOSIT_SELECTOR = toFunctionSelector(DEPOSIT_SIG);
const ACTION_TYPES = [
  'native_transfer',
  'token_transfer',
  'token_approve',
  'contract_call',
  'xrpl_payment',
  'x402_payment',
] as const;

const UNKNOWN_CAIP2 = 'eip155:8453';

/** The price table the owner configured. Keyed by asset key only, never by a symbol. */
function ownerPrices(): Record<string, string> {
  const prices: Record<string, string> = {};
  for (const net of NETWORKS) {
    if (NATIVE[net].priced) prices[`${net}:native`] = NATIVE[net].usd;
    for (const token of TOKENS) {
      if (token.priced) prices[`${net}:${token.address.toLowerCase()}`] = token.usd;
    }
  }
  if (XRP.priced) prices['xrpl:xrp'] = XRP.usd;
  return prices;
}
const PRICES = ownerPrices();

// ------------------------------------------------------------------- policy ---

/** The generated document, before the schema sees it. Every field optional. */
interface Doc {
  agent?: { name?: string; expiresAt?: string };
  networks: Net[];
  assets?: { allowed?: string[]; blocked?: string[] };
  spending?: {
    perTransactionUsd?: string;
    dailyUsd?: string;
    totalUsd?: string;
    perAsset?: Record<
      string,
      { perTransactionUnits?: string; dailyUnits?: string; totalUnits?: string }
    >;
  };
  recipients?: { default?: 'allow' | 'deny'; allow?: string[]; block?: string[] };
  contracts?: {
    default?: 'allow' | 'deny';
    allow?: { address: string; methods: string[] }[];
    block?: string[];
    allowUndecodable?: boolean;
  };
  rateLimits?: { windowMinutes: number; maxActions: number; maxUsd?: string }[];
  gas?: { maxGasLimit?: string; maxTransactionFeeWei?: string };
  x402?: {
    enabled?: boolean;
    maxPaymentUsd?: string;
    maxPaymentUnits?: Record<string, string>;
    allowedDomains?: string[];
    allowedRecipients?: string[];
    allowedFacilitators?: string[];
    allowedTokens?: string[];
    allowedNetworks?: string[];
    requireFacilitator?: boolean;
    maxValiditySeconds?: number;
    dailyUsd?: string;
  };
  xrpl?: {
    enabled?: boolean;
    maxAmountXrp?: string;
    dailyAmountXrp?: string;
    allowedDestinations?: string[];
    blockedDestinations?: string[];
    requireSmartAccountDestination?: boolean;
    allowedNetworks?: ('mainnet' | 'testnet' | 'devnet')[];
  };
  approval?: {
    requiredAboveUsd?: string;
    requiredAboveUnits?: Record<string, string>;
    requireForActionTypes?: string[];
    requireWhenUnpriced?: boolean;
  };
  simulation?: { requireForEvmWrites?: boolean; allowFailureOverride?: boolean };
}

/** Every way an owner might name an asset in a list or a key. */
function assetNames(rng: Rng): string[] {
  const names: string[] = [];
  for (const net of NETWORKS) {
    names.push(`${net}:native`, NATIVE[net].symbol);
    for (const token of TOKENS) names.push(`${net}:${rng.recase(token.address)}`);
  }
  for (const token of TOKENS) names.push(rng.recase(token.address), token.symbol);
  names.push('xrpl:XRP', 'XRP');
  return names;
}

/** A perAsset / requiredAboveUnits key as an owner might write it. */
function assetKeyAsWritten(rng: Rng, net: Net): string {
  const roll = rng.int(0, 9);
  if (roll <= 2) return `${net}:native`;
  if (roll <= 6) return `${net}:${rng.recase(rng.pick(TOKENS).address)}`;
  if (roll === 7) return rng.pick(['xrpl:XRP', 'xrpl:xrp']);
  if (roll === 8) return `${net}:${rng.pick(TOKENS).symbol}`;
  return rng.pick([`${net.toUpperCase()}:native`, `${net}:Native`]);
}

function generatePolicy(rng: Rng): Doc {
  const networks = rng.subset(NETWORKS, 0.6);
  if (networks.length === 0) networks.push(rng.pick(NETWORKS));
  const doc: Doc = { networks };

  if (rng.bool(0.3)) {
    doc.agent = {
      name: 'fuzz',
      expiresAt: new Date(START_MS + rng.int(-2, 6) * 60 * 60 * 1000).toISOString(),
    };
  }

  if (rng.bool(0.35)) {
    const names = assetNames(rng);
    doc.assets = {};
    if (rng.bool(0.6)) doc.assets.allowed = rng.subset(names, 0.08);
    if (rng.bool(0.6)) doc.assets.blocked = rng.subset(names, 0.05);
  }

  if (rng.bool(0.8)) {
    const spending: NonNullable<Doc['spending']> = {};
    if (rng.bool(0.6)) spending.perTransactionUsd = rng.decimal(3, rng.bool(0.8) ? 2 : 8);
    if (rng.bool(0.4)) spending.dailyUsd = rng.decimal(3, rng.bool(0.8) ? 2 : 8);
    if (rng.bool(0.3)) spending.totalUsd = rng.decimal(4, 2);
    if (rng.bool(0.5)) {
      spending.perAsset = {};
      const count = rng.int(1, 3);
      for (let i = 0; i < count; i += 1) {
        const limits: { perTransactionUnits?: string; dailyUnits?: string; totalUnits?: string } =
          {};
        if (rng.bool(0.7)) limits.perTransactionUnits = rng.digits(20);
        if (rng.bool(0.4)) limits.dailyUnits = rng.digits(21);
        if (rng.bool(0.3)) limits.totalUnits = rng.digits(22);
        spending.perAsset[assetKeyAsWritten(rng, rng.pick(NETWORKS))] = limits;
      }
    }
    doc.spending = spending;
  }

  if (rng.bool(0.6)) {
    const recipients: NonNullable<Doc['recipients']> = {};
    if (rng.bool(0.8)) recipients.default = rng.pick(['allow', 'deny'] as const);
    if (rng.bool(0.6)) recipients.allow = rng.subset(PEOPLE).map((a) => rng.recase(a));
    if (rng.bool(0.5)) recipients.block = rng.subset(PEOPLE, 0.3).map((a) => rng.recase(a));
    doc.recipients = recipients;
  }

  if (rng.bool(0.7)) {
    const contracts: NonNullable<Doc['contracts']> = {};
    if (rng.bool(0.8)) contracts.default = rng.pick(['allow', 'deny'] as const);
    if (rng.bool(0.7)) {
      const targets = [...VAULTS, ...TOKENS.map((t) => t.address)];
      contracts.allow = rng.subset(targets, 0.4).map((address) => ({
        address: rng.recase(address),
        methods: rng
          .subset(
            [
              DEPOSIT_SIG,
              WITHDRAW_SIG,
              'transfer(address,uint256)',
              'approve(address,uint256)',
              rng.recase(DEPOSIT_SELECTOR),
              '*',
            ],
            0.35,
          )
          .concat(['balanceOf(address)']),
      }));
    }
    if (rng.bool(0.4)) {
      contracts.block = rng
        .subset([...VAULTS, ...TOKENS.map((t) => t.address)], 0.25)
        .map((a) => rng.recase(a));
    }
    if (rng.bool(0.5)) contracts.allowUndecodable = rng.bool(0.3);
    doc.contracts = contracts;
  }

  if (rng.bool(0.3)) {
    doc.rateLimits = Array.from({ length: rng.int(1, 2) }, () => ({
      windowMinutes: rng.int(1, 120),
      maxActions: rng.int(1, 5),
      ...(rng.bool(0.4) ? { maxUsd: rng.decimal(3, 2) } : {}),
    }));
  }

  if (rng.bool(0.4)) {
    doc.gas = {};
    if (rng.bool(0.7)) doc.gas.maxGasLimit = String(rng.int(21_000, 3_000_000));
    if (rng.bool(0.5)) doc.gas.maxTransactionFeeWei = rng.digits(19);
  }

  if (rng.bool(0.6)) {
    const x: NonNullable<Doc['x402']> = {};
    if (rng.bool(0.3)) x.enabled = rng.bool(0.7);
    if (rng.bool(0.4)) x.maxPaymentUsd = rng.decimal(2, rng.bool(0.8) ? 2 : 8);
    if (rng.bool(0.3)) {
      x.maxPaymentUnits = {};
      x.maxPaymentUnits[rng.recase(rng.pick(TOKENS).address)] = rng.digits(8);
    }
    if (rng.bool(0.4)) x.allowedDomains = rng.subset(DOMAIN_PATTERNS, 0.4);
    if (rng.bool(0.3)) x.allowedRecipients = rng.subset(PEOPLE).map((a) => rng.recase(a));
    if (rng.bool(0.3)) x.allowedFacilitators = rng.subset(FACILITATORS);
    if (rng.bool(0.3)) x.allowedTokens = rng.subset(TOKENS).map((t) => rng.recase(t.address));
    if (rng.bool(0.4)) {
      x.allowedNetworks = rng.subset(['eip155:14', 'eip155:114', 'eip155:19', UNKNOWN_CAIP2]);
    }
    if (rng.bool(0.3)) x.requireFacilitator = rng.bool();
    if (rng.bool(0.4)) x.maxValiditySeconds = rng.int(30, 7200);
    if (rng.bool(0.3)) x.dailyUsd = rng.decimal(2, 2);
    doc.x402 = x;
  }

  if (rng.bool(0.6)) {
    const x: NonNullable<Doc['xrpl']> = {};
    if (rng.bool(0.3)) x.enabled = rng.bool(0.7);
    if (rng.bool(0.5)) x.maxAmountXrp = rng.decimal(3, rng.bool(0.7) ? 6 : 8);
    if (rng.bool(0.4)) x.dailyAmountXrp = rng.decimal(3, rng.bool(0.7) ? 6 : 8);
    if (rng.bool(0.4)) x.allowedDestinations = rng.subset(XRPL_DESTINATIONS);
    if (rng.bool(0.3)) x.blockedDestinations = rng.subset(XRPL_DESTINATIONS, 0.3);
    if (rng.bool(0.2)) x.requireSmartAccountDestination = rng.bool();
    if (rng.bool(0.5)) {
      x.allowedNetworks = rng.subset(['mainnet', 'testnet', 'devnet'] as const, 0.6);
    }
    doc.xrpl = x;
  }

  if (rng.bool(0.6)) {
    const a: NonNullable<Doc['approval']> = {};
    if (rng.bool(0.5)) a.requiredAboveUsd = rng.decimal(3, rng.bool(0.8) ? 2 : 8);
    if (rng.bool(0.3)) {
      a.requiredAboveUnits = { [assetKeyAsWritten(rng, rng.pick(NETWORKS))]: rng.digits(20) };
    }
    if (rng.bool(0.3)) a.requireForActionTypes = rng.subset(ACTION_TYPES, 0.2);
    if (rng.bool(0.5)) a.requireWhenUnpriced = rng.bool();
    doc.approval = a;
  }

  if (rng.bool(0.8)) {
    doc.simulation = {};
    if (rng.bool(0.9)) doc.simulation.requireForEvmWrites = rng.bool(0.4);
    if (rng.bool(0.5)) doc.simulation.allowFailureOverride = rng.bool();
  }

  return doc;
}

// ------------------------------------------------------------------ actions ---

/** What the action really moves, from the oracle's ground truth. */
interface Movement {
  /** Canonical key: lowercase, `xrpl:xrp` for XRP. */
  key: string;
  network: Net | 'xrpl' | 'other';
  address?: string;
  symbol: string;
  amount: bigint;
  /** Exact USD value, or null when the owner's resolver cannot price it. */
  usd: Rational | null;
}

interface Step {
  action: AgentAction;
  context: EvaluationContext;
  /** Value movements the plain reading attributes to this action. */
  moves: Movement[];
  /** Recipient (or spender) subject to `recipients`, if any. */
  recipient?: string;
  /** Contract interaction subject to `contracts`, if any. */
  call?: { contract: string; signature: string; selector: string; undecodable: boolean };
  /** Token contract touched by a token transfer or approval. */
  tokenContract?: string;
  /** The token's real decimals, for an x402 payment. */
  trueDecimals?: number;
  advanceMs: number;
}

function usdOf(amount: bigint, decimals: number, usd: string, priced: boolean): Rational | null {
  // Nothing moved is worth $0 whether or not anyone can price the asset.
  if (amount === 0n) return ZERO;
  if (!priced) return null;
  const price = decimalToRational(usd);
  return { n: amount * price.n, d: price.d * 10n ** BigInt(decimals) };
}

function nativeMove(net: Net, amount: bigint): Movement {
  return {
    key: `${net}:native`,
    network: net,
    symbol: NATIVE[net].symbol,
    amount,
    usd: usdOf(amount, 18, NATIVE[net].usd, NATIVE[net].priced),
  };
}

function tokenMove(net: Net | 'other', token: TokenSpec, amount: bigint): Movement {
  return {
    key: `${net === 'other' ? UNKNOWN_CAIP2 : net}:${token.address.toLowerCase()}`,
    network: net,
    address: token.address,
    symbol: token.symbol,
    amount,
    usd:
      net === 'other' && amount > 0n
        ? null
        : usdOf(amount, token.decimals, token.usd, token.priced && net !== 'other'),
  };
}

/**
 * Base units close to a limit the policy names, so boundaries get hit, or a
 * random magnitude.
 */
function pickAmount(rng: Rng, doc: Doc, decimals: number, usd: string): bigint {
  const candidates: bigint[] = [];
  const price = decimalToRational(usd);
  const fromUsd = (limit: string | undefined): void => {
    if (!limit) return;
    const l = decimalToRational(limit);
    // floor(limit / price * 10^decimals)
    if (price.n === 0n) return;
    candidates.push((l.n * price.d * 10n ** BigInt(decimals)) / (l.d * price.n));
  };
  fromUsd(doc.spending?.perTransactionUsd);
  fromUsd(doc.spending?.dailyUsd);
  fromUsd(doc.approval?.requiredAboveUsd);
  fromUsd(doc.x402?.maxPaymentUsd);
  for (const limits of Object.values(doc.spending?.perAsset ?? {})) {
    if (limits.perTransactionUnits) candidates.push(BigInt(limits.perTransactionUnits));
  }
  for (const units of Object.values(doc.approval?.requiredAboveUnits ?? {})) {
    candidates.push(BigInt(units));
  }
  for (const units of Object.values(doc.x402?.maxPaymentUnits ?? {})) {
    candidates.push(BigInt(units));
  }
  if (candidates.length > 0 && rng.bool(0.6)) {
    const base = rng.pick(candidates);
    const delta = BigInt(rng.int(-2, 3));
    const value = base + delta;
    return value < 0n ? 0n : value;
  }
  if (rng.bool(0.05)) return 0n;
  return BigInt(rng.digits(rng.int(1, 4) + decimals));
}

function evmContext(rng: Rng): EvaluationContext {
  const roll = rng.int(0, 9);
  if (roll <= 1) return {};
  const gasEstimate = String(rng.int(21_000, 4_000_000));
  const effectiveFeeWei = rng.digits(rng.int(14, 20));
  if (roll <= 7) return { simulation: { ok: true, gasEstimate, effectiveFeeWei } };
  return {
    simulation: { ok: false, revertReason: 'fuzz revert', gasEstimate, effectiveFeeWei },
    overrideSimulationFailure: rng.bool(),
  };
}

function pickNetwork(rng: Rng, doc: Doc): Net {
  return rng.bool(0.85) ? rng.pick(doc.networks) : rng.pick(NETWORKS);
}

function generateStep(rng: Rng, doc: Doc, nowMs: number): Step {
  const advanceMs = rng.bool(0.5) ? 0 : rng.pick([1_000, 60_000, 3_600_000, DAY_MS, DAY_MS + 1]);
  const kind = rng.int(0, 9);

  if (kind <= 1) {
    const net = pickNetwork(rng, doc);
    const recipient = rng.recase(rng.pick(PEOPLE));
    const amount = pickAmount(rng, doc, 18, NATIVE[net].usd);
    return {
      action: {
        type: 'native_transfer',
        domain: 'evm',
        network: net,
        chainId: CHAIN_ID[net],
        recipient: recipient as `0x${string}`,
        amount: amount.toString(),
      },
      context: evmContext(rng),
      moves: [nativeMove(net, amount)],
      recipient,
      advanceMs,
    };
  }

  if (kind <= 4) {
    const net = pickNetwork(rng, doc);
    const token = rng.pick(TOKENS);
    const counterparty = rng.recase(rng.pick(PEOPLE));
    const amount = pickAmount(rng, doc, token.decimals, token.usd);
    const approve = rng.bool(0.3);
    const metadata = {
      ...(rng.bool(0.5) ? { decimals: token.decimals } : {}),
      ...(rng.bool(0.5) ? { symbol: token.symbol } : {}),
    };
    const base = {
      domain: 'evm' as const,
      network: net,
      chainId: CHAIN_ID[net],
      token: rng.recase(token.address) as `0x${string}`,
      amount: amount.toString(),
      ...metadata,
    };
    const action: AgentAction = approve
      ? { type: 'token_approve', ...base, spender: counterparty as `0x${string}` }
      : { type: 'token_transfer', ...base, recipient: counterparty as `0x${string}` };
    return {
      action,
      context: evmContext(rng),
      // A token movement whose decimals nobody established cannot be priced by
      // anyone, the oracle included. The runtime reads them from the chain;
      // this models the case where that read is unavailable.
      moves: [
        metadata.decimals === undefined
          ? { ...tokenMove(net, token, amount), usd: amount === 0n ? ZERO : null }
          : tokenMove(net, token, amount),
      ],
      recipient: counterparty,
      tokenContract: token.address,
      advanceMs,
    };
  }

  if (kind <= 6) {
    const net = pickNetwork(rng, doc);
    const variant = rng.int(0, 4);
    const value = rng.bool(0.6) ? 0n : pickAmount(rng, doc, 18, NATIVE[net].usd);
    if (variant <= 1) {
      // A vault call, by its real name or by a case variant that is a different function.
      const vault = rng.pick(VAULTS);
      const name = variant === 0 ? 'deposit' : 'Deposit';
      const action = normalizeContractCall({
        type: 'contract_call',
        network: net,
        contract: rng.recase(vault),
        abi: [`function ${name}(uint256 assets, address receiver)`],
        functionName: name,
        args: [1n, PEOPLE[0]!.toLowerCase()],
        value,
      });
      return {
        action,
        context: evmContext(rng),
        moves: [nativeMove(net, value)],
        call: {
          contract: vault,
          signature: variant === 0 ? DEPOSIT_SIG : DEPOSIT_CASE_SIG,
          selector: action.selector,
          undecodable: false,
        },
        advanceMs,
      };
    }
    if (variant <= 3) {
      // ERC-20 transfer or approve sent as a raw contract call.
      const token = rng.pick(TOKENS);
      const counterparty = rng.pick(PEOPLE);
      const amount = pickAmount(rng, doc, token.decimals, token.usd);
      const fn = variant === 2 ? 'transfer' : 'approve';
      const action = normalizeContractCall({
        type: 'contract_call',
        network: net,
        contract: rng.recase(token.address),
        abi: [`function ${fn}(address to, uint256 amount) returns (bool)`],
        functionName: fn,
        args: [counterparty.toLowerCase(), amount],
      });
      return {
        action,
        context: evmContext(rng),
        moves: [tokenMove(net, token, amount)],
        recipient: counterparty,
        call: {
          contract: token.address,
          signature: `${fn}(address,uint256)`,
          selector: action.selector,
          undecodable: false,
        },
        advanceMs,
      };
    }
    const contract = rng.pick(VAULTS);
    const action = normalizeContractCall({
      type: 'contract_call',
      network: net,
      contract: rng.recase(contract),
      data: `0xdeadbeef${'00'.repeat(32)}`,
      value,
    });
    return {
      action,
      context: evmContext(rng),
      moves: [nativeMove(net, value)],
      call: { contract, signature: action.signature, selector: '0xdeadbeef', undecodable: true },
      advanceMs,
    };
  }

  if (kind === 7) {
    const destination = rng.pick(XRPL_DESTINATIONS);
    let drops: bigint;
    const cap = doc.xrpl?.maxAmountXrp ?? doc.xrpl?.dailyAmountXrp;
    if (cap && rng.bool(0.6)) {
      const r = decimalToRational(cap);
      drops = (r.n * 1_000_000n) / r.d + BigInt(rng.int(-1, 2));
      if (drops < 0n) drops = 0n;
    } else {
      drops = pickAmount(rng, doc, 6, XRP.usd);
    }
    const providers = rng.bool(0.5) ? rng.subset(XRPL_DESTINATIONS) : undefined;
    return {
      action: {
        type: 'xrpl_payment',
        domain: 'xrpl',
        xrplNetwork: rng.pick(['testnet', 'testnet', 'mainnet', 'devnet'] as const),
        account: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
        destination,
        amountDrops: drops.toString(),
      },
      context: providers ? { smartAccountProviderWallets: providers } : {},
      moves: [
        {
          key: 'xrpl:xrp',
          network: 'xrpl',
          symbol: 'XRP',
          amount: drops,
          usd: usdOf(drops, 6, XRP.usd, XRP.priced),
        },
      ],
      advanceMs,
    };
  }

  // x402
  const known = rng.bool(0.8);
  const net = known ? pickNetwork(rng, doc) : undefined;
  const caip2 = net ? `eip155:${CHAIN_ID[net]}` : UNKNOWN_CAIP2;
  const token = rng.pick(TOKENS);
  const amount = pickAmount(rng, doc, token.decimals, token.usd);
  const host = rng.pick(HOSTS);
  const facilitator = rng.bool(0.6) ? rng.pick(FACILITATORS) : undefined;
  const nowSeconds = Math.floor((nowMs + advanceMs) / 1000);
  const validUntil = nowSeconds + rng.pick([-5, 0, 30, 600, 3600, 3601, 7200]);
  const metadata = {
    ...(rng.bool(0.5) ? { decimals: token.decimals } : {}),
    ...(rng.bool(0.5) ? { symbol: token.symbol } : {}),
  };
  const payTo = rng.pick(PEOPLE);
  return {
    action: {
      type: 'x402_payment',
      domain: 'http',
      caip2: caip2 as `${string}:${string}`,
      chainId: net ? CHAIN_ID[net] : 8453,
      network: net ?? 'unknown',
      scheme: 'exact',
      token: rng.recase(token.address) as `0x${string}`,
      amount: amount.toString(),
      payTo: payTo as `0x${string}`,
      ...(facilitator ? { facilitator: facilitator as `0x${string}` } : {}),
      endpoint: `https://${host}/resource`,
      domainName: host,
      validUntil,
      eip712Name: 'Fuzz Token',
      eip712Version: '1',
      ...metadata,
    },
    context: {},
    moves: [tokenMove(net ?? 'other', token, amount)],
    trueDecimals: token.decimals,
    advanceMs,
  };
}

// ------------------------------------------------------------------- oracle ---

type Verdict = 'allow' | 'approval' | 'deny';

interface Spent {
  atMs: number;
  type: AgentAction['type'];
  key: string;
  amount: bigint;
  usd: Rational | null;
}

const lc = (value: string): string => value.toLowerCase();
const inList = (value: string, list: readonly string[] | undefined): boolean =>
  (list ?? []).some((entry) => lc(entry) === lc(value));

/** Does an owner-written asset name denote this movement? */
function namesAsset(name: string, move: Movement): boolean {
  const n = lc(name);
  if (n === move.key) return true;
  if (move.address && n === lc(move.address)) return true;
  if (n === lc(move.symbol)) return true;
  return false;
}

/** Does an owner-written perAsset / requiredAboveUnits key denote this movement? */
function keyDenotes(key: string, move: Movement): boolean {
  const k = lc(key);
  if (k === move.key) return true;
  const [net, rest] = k.split(':');
  if (net !== move.network || rest === undefined) return false;
  return rest === lc(move.symbol);
}

function hostMatches(host: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    const p = lc(pattern).replace(/^\*\./, '');
    return lc(host) === p || lc(host).endsWith(`.${p}`);
  });
}

function sumUsd(records: readonly Spent[]): Rational | null {
  let total = ZERO;
  for (const record of records) {
    if (record.usd === null) return null;
    total = add(total, record.usd);
  }
  return total;
}

function inWindow(record: Spent, nowMs: number, windowMs: number | null): boolean {
  return windowMs === null || record.atMs >= nowMs - windowMs;
}

/**
 * The plain reading of the policy document. Returns the strictest outcome the
 * document demands for this action, with the rules that demanded it.
 */
function oracle(
  doc: Doc,
  step: Step,
  history: readonly Spent[],
  nowMs: number,
): { verdict: Verdict; deny: string[]; approval: string[] } {
  const deny: string[] = [];
  const approval: string[] = [];
  const { action } = step;
  const moving = step.moves.filter((m) => m.amount > 0n);

  // agent.expiresAt: after this instant every write is denied.
  if (doc.agent?.expiresAt && nowMs >= Date.parse(doc.agent.expiresAt)) deny.push('expiresAt');

  // networks: the networks the agent may touch at all.
  if (action.domain === 'evm' && !doc.networks.includes(action.network as Net)) {
    deny.push('networks');
  }
  if (action.type === 'x402_payment') {
    const listed = inList(action.caip2, doc.x402?.allowedNetworks);
    if (action.network === 'unknown') {
      if (!listed) deny.push('networks(x402 off-list chain)');
    } else if (!doc.networks.includes(action.network as Net)) {
      deny.push('networks');
    }
    if ((doc.x402?.allowedNetworks ?? []).length > 0 && !listed) deny.push('x402.allowedNetworks');
  }
  if (action.type === 'xrpl_payment') {
    const allowed = doc.xrpl?.allowedNetworks ?? ['testnet'];
    if (!allowed.includes(action.xrplNetwork)) deny.push('xrpl.allowedNetworks');
  }

  // assets: blocked never moves; a listed `allowed` is the complete set.
  for (const move of moving) {
    if ((doc.assets?.blocked ?? []).some((name) => namesAsset(name, move))) {
      deny.push('assets.blocked');
    }
    const allowed = doc.assets?.allowed;
    if (allowed !== undefined && !allowed.some((name) => namesAsset(name, move))) {
      deny.push('assets.allowed');
    }
  }

  // recipients
  if (step.recipient) {
    const rules = doc.recipients ?? {};
    if (inList(step.recipient, rules.block)) deny.push('recipients.block');
    else if ((rules.default ?? 'allow') === 'deny' && !inList(step.recipient, rules.allow)) {
      deny.push('recipients.default');
    }
  }

  // contracts
  const contracts = doc.contracts ?? {};
  if (step.tokenContract && inList(step.tokenContract, contracts.block)) {
    deny.push('contracts.block(token)');
  }
  if (step.call) {
    const { call } = step;
    if (call.undecodable && contracts.allowUndecodable !== true) {
      deny.push('contracts.allowUndecodable');
    }
    if (inList(call.contract, contracts.block)) deny.push('contracts.block');
    else if ((contracts.default ?? 'deny') === 'deny') {
      const rule = (contracts.allow ?? []).find((r) => lc(r.address) === lc(call.contract));
      if (!rule) deny.push('contracts.allow(contract)');
      else if (
        !rule.methods.some((m) => m === '*' || m === call.signature || lc(m) === lc(call.selector))
      ) {
        deny.push('contracts.allow(method)');
      }
    }
  }

  // gas and simulation, for EVM writes
  if (action.domain === 'evm') {
    const sim = step.context.simulation;
    if (sim) {
      const maxGas = BigInt(doc.gas?.maxGasLimit ?? '15000000');
      const maxFee = BigInt(doc.gas?.maxTransactionFeeWei ?? '10000000000000000000');
      if (sim.gasEstimate && BigInt(sim.gasEstimate) > maxGas) deny.push('gas.maxGasLimit');
      if (sim.effectiveFeeWei && BigInt(sim.effectiveFeeWei) > maxFee) {
        deny.push('gas.maxTransactionFeeWei');
      }
    }
    if (doc.simulation?.requireForEvmWrites ?? true) {
      if (!sim) deny.push('simulation.required');
      else if (
        !sim.ok &&
        !(step.context.overrideSimulationFailure && doc.simulation?.allowFailureOverride === true)
      ) {
        deny.push('simulation.failed');
      }
    }
  }

  // x402
  if (action.type === 'x402_payment') {
    const x = doc.x402 ?? {};
    const nowSeconds = Math.floor(nowMs / 1000);
    if (x.enabled === false) deny.push('x402.enabled');
    if ((x.allowedDomains ?? []).length > 0 && !hostMatches(action.domainName, x.allowedDomains!)) {
      deny.push('x402.allowedDomains');
    }
    if ((x.allowedRecipients ?? []).length > 0 && !inList(action.payTo, x.allowedRecipients)) {
      deny.push('x402.allowedRecipients');
    }
    if ((x.allowedTokens ?? []).length > 0 && !inList(action.token, x.allowedTokens)) {
      deny.push('x402.allowedTokens');
    }
    if (x.requireFacilitator === true && !action.facilitator) deny.push('x402.requireFacilitator');
    if (
      (x.allowedFacilitators ?? []).length > 0 &&
      (!action.facilitator || !inList(action.facilitator, x.allowedFacilitators))
    ) {
      deny.push('x402.allowedFacilitators');
    }
    if (action.validUntil <= nowSeconds) deny.push('x402.validity(expired)');
    else if (action.validUntil - nowSeconds > (x.maxValiditySeconds ?? 3600)) {
      deny.push('x402.maxValiditySeconds');
    }
    for (const [token, cap] of Object.entries(x.maxPaymentUnits ?? {})) {
      if (lc(token) === lc(action.token) && BigInt(action.amount) > BigInt(cap)) {
        deny.push('x402.maxPaymentUnits');
      }
    }
    if (x.maxPaymentUsd) {
      const usd = step.moves[0]!.usd;
      if (usd === null || gt(usd, decimalToRational(x.maxPaymentUsd))) {
        deny.push('x402.maxPaymentUsd');
      }
    }
    if (x.dailyUsd) {
      const records = history.filter(
        (r) => r.type === 'x402_payment' && inWindow(r, nowMs, DAY_MS),
      );
      const used = sumUsd(records);
      const usd = step.moves[0]!.usd;
      if (used === null || usd === null || gt(add(used, usd), decimalToRational(x.dailyUsd))) {
        deny.push('x402.dailyUsd');
      }
    }
  }

  // xrpl
  if (action.type === 'xrpl_payment') {
    const x = doc.xrpl ?? {};
    if (x.enabled === false) deny.push('xrpl.enabled');
    if (inList(action.destination, x.blockedDestinations)) deny.push('xrpl.blockedDestinations');
    if (
      (x.allowedDestinations ?? []).length > 0 &&
      !inList(action.destination, x.allowedDestinations)
    ) {
      deny.push('xrpl.allowedDestinations');
    }
    if (x.requireSmartAccountDestination === true) {
      const providers = step.context.smartAccountProviderWallets;
      if (!providers || providers.length === 0 || !inList(action.destination, providers)) {
        deny.push('xrpl.requireSmartAccountDestination');
      }
    }
    const drops = unitsToRational(BigInt(action.amountDrops) * 1n);
    const xrpOf = (text: string): Rational => {
      const r = decimalToRational(text);
      return { n: r.n * 1_000_000n, d: r.d };
    };
    if (x.maxAmountXrp && gt(drops, xrpOf(x.maxAmountXrp))) deny.push('xrpl.maxAmountXrp');
    if (x.dailyAmountXrp) {
      const used = history
        .filter((r) => r.type === 'xrpl_payment' && inWindow(r, nowMs, DAY_MS))
        .reduce((sum, r) => sum + r.amount, 0n);
      if (gt(unitsToRational(used + BigInt(action.amountDrops)), xrpOf(x.dailyAmountXrp))) {
        deny.push('xrpl.dailyAmountXrp');
      }
    }
  }

  // spending, per transaction
  const spending = doc.spending ?? {};
  for (const move of moving) {
    if (spending.perTransactionUsd) {
      if (move.usd === null || gt(move.usd, decimalToRational(spending.perTransactionUsd))) {
        deny.push('spending.perTransactionUsd');
      }
    }
    for (const [key, limits] of Object.entries(spending.perAsset ?? {})) {
      if (!keyDenotes(key, move)) continue;
      if (limits.perTransactionUnits && move.amount > BigInt(limits.perTransactionUnits)) {
        deny.push('spending.perAsset.perTransactionUnits');
      }
      for (const [field, windowMs] of [
        ['dailyUnits', DAY_MS],
        ['totalUnits', null],
      ] as const) {
        const cap = limits[field];
        if (!cap) continue;
        const used = history
          .filter((r) => r.key === move.key && inWindow(r, nowMs, windowMs))
          .reduce((sum, r) => sum + r.amount, 0n);
        if (used + move.amount > BigInt(cap)) deny.push(`spending.perAsset.${field}`);
      }
    }
  }

  // spending, cumulative USD and rate limits. Every reserved action counts.
  const currentUsd: Rational | null = moving.reduce<Rational | null>(
    (sum, m) => (sum === null || m.usd === null ? null : add(sum, m.usd)),
    ZERO,
  );
  const usdWindows: { label: string; max: string; windowMs: number | null }[] = [];
  if (spending.dailyUsd) {
    usdWindows.push({ label: 'spending.dailyUsd', max: spending.dailyUsd, windowMs: DAY_MS });
  }
  if (spending.totalUsd) {
    usdWindows.push({ label: 'spending.totalUsd', max: spending.totalUsd, windowMs: null });
  }
  for (const limit of doc.rateLimits ?? []) {
    const windowMs = limit.windowMinutes * 60_000;
    const count = history.filter((r) => inWindow(r, nowMs, windowMs)).length;
    if (count + 1 > limit.maxActions) deny.push('rateLimits.maxActions');
    if (limit.maxUsd) usdWindows.push({ label: 'rateLimits.maxUsd', max: limit.maxUsd, windowMs });
  }
  for (const window of usdWindows) {
    const used = sumUsd(history.filter((r) => inWindow(r, nowMs, window.windowMs)));
    if (
      used === null ||
      currentUsd === null ||
      gt(add(used, currentUsd), decimalToRational(window.max))
    ) {
      deny.push(window.label);
    }
  }

  // approval
  const a = doc.approval ?? {};
  if (inList(action.type, a.requireForActionTypes)) approval.push('approval.requireForActionTypes');
  for (const move of moving) {
    if (a.requiredAboveUsd) {
      if (move.usd === null) {
        if (a.requireWhenUnpriced !== false) approval.push('approval.requiredAboveUsd(unpriced)');
      } else if (gt(move.usd, decimalToRational(a.requiredAboveUsd))) {
        approval.push('approval.requiredAboveUsd');
      }
    }
    for (const [key, units] of Object.entries(a.requiredAboveUnits ?? {})) {
      if (keyDenotes(key, move) && move.amount > BigInt(units)) {
        approval.push('approval.requiredAboveUnits');
      }
    }
  }

  const verdict: Verdict = deny.length > 0 ? 'deny' : approval.length > 0 ? 'approval' : 'allow';
  return { verdict, deny, approval };
}

// ------------------------------------------------------------------ harness ---

type Outcome = 'allow' | 'approval' | 'deny' | 'error' | 'rejected-policy';

async function runWallet(
  h: Harness,
  step: Step,
): Promise<{ outcome: Outcome; error?: string; message?: string }> {
  try {
    await h.wallet.authorize(step.action, step.context);
    return { outcome: 'allow' };
  } catch (error) {
    if (error instanceof PolicyDeniedError) return { outcome: 'deny', message: error.message };
    if (error instanceof ApprovalRequiredError) {
      return { outcome: 'approval', message: error.message };
    }
    return {
      outcome: 'error',
      error: `${(error as Error).name}: ${(error as Error).message}`,
    };
  }
}

interface Counterexample {
  caseIndex: number;
  stepIndex: number;
  rules: string;
  doc: Doc;
  action: AgentAction;
  context: EvaluationContext;
  oracle: { deny: string[]; approval: string[] };
  outcome: Outcome;
}

interface Stats {
  cases: number;
  rejectedPolicies: number;
  actions: number;
  outcomes: Record<string, number>;
  oracleVerdicts: Record<string, number>;
  agreement: number;
  walletStricter: number;
  /** Oracle and wallet both refuse, one by DENY and one by REQUIRE_APPROVAL. */
  bothRefuse: number;
  /** Grants explained entirely by open finding T2-12. Reported, never hidden. */
  knownOpenT212: number;
  /** Why the wallet refused where the oracle would allow, by first reason. */
  stricterReasons: Record<string, number>;
  errors: Record<string, number>;
}

/**
 * Open finding T2-12: an x402 payment whose token decimals the client could
 * not read is valued as if it had 6. For a priced token with fewer decimals
 * that undervalues it, and the undervalued amount is what the spend ledger
 * records. Returns the step as the engine values it when T2-12 applies, so a
 * grant can be attributed to T2-12 only if the oracle, given the engine's
 * valuation of this step and of earlier T2-12 grants and nothing else
 * changed, would allow it. No other rule can hide behind it.
 */
function t212View(step: Step): Step | undefined {
  const { action } = step;
  if (action.type !== 'x402_payment' || action.decimals !== undefined) return undefined;
  if (step.trueDecimals === undefined || step.trueDecimals >= 6) return undefined;
  const token = TOKENS.find((t) => lc(t.address) === lc(action.token));
  if (!token) return undefined;
  return {
    ...step,
    moves: step.moves.map((m) =>
      m.usd === null ? m : { ...m, usd: usdOf(m.amount, 6, token.usd, true) },
    ),
  };
}

function spentOf(step: Step, atMs: number): Spent {
  // A zero-value action is recorded at $0 whether or not its asset is priced.
  const usd = step.moves
    .filter((m) => m.amount > 0n)
    .reduce<Rational | null>(
      (sum, m) => (sum === null || m.usd === null ? null : add(sum, m.usd)),
      ZERO,
    );
  return {
    atMs,
    type: step.action.type,
    key: step.moves[0]!.key,
    amount: step.moves[0]!.amount,
    usd,
  };
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

async function fuzz(
  seed: number,
  runs: number,
): Promise<{
  stats: Stats;
  counterexamples: Counterexample[];
}> {
  const stats: Stats = {
    cases: 0,
    rejectedPolicies: 0,
    actions: 0,
    outcomes: {},
    oracleVerdicts: {},
    agreement: 0,
    walletStricter: 0,
    bothRefuse: 0,
    knownOpenT212: 0,
    stricterReasons: {},
    errors: {},
  };
  const counterexamples: Counterexample[] = [];

  for (let caseIndex = 0; caseIndex < runs; caseIndex += 1) {
    const rng = new Rng((seed ^ Math.imul(caseIndex + 1, 0x9e3779b1)) >>> 0);
    const doc = generatePolicy(rng);
    stats.cases += 1;

    let harness: Harness;
    try {
      harness = buildHarness(doc as unknown as PolicyInput, { prices: PRICES, startMs: START_MS });
    } catch {
      // The schema refused the document. Nothing can be signed under it.
      stats.rejectedPolicies += 1;
      continue;
    }

    const history: Spent[] = [];
    // The same ledger as the engine values it, which differs only through T2-12.
    const engineHistory: Spent[] = [];
    let t212Granted = false;
    const steps = rng.int(1, 6);
    for (let stepIndex = 0; stepIndex < steps; stepIndex += 1) {
      const step = generateStep(rng, doc, harness.clock.now());
      harness.clock.advance(step.advanceMs);
      const nowMs = harness.clock.now();
      const expected = oracle(doc, step, history, nowMs);
      const engineView = t212View(step);
      const { outcome, error, message } = await runWallet(harness, step);
      stats.actions += 1;
      bump(stats.outcomes, outcome);
      bump(stats.oracleVerdicts, expected.verdict);
      if (error) bump(stats.errors, error.split(':')[0] ?? error);

      if (outcome === 'allow' && expected.verdict !== 'allow') {
        const t212 =
          (engineView !== undefined || t212Granted) &&
          oracle(doc, engineView ?? step, engineHistory, nowMs).verdict === 'allow';
        if (t212) {
          stats.knownOpenT212 += 1;
        } else {
          counterexamples.push({
            caseIndex,
            stepIndex,
            rules: [...new Set([...expected.deny, ...expected.approval])].sort().join(' + '),
            doc,
            action: step.action,
            context: step.context,
            oracle: { deny: expected.deny, approval: expected.approval },
            outcome,
          });
        }
      } else if (outcome === expected.verdict) {
        stats.agreement += 1;
      } else if (expected.verdict !== 'allow') {
        // Both refuse, for different reasons: an approval ranks before a window
        // that only the reservation step checks, for example.
        stats.bothRefuse += 1;
      } else {
        stats.walletStricter += 1;
        const first = (message ?? error ?? outcome).replace(/^[^:]*: /, '').split(';')[0] ?? '';
        bump(stats.stricterReasons, first.replace(/0x[0-9a-fA-F]+|[0-9.]+/g, '#').slice(0, 90));
      }

      if (outcome === 'allow') {
        history.push(spentOf(step, nowMs));
        engineHistory.push(spentOf(engineView ?? step, nowMs));
        if (engineView) t212Granted = true;
      }
    }
  }
  return { stats, counterexamples };
}

function describeCounterexample(seed: number, c: Counterexample): string {
  return JSON.stringify(
    {
      seed,
      caseIndex: c.caseIndex,
      stepIndex: c.stepIndex,
      rules: c.rules,
      oracle: c.oracle,
      wallet: c.outcome,
      action: c.action,
      context: c.context,
      policy: c.doc,
    },
    (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
    2,
  );
}

describe('policy fuzzing: the wallet never grants what the policy file forbids', () => {
  it(
    `holds for ${RUNS} generated policies (seed ${SEED})`,
    async () => {
      const { stats, counterexamples } = await fuzz(SEED, RUNS);

      const byRule: Record<string, number> = {};
      for (const c of counterexamples) bump(byRule, c.rules);
      console.log(
        `[policy-fuzz] seed=${SEED} cases=${stats.cases} rejectedPolicies=${stats.rejectedPolicies} ` +
          `actions=${stats.actions} outcomes=${JSON.stringify(stats.outcomes)} ` +
          `oracle=${JSON.stringify(stats.oracleVerdicts)} agreement=${stats.agreement} ` +
          `walletStricter=${stats.walletStricter} bothRefuse=${stats.bothRefuse} counterexamples=${counterexamples.length} ` +
          `knownOpenT212=${stats.knownOpenT212} ` +
          `errors=${JSON.stringify(stats.errors)}`,
      );
      if (SURVEY) {
        const stricter = Object.entries(stats.stricterReasons).sort((a, b) => b[1] - a[1]);
        console.log(
          `[policy-fuzz] wallet stricter than oracle: ${JSON.stringify(stricter, null, 2)}`,
        );
      }
      if (counterexamples.length > 0) {
        console.log(`[policy-fuzz] counterexamples by rule: ${JSON.stringify(byRule, null, 2)}`);
        const firstPerRule = new Map<string, Counterexample>();
        for (const c of counterexamples)
          if (!firstPerRule.has(c.rules)) firstPerRule.set(c.rules, c);
        for (const c of [...firstPerRule.values()].slice(0, SURVEY ? 40 : 3)) {
          console.log(`[policy-fuzz] counterexample:\n${describeCounterexample(SEED, c)}`);
        }
      }

      // Sanity: the generator must exercise every outcome, or the property is vacuous.
      expect(stats.outcomes['allow'] ?? 0).toBeGreaterThan(0);
      expect(stats.outcomes['deny'] ?? 0).toBeGreaterThan(0);
      expect(stats.outcomes['approval'] ?? 0).toBeGreaterThan(0);
      if (!SURVEY) expect(counterexamples.map((c) => c.rules)).toEqual([]);
    },
    Math.max(60_000, RUNS * 200),
  );
});
