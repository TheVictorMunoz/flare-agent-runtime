// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {LoopDelegation as L} from "../../../../contracts/LoopDelegation.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626,IERC20} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
interface Vm { function prank(address) external; function warp(uint256) external; }
contract T is ERC20("T","T"){ function mint(address a,uint256 v) external{_mint(a,v);} }
contract V is ERC4626 { constructor(IERC20 a) ERC20("V","V") ERC4626(a){} }
contract Handler {
  Vm constant vm=Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
  L public l; T public t; V public v;
  address[3] public users=[address(0x1001),address(0x1002),address(0x1003)];
  address[2] public execs=[address(0x2001),address(0x2002)];
  address[2] public recs=[address(0x3001),address(0x3002)];
  bytes32[] public ids; mapping(bytes32=>uint256) public sumG; mapping(bytes32=>uint256) public lastAt; mapping(bytes32=>uint256) public count;
  mapping(address=>uint256) public userSpent; mapping(address=>uint256) public recGot; mapping(bytes32=>bool) public revoked;
  bool public bad; uint256 public okExec; uint256 public time=1_000_000; uint256 salt; uint256 public donated; uint256 public okDep;
  constructor(){ l=new L(); t=new T(); v=new V(t); for(uint i;i<3;i++){ t.mint(users[i],1e30);} }
  function n() external view returns(uint256){return ids.length;}
  function approve(uint256 u,uint256 a) external { vm.prank(users[u%3]); t.approve(address(l),a); }
  function auth(uint256 u,uint256 e,uint128 cap,uint128 bud,uint64 dur,uint64 iv,uint256 r) external {
    if(ids.length>12) return; vm.warp(time); address o=users[u%3];
    L.Operation[] memory ops=new L.Operation[](2);
    ops[0]=L.Operation(address(t),IERC20.transferFrom.selector,recs[r%2],0); ops[1]=L.Operation(address(v),bytes4(0x6e553f65),o,uint128(v.convertToShares(1e18)*95/100+1));
    bud=bud%1e24+1; cap=cap%bud+1;
    vm.prank(o); bytes32 id=l.authorize(bytes32(++salt),L.Terms(execs[e%2],address(t),cap,bud,0,uint64(time)+dur%10000+1,iv%100),ops); ids.push(id);
  }
  function revoke(uint256 i,uint256 who) external { if(ids.length==0)return; bytes32 id=ids[i%ids.length]; (L.Grant memory g,)=l.getGrant(id); address w=who%2==0?g.owner:users[who%3]; vm.prank(w); l.revoke(id); if(w!=g.owner) bad=true; revoked[id]=true; }
  function skip(uint256 d) external { time+=d%500; vm.warp(time); }
  function donate(uint256 a,uint256 w) external { a%=1e20; donated+= w%2==0?a:0; t.mint(w%2==0?address(l):address(v),a); }
  function exec(uint256 i,uint256 who,uint256 op,uint256 amt,uint256 non,bool honest) external {
    if(ids.length==0)return; vm.warp(time); bytes32 id=ids[i%ids.length]; (L.Grant memory g,L.Operation[] memory ops)=l.getGrant(id);
    address w=execs[who%2]; if(honest){ w=g.terms.executor; amt=amt%(uint256(g.terms.maxPerExecution)+2); non=g.nonce; op%=2; } else if(amt%2==0){ w=who%3==0?g.owner:recs[who%2]; }
    uint256 ob=t.balanceOf(g.owner); uint256 al=t.allowance(g.owner,address(l)); uint256 sb=v.balanceOf(g.owner); uint256 rb=op<2&&op==0?t.balanceOf(ops[0].beneficiary):0;
    vm.prank(w); l.executeLoop(id,op,amt,non);
    if(w!=g.terms.executor||revoked[id]||time>=g.terms.expiresAt||amt==0||amt>g.terms.maxPerExecution||non!=g.nonce||op>=2) bad=true;
    if(count[id]>0&&time<lastAt[id]+g.terms.minInterval) bad=true;
    if(ob-t.balanceOf(g.owner)!=amt||al<amt) bad=true;
    if(op==0){ if(t.balanceOf(ops[0].beneficiary)-rb!=amt) bad=true; recGot[ops[0].beneficiary]+=amt; } else { uint256 got=v.balanceOf(g.owner)-sb; if(got==0||got*1e18<amt*ops[1].minSharesPerAsset) bad=true; okDep++; }
    sumG[id]+=amt; lastAt[id]=time; count[id]++; userSpent[g.owner]+=amt; okExec++;
  }
}
contract InvTest {
  Handler h; address[] private _t;
  function setUp() public { h=new Handler(); _t.push(address(h)); }
  function targetContracts() public view returns(address[] memory){return _t;}
  function invariant_all() public view {
    require(!h.bad(),"rule"); L l=h.l(); T t=h.t();
    for(uint i;i<h.n();i++){ bytes32 id=h.ids(i); (L.Grant memory g,)=l.getGrant(id); require(h.sumG(id)==g.spent&&g.spent<=g.terms.budget,"budget"); require(g.nonce==h.count(id),"nonce"); require(g.revoked==h.revoked(id),"rev"); }
    for(uint i;i<3;i++) require(t.balanceOf(h.users(i))==1e30-h.userSpent(h.users(i)),"user");
    for(uint i;i<2;i++){ require(t.balanceOf(h.recs(i))==h.recGot(h.recs(i)),"rec"); require(t.balanceOf(h.execs(i))==0&&h.v().balanceOf(h.execs(i))==0,"exec"); }
    require(t.balanceOf(address(l))==h.donated(),"held"); require(t.allowance(address(l),address(h.v()))==0,"allow"); require(h.v().balanceOf(address(l))==0,"shares");
  }
  function afterInvariant() public view { if (h.okExec()>0) return; }
}
