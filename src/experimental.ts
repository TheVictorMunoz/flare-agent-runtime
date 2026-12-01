/**
 * Experimental surface. Not covered by the compatibility promise in
 * `CHANGELOG.md`, and excluded from the integration claims in `README.md`.
 *
 * What is here is paused rather than abandoned: it compiles, it is tested
 * against fakes, and it is kept so that restarting costs a route table rather
 * than a rewrite. Nothing here has been verified end to end against the real
 * protocol, and a minor release may change or remove any of it.
 *
 * ## FCC (Flare Confidential Compute)
 *
 * Paused 2026-09-29 because FCC is still moving upstream. As of the 2026-09-09
 * survey: not deployed on Flare mainnet (activation is the constant
 * `FCC_FAR_FUTURE_REWARD_EPOCH`), contract source not public, no audit
 * published, `flare-specs` pre-audit and roughly two months behind the
 * implementation, and the cosigner authorization gate inert on both testnets.
 *
 * A live probe of two Flare-run Coston2 proxies on 2026-09-29 found the adapter's
 * assumed `GET /info` correct and its assumed `POST /invoke` absent (404 on both);
 * the invocation route is `POST /direct`, which answers 401 without credentials.
 * `DEFAULT_ROUTES` in `./fcc/adapter.js` is therefore known to be wrong and is
 * deliberately left as-is: it is evidence of what a guessed route table costs,
 * and correcting it is part of restarting this work rather than of pausing it.
 *
 * See `docs/fcc.md` and the I3 entry in `docs/reviews/pre-trust-review.md`.
 */

export { FccAdapter, createFccTool } from './fcc/adapter.js';
export type {
  FccAdapterOptions,
  FccExtensionInfo,
  FccInvocation,
  FccResult,
} from './fcc/adapter.js';
