# Delegated execution

A user authorizes an agent once, on chain. The agent then repeats a fixed set of
ERC-20 operations from the user's balance, without another user signature and
without the user's key.

**Status:** new, deployed and tested on Flare mainnet (transfers) and Coston2
(transfers and vault deposits), reviewed by the project
([`reviews/delegation/`](reviews/delegation/README.md)), not audited by an
independent firm. Do not use it with funds that matter until it has been.

## How it fits together

```
 user's wallet                     LoopDelegation contract
   approve(contract, budget)  -->    holds the grant: executor, token, operations,
   authorize(grant)           -->    per-execution cap, budget, expiry, interval
   revoke(grant)              -->         ^
                                          |  executeLoop(grantId, operation, amount, nonce)
 FAR, with its own executor key  ---------+
   policy -> reserve -> sign -> broadcast -> audit
```

- The tokens stay in the user's wallet until an operation runs. The contract
  keeps nothing from its own operations. It has no way to return tokens sent to
  it by mistake, so do not send it any.
- The executor supplies four numbers. It never supplies an address, a function
  or calldata, so there is nothing for malicious calldata to change.
- Two operations exist: `token.transferFrom(user, recipient, amount)` to a
  recipient fixed in the grant, and `vault.deposit(amount, user)` on an ERC-4626
  vault fixed in the grant. Vault shares can only go to the user, and never fewer
  per token than the rate the user signed.

## Two layers, and what each one protects

| | FAR policy (offchain) | LoopDelegation (onchain) |
|---|---|---|
| Set by | The operator who runs the agent | The user, when authorizing |
| Enforced by | The FAR process | Every node that executes the transaction |
| Protects | The operator and user from a wrong or manipulated model | The user from everyone else, including a compromised FAR |
| If the FAR host or executor key is stolen | Gives no protection | Still holds |
| Limits | Per action, daily and total; USD; rate; approvals; allowlists | Per execution, total budget, interval, start, expiry, operations |
| Can be changed by | Editing the policy file | Nobody. The user can only revoke, and make a new grant |

FAR policy can be tighter than the grant, never looser: an execution needs both
to agree. Do not describe FAR policy to users as their protection. The grant is.

## Use it

`LoopDelegation` has one address on every network, `LOOP_DELEGATION_ADDRESS`. It
is derived from the contract's creation code, so nothing else can be deployed
there. If it has no code yet on your network, anyone can send the transaction
from `runtime.delegations.prepareDeployment()` once. List it in the operator's
policy:

```yaml
networks: [coston2]
contracts:
  default: deny
  allow:
    - address: "<LoopDelegation address>"
      methods: ["executeLoop(bytes32,uint256,uint256,uint256)"]
    # Each vault the agent may deposit into, with the function the contract calls:
    - address: "<vault address>"
      methods: ["deposit(uint256,address)"]
```

**1. The user authorizes.** FAR builds the two transactions; the user's own
wallet signs them.

```ts
const { grantId, transactions } = await runtime.delegations.prepareAuthorization({
  contract: loop,
  user,                                        // the user's address
  executor: await runtime.wallet.evmAddress(), // the agent's address
  token,
  budget: '50000000',                          // base units, the most it can ever move
  maxPerExecution: '10000000',
  expiresAt: Math.floor(Date.now() / 1000) + 30 * 86_400,
  minIntervalSeconds: 86_400,
  operations: [{ kind: 'vault_deposit', vault }],
});
for (const tx of transactions) await userWallet.sendTransaction(tx);
```

**2. The agent executes**, as often as the grant allows:

```ts
const action = await runtime.delegations.prepareExecution({
  contract: loop, grantId, operationIndex: 0, amount: '10000000',
});
await runtime.execute(action);
```

`runtime.execute` is the same call every other action uses. Over MCP the agent
uses `delegation_get_grant` and `delegation_execute`.

**3. The user revokes**, at any time:

```ts
const revocation = runtime.delegations.prepareRevocation({
  contract: loop, grantId, clearAllowanceOf: token,
});
for (const tx of revocation) await userWallet.sendTransaction(tx);
```

Full runnable version, on Coston2: `examples/delegated-loop/index.ts`.

```bash
USER_PRIVATE_KEY=0x... npm run example:delegated-loop
```

## What the contract enforces

Checked on every `executeLoop`, with no FAR code involved:

| Rule | Error |
|---|---|
| Caller is the grant's executor | `NotExecutor` |
| Not revoked | `GrantRevoked` |
| Started, and not expired | `GrantNotStarted`, `GrantExpired` |
| Nonce is the grant's next nonce; each works once | `BadNonce` |
| Minimum interval has passed | `TooSoon` |
| Operation is one the user listed | `InvalidOperation` |
| Amount is above zero and within the per-execution cap | `AmountOutOfBounds` |
| Amount is within the remaining budget | `BudgetExceeded` |
| The user is debited exactly the amount, and a vault took all of it | `UnexpectedTokenMovement` |
| A vault deposit gave the user at least the signed shares per token | `TooFewShares` |

Fixed when the grant is created: the executor is never the user and never a
transfer recipient; the budget and expiry (366 days at most) are always set;
there are at most 8 operations. The contract has no admin, pause or upgrade.

## What FAR adds

- The action (`delegated_execute`) is rebuilt from the calldata that will be
  signed and from the grant read on chain. A field that disagrees is refused.
- The grant is read again immediately before policy runs. If it cannot be read,
  or the contract is not the build shipped in this package at its fixed address,
  the action is denied, whatever the simulation settings say.
- The delegation contract must be listed in `contracts.allow`, even with
  `contracts.default: allow`. Vaults follow the ordinary contract rules,
  recipients the recipient rules, and tokens the asset rules.
- The user's tokens count against the operator's `spending` limits, summed over
  all users. Anyone can create a grant that names your executor, over any token,
  so list tokens in `assets.allowed` by address: a worthless token can call
  itself USDC and use up a limit.
- The same calldata under any other action type is refused, so it cannot skip
  these checks.

To use another deployment or a modified contract, pass
`delegation: { trustedContracts: [{ address, codeHash }] }` to
`createFlareAgentRuntime`. `codeHash` is keccak256 of the deployed runtime code.
A matching hash is not enough on its own: a constructor can write a forged grant
into storage and still leave the genuine code behind. List only a contract whose
creation transaction you know. `prepareAuthorization` makes the same check,
because the user is about to give that address an allowance.

## What still has to be trusted

- **The contract.** It is a reference implementation with no outside audit. It
  uses OpenZeppelin's `SafeERC20` and `ReentrancyGuard`; the rest is new code.
- **A stolen executor key can use the whole remaining grant.** It can only run
  the listed operations, at the allowed pace, but it chooses when and how much.
  With `minIntervalSeconds: 0` it can spend the whole budget at once. Set the
  interval, cap and expiry to what you would accept losing to the listed
  recipients.
- **The recipients.** If a listed recipient works with a thief, transfers to it
  are a loss. A recipient that is a contract can be a loss with nobody colluding:
  anyone can collect a plain transfer into many pools, vaults and routers, the
  executor included. `prepareAuthorization` refuses a recipient that has code
  unless you pass `allowContractRecipient: true`, which is meant for smart
  wallets.
- **The vault.** The executor chooses when to deposit and how much, so it could
  move a thin vault's share price first and keep the difference. The signed
  `minSharesPerAsset` limits that. By default it is 95% of the vault's rate at
  authorization, so up to 5% of each deposit can still be lost this way, and more
  if the vault's true price falls later. The default trusts the vault's rate at
  that moment; compare it with a rate you know before the user signs. An empty or
  very coarse vault has no rate to trust, so you must state one. Deposits stop with `TooFewShares` once the share price
  has risen more than the margin, which a stranger can cause in a small vault by
  donating to it. No funds are lost, and the user signs a new grant. A vault
  that is malicious or upgraded later can still keep the deposit: the shares can
  be worth nothing. Vaults without a standard ERC-4626 `asset()` are refused.
- **The token.** A token that debits more or less than asked, as some rebasing
  tokens do by rounding, is refused. A fee on
  transfer is accepted for transfers (the recipient gets less) and refused for
  vault deposits. An upgradeable token can change its behaviour later.
- **The screen the user signs on.** The limits are only what the user agreed to.
  Show the executor, token, budget, cap, interval, expiry, recipients, vaults and
  share rate in plain words before asking for the signature. `description` on the
  second transaction states all of them, in base units.
- **The RPC endpoint**, for FAR's own checks. A lying node can make FAR refuse a
  good execution or sign one the contract then rejects. It cannot make the
  contract accept one.
- **Revocation takes effect when it is mined.** An execution included first
  still counts.

## Limits of this version

- **Authorization is two transactions** (`approve`, then `authorize`), sent by
  the user. There is no permit or gasless version.
- **The allowance is shared by all of a user's grants on one token.** `approve`
  replaces it, so `prepareAuthorization` refuses when one already exists until
  you pass the total as `allowance`. Revoking one grant leaves the allowance;
  `clearAllowanceOf` removes it and stops every grant on that token.
- **Run one execution at a time per executor key.** Two sent together take the
  same account nonce and the node refuses one. No money moves twice, but the
  refused one stays `submitted` in the ledger and counts against your limits for
  its window, because the runtime cannot prove it will never be mined.
- **Give each recurring run an `idempotencyKey`** (for example `rent-2026-12`).
  Each execution uses a new grant nonce, so a retry without a key after the first
  one was mined is a second execution. With the key it is refused.
- **The executor pays gas** and needs FLR or C2FLR.
- **Check `status`, not only that `execute` returned.** A transaction that was mined
  and reverted resolves with `status: 'failed'`. Two executions signed for
  the same grant nonce end this way: the chain accepts one and reverts the other.
- **An approval is bound to one grant nonce.** If another execution runs first,
  request a new approval.
- **No ERC-4337 or ERC-7579 session keys.** The v0.6, v0.7 and v0.8 EntryPoint
  addresses have code on Flare and Coston2, and the Smart Sessions module
  (`0x00000000002B0eCfbD0496EE71e01257dA0E37DE`) has none on either (checked
  2026-12-17). `DelegationMechanism` is the interface a second mechanism would
  implement for reading a grant and encoding an execution. A session key signs a
  UserOperation, not a transaction, so it would also need its own checked
  signing method in `AgentWallet`. Neither is written.

## Tests

| File | Covers |
|---|---|
| `tests/attack/delegation-onchain.test.ts` | A compromised executor key against the contract on a local EVM, with no FAR code in the path |
| `tests/attack/delegation-policy.test.ts` | Hand-built actions that try to make policy read one thing and sign another |
| `tests/delegation.test.ts` | The whole FAR pipeline on a local EVM |
| `tests/delegation-artifact.test.ts` | The shipped bytecode is what the source compiles to |
| `tests/live/delegation-coston2.test.ts` | The same on Coston2; results in [`verification.md`](verification.md) |

The local EVM is `anvil`, installed from npm as a development dependency.
