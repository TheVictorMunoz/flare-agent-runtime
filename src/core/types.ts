/**
 * Shared primitive types for the Flare Agent Runtime.
 *
 * Everything here is deliberately structural rather than nominal so that the
 * runtime can be driven by JSON coming from an MCP client without a build-time
 * dependency on viem's branded types.
 */

/** 0x-prefixed hex string. */
export type Hex = `0x${string}`;

/** 0x-prefixed 20-byte EVM address. Case is not significant; compare checksummed. */
export type Address = `0x${string}`;

/** Networks the runtime knows how to talk to. */
export type FlareNetworkName = 'flare' | 'coston2' | 'songbird' | 'coston';

/** CAIP-2 style network identifier, e.g. `eip155:14`. */
export type Caip2 = `${string}:${string}`;

/** Where a value-moving action ultimately settles. */
export type SettlementDomain = 'evm' | 'xrpl' | 'http';

/**
 * Risk classification for anything the runtime can execute.
 *
 * This is the vocabulary the policy layer reasons about when deciding whether a
 * capability needs approval, and it is surfaced to agents so they can tell a
 * free lookup apart from something that moves money.
 */
export type RiskClass = 'free-read' | 'paid-read' | 'onchain-write' | 'cross-chain-write';

/** The three decisions the policy engine can return. */
export type PolicyDecision = 'ALLOW' | 'DENY' | 'REQUIRE_APPROVAL';

/** Lifecycle of a spend reservation held against the owner's limits. */
export type SpendState =
  'proposed' | 'reserved' | 'submitted' | 'confirmed' | 'failed' | 'released';

/** Lifecycle of an execution record. */
export type ExecutionStatus =
  | 'proposed'
  | 'denied'
  | 'awaiting_approval'
  | 'approved'
  | 'simulated'
  | 'signed'
  | 'submitted'
  | 'confirmed'
  | 'failed'
  | 'needs_reconciliation';

/** What an agent should do next when something did not work. */
export type RecommendedNextAction =
  | 'retry'
  | 'wait'
  | 'ask_owner'
  | 'fund_wallet'
  | 'change_plan'
  | 'reconcile'
  | 'permanent_failure';

/** A monetary amount expressed in indivisible base units of a specific asset. */
export interface AssetAmount {
  /** Base units as a decimal string. Never a JS number. */
  readonly amount: string;
  /** Contract address for tokens, or a symbol for native/off-EVM assets. */
  readonly asset: string;
  readonly decimals: number;
  readonly symbol?: string;
}

/** Minimal JSON value type used for audit records and tool payloads. */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };
