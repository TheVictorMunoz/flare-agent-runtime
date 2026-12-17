# Delegated execution review, 2026-12-17

A review by the project, with AI-assisted reviewers, of `contracts/LoopDelegation.sol`
and the runtime code around it, before their first release. It is not an audit by
an independent security firm.

Two reviewers worked separately, one on the contract and one on the TypeScript,
each told to break it and to prove every claim with a running exploit. Both then
attacked the fixes.

## Findings

| # | Severity | Finding | Outcome |
|---|---|---|---|
| D-1 | High | `smart_account_execute` and `fasset_*` actions accepted any calldata, so a hand-built one could carry a delegated execution or an ERC-20 transfer past policy. The second case is in 0.1.0 to 0.1.2. The contract's own limits held | Fixed. These types accept only calls to their own contract |
| D-2 | Medium | The executor could move a thin vault's share price, deposit the user's tokens at it and keep the difference (250 of 1,000 in the exploit) | Fixed. The user signs `minSharesPerAsset`. A margin remains, see below |
| D-3 | Medium | A contract can run the genuine code over storage its constructor forged, so a code hash alone did not prove a grant. `prepareAuthorization` checked no code at all | Fixed. One CREATE2 address, checked in both places |
| D-4 | Medium | Token decimals and symbol stated by the caller survived when the chain read failed. Present in 0.1.x for transfers | Fixed. Dropped before the read |
| D-5 | Medium | An action naming another network was evaluated without chain facts, signed for that network, and its raw bytes returned in the error. Present in 0.1.x | Fixed. Refused, and errors no longer quote the transaction |
| D-6 | Medium | The executor address inside FAssets calls, which can collect the attached native value, was not checked or shown. Present in 0.1.x | Fixed. Must be this wallet or on `recipients.allow` |
| D-7 | Low | A recipient that is a pool or vault lets anyone collect a plain transfer | `prepareAuthorization` refuses contract recipients by default; documented |
| D-8 | Low | The first version of the D-2 fix skipped the check above 2^128 shares | Fixed |
| D-9 | Low | The default share rate can be poisoned before the user signs | Empty and coarse vaults need an explicit rate; otherwise documented |
| D-10 | Low | The approval summary did not name the vault, and the authorization text left out terms | Fixed |
| D-11 | Low | `evaluate` answered ALLOW to actions `execute` refuses; a lot-based FXRP amount could be understated | Fixed |
| D-12 | Info | Shares a vault already owed the user could hide a shortfall | Fixed. The vault's own return value also counts |

## Accepted, and documented in [`delegation.md`](../../delegation.md)

- Up to the signed margin (5% by default) of each vault deposit can be lost to
  share price manipulation, and more if the vault's true price falls after signing.
- A donation to an empty or small vault can raise its price enough to stop deposits.
  Nothing is lost; the user signs a new grant.
- `runtime.wallet` trusts the context it is given. It is for the host, not for agent
  code.

## Tools

| Tool | Result on the released contract |
|---|---|
| Removing or weakening each guard in turn (22 changes) | Every one fails the test suite |
| Foundry invariant fuzzing, `test/Invariant.t.sol` | Budgets, nonces, recipients and balances hold. Detects a contract with the budget, revocation, interval or share check removed |
| Halmos, `test/Symbolic.t.sol` | Proves the caller, cap, budget, time, interval, nonce and revocation rules for any inputs over two transfers with a standard ERC-20. Vault deposits are not covered |
| Slither 0.11.6 | No finding that needs a change. It reports the design itself: a transfer from the grant owner, balance checks around calls that hold the reentrancy guard, use of block time |
| Local fork of Flare mainnet, `test/Fork.t.sol` | Works with WNat, FXRP and the Firelight stXRP vault. earnXRP has no ERC-4626 `asset()` and cannot be used |
| solc 0.8.39 known bugs | Neither applies: one needs ABI coder v1, and removing the optimizer step of the other gives identical bytecode |

With Foundry and Halmos installed, from the repository root after `npm ci`:

```bash
export FOUNDRY_CONFIG=docs/reviews/delegation/foundry.toml
forge test --root . --match-contract InvTest
forge test --root . --match-contract ForkTest --fork-url https://flare-api.flare.network/ext/C/rpc
halmos --root . --forge-build-out node_modules/.cache/forge/out --contract SymTest --loop 9
```

## Not covered

An independent audit, vaults other than the one above, a malicious RPC endpoint,
chain reorganisations, and Turnkey signing of delegated executions.
