/**
 * Owner policy schema.
 *
 * This file is the owner's authority document. It is loaded once, validated
 * strictly, and thereafter treated as immutable by the runtime. Nothing on the
 * agent-facing surface can mutate it; see `docs/security.md`.
 *
 * Not every default is restrictive, and the difference matters when a section
 * is omitted. Contracts default to deny, undecodable calldata, failed
 * simulations and private network targets are refused, and gas, XRPL fee and
 * x402 validity windows carry ceilings. But recipients default to allow, and
 * x402 and XRPL are enabled with empty allowlists that mean "any" (FCC, paused,
 * is off by default). Those
 * are bounded only by the spending limits, networks and assets the owner
 * writes. Every default is argued in `docs/reviews/battle/T2.md`.
 */

import { z } from 'zod';
import { DEFAULT_MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES_CEILING } from '../core/bounded-body.js';
import { encodePreconditionCall, PreconditionCallError } from './preconditions.js';

const decimalString = z.string().regex(/^\d+(\.\d+)?$/, 'must be a non-negative decimal string');

const baseUnits = z.string().regex(/^\d+$/, 'must be a non-negative integer of base units');

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x-prefixed 20-byte address');

const networkName = z.enum(['flare', 'coston2', 'songbird', 'coston']);

/** `<network>:native`, `<network>:<token address>` or `xrpl:XRP`, in any letter case. */
const ASSET_KEY = /^(?:(?:flare|coston2|songbird|coston):(?:native|0x[0-9a-f]{40})|xrpl:xrp)$/i;
const TOKEN_ADDRESS_KEY = /^0x[0-9a-f]{40}$/i;

/**
 * A record keyed by asset, validated and folded to lowercase.
 *
 * Before T2-03 these keys were free strings matched case-sensitively against
 * the engine's lowercase asset key. A checksummed token address, `xrpl:xrp` or
 * `flare:USDT0` parsed cleanly and the limit it named was never applied. A key
 * that cannot name an asset is now a policy error, and two spellings of one
 * key are rejected rather than one silently winning.
 */
function assetKeyedRecord<T extends z.ZodTypeAny>(value: T, pattern: RegExp, expected: string) {
  return z
    .record(z.string(), value)
    .superRefine((record, ctx) => {
      const seen = new Map<string, string>();
      for (const key of Object.keys(record)) {
        if (!pattern.test(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `key must be ${expected}`,
          });
        }
        const folded = key.toLowerCase();
        const previous = seen.get(folded);
        if (previous !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `duplicates key ${previous}`,
          });
        }
        seen.set(folded, key);
      }
    })
    .transform((record) =>
      Object.fromEntries(Object.entries(record).map(([key, entry]) => [key.toLowerCase(), entry])),
    );
}

const ASSET_KEY_TEXT = '<network>:native, <network>:<token address> or xrpl:XRP';

/** Per-asset deterministic limits that need no oracle. */
const assetLimitSchema = z
  .object({
    /** `<network>:native` or `<network>:<token address>`. */
    perTransactionUnits: baseUnits.optional(),
    dailyUnits: baseUnits.optional(),
    totalUnits: baseUnits.optional(),
  })
  .strict();

const contractRuleSchema = z
  .object({
    /** A fixed contract address. Give this or `registry`, not both. */
    address: address.optional(),
    /**
     * A Flare protocol contract by its FlareContractRegistry name, e.g. `WNat`,
     * `RewardManager`, `FdcHub`, `AssetManagerFXRP`, resolved on chain when the
     * runtime starts, so a policy works on Coston2 and mainnet unchanged. A list
     * resolves to the first name present on the network. `MintingTagManager` is
     * resolved through the FXRP AssetManager, since the registry does not list
     * it.
     */
    registry: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
    /**
     * Canonical signatures, e.g. `deposit(uint256,address)`. An entry of `"*"`
     * allows every method on the contract, which should be rare.
     */
    methods: z.array(z.string().min(1)).min(1),
    description: z.string().optional(),
  })
  .strict()
  .refine((rule) => (rule.address === undefined) !== (rule.registry === undefined), {
    message: 'a contracts.allow rule needs exactly one of `address` or `registry`',
  });

/**
 * A view function that must return `true` before the agent may move value.
 * See `preconditions.ts` for how it is read and why it is not scoped.
 */
const preconditionSchema = z
  .object({
    /** Shown in denial reasons and the audit log. */
    description: z.string().min(1).optional(),
    /** The network the contract is read on. Must be the runtime's network. */
    network: networkName,
    contract: address,
    /**
     * Canonical signature of a view function that returns a single `bool`,
     * e.g. `isVerified(string)`. Elementary parameter types only.
     */
    method: z.string().min(1),
    /**
     * Arguments in order, as strings: decimal integers, `true`/`false`, `0x`
     * hex for addresses and bytes. Fixed by the owner; the agent supplies none.
     */
    args: z.array(z.string()).default([]),
  })
  .strict()
  .superRefine((entry, ctx) => {
    try {
      encodePreconditionCall(entry.method, entry.args);
    } catch (error) {
      const index = error instanceof PreconditionCallError ? error.argumentIndex : undefined;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: index === undefined ? ['method'] : ['args', index],
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

const rateLimitSchema = z
  .object({
    windowMinutes: z.number().int().positive(),
    maxActions: z.number().int().positive(),
    maxUsd: decimalString.optional(),
  })
  .strict();

export const policySchema = z
  .object({
    /** Free-form label for the authority grant. */
    agent: z
      .object({
        name: z.string().default('agent'),
        /** ISO-8601. After this instant every write is denied. */
        expiresAt: z.string().datetime({ offset: true }).optional(),
        description: z.string().optional(),
      })
      .strict()
      .prefault({ name: 'agent' }),

    /** Networks the agent may touch at all. */
    networks: z.array(networkName).min(1),

    assets: z
      .object({
        /** Symbols or token addresses. Absent means "no restriction by asset". */
        allowed: z.array(z.string().min(1)).optional(),
        blocked: z.array(z.string().min(1)).default([]),
      })
      .strict()
      .prefault({ blocked: [] }),

    spending: z
      .object({
        perTransactionUsd: decimalString.optional(),
        dailyUsd: decimalString.optional(),
        totalUsd: decimalString.optional(),
        /** Deterministic unit limits keyed by `<network>:native` or `<network>:<token>`. */
        perAsset: assetKeyedRecord(assetLimitSchema, ASSET_KEY, ASSET_KEY_TEXT).default({}),
      })
      .strict()
      .prefault({ perAsset: {} }),

    recipients: z
      .object({
        default: z.enum(['allow', 'deny']).default('allow'),
        allow: z.array(z.string().min(1)).default([]),
        block: z.array(z.string().min(1)).default([]),
      })
      .strict()
      .prefault({ default: 'allow', allow: [], block: [] }),

    contracts: z
      .object({
        /** `deny` means only listed contract+method pairs are callable. */
        default: z.enum(['allow', 'deny']).default('deny'),
        allow: z.array(contractRuleSchema).default([]),
        block: z.array(address).default([]),
        /**
         * Whether calldata the runtime cannot decode may be executed.
         * Defaults to false: unknown actions fail closed.
         */
        allowUndecodable: z.boolean().default(false),
      })
      .strict()
      .prefault({ default: 'deny', allow: [], block: [], allowUndecodable: false }),

    rateLimits: z.array(rateLimitSchema).default([]),

    /**
     * On-chain conditions for every value-moving action. Each is read when an
     * action is evaluated; one that is false or cannot be read denies it.
     * Empty by default, which adds no condition.
     */
    preconditions: z.array(preconditionSchema).default([]),

    /**
     * Fee and gas ceilings.
     *
     * These carry non-null defaults deliberately. Before B3-02 they were
     * optional and unset meant unbounded, so a caller supplying
     * `gas: 10_000_000` with `maxFeePerGas: 1e18` could have a signature
     * produced for a transaction whose fee alone was millions of FLR. The
     * defaults below are generous enough for ordinary Flare traffic and bound
     * the catastrophic case; tighten them for production agents.
     */
    gas: z
      .object({
        /** ~5000 gwei. Flare base fees are orders of magnitude below this. */
        maxFeePerGasWei: baseUnits.default('5000000000000'),
        /** Roughly a full block. */
        maxGasLimit: baseUnits.default('15000000'),
        /** Hard cap on gas * maxFeePerGas for a single transaction: 10 FLR. */
        maxTransactionFeeWei: baseUnits.default('10000000000000000000'),
      })
      .strict()
      .prefault({
        maxFeePerGasWei: '5000000000000',
        maxGasLimit: '15000000',
        maxTransactionFeeWei: '10000000000000000000',
      }),

    x402: z
      .object({
        enabled: z.boolean().default(true),
        maxPaymentUsd: decimalString.optional(),
        /** Deterministic cap keyed by lowercase token address. */
        maxPaymentUnits: assetKeyedRecord(
          baseUnits,
          TOKEN_ADDRESS_KEY,
          'a 0x token address',
        ).default({}),
        allowedDomains: z.array(z.string().min(1)).default([]),
        allowedRecipients: z.array(address).default([]),
        allowedFacilitators: z.array(address).default([]),
        allowedTokens: z.array(address).default([]),
        allowedNetworks: z.array(z.string().min(1)).default([]),
        /** Reject a challenge that does not name a facilitator. */
        requireFacilitator: z.boolean().default(false),
        /** Reject a challenge whose validity window exceeds this many seconds. */
        maxValiditySeconds: z.number().int().positive().default(3600),
        dailyUsd: decimalString.optional(),
      })
      .strict()
      .prefault({
        enabled: true,
        maxPaymentUnits: {},
        allowedDomains: [],
        allowedRecipients: [],
        allowedFacilitators: [],
        allowedTokens: [],
        allowedNetworks: [],
        requireFacilitator: false,
        maxValiditySeconds: 3600,
      }),

    xrpl: z
      .object({
        enabled: z.boolean().default(true),
        /** Whole XRP as a decimal string. */
        maxAmountXrp: decimalString.optional(),
        dailyAmountXrp: decimalString.optional(),
        allowedDestinations: z.array(z.string().min(1)).default([]),
        blockedDestinations: z.array(z.string().min(1)).default([]),
        /** Require the destination to be the Smart Account destination: the FAssets direct-minting address. */
        requireSmartAccountDestination: z.boolean().default(false),
        allowedNetworks: z.array(z.enum(['mainnet', 'testnet', 'devnet'])).default(['testnet']),
        /**
         * Ceiling on the `Fee` field of a signed XRPL transaction, in drops.
         *
         * The fee is not derivable from the authorized action (the executor
         * autofills it from ledger load), so it cannot be bound by equality and
         * is bounded by policy instead, exactly as `gas.maxFeePerGasWei` bounds
         * the EVM side. A reference transaction costs 10 drops; the default
         * leaves three orders of magnitude of headroom for load spikes while
         * keeping the worst case at 0.001 XRP (FLARE-RT-001).
         */
        maxFeeDrops: baseUnits.default('1000'),
        /**
         * Ceiling on how far ahead of the account's current sequence a signed
         * `LastLedgerSequence` may sit, in ledgers. A signed blob stays valid
         * until that ledger closes, so an unbounded value is an unbounded
         * replay window. ~4s per ledger, so 200 is about 13 minutes.
         */
        maxLedgerValidityWindow: z.number().int().positive().default(200),
        /**
         * Ceiling on the executor fee a Smart Account `0xFE`/`0xFF` memo may
         * carry, in drops. The fee sits in the memo header the agent builds, so
         * without a bound an agent could hand any amount to an executor. Read
         * from the memo bytes that are signed, never from the summary. Defaults
         * to 1 XRP.
         */
        maxExecutorFeeDrops: baseUnits.default('1000000'),
      })
      .strict()
      .prefault({
        enabled: true,
        allowedDestinations: [],
        blockedDestinations: [],
        requireSmartAccountDestination: false,
        allowedNetworks: ['testnet'],
        maxFeeDrops: '1000',
        maxLedgerValidityWindow: 200,
      }),

    /**
     * Flare Smart Account memo instructions (`0xFE` / `0xFF`).
     *
     * An instruction makes the agent's personal account on Flare run arbitrary
     * calls, paid for by a small XRP payment. Off by default: every payment
     * carrying an instruction memo is denied. When on, the full user operation
     * must be supplied (never a bare hash), every call it makes is checked
     * against `contracts` and `recipients`, and the owner must still approve
     * each instruction after seeing the decoded calls (C2).
     */
    smartAccounts: z
      .object({
        allowInstructions: z.boolean().default(false),
      })
      .strict()
      .prefault({ allowInstructions: false }),

    // FCC is paused (experimental export only), so it is off unless the owner
    // turns it on; a paused integration must not read as enabled.
    fcc: z
      .object({
        enabled: z.boolean().default(false),
        allowedExtensions: z.array(z.string().min(1)).default([]),
        allowedDomains: z.array(z.string().min(1)).default([]),
      })
      .strict()
      .prefault({ enabled: false, allowedExtensions: [], allowedDomains: [] }),

    approval: z
      .object({
        requiredAboveUsd: decimalString.optional(),
        /** Unit thresholds keyed by `<network>:native` or `<network>:<token>`. */
        requiredAboveUnits: assetKeyedRecord(baseUnits, ASSET_KEY, ASSET_KEY_TEXT).default({}),
        /** Action types that always need a human. */
        requireForActionTypes: z.array(z.string().min(1)).default([]),
        /** How long a created approval stays valid. */
        expiryMinutes: z.number().int().positive().default(30),
        /**
         * With `requiredAboveUsd` set, require approval when no USD price could
         * be resolved. Defaults to true: an action whose value is unknown cannot
         * be shown to sit under the threshold. Before T2-05 it defaulted to
         * false, so a threshold the owner wrote silently waved through every
         * unpriced action. Set it to false explicitly to accept that.
         */
        requireWhenUnpriced: z.boolean().default(true),
      })
      .strict()
      .prefault({
        requiredAboveUnits: {},
        requireForActionTypes: [],
        expiryMinutes: 30,
        requireWhenUnpriced: true,
      }),

    simulation: z
      .object({
        /** Block EVM writes that fail simulation. */
        requireForEvmWrites: z.boolean().default(true),
        /**
         * Whether an explicit per-call override may execute a transaction whose
         * simulation failed. Off by default; the override is separately gated.
         */
        allowFailureOverride: z.boolean().default(false),
      })
      .strict()
      .prefault({ requireForEvmWrites: true, allowFailureOverride: false }),

    /**
     * Where the runtime may send an agent-chosen HTTP request.
     *
     * The x402 tools take a URL from the agent, so this is the owner's control
     * over what an injected prompt can reach. The default is HTTPS to public
     * hosts only: before FLARE-RT-003 the first request went out before any
     * policy ran, so `x402_fetch` against a cloud metadata endpoint returned
     * the body.
     */
    http: z
      .object({
        allowedSchemes: z.array(z.enum(['https:', 'http:'])).default(['https:']),
        /**
         * Exact hostnames or `.suffix` patterns. Empty means any public host,
         * which is the open-web default for a client whose purpose is paying
         * arbitrary endpoints. Set it to turn this into an allowlist.
         */
        allowedHosts: z.array(z.string().min(1)).default([]),
        /**
         * Permit loopback, RFC1918, link-local and other internal
         * destinations. This is the distinct owner-approved mode the audit
         * asked for: enabling it re-opens the SSRF surface deliberately, for a
         * local facilitator or a test harness, and should never be on for an
         * agent exposed to untrusted input.
         */
        allowPrivateNetworks: z.boolean().default(false),
        /** Redirect hops to follow. Every hop is re-checked against this policy. */
        maxRedirects: z.number().int().min(0).max(10).default(3),
        /**
         * Largest response body the runtime reads from an agent-chosen URL.
         * The stream is cancelled at this many bytes, so a hostile host cannot
         * stream the wallet process out of memory. 4 MiB by default, 64 MiB
         * at most.
         */
        maxResponseBytes: z
          .number()
          .int()
          .positive()
          .max(MAX_RESPONSE_BYTES_CEILING)
          .default(DEFAULT_MAX_RESPONSE_BYTES),
      })
      .strict()
      .prefault({
        allowedSchemes: ['https:'],
        allowedHosts: [],
        allowPrivateNetworks: false,
        maxRedirects: 3,
        maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
      }),
  })
  .strict();

export type PolicyInput = z.input<typeof policySchema>;
export type Policy = z.output<typeof policySchema>;

/** Validate a parsed object into a Policy, with precise field errors. */
export function parsePolicy(value: unknown): Policy {
  return policySchema.parse(value);
}
