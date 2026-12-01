# Contributing

## Development setup

Requires Node 22.13 or newer, or Node 24.

```bash
git clone https://github.com/TheVictorMunoz/flare-agent-runtime.git
cd flare-agent-runtime
npm ci --ignore-scripts
npm run verify
```

`npm run verify` runs the platform check, format check, lint, typecheck, build,
tests with coverage, and the test-count check. All of it must pass before a pull
request is merged.

## Pull requests

- Branch from `main` and open a pull request against `main`. History is kept
  linear.
- Keep each pull request to one change.
- Add a test for every behaviour change. A change to the signer boundary, policy
  engine, spend accounting or reconciliation also needs a test in
  `tests/attack/` that fails without the change.
- If the test count changes, update the **Automated tests** row in `README.md`
  (`npm run count:tests` prints the figures).
- Add an entry to `CHANGELOG.md` for the next version. A change that loosens a default
  goes under **Security defaults**.
- Do not add dependencies without discussion in an issue first. Production
  dependencies must have a permissive license and no install scripts; CI checks
  both.

## Live tests

Live tests sign real transactions and are not run on pull requests. See the
Testing section of `README.md`. Never commit keys, seeds or API keys; use
environment variables.

## Security issues

Do not open a public issue. See [`SECURITY.md`](SECURITY.md).

## License

Contributions are accepted under the MIT license.
