// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title LoopDelegation
 * @notice Lets a user authorize a separate executor, once, to repeat a fixed set
 * of ERC-20 operations from the user's balance within hard limits.
 *
 * Reference implementation for Flare Agent Runtime. Reviewed by the project
 * (docs/reviews/delegation/), NOT AUDITED by an independent firm.
 *
 * How it is bounded:
 *  - The user approves this contract for a limited amount and creates a grant.
 *    Tokens stay in the user's wallet until an operation runs.
 *  - The executor supplies four numbers: grant id, operation index, amount and
 *    nonce. It never supplies an address, a selector or calldata. The contract
 *    builds both supported calls itself:
 *      1. token.transferFrom(user, recipient, amount)
 *      2. vault.deposit(amount, user) on an ERC-4626 vault of that token
 *  - Per-execution cap, total budget, start, expiry, minimum interval and a
 *    strictly increasing nonce are checked on every execution.
 *  - There is no admin, no pause, no upgrade and no way to change a grant.
 *    Only the user can revoke, at any time.
 */
contract LoopDelegation is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @dev One call the executor may trigger. Fixed when the grant is created.
    struct Operation {
        /// Contract that is called: the token itself, or an ERC-4626 vault.
        address target;
        /// `transferFrom(address,address,uint256)` or `deposit(uint256,address)`.
        bytes4 selector;
        /// Who receives the tokens or the vault shares.
        address beneficiary;
        /// Vault deposits only: the fewest shares (base units) the user accepts
        /// per 1e18 base units of the token. Zero for a transfer.
        uint128 minSharesPerAsset;
    }

    struct Terms {
        address executor;
        address token;
        uint128 maxPerExecution;
        uint128 budget;
        uint64 startsAt;
        uint64 expiresAt;
        uint64 minInterval;
    }

    struct Grant {
        address owner;
        bool revoked;
        uint64 lastExecutedAt;
        uint128 spent;
        uint128 nonce;
        Terms terms;
    }

    uint256 public constant MAX_OPERATIONS = 8;
    uint256 public constant MAX_DURATION = 366 days;

    bytes4 private constant TRANSFER_FROM = IERC20.transferFrom.selector;
    bytes4 private constant DEPOSIT = IERC4626.deposit.selector;

    mapping(bytes32 grantId => Grant) private _grants;
    mapping(bytes32 grantId => Operation[]) private _operations;

    event LoopAuthorized(
        bytes32 indexed grantId, address indexed owner, address indexed executor, Terms terms, Operation[] operations
    );
    event LoopExecuted(
        bytes32 indexed grantId, uint256 indexed operationIndex, uint256 amount, uint256 nonce, uint256 spent
    );
    event LoopRevoked(bytes32 indexed grantId);

    error GrantExists();
    error UnknownGrant();
    error InvalidTerms();
    error InvalidOperation(uint256 index);
    error NotOwner();
    error NotExecutor();
    error GrantRevoked();
    error GrantNotStarted();
    error GrantExpired();
    error TooSoon(uint256 nextExecutionAt);
    error BadNonce(uint256 expected);
    error AmountOutOfBounds();
    error BudgetExceeded(uint256 remaining);
    error UnexpectedTokenMovement();
    error TooFewShares(uint256 received);

    /// @notice The id `authorize` assigns. Bound to this chain, this contract and the owner.
    function grantIdOf(address owner, bytes32 salt) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), owner, salt));
    }

    /// @notice Create a grant over the caller's own tokens.
    /// @dev Also needs an ERC-20 approval of this contract by the caller. Approve
    /// the budget, never an unlimited amount.
    function authorize(bytes32 salt, Terms calldata terms, Operation[] calldata operations)
        external
        returns (bytes32 grantId)
    {
        if (
            terms.executor == address(0) || terms.executor == msg.sender || terms.token.code.length == 0
                || terms.maxPerExecution == 0 || terms.maxPerExecution > terms.budget
                || terms.expiresAt <= block.timestamp || terms.expiresAt <= terms.startsAt
                || terms.expiresAt > block.timestamp + MAX_DURATION || terms.minInterval > MAX_DURATION
                || operations.length == 0 || operations.length > MAX_OPERATIONS
        ) revert InvalidTerms();

        grantId = grantIdOf(msg.sender, salt);
        Grant storage grant = _grants[grantId];
        if (grant.owner != address(0)) revert GrantExists();
        grant.owner = msg.sender;
        grant.terms = terms;

        for (uint256 i = 0; i < operations.length; ++i) {
            if (!_isSupported(operations[i], terms, msg.sender)) revert InvalidOperation(i);
            _operations[grantId].push(operations[i]);
        }
        emit LoopAuthorized(grantId, msg.sender, terms.executor, terms, operations);
    }

    /// @notice Permanently end a grant. Only its owner can.
    function revoke(bytes32 grantId) external {
        Grant storage grant = _grants[grantId];
        if (grant.owner == address(0)) revert UnknownGrant();
        if (grant.owner != msg.sender) revert NotOwner();
        grant.revoked = true;
        emit LoopRevoked(grantId);
    }

    /// @notice Run one authorized operation. Only the grant's executor can.
    /// @param nonce The grant's current nonce; each value works exactly once.
    function executeLoop(bytes32 grantId, uint256 operationIndex, uint256 amount, uint256 nonce)
        external
        nonReentrant
    {
        Grant storage grant = _grants[grantId];
        Terms memory terms = grant.terms;
        address owner = grant.owner;

        if (owner == address(0)) revert UnknownGrant();
        if (msg.sender != terms.executor) revert NotExecutor();
        if (grant.revoked) revert GrantRevoked();
        if (block.timestamp < terms.startsAt) revert GrantNotStarted();
        if (block.timestamp >= terms.expiresAt) revert GrantExpired();
        if (nonce != grant.nonce) revert BadNonce(grant.nonce);
        if (grant.lastExecutedAt != 0 && block.timestamp < uint256(grant.lastExecutedAt) + terms.minInterval) {
            revert TooSoon(uint256(grant.lastExecutedAt) + terms.minInterval);
        }
        if (operationIndex >= _operations[grantId].length) revert InvalidOperation(operationIndex);
        if (amount == 0 || amount > terms.maxPerExecution) revert AmountOutOfBounds();
        if (amount > terms.budget - grant.spent) revert BudgetExceeded(terms.budget - grant.spent);

        // Effects before any external call. `amount` fits: it is <= budget, a uint128.
        uint128 spent = grant.spent + uint128(amount);
        grant.spent = spent;
        grant.nonce += 1;
        grant.lastExecutedAt = uint64(block.timestamp);
        emit LoopExecuted(grantId, operationIndex, amount, nonce, spent);

        Operation memory operation = _operations[grantId][operationIndex];
        IERC20 token = IERC20(terms.token);
        uint256 ownerBefore = token.balanceOf(owner);

        if (operation.selector == TRANSFER_FROM) {
            token.safeTransferFrom(owner, operation.beneficiary, amount);
        } else {
            _deposit(token, operation, owner, amount);
        }

        // The user is debited exactly `amount`. A token that takes more, or takes
        // nothing, is not one this contract can account for.
        if (ownerBefore - token.balanceOf(owner) != amount) revert UnexpectedTokenMovement();
    }

    /// @notice Full grant state. `owner` is zero for an id that does not exist.
    function getGrant(bytes32 grantId) external view returns (Grant memory grant, Operation[] memory operations) {
        return (_grants[grantId], _operations[grantId]);
    }

    /// @dev Deposit for `owner`, leaving no balance and no allowance behind.
    ///
    /// The executor picks the moment and the amount, so it could first move the
    /// vault's share price, let the user buy at that price and keep the
    /// difference. The rate the user signed is what stops it.
    function _deposit(IERC20 token, Operation memory operation, address owner, uint256 amount) private {
        IERC4626 vault = IERC4626(operation.target);
        uint256 heldBefore = token.balanceOf(address(this));
        uint256 sharesBefore = vault.balanceOf(owner);

        token.safeTransferFrom(owner, address(this), amount);
        token.forceApprove(address(vault), amount);
        uint256 reported = vault.deposit(amount, owner);
        token.forceApprove(address(vault), 0);

        if (token.balanceOf(address(this)) != heldBefore) revert UnexpectedTokenMovement();
        uint256 received = vault.balanceOf(owner) - sharesBefore;
        // Shares the vault already owed the user may arrive in the same call. Count
        // only what it says this deposit bought.
        if (reported < received) received = reported;
        // `amount` and the rate are below 2**128, so the right side fits. Where the
        // left side would not, it is larger than any right side. The rate is never
        // zero, so zero shares never pass.
        if (received <= type(uint256).max / 1e18 && received * 1e18 < amount * operation.minSharesPerAsset) {
            revert TooFewShares(received);
        }
    }

    /// @dev The closed set of operations. Anything else cannot be authorized.
    function _isSupported(Operation calldata operation, Terms calldata terms, address owner)
        private
        view
        returns (bool)
    {
        if (operation.selector == TRANSFER_FROM) {
            // The executor can never be named as recipient. A recipient that is a
            // pool or vault can still let anyone collect what arrives there; only
            // the user can avoid listing one.
            return operation.target == terms.token && operation.minSharesPerAsset == 0
                && operation.beneficiary != address(0)
                && operation.beneficiary != owner && operation.beneficiary != terms.executor
                && operation.beneficiary != address(this);
        }
        if (operation.selector == DEPOSIT) {
            return operation.target != terms.token && operation.target.code.length != 0
                && operation.minSharesPerAsset != 0
                && operation.beneficiary == owner && IERC4626(operation.target).asset() == terms.token;
        }
        return false;
    }
}
