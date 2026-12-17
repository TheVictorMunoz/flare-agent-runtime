# Release checklist

Steps and checks for publishing a release. Releases are published only by
`.github/workflows/release.yml` from a `v*` tag; nothing is published from a
local machine.

## Automated checks

Run on every pull request and push to `main` (`.github/workflows/ci.yml`):

| Check | Command or job |
|---|---|
| Clean install without lifecycle scripts | `npm ci --ignore-scripts` |
| Format, lint, typecheck, build | `npm run verify`, on Node 22 and 24, Linux and Windows |
| Tests with coverage thresholds | `npm run coverage`; thresholds in `vitest.config.ts` |
| Test counts in `README.md` match the suite | `npm run count:tests` |
| Signer-boundary attack suite | `vitest run tests/attack/` |
| Dependency audit | `npm audit --audit-level=moderate` |
| License inventory current | `npm run licenses`, then `git diff --exit-code LICENSES.md` |
| No install scripts in production dependencies | `npm run check:install-scripts` |
| Package installs into an empty project | `npm pack`, install, import named exports, run the CLI |
| Examples run offline | `examples/give-agent-10` |
| Live read-only checks (push to `main` only) | Coston2, XRPL testnet and Flare mainnet read suites |

The release workflow additionally checks that the tag matches
`package.json`, generates a CycloneDX SBOM, publishes with
`npm publish --provenance`, and attaches the SBOM to the GitHub release.

## Manual checks before tagging

1. The live signing suites pass on the release commit, or the changes since
   their last run do not touch the paths they cover:
   - `LIVE_COSTON2_EXECUTE_TESTS=true npm run test:live`
   - `LIVE_XRPL_EXECUTE_TESTS=true npm run test:live`
   - Flare mainnet and XRPL mainnet suites when signing, x402 or XRPL code
     changed (these spend real funds; see `docs/verification.md`).
2. `docs/verification.md` reflects the latest live runs.
3. `CHANGELOG.md` has an entry for the version, with a **Security defaults**
   section if any default changed.
4. `README.md` integration and limitation tables are current.

## Publishing

```bash
npm version <patch|minor> --no-git-tag-version
git commit -am "release: v<version>"
# merge to main through a pull request, then:
git tag v<version> <merge commit>
git push origin v<version>
```

Publishing uses npm trusted publishing, so there is no npm token. The package's
settings on npmjs.com must name a GitHub Actions trusted publisher: repository
`TheVictorMunoz/flare-agent-runtime`, workflow `release.yml`, environment
`release`, with `npm publish` allowed. The `release` environment accepts
deployments from `v*` tags.

## After publishing

```bash
mkdir /tmp/check && cd /tmp/check && npm init -y
npm install flare-agent-runtime@<version>
npm audit signatures
npx flare-agent --version
```

## Repository settings

- `main` is protected: required status checks, linear history, no force push.
- Tags matching `v*` are protected by a ruleset.
- Push protection for secrets and private vulnerability reporting are enabled.
