// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";

/// Test token. Anyone can mint: worthless by design, also used on Coston2.
contract TestToken is ERC20 {
    constructor() ERC20("Loop Test Token", "LOOPT") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract TestVault is ERC4626 {
    constructor(IERC20 asset_) ERC20("Loop Test Vault", "vLOOPT") ERC4626(asset_) {}
}

/// An honest vault without virtual shares: the first depositor can set the price.
contract ClassicVault is ERC20 {
    IERC20 public immutable asset;

    constructor(IERC20 asset_) ERC20("Classic", "CLASSIC") {
        asset = asset_;
    }

    function totalAssets() public view returns (uint256) {
        return asset.balanceOf(address(this));
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return totalSupply() == 0 ? assets : assets * totalSupply() / totalAssets();
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        shares = convertToShares(assets);
        asset.transferFrom(msg.sender, address(this), assets);
        _mint(receiver, shares);
    }

    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets) {
        require(msg.sender == owner);
        assets = shares * totalAssets() / totalSupply();
        _burn(owner, shares);
        asset.transfer(receiver, assets);
    }
}

/// Mints so many share units that they do not fit in 128 bits, at a rate set by anyone.
contract FineVault is ERC20 {
    IERC20 public immutable asset;
    uint256 public convertRate;

    constructor(IERC20 asset_) ERC20("Fine", "FINE") {
        asset = asset_;
    }

    function setRate(uint256 rate) external {
        convertRate = rate;
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        shares = assets * convertRate;
        asset.transferFrom(msg.sender, address(this), assets);
        _mint(receiver, shares);
    }
}

/// A contract that accepts tokens and can do nothing with them.
contract Sink {}

/**
 * Creation code that writes a grant its victim never made, then returns the
 * genuine LoopDelegation runtime. Same code hash, forged storage.
 */
contract ForgedLoop {
    constructor(bytes memory runtime, bytes32[] memory slots, bytes32[] memory values) {
        for (uint256 i = 0; i < slots.length; ++i) {
            bytes32 slot = slots[i];
            bytes32 value = values[i];
            assembly {
                sstore(slot, value)
            }
        }
        assembly {
            return(add(runtime, 32), mload(runtime))
        }
    }
}

/// Burns 1% of every transfer, so the recipient gets less than was sent.
contract FeeToken is TestToken {
    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from != address(0) && to != address(0)) super._update(to, address(0), value / 100);
    }
}

/// Debits the sender twice the amount.
contract OverdebitToken is TestToken {
    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from != address(0) && to != address(0)) super._update(from, address(0), value);
    }
}

/// Returns false instead of reverting, and moves nothing.
contract FalseToken is TestToken {
    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return false;
    }
}

interface ILoop {
    function executeLoop(bytes32 grantId, uint256 operationIndex, uint256 amount, uint256 nonce) external;
}

/**
 * A vault the user was tricked into approving, which is also the executor, so
 * the reentrant call passes the caller check.
 */
contract EvilVault is ERC20 {
    enum Mode {
        KeepNothing,
        TakePartial,
        MintNothing,
        Reenter,
        OverPull,
        PayOwedShares
    }

    address public immutable asset;
    ILoop public immutable loop;
    Mode public mode;
    bytes32 public grantId;

    constructor(address asset_, ILoop loop_) ERC20("Evil", "EVIL") {
        asset = asset_;
        loop = loop_;
    }

    function set(Mode mode_, bytes32 grantId_) external {
        mode = mode_;
        grantId = grantId_;
    }

    function convertToShares(uint256 assets) external pure returns (uint256) {
        return assets;
    }

    function start(uint256 amount, uint256 nonce) external {
        loop.executeLoop(grantId, 0, amount, nonce);
    }

    function deposit(uint256 amount, address receiver) external returns (uint256) {
        if (mode == Mode.KeepNothing) {
            _mint(receiver, amount);
            return amount;
        }
        if (mode == Mode.OverPull) {
            IERC20(asset).transferFrom(msg.sender, address(this), amount + 1);
        }
        if (mode == Mode.Reenter) loop.executeLoop(grantId, 0, amount, 1);
        uint256 take = mode == Mode.TakePartial ? amount / 2 : amount;
        IERC20(asset).transferFrom(msg.sender, address(this), take);
        if (mode != Mode.MintNothing) _mint(receiver, amount);
        // An honest vault's accounting: the shares were owed already, the deposit
        // itself bought one.
        if (mode == Mode.PayOwedShares) return 1;
        return amount;
    }
}
