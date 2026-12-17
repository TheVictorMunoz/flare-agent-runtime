/**
 * Normalized actions.
 *
 * Nothing reaches a signer that is not first expressed as one of these shapes.
 * The policy engine only ever reads normalized actions, which means a policy
 * rule can be written against structured fields rather than against raw bytes
 * an LLM produced.
 *
 * Fields that policy depends on are required. Where a value genuinely cannot be
 * determined, the normalizer marks the action undecodable and the engine fails
 * closed rather than guessing.
 */

import type {
  Address,
  Caip2,
  FlareNetworkName,
  Hex,
  RiskClass,
  SettlementDomain,
} from '../core/types.js';
import type { DelegatedOperation, DelegationMechanismId } from '../delegation/mechanism.js';

export interface ActionBase {
  /** Discriminator. */
  readonly type: string;
  /** Where this settles. Drives which signer is required. */
  readonly domain: SettlementDomain;
  /** Free-form label an agent can attach to correlate work. */
  readonly taskId?: string;
  /**
   * Caller-supplied idempotency key. Two executions with the same key are the
   * same intent; the runtime will not perform the value transfer twice.
   */
  readonly idempotencyKey?: string;
}

export interface EvmActionBase extends ActionBase {
  readonly domain: 'evm';
  readonly network: FlareNetworkName;
  readonly chainId: number;
  /** Optional explicit sender. Defaults to the configured EVM signer. */
  readonly from?: Address;
}

/** Move the chain's native coin (FLR, C2FLR, SGB, CFLR). */
export interface NativeTransferAction extends EvmActionBase {
  readonly type: 'native_transfer';
  readonly recipient: Address;
  /** Base units (wei). Decimal string. */
  readonly amount: string;
}

/** ERC-20 `transfer`. */
export interface TokenTransferAction extends EvmActionBase {
  readonly type: 'token_transfer';
  readonly token: Address;
  readonly recipient: Address;
  /** Base units of the token. Decimal string. */
  readonly amount: string;
  readonly decimals?: number;
  readonly symbol?: string;
}

/** ERC-20 `approve`. Broken out from contract_call because policy treats an
 * allowance grant as a spend of the full approved amount. */
export interface TokenApproveAction extends EvmActionBase {
  readonly type: 'token_approve';
  readonly token: Address;
  readonly spender: Address;
  readonly amount: string;
  readonly decimals?: number;
  readonly symbol?: string;
}

/** Any other contract interaction. */
export interface ContractCallAction extends EvmActionBase {
  readonly type: 'contract_call';
  readonly contract: Address;
  /** Human-readable name, e.g. `deposit`. */
  readonly functionName: string;
  /** Canonical signature, e.g. `deposit(uint256,address)`. */
  readonly signature: string;
  /** First four bytes of keccak256(signature). */
  readonly selector: Hex;
  /** Encoded calldata actually sent. */
  readonly data: Hex;
  /** Native value attached, base units. */
  readonly value: string;
  /** Decoded arguments, stringified for auditability. */
  readonly args: readonly string[];
  /**
   * True when the runtime could not decode the calldata into a known function.
   * Policy fails closed on these unless the owner explicitly opted in.
   */
  readonly undecodable?: boolean;
  /**
   * EVM addresses the call names as the receiver of value, derived from the
   * decoded calldata of known Flare protocol functions (for example the
   * `_recipient` of `RewardManager.claim` or `WNat.depositTo`). Never taken from
   * the caller: the normalizer computes it and `assertActionConsistent`
   * re-derives it from the signed bytes.
   */
  readonly beneficiaries?: readonly Address[];
  /**
   * EVM addresses whose holdings the call spends (the `owner` of an ERC-4626
   * `withdraw` / `redeem`). Policy requires each to be this agent. Derived from
   * the calldata by selector, like `beneficiaries`.
   */
  readonly owners?: readonly Address[];
}

/** ERC-4626 style vault movement. Kept distinct so policy can allow a deposit
 * without allowing arbitrary calls on the same address. */
export interface VaultAction extends EvmActionBase {
  readonly type: 'vault_deposit' | 'vault_withdraw' | 'vault_redeem';
  readonly vault: Address;
  /** The vault's underlying asset. The runtime reads it from `vault.asset()`. */
  readonly asset?: Address;
  /**
   * Decimals of `asset`, read from chain by the runtime. `deposit` and
   * `withdraw` amounts are in asset units and are priced with these; without
   * them the action is unpriced. A `redeem` amount is in shares and is always
   * unpriced.
   */
  readonly decimals?: number;
  readonly amount: string;
  readonly receiver: Address;
  readonly owner?: Address;
  readonly signature: string;
  readonly selector: Hex;
  readonly data: Hex;
}

/** An x402 payment authorization about to be signed. */
export interface X402PaymentAction extends ActionBase {
  readonly type: 'x402_payment';
  readonly domain: 'http';
  /** CAIP-2 network from the challenge, e.g. `eip155:14`. */
  readonly caip2: Caip2;
  readonly chainId: number;
  readonly network: FlareNetworkName | 'unknown';
  readonly scheme: string;
  /** Token contract from the challenge. */
  readonly token: Address;
  /** Base units. Decimal string. */
  readonly amount: string;
  readonly decimals?: number;
  readonly symbol?: string;
  readonly payTo: Address;
  /** Facilitator address when the challenge declares one. */
  readonly facilitator?: Address;
  /** Full request URL. */
  readonly endpoint: string;
  /** Host component, used for domain allowlists. */
  readonly domainName: string;
  /** Unix seconds after which the authorization is no longer valid. */
  readonly validUntil: number;
  readonly resource?: string;
  /**
   * EIP-712 domain the authorization will be signed under, taken from the
   * challenge's `extra.name` / `extra.version`.
   *
   * Carried on the action so it is covered by the action hash and bound at
   * signing time. Before B3-03 the domain was passed straight to the signer and
   * never compared, so a caller could have an authorization signed under a
   * domain the policy engine never saw.
   */
  readonly eip712Name?: string;
  readonly eip712Version?: string;
}

/** A payment on the XRP Ledger. */
export interface XrplPaymentAction extends ActionBase {
  readonly type: 'xrpl_payment';
  readonly domain: 'xrpl';
  readonly xrplNetwork: 'mainnet' | 'testnet' | 'devnet';
  readonly account: string;
  readonly destination: string;
  readonly destinationTag?: number;
  /** Drops. 1 XRP = 1_000_000 drops. Decimal string. */
  readonly amountDrops: string;
  /** Hex memo payloads attached to the payment. */
  readonly memos?: readonly { type?: string; data: string; format?: string }[];
  /** Set when this payment is one leg of a Smart Account instruction. */
  readonly smartAccountInstruction?: SmartAccountInstructionSummary;
  /**
   * Set when the memo is an FAssets direct-minting reference: an XRP payment to
   * the Core Vault that mints FXRP on Flare to `recipient`. Derived from the
   * memo bytes, never from the caller.
   */
  readonly directMinting?: DirectMintingSummary;
}

export interface DirectMintingSummary {
  /** Flare address that receives the minted FXRP. */
  readonly recipient: Address;
  /** Only this executor may finalize the mint, when the 48-byte memo names one. */
  readonly executor?: Address;
}

export interface SmartAccountInstructionSummary {
  /** Memo opcode: `0xFE` hash-committed, `0xFF` inline, `0x00` collateral reservation. */
  readonly opcode: string;
  /** Originating smart-account wallet, from the memo header. */
  readonly walletId?: number;
  /** Executor fee in UBA (drops for FXRP), from the memo header, as a decimal string. */
  readonly executorFeeUBA?: string;
  readonly masterAccountController: Address;
  readonly personalAccount?: Address;
  /** keccak256 of the PackedUserOperation for 0xFE. */
  readonly userOperationHash?: Hex;
  /**
   * The full ABI-encoded PackedUserOperation. Required for a 0xFE memo: policy
   * hashes it, compares the hash with the memo, and decodes its calls. A bare
   * hash is never accepted, because policy could not see what it authorizes.
   */
  readonly userOperation?: Hex;
  /** Targets the user operation calls, derived from its callData. */
  readonly targets?: readonly Address[];
  /** The calls the user operation makes, decoded from its callData, for display. */
  readonly calls?: readonly UserOperationCallSummary[];
}

/** One call inside a Smart Account user operation, as shown to the owner. */
export interface UserOperationCallSummary {
  readonly target: Address;
  /** Native value attached, wei, decimal string. */
  readonly value: string;
  /** Canonical signature, `native transfer` for empty calldata, or `unknown0x…`. */
  readonly function: string;
  readonly args: readonly string[];
}

/** A FAssets (FXRP) operation on the Flare side. */
export interface FAssetAction extends EvmActionBase {
  readonly type: 'fasset_reserve_collateral' | 'fasset_execute_minting' | 'fasset_redeem';
  readonly assetManager: Address;
  readonly fAsset: Address;
  /** Number of whole lots. */
  readonly lots: string;
  /** Base units of FXRP implied by `lots`, for spend accounting. */
  readonly amount: string;
  readonly agentVault?: Address;
  /**
   * Address nominated to finish the operation, which may collect the native value
   * attached for it. Absent when the calldata names none.
   */
  readonly executor?: Address;
  readonly signature: string;
  readonly selector: Hex;
  readonly data: Hex;
  /** Native value attached, e.g. the collateral reservation fee. */
  readonly value: string;
  readonly redeemerUnderlyingAddress?: string;
}

/** A Smart Account operation executed on Flare. */
export interface SmartAccountAction extends EvmActionBase {
  readonly type: 'smart_account_execute';
  readonly masterAccountController: Address;
  readonly xrplAccount: string;
  readonly personalAccount: Address;
  readonly signature: string;
  readonly selector: Hex;
  readonly data: Hex;
  readonly value: string;
  readonly targets: readonly Address[];
}

/**
 * One execution under a user's on-chain delegation (see `src/delegation/`).
 *
 * The tokens belong to `grantor`, not to this agent. `grantId`,
 * `operationIndex`, `amount` and `nonce` are bound to the signed calldata by
 * `assertActionConsistent`. The other fields describe the grant; the engine
 * refuses the action unless they match what the runtime reads from chain.
 */
export interface DelegatedExecuteAction extends EvmActionBase {
  readonly type: 'delegated_execute';
  readonly mechanism: DelegationMechanismId;
  /** The delegation contract the executor calls. */
  readonly contract: Address;
  readonly grantId: Hex;
  readonly grantor: Address;
  readonly token: Address;
  /** Base units of `token`. Decimal string. */
  readonly amount: string;
  readonly decimals?: number;
  readonly symbol?: string;
  readonly operationIndex: number;
  /** The call the contract makes for this operation. */
  readonly operation: DelegatedOperation;
  /** Grant nonce, not the account nonce. */
  readonly nonce: string;
  readonly signature: string;
  readonly selector: Hex;
  readonly data: Hex;
}

/** An invocation of a Flare Confidential Compute extension. */
export interface FccAction extends ActionBase {
  readonly type: 'fcc_invoke';
  readonly domain: 'http';
  readonly extension: string;
  readonly method: string;
  readonly endpoint: string;
  readonly domainName: string;
  /** SHA-256 of the canonicalized request payload. The payload itself may be
   * confidential, so only its digest enters the audit record. */
  readonly payloadHash: Hex;
  /** Set when reaching this extension requires an x402 payment. */
  readonly paid?: boolean;
}

export type AgentAction =
  | NativeTransferAction
  | TokenTransferAction
  | TokenApproveAction
  | ContractCallAction
  | VaultAction
  | X402PaymentAction
  | XrplPaymentAction
  | FAssetAction
  | SmartAccountAction
  | DelegatedExecuteAction
  | FccAction;

export type AgentActionType = AgentAction['type'];

export type EvmAction = Extract<AgentAction, { domain: 'evm' }>;

/** Actions that move value and therefore always require full enforcement. */
export const VALUE_MOVING_ACTIONS: ReadonlySet<AgentActionType> = new Set<AgentActionType>([
  'native_transfer',
  'token_transfer',
  'token_approve',
  'contract_call',
  'vault_deposit',
  'vault_withdraw',
  'vault_redeem',
  'x402_payment',
  'xrpl_payment',
  'fasset_reserve_collateral',
  'fasset_execute_minting',
  'fasset_redeem',
  'smart_account_execute',
  'delegated_execute',
]);

export function isEvmAction(action: AgentAction): action is EvmAction {
  return action.domain === 'evm';
}

export function movesValue(action: AgentAction): boolean {
  if (action.type === 'fcc_invoke') return action.paid === true;
  return VALUE_MOVING_ACTIONS.has(action.type);
}

/** Risk class implied by the action shape, before tool metadata is applied. */
export function riskClassOf(action: AgentAction): RiskClass {
  switch (action.type) {
    case 'x402_payment':
      return 'paid-read';
    case 'fcc_invoke':
      return action.paid ? 'paid-read' : 'free-read';
    case 'xrpl_payment':
      return action.smartAccountInstruction ? 'cross-chain-write' : 'onchain-write';
    case 'fasset_reserve_collateral':
    case 'fasset_execute_minting':
    case 'fasset_redeem':
    case 'smart_account_execute':
      return 'cross-chain-write';
    default:
      return 'onchain-write';
  }
}
