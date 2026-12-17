/**
 * Test scaffolding.
 *
 * Builds a wallet with a deterministic in-memory store, a fixed clock and a
 * recording signer, so tests can assert not only on outcomes but on whether the
 * signer was reached at all. That distinction is the whole point of several
 * tests: a REQUIRE_APPROVAL decision must produce zero signature calls.
 */

import { encodeAbiParameters } from 'viem';
import { AuditLog } from '../src/core/audit.js';
import { FixedClock } from '../src/core/clock.js';
import { silentLogger } from '../src/core/logger.js';
import type { Address, FlareNetworkName, Hex } from '../src/core/types.js';
import { MemoryStore } from '../src/persistence/memory.js';
import type { Store } from '../src/persistence/types.js';
import { ApprovalManager } from '../src/policy/approvals.js';
import { PolicyEngine } from '../src/policy/engine.js';
import type { PreconditionReader } from '../src/policy/preconditions.js';
import { parsePolicy, type PolicyInput } from '../src/policy/schema.js';
import {
  StaticPriceResolver,
  NullPriceResolver,
  ChainedPriceResolver,
} from '../src/policy/price.js';
import type { PriceResolver } from '../src/policy/price.js';
import type {
  EvmSigner,
  EvmTransactionRequest,
  TypedDataRequest,
  XrplSignedTransaction,
  XrplSigner,
  XrplTransactionRequest,
} from '../src/signers/types.js';
import { AgentWallet } from '../src/wallet/agent-wallet.js';

export const ALICE: Address = '0x1111111111111111111111111111111111111111';
export const BOB: Address = '0x2222222222222222222222222222222222222222';
export const MALLORY: Address = '0x3333333333333333333333333333333333333333';
export const VAULT: Address = '0x4444444444444444444444444444444444444444';
/** USD₮0 on Flare mainnet, from the ProofRails contract registry. */
export const USDT0: Address = '0xe7cd86e13AC4309349F30B3435a9d337750fC82D';
export const PROOFRAILS_PAYTO: Address = '0x0A617D605a1010a74B8dA756E48D75bCef110ef4';
export const PROOFRAILS_FACILITATOR: Address = '0xa78F15ee5a1Ff1D89F6AD782a5f9b81f7C2aA4aE';

/** An EVM signer that records every call and never holds real key material. */
export class RecordingEvmSigner implements EvmSigner {
  readonly kind = 'recording';
  readonly developmentOnly = true;
  readonly transactionCalls: EvmTransactionRequest[] = [];
  readonly typedDataCalls: TypedDataRequest[] = [];

  constructor(private readonly address: Address = ALICE) {}

  get signCallCount(): number {
    return this.transactionCalls.length + this.typedDataCalls.length;
  }

  async getAddress(): Promise<Address> {
    return this.address;
  }

  async signTransaction(request: EvmTransactionRequest): Promise<Hex> {
    this.transactionCalls.push(request);
    return `0x${'ab'.repeat(32)}` as Hex;
  }

  async signTypedData(request: TypedDataRequest): Promise<Hex> {
    this.typedDataCalls.push(request);
    return `0x${'cd'.repeat(65)}` as Hex;
  }
}

export class RecordingXrplSigner implements XrplSigner {
  readonly kind = 'recording-xrpl';
  readonly developmentOnly = true;
  readonly calls: XrplTransactionRequest[] = [];

  constructor(private readonly address = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh') {}

  get signCallCount(): number {
    return this.calls.length;
  }

  async getAddress(): Promise<string> {
    return this.address;
  }

  async signTransaction(request: XrplTransactionRequest): Promise<XrplSignedTransaction> {
    this.calls.push(request);
    return { txBlob: 'DEADBEEF', hash: `${'A'.repeat(64)}` };
  }
}

/** ABI-encoded `true` and `false`, as a view function returns them. */
export const ABI_TRUE: Hex = encodeAbiParameters([{ type: 'bool' }], [true]);
export const ABI_FALSE: Hex = encodeAbiParameters([{ type: 'bool' }], [false]);

/**
 * A chain that answers precondition reads from a script and records each one.
 * `answer` applies to every contract not named in `answers`; an Error is thrown.
 */
export class ScriptedChainReader implements PreconditionReader {
  readonly calls: { to: Address; data: Hex }[] = [];
  readonly answers = new Map<string, Hex | Error>();
  answer: Hex | Error = ABI_TRUE;

  constructor(readonly network: FlareNetworkName = 'coston2') {}

  async call(request: { to: Address; data: Hex }): Promise<Hex> {
    this.calls.push(request);
    const answer = this.answers.get(request.to.toLowerCase()) ?? this.answer;
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

export interface Harness {
  wallet: AgentWallet;
  engine: PolicyEngine;
  store: Store;
  approvals: ApprovalManager;
  clock: FixedClock;
  evmSigner: RecordingEvmSigner;
  xrplSigner: RecordingXrplSigner;
}

export const DEFAULT_PRICES: Record<string, string> = {
  // 1 unit of the native coin is priced at $1 so unit maths in tests is obvious.
  'coston2:native': '1',
  'flare:native': '1',
  usdt0: '1',
  [USDT0.toLowerCase()]: '1',
  xrp: '2',
  'xrpl:xrp': '2',
};

export function buildHarness(
  policyInput: PolicyInput,
  options: {
    prices?: Record<string, string>;
    priceResolver?: PriceResolver;
    startMs?: number;
    withEvmSigner?: boolean;
    withXrplSigner?: boolean;
    maxOutstandingSignedGrants?: number;
    preconditionReader?: PreconditionReader;
  } = {},
): Harness {
  const clock = new FixedClock(options.startMs ?? Date.parse('2026-08-10T12:00:00Z'));
  const store = new MemoryStore({ clock });
  const policy = parsePolicy(policyInput);
  const resolver =
    options.priceResolver ??
    new ChainedPriceResolver([
      new StaticPriceResolver(options.prices ?? DEFAULT_PRICES),
      new NullPriceResolver(),
    ]);
  const engine = new PolicyEngine(policy, resolver, clock, options.preconditionReader);
  const approvals = new ApprovalManager(store, clock, policy.approval.expiryMinutes);
  const audit = new AuditLog(store, clock, silentLogger);
  const evmSigner = new RecordingEvmSigner();
  const xrplSigner = new RecordingXrplSigner();

  const wallet = new AgentWallet({
    engine,
    approvals,
    store,
    audit,
    clock,
    logger: silentLogger,
    ...(options.withEvmSigner === false ? {} : { evmSigner }),
    ...(options.withXrplSigner === false ? {} : { xrplSigner }),
    ...(options.maxOutstandingSignedGrants !== undefined
      ? { maxOutstandingSignedGrants: options.maxOutstandingSignedGrants }
      : {}),
  });

  return { wallet, engine, store, approvals, clock, evmSigner, xrplSigner };
}

/** A permissive baseline policy that individual tests narrow. */
/** A real AssetManager reservation of zero lots, for accounting tests. */
export const RESERVE_ZERO_LOTS = {
  signature: 'reserveCollateral(address,uint256,uint256,address)',
  selector: '0x275a7bfc',
  data: '0x275a7bfc0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
} as const;

export function basePolicy(overrides: Partial<PolicyInput> = {}): PolicyInput {
  return {
    agent: { name: 'test' },
    networks: ['coston2'],
    simulation: { requireForEvmWrites: false, allowFailureOverride: false },
    contracts: { default: 'allow', allow: [], block: [], allowUndecodable: false },
    ...overrides,
  };
}

/** Collect every string in a nested structure, for secret-leak assertions. */
export function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((entry) => collectStrings(entry, out));
  else if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach((entry) => collectStrings(entry, out));
  }
  return out;
}

/**
 * DNS for unit tests.
 *
 * The outbound URL guard resolves hostnames (FLARE-RT-003), and test fixtures
 * use names like `pay.example` that do not exist. Without this every x402 test
 * would depend on a real resolver answering NXDOMAIN, which is both slow and a
 * network dependency in a unit suite. Answers with a public address so the
 * guard passes and the test reaches the check it is actually about; tests that
 * exercise the guard itself supply their own resolver.
 */
export const publicTestDns = async (): Promise<string[]> => ['93.184.216.34'];
