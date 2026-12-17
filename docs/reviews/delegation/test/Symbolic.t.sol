// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {LoopDelegation as L} from "../../../../contracts/LoopDelegation.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {T} from "./Invariant.t.sol";
interface Vm2 { function prank(address) external; function warp(uint256) external; function assume(bool) external; }
contract SymTest {
  Vm2 constant vm=Vm2(address(uint160(uint256(keccak256("hevm cheat code")))));
  L l; T t; address constant O=address(0x1001); address constant E=address(0x2001); address constant R=address(0x3001); bytes32 id;
  function setUp() public { l=new L(); t=new T(); t.mint(O,1e30); vm.prank(O); t.approve(address(l),type(uint256).max); }
  function _auth(uint128 cap,uint128 bud,uint64 st,uint64 ex,uint64 iv) internal {
    L.Operation[] memory ops=new L.Operation[](1); ops[0]=L.Operation(address(t),IERC20.transferFrom.selector,R,0);
    vm.prank(O); id=l.authorize(0,L.Terms(E,address(t),cap,bud,st,ex,iv),ops);
  }
  struct X { uint128 cap; uint128 bud; uint64 st; uint64 ex; uint64 iv; address c; uint64 t1; uint64 t2; uint256 op; uint256 a; uint256 b; uint256 n1; uint256 n2; }
  function _try(X memory x,uint256 amt,uint256 non) internal returns(bool ok){ vm.prank(x.c); (ok,)=address(l).call(abi.encodeCall(L.executeLoop,(id,x.op,amt,non))); }
  function check_execute(X memory x) public {
    vm.warp(1000); _auth(x.cap,x.bud,x.st,x.ex,x.iv); vm.assume(x.t1>=1000&&x.t2>=x.t1);
    vm.warp(x.t1); vm.assume(_try(x,x.a,x.n1));
    assert(x.c==E&&x.op==0&&x.n1==0); assert(x.a>0&&x.a<=x.cap&&x.a<=x.bud); assert(x.t1>=x.st&&x.t1<x.ex);
    assert(t.balanceOf(O)==1e30-x.a&&t.balanceOf(R)==x.a);
    vm.warp(x.t2); vm.assume(_try(x,x.b,x.n2));
    assert(x.n2==1&&x.b>0&&x.b<=x.cap); assert(x.a+x.b<=x.bud); assert(x.t2<x.ex&&uint256(x.t2)>=uint256(x.t1)+x.iv);
    assert(t.balanceOf(R)==x.a+x.b);
  }
  /// After revocation nothing succeeds, and only the owner can revoke.
  function check_revoke(address who,address c,uint64 t1,uint256 op,uint256 a,uint256 n) public {
    vm.warp(1000); _auth(40,100,0,5000,0);
    vm.prank(who); (bool ok,)=address(l).call(abi.encodeCall(L.revoke,(id))); vm.assume(ok); assert(who==O);
    vm.assume(t1>=1000); vm.warp(t1); vm.prank(c); (ok,)=address(l).call(abi.encodeCall(L.executeLoop,(id,op,a,n))); assert(!ok);
  }
}
