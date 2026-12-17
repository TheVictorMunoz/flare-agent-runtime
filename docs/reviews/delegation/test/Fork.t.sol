// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {LoopDelegation as L} from "../../../../contracts/LoopDelegation.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
interface VmF { function prank(address) external; function warp(uint256) external; }
interface Reg { function getContractAddressByName(string calldata) external view returns(address); }
interface AM { function fAsset() external view returns(address); }
interface W { function deposit() external payable; }
/// Local fork of Flare mainnet state. Nothing is sent to the network.
contract ForkTest {
  VmF constant vm=VmF(address(uint160(uint256(keccak256("hevm cheat code")))));
  event log_named_uint(string k,uint256 v); event log_named_string(string k,string v);
  Reg constant R=Reg(0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019);
  address constant E=address(0xE1E1); address constant TO=address(0x7070);
  L l; function setUp() public { l=new L(); }
  receive() external payable {}
  function _grant(address t,address v,uint128 amt) internal returns(bytes32 id){
    L.Operation[] memory ops=new L.Operation[](v==address(0)?1:2);
    ops[0]=L.Operation(t,IERC20.transferFrom.selector,TO,0);
    if(v!=address(0)) ops[1]=L.Operation(v,bytes4(0x6e553f65),address(this),uint128(IERC4626(v).convertToShares(1e18)*95/100));
    IERC20(t).approve(address(l),uint256(amt)*3);
    id=l.authorize(bytes32(uint256(uint160(t))),L.Terms(E,t,amt,amt*3,0,uint64(block.timestamp+1 days),0),ops);
  }
  function test_wnat() public {
    address t=R.getContractAddressByName("WNat"); W(t).deposit{value:30 ether}(); bytes32 id=_grant(t,address(0),5 ether);
    vm.prank(E); l.executeLoop(id,0,5 ether,0);
    require(IERC20(t).balanceOf(TO)==5 ether&&IERC20(t).balanceOf(address(this))==25 ether,"wnat");
  }
  function _fxrp() internal view returns(address){ return AM(R.getContractAddressByName("AssetManagerFXRP")).fAsset(); }
  function _fund(address t,address from,uint256 a) internal { vm.prank(from); IERC20(t).transfer(address(this),a); }
  function test_fxrp_transfer() public { address t=_fxrp(); _fund(t,STX,20e6); bytes32 id=_grant(t,address(0),5e6);
    vm.prank(E); l.executeLoop(id,0,5e6,0); require(IERC20(t).balanceOf(TO)==5e6,"fxrp"); }
  address constant STX=0x4C18Ff3C89632c3Dd62E796c0aFA5c07c4c1B2b3; address constant EARN=0xE533E447fD7720b2F8654da2B1953Efa06b60bfA;
  function test_stxrp_deposit() public { _vault(STX); }
  /// earnXRP has no ERC-4626 asset(), so a grant over it cannot be created.
  function test_earnxrp_unsupported() public { address t=_fxrp(); L.Operation[] memory ops=new L.Operation[](1); ops[0]=L.Operation(EARN,bytes4(0x6e553f65),address(this),1);
    (bool ok,)=address(l).call(abi.encodeCall(L.authorize,(bytes32(0),L.Terms(E,t,1,1,0,uint64(block.timestamp+1 days),0),ops))); require(!ok); }
  function _vault(address v) internal { address t=_fxrp(); require(IERC4626(v).asset()==t,"asset"); _fund(t,STX,20e6);
    emit log_named_uint("maxDeposit",IERC4626(v).maxDeposit(address(this))); emit log_named_uint("rate",IERC4626(v).convertToShares(1e18));
    bytes32 id=_grant(t,v,5e6); vm.prank(E); l.executeLoop(id,1,5e6,0); emit log_named_uint("shares",IERC20(v).balanceOf(address(this)));
    require(IERC20(t).balanceOf(address(l))==0&&IERC20(t).allowance(address(l),v)==0,"left"); }
}
