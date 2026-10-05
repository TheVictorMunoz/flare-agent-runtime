# Release checklist

The gate list from the 2026-08-16 production-readiness audit, with current
status and where the evidence is. A NO here is a NO for release.

Reproduce the automated rows with `npm run verify` and the CI run on the release
commit. Rows marked "live" need network and are opt-in.

## Security

| Gate | Status | Evidence |
|---|---|---|
| FLARE-RT-001 XRPL fee/envelope bound | **YES** | `tests/attack/xrpl-envelope.test.ts`. Recorded PoC (`Fee: 1000000000`) reaches zero signer calls |
| FLARE-RT-002 grant lifecycle | **YES** | `tests/attack/grant-lifecycle.test.ts`. 513-grant PoC settles; fails closed instead of evicting |
| FLARE-RT-003 pre-policy SSRF | **YES** | `tests/x402-ssrf.test.ts`. Every case asserts the injected fetch was never called |
| FLARE-RT-004 secret redaction | **YES** | `tests/redact.test.ts`. Whole-record assertions, not per-field |
| FLARE-RT-005 archive bounds | **YES** | `tests/zip-limits.test.ts`. Archives built inline, not fixtured |
| Remediations adversarially re-tested | **YES** | `tests/attack/fix-bypass.test.ts`. Found and fixed three further bypasses |
| Independent third-party audit | **NO** | Not commissioned. Stated plainly in `SECURITY.md` and `README.md`; not claimed anywhere |

## Build, test and supply chain

| Gate | Status | Evidence |
|---|---|---|
| `npm ci --ignore-scripts` reproducible | **YES** | Every CI job installs this way |
| Format, lint, typecheck, test, build | **YES** | `npm run verify`, four-way Node 22/24 × Linux/Windows matrix |
| Coverage gate exists and is meaningful | **YES** | Measured before gated. Security core only: 84% statements, 78% branches, thresholds in `vitest.config.ts` |
| Documented test counts match the suite | **YES** | `npm run count:tests`, enforced in `verify` |
| Dependency audit | **YES** | `npm audit --audit-level=moderate`, zero advisories |
| License inventory current and permissive | **YES** | `LICENSES.md`, 120 production dependencies. CI fails if the file is stale |
| No install scripts in what a consumer installs | **YES** | `npm run check:install-scripts` |
| Package installs in a clean consumer | **YES** | CI packs, installs into an empty directory, resolves named exports and runs the CLI |
| CJS support declared or absent | **YES** | ESM only, declared in package metadata |
| Signed/provenance-backed package | **YES, once published** | `release.yml` publishes only from Actions with `--provenance`. Verify with `npm audit signatures` |
| SBOM | **YES** | CycloneDX generated in `release.yml`, attached to the GitHub release |
| Tag and version agree | **YES** | `release.yml` refuses to publish on a mismatch |

## Provenance

| Gate | Status | Evidence |
|---|---|---|
| Remote visibility and head verified | **YES** | `git ls-remote` and the GitHub API both resolve. The audit's 403/404 was its own sandbox |
| Canonical source clean, SHA reproducible | **YES** | Branch pushed; CI runs against the exact commit |
| Protected main, required CI, review | **Pending repo visibility** | Branch protection is unavailable on a private repo on the free plan. Enable on `main` when the repo is public |

## Live verification

| Gate | Status | Evidence |
|---|---|---|
| Coston2 read-only | **YES** | `LIVE_COSTON2_TESTS=true`, 5/5 |
| XRPL testnet read and prepare | **YES** | `LIVE_XRPL_TESTS=true`, 3/3, including a real autofill accepted by the new envelope policy |
| XRPL testnet signed execution | **YES** | `LIVE_XRPL_EXECUTE_TESTS=true`, 6/6. Self-funded from the faucet; moves only worthless testnet XRP |
| Flare mainnet read-only matrix | **YES** | `LIVE_FLARE_MAINNET_READ_TESTS=true`, 7/7. Chain id, registry, deployed bytecode, three FTSO feeds with bounded age |
| x402 conformance, no value | **YES** | `tests/x402-conformance.test.ts`, cross-validated against `@x402/core@2.22.0` schemas |
| Coston2 signed execution | **YES** | Re-run 2026-10-04 on `025dbde` with the repository's Coston2 test key: 8/8 (`LIVE_COSTON2_EXECUTE_TESTS=true npm run test:live`). The earlier NO was stale; `pre-trust-review.md` had it right (battle test T3) |
| Flare mainnet value test | **NO, by scope** | Requires separate explicit approval. Not required for release; it is a business decision, not a gate |

## Claims and documentation

| Gate | Status | Evidence |
|---|---|---|
| Integration claims reconciled | **YES** | Integration status table in `README.md`. FDC registry-aware only, FAssets mint and `0xFF` Smart Account instructions live on Coston2, FCC paused, PMW interface-only |
| Compatibility matrix | **YES** | `README.md` |
| Test counts and review history accurate | **YES** | Enforced by `count:tests`; history in `docs/b3-findings.md`, including the fix that introduced a defect |
| Troubleshooting | **YES** | `docs/troubleshooting.md` |
| Runbook, rollback, incident | **YES** | `docs/runbook.md` |
| Support and disclosure contact | **YES** | GitHub private vulnerability reporting, with stated response times, in `SECURITY.md` |
| Changelog and version policy | **YES** | `CHANGELOG.md`, including the promise that a security default cannot be loosened without a minor bump and an entry |

## Outstanding before publishing

**First, the battle test.** Before any of the three items below, the runtime has
to survive sustained adversarial and live use that the author never ran:
cross-process concurrency, policy fuzzing, fault injection on settlement and
broadcast, a soak, and a fourth pass at the signer boundary.
`docs/battle-test.md` is the self-contained brief for that work, written to be
handed to an independent agent. Its go/no-go list gates everything here.

Then three items, none of which code can close:

1. **Repository must be public.** npm provenance is only attestable from a
   public repository's Actions, and branch protection needs it on the free plan.
2. **npm authentication.** `NPM_TOKEN` in the `release` environment.
3. **Branch protection on `main`**, once public: require CI, disallow force
   push.

Then tag `v0.1.0` and let `release.yml` publish. Nothing is published from a
laptop.
