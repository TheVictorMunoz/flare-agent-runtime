/**
 * Flare protocol functions this runtime can recognise in calldata.
 *
 * These are the targets of the Flare MCP server's transaction builders
 * (https://mcp.flare.network: `wnat_build_*`, `delegation_build_*`,
 * `rewards_build_claim`, `fdc_build_attestation_request`,
 * `ftso_build_volatility_incentive`, `fassets_build_*`). That server is
 * read-only: it returns an unsigned transaction and leaves signing to the
 * caller. This runtime is the caller that signs, so it must be able to say what
 * such a transaction does before policy rules on it.
 *
 * Every fragment is a hand-extracted subset, checked against Flare's official
 * @flarenetwork/flare-wagmi-periphery-package in
 * tests/flare-periphery-conformance.test.ts. Addresses are never listed here:
 * each target is resolved through FlareContractRegistry at runtime.
 */

import { parseAbi, type Abi } from 'viem';

/** IWNat: wrapping. */
export const WNAT_ABI = parseAbi([
  'function deposit() payable',
  'function depositTo(address _recipient) payable',
  'function withdraw(uint256 _amount)',
]);

/** IVPToken (implemented by WNat): FTSO delegation. */
export const VP_TOKEN_ABI = parseAbi([
  'function batchDelegate(address[] _delegatees, uint256[] _bips)',
  'function undelegateAll()',
]);

/** IRewardManager: claiming delegation, staking and fee rewards. */
export const REWARD_MANAGER_ABI = parseAbi([
  'function claim(address _rewardOwner, address _recipient, uint24 _rewardEpochId, bool _wrap, (bytes32[],(uint24,bytes20,uint120,uint8))[] _proofs) returns (uint256)',
]);

/** IFdcHub: requesting an FDC attestation. The fee is the attached value. */
export const FDC_HUB_ABI = parseAbi(['function requestAttestation(bytes _data) payable']);

/** IFastUpdateIncentiveManager: paying for a temporary FTSO sample-size increase. */
export const FAST_UPDATE_INCENTIVE_MANAGER_ABI = parseAbi([
  'function offerIncentive((uint256,uint256) _offer) payable',
]);

/** IMintingTagManager: XRPL destination tags that mint FXRP to a bound recipient. */
export const MINTING_TAG_MANAGER_ABI = parseAbi([
  'function reserve() payable returns (uint256)',
  'function setMintingRecipient(uint256 _mintingTag, address _recipient)',
  'function setAllowedExecutor(uint256 _mintingTag, address _executor)',
  'function transfer(address _to, uint256 _mintingTag)',
]);

/**
 * AssetManager functions the builders target beyond those in
 * `src/fassets/abi.ts`, which already covers reserveCollateral, executeMinting
 * and redeem.
 */
export const ASSET_MANAGER_BUILDER_ABI = parseAbi([
  'function executeDirectMinting((bytes32[],(bytes32,bytes32,uint64,uint64,(bytes32,address),(uint64,uint64,string,bytes32,bytes32,bytes32,int256,int256,int256,int256,bool,bytes,bool,uint256,uint8))) _payment) payable',
  'function markUnblockedDirectMintingAllowed(bytes32 _transactionId)',
  'function redeemAmount(uint256 _amountUBA, string _redeemerUnderlyingAddressString, address _executor) payable returns (uint256)',
  'function getMintingTagManager() view returns (address)',
  'function emergencyPaused() view returns (bool)',
  'function emergencyPausedUntil() view returns (uint256)',
]);

/** All protocol fragments, used to attribute calldata to a function. */
export const FLARE_PROTOCOL_ABI: Abi = [
  ...WNAT_ABI,
  ...VP_TOKEN_ABI,
  ...REWARD_MANAGER_ABI,
  ...FDC_HUB_ABI,
  ...FAST_UPDATE_INCENTIVE_MANAGER_ABI,
  ...MINTING_TAG_MANAGER_ABI.filter((item) => item.type === 'function' && item.name !== 'transfer'),
  ...ASSET_MANAGER_BUILDER_ABI,
] as Abi;

/**
 * Functions whose arguments name an EVM address that receives value or the
 * right to it. Index is the position of that argument.
 *
 * Policy treats such a receiver more strictly than a plain transfer recipient:
 * it is buried in calldata the agent may never surface, so it must be the
 * agent's own wallet or an address the owner listed in `recipients.allow`.
 */
export const BENEFICIARY_ARGUMENTS: ReadonlyMap<string, number> = new Map([
  ['depositTo(address)', 0],
  ['claim(address,address,uint24,bool,(bytes32[],(uint24,bytes20,uint120,uint8))[])', 1],
  ['setMintingRecipient(uint256,address)', 1],
]);
