/**
 * Evidence verification.
 *
 * Reports exactly which checks ran and what each one established. It does not
 * collapse them into a single reassuring boolean without saying what that
 * boolean covers.
 *
 * What a passing result means: the served `evidence.zip` hashes to the value the
 * receipt reports, every file in the archive is listed in the manifest with a
 * SHA-256 and size that match its bytes, the manifest carries an Ed25519
 * signature that verifies against the key included in the archive, and that
 * same hash is the value committed by an `EvidenceAnchored` event emitted by
 * the pinned EvidenceAnchor contract on Flare mainnet (chain 14). When the
 * caller names the payment transaction, the signed bundle must record that
 * transaction too.
 *
 * What it does not mean: that any statement inside the bundle is true, that the
 * payer was authorised, that the signing key belongs to who you think it does,
 * or that anything satisfies an accounting, tax or regulatory requirement.
 */

import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { createPublicClient, decodeEventLog, http, parseAbi, type PublicClient } from 'viem';
import type { Logger } from '../core/logger.js';
import { trimTrailingSlashes } from '../core/url-policy.js';
import type { Address, Hex } from '../core/types.js';
import { FLARE_NETWORKS } from '../flare/chains.js';
import type { ProofRailsClient } from './client.js';
import { readBoundedBody, readBoundedJson } from './http.js';
import type {
  EvidenceCheck,
  EvidenceManifest,
  EvidenceVerification,
  ProofRailsReceipt,
  VerifyReceiptOptions,
} from './types.js';
import { readZip, type ZipLimits } from './zip.js';

export const EVIDENCE_ANCHOR_ABI = parseAbi([
  'event EvidenceAnchored(bytes32 bundleHash, address indexed sender, uint256 ts)',
  'function anchorEvidence(bytes32 bundleHash)',
]);

/**
 * The ProofRails EvidenceAnchor contract, pinned.
 *
 * The anchor check is the one check a hostile ProofRails response cannot fake,
 * and only because the contract and chain it reads are fixed here. Taking
 * either from remote JSON would let whoever controls that JSON name their own
 * contract on their own chain behind their own RPC. Value published in the
 * ProofRails registry on 2026-08-10 and re-read on 2026-12-01.
 */
export const EVIDENCE_ANCHOR_ADDRESS: Address = '0x235f83a74fc9D759D648eC533d2c06712F3Ca5EA';
/** Flare mainnet. */
export const EVIDENCE_ANCHOR_CHAIN_ID = 14;

/**
 * ProofRails contract registry. Read only to cross-check the pinned address: if
 * it lists a different EvidenceAnchor for chain 14 the anchor check fails, and
 * the runtime never follows it.
 */
export const PROOFRAILS_CONTRACTS_URL = 'https://docs.proofrails.com/contracts.json';
/** @deprecated The anchor is pinned, not a fallback. Use `EVIDENCE_ANCHOR_ADDRESS`. */
export const FALLBACK_EVIDENCE_ANCHOR: Address = EVIDENCE_ANCHOR_ADDRESS;
/** @deprecated Use `EVIDENCE_ANCHOR_CHAIN_ID`. */
export const FALLBACK_ANCHOR_CHAIN_ID = EVIDENCE_ANCHOR_CHAIN_ID;

/** The registry is a short JSON document; 64 KiB is generous. */
const MAX_REGISTRY_BYTES = 64 * 1024;

/** Archive members that describe the bundle rather than belong to it. */
const BUNDLE_CONTROL_FILES = new Set(['manifest.json', 'manifest.sig', 'public_key.pem']);

const HASH_PATTERN = /^(0x)?[0-9a-fA-F]{64}$/;

interface ContractsRegistry {
  networks?: {
    name?: string;
    chain_id?: number;
    contracts?: { evidence_anchor?: { address?: string } };
  }[];
}

/** What the published registry says relative to the pinned anchor. */
export interface RegistryCrossCheck {
  status: 'match' | 'mismatch' | 'absent' | 'unavailable';
  /** The address the registry lists for chain 14, when it lists one. */
  address?: string;
  detail: string;
}

export interface AnchorContract {
  address: Address;
  chainId: number;
  rpcUrl: string;
  source: 'pinned';
  registry: RegistryCrossCheck;
}

export interface VerifyEvidenceOptions {
  /** Skip the on-chain step, e.g. when offline. Reported as `skipped`. */
  skipOnchain?: boolean;
  /**
   * Flare mainnet RPC for the anchor check. Defaults to the public Flare RPC.
   * Whatever it is, it must report chain 14 or the check fails.
   */
  anchorRpcUrl?: string;
  fetchImpl?: typeof fetch;
  publicClient?: PublicClient;
  logger?: Logger;
  /**
   * Bounds on the evidence bundle. The URL comes from a receipt, so the bytes
   * behind it are not the runtime's to trust: an unbounded download and an
   * unbounded inflate are both denial of service on the verifier
   * (FLARE-RT-005). Defaults are far above any real ProofRails bundle.
   */
  maxBundleBytes?: number;
  bundleTimeoutMs?: number;
  zipLimits?: ZipLimits;
}

/** 16 MiB. A real evidence bundle is orders of magnitude smaller. */
const DEFAULT_MAX_BUNDLE_BYTES = 16 * 1024 * 1024;

/** The archive contents and parsed manifest, for the checks that read them. */
interface OpenedBundle {
  files: Map<string, Buffer>;
  manifest?: EvidenceManifest;
}

function sha256Buffer(buffer: Buffer): string {
  return `0x${createHash('sha256').update(buffer).digest('hex')}`;
}

/** DER prefix of an SPKI Ed25519 public key; the 32 raw key bytes follow it. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * Read the bundle's public key as Ed25519.
 *
 * Accepts a standard SPKI PEM, and the form the hosted ProofRails service
 * writes: a bare 32-byte key, base64, under `BEGIN ED25519 PUBLIC KEY`, which
 * OpenSSL does not parse. Any key that is not Ed25519 is refused, so the check
 * cannot be satisfied by a key of a different algorithm.
 */
function parseEd25519PublicKey(pem: string): KeyObject {
  const raw =
    /-----BEGIN ED25519 PUBLIC KEY-----([A-Za-z0-9+/=\s]+)-----END ED25519 PUBLIC KEY-----/.exec(
      pem,
    );
  let key: KeyObject;
  if (raw?.[1]) {
    const bytes = Buffer.from(raw[1].replace(/\s/g, ''), 'base64');
    if (bytes.length !== 32) {
      throw new Error(`ED25519 PUBLIC KEY block holds ${bytes.length} bytes, expected 32`);
    }
    key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]),
      format: 'der',
      type: 'spki',
    });
  } else {
    key = createPublicKey(pem);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`public_key.pem is ${String(key.asymmetricKeyType)}, expected ed25519`);
  }
  return key;
}

function normalizeHash(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const text = value.startsWith('0x') ? value.slice(2) : value;
  return `0x${text.toLowerCase()}`;
}

/**
 * Resolve a receipt-supplied artifact URL.
 *
 * The deployed API returns `bundle_url` and `xml_url` as paths relative to the
 * service root (`/files/<id>/evidence.zip`), while the documentation shows them
 * absolute. Observed against a live receipt on 2026-08-10. Passing a relative
 * path to `fetch` throws, so resolve it against the API base and accept either
 * form.
 */
export function resolveArtifactUrl(url: string, baseUrl: string): string {
  return /^https?:\/\//i.test(url)
    ? url
    : new URL(url, `${trimTrailingSlashes(baseUrl)}/`).toString();
}

/** True when `url` has the same scheme, host and port as `baseUrl`. */
export function sameOrigin(url: string, baseUrl: string): boolean {
  try {
    return new URL(url).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

export class EvidenceVerifier {
  constructor(
    private readonly proofrails: ProofRailsClient,
    private readonly options: VerifyEvidenceOptions = {},
  ) {}

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private get maxBundleBytes(): number {
    return this.options.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  }

  private get bundleTimeoutMs(): number {
    return this.options.bundleTimeoutMs ?? 60_000;
  }

  /**
   * The EvidenceAnchor contract and the RPC used to read it.
   *
   * Address and chain are pinned. The RPC is the caller's `anchorRpcUrl` or the
   * public Flare mainnet RPC; nothing remote chooses it. The registry is read
   * only to report whether it agrees with the pinned address.
   */
  async resolveAnchorContract(): Promise<AnchorContract> {
    return {
      address: EVIDENCE_ANCHOR_ADDRESS,
      chainId: EVIDENCE_ANCHOR_CHAIN_ID,
      rpcUrl: this.options.anchorRpcUrl ?? FLARE_NETWORKS.flare.defaultRpcUrl,
      source: 'pinned',
      registry: await this.crossCheckRegistry(),
    };
  }

  /** Compare the published registry's chain-14 EvidenceAnchor to the pinned one. */
  private async crossCheckRegistry(): Promise<RegistryCrossCheck> {
    let registry: ContractsRegistry;
    try {
      const response = await this.fetchImpl(PROOFRAILS_CONTRACTS_URL, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        return {
          status: 'unavailable',
          detail: `registry returned HTTP ${response.status}`,
        };
      }
      registry = await readBoundedJson<ContractsRegistry>(
        response,
        MAX_REGISTRY_BYTES,
        'Contract registry',
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger?.warn('could not fetch the ProofRails contract registry', {
        error: message,
      });
      return { status: 'unavailable', detail: `registry unreadable: ${message}` };
    }

    const networks = Array.isArray(registry?.networks) ? registry.networks : [];
    const listed = networks
      .filter((network) => network?.chain_id === EVIDENCE_ANCHOR_CHAIN_ID)
      .map((network) => network.contracts?.evidence_anchor?.address)
      .filter((address): address is string => typeof address === 'string');
    if (listed.length === 0) {
      return {
        status: 'absent',
        detail: `registry lists no EvidenceAnchor for chain ${EVIDENCE_ANCHOR_CHAIN_ID}`,
      };
    }
    const different = listed.find(
      (address) => address.toLowerCase() !== EVIDENCE_ANCHOR_ADDRESS.toLowerCase(),
    );
    if (different) {
      return {
        status: 'mismatch',
        address: different,
        detail: `registry lists ${different} for chain ${EVIDENCE_ANCHOR_CHAIN_ID}, not the pinned ${EVIDENCE_ANCHOR_ADDRESS}`,
      };
    }
    return {
      status: 'match',
      address: listed[0] as string,
      detail: 'registry agrees with the pinned address',
    };
  }

  /**
   * Verify a receipt end to end.
   *
   * Every check that cannot run because its input is missing is reported as
   * `skipped` rather than silently omitted, and a skipped check never counts
   * toward a passing verdict.
   */
  async verifyReceipt(
    receiptId: string,
    verifyOptions: VerifyReceiptOptions = {},
  ): Promise<EvidenceVerification> {
    const checks: EvidenceCheck[] = [];
    const expectPayment = verifyOptions.expectedTransactionHash !== undefined;
    let receipt: ProofRailsReceipt;
    try {
      receipt = await this.proofrails.getReceipt(receiptId);
      checks.push({
        name: 'receipt_retrieved',
        result: 'pass',
        detail: `Receipt ${receiptId} retrieved with status ${receipt.status}`,
      });
    } catch (error) {
      checks.push({
        name: 'receipt_retrieved',
        result: 'fail',
        detail: `Could not retrieve receipt: ${error instanceof Error ? error.message : String(error)}`,
      });
      return this.finish(receiptId, checks, {}, expectPayment);
    }

    if (receipt.status !== 'anchored') {
      checks.push({
        name: 'receipt_anchored',
        result: 'fail',
        detail: `Receipt status is ${receipt.status}. A hosted receipt is complete only at "anchored".`,
      });
      return this.finish(
        receiptId,
        checks,
        {
          bundleHash: normalizeHash(receipt.bundle_hash),
          flareTxId: receipt.flare_txid ?? undefined,
        },
        expectPayment,
      );
    }
    checks.push({
      name: 'receipt_anchored',
      result: 'pass',
      detail: 'Receipt reports the anchored state',
    });

    const bundleUrl = receipt.bundle_url
      ? resolveArtifactUrl(receipt.bundle_url, this.proofrails.baseUrl)
      : undefined;
    const reportedHash = normalizeHash(receipt.bundle_hash);
    let bundle: Buffer | undefined;
    let computedHash: string | undefined;

    if (!bundleUrl) {
      checks.push({
        name: 'bundle_downloaded',
        result: 'skipped',
        detail: 'Receipt did not include a bundle_url',
      });
    } else if (!sameOrigin(bundleUrl, this.proofrails.baseUrl)) {
      // The receipt is remote data. Fetching an arbitrary absolute URL from it
      // would let the service (or anyone who controls its responses) point the
      // verifier at an internal address, so only the API origin is accepted.
      checks.push({
        name: 'bundle_downloaded',
        result: 'fail',
        detail: `Refusing to download the evidence bundle from ${bundleUrl}: it is not on the ProofRails API origin ${new URL(this.proofrails.baseUrl).origin}`,
      });
    } else {
      try {
        // A redirect could leave the API origin, so none is followed.
        const response = await this.fetchImpl(bundleUrl, {
          redirect: 'error',
          signal: AbortSignal.timeout(this.bundleTimeoutMs),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        bundle = await readBoundedBody(response, this.maxBundleBytes, 'Bundle');
        computedHash = sha256Buffer(bundle);
        checks.push({
          name: 'bundle_downloaded',
          result: 'pass',
          detail: `Downloaded ${bundle.length} bytes from ${bundleUrl}`,
        });
      } catch (error) {
        checks.push({
          name: 'bundle_downloaded',
          result: 'fail',
          detail: `Could not download the evidence bundle: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }

    if (computedHash && reportedHash) {
      checks.push({
        name: 'bundle_hash_matches_receipt',
        result: computedHash === reportedHash ? 'pass' : 'fail',
        detail:
          computedHash === reportedHash
            ? `SHA-256 of the served evidence.zip equals the receipt bundle_hash (${computedHash})`
            : `SHA-256 of the served evidence.zip is ${computedHash} but the receipt reports ${reportedHash}`,
      });
    } else {
      checks.push({
        name: 'bundle_hash_matches_receipt',
        result: 'skipped',
        detail: 'Bundle bytes or receipt bundle_hash were unavailable',
      });
    }

    let opened: OpenedBundle | undefined;
    if (bundle) {
      opened = this.checkManifest(bundle, checks);
    } else {
      checks.push({
        name: 'manifest_inventory',
        result: 'skipped',
        detail: 'Bundle bytes were unavailable',
      });
      checks.push({
        name: 'manifest_signature',
        result: 'skipped',
        detail: 'Bundle bytes were unavailable',
      });
    }

    this.checkBundleReceiptId(receiptId, opened, checks);
    this.checkPaymentBinding(verifyOptions.expectedTransactionHash, opened, checks);

    if (this.options.skipOnchain) {
      checks.push({
        name: 'onchain_anchor',
        result: 'skipped',
        detail: 'On-chain verification was disabled by the caller',
      });
    } else {
      await this.checkAnchor(receipt, computedHash ?? reportedHash, checks);
    }

    return this.finish(
      receiptId,
      checks,
      {
        bundleHash: computedHash ?? reportedHash,
        flareTxId: receipt.flare_txid ?? undefined,
        anchoredAt: receipt.anchored_at ?? undefined,
      },
      expectPayment,
    );
  }

  /**
   * Check the manifest inventory in both directions, then the signature.
   *
   * Every manifest entry must name a file in the archive and declare both its
   * SHA-256 and its size, and both must match. Every archive file other than
   * the manifest, its signature and the public key must be listed. Anything
   * less would let a bundle carry content the manifest (and so the signature)
   * never covered.
   */
  private checkManifest(bundle: Buffer, checks: EvidenceCheck[]): OpenedBundle | undefined {
    let files: Map<string, Buffer>;
    try {
      files = this.options.zipLimits ? readZip(bundle, this.options.zipLimits) : readZip(bundle);
    } catch (error) {
      checks.push({
        name: 'manifest_inventory',
        result: 'fail',
        detail: `Could not read the evidence archive: ${error instanceof Error ? error.message : String(error)}`,
      });
      checks.push({ name: 'manifest_signature', result: 'skipped', detail: 'Archive unreadable' });
      return undefined;
    }

    const manifestBytes = files.get('manifest.json');
    if (!manifestBytes) {
      checks.push({
        name: 'manifest_inventory',
        result: 'fail',
        detail: 'Archive does not contain manifest.json',
      });
      checks.push({ name: 'manifest_signature', result: 'skipped', detail: 'No manifest present' });
      return { files };
    }

    let manifest: EvidenceManifest;
    try {
      manifest = JSON.parse(manifestBytes.toString('utf8')) as EvidenceManifest;
      if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('not a JSON object');
      }
    } catch (error) {
      checks.push({
        name: 'manifest_inventory',
        result: 'fail',
        detail: `manifest.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
      checks.push({
        name: 'manifest_signature',
        result: 'skipped',
        detail: 'Manifest unparseable',
      });
      return { files };
    }

    const entries = Array.isArray(manifest.files) ? manifest.files : [];
    const problems: string[] = [];
    if (entries.length === 0) {
      problems.push('manifest.json declares no file inventory');
    }
    const listed = new Set<string>();
    for (const entry of entries) {
      const name = entry?.name ?? entry?.path;
      if (typeof name !== 'string' || name.length === 0) {
        problems.push('an inventory entry has no file name');
        continue;
      }
      if (listed.has(name)) {
        problems.push(`${name} is listed in the manifest more than once`);
        continue;
      }
      listed.add(name);
      const bytes = files.get(name);
      if (!bytes) {
        problems.push(`${name} is listed in the manifest but missing from the archive`);
        continue;
      }
      const rawHash = entry.sha256 ?? entry.hash;
      if (typeof rawHash !== 'string' || !HASH_PATTERN.test(rawHash)) {
        problems.push(`${name} has no SHA-256 in the manifest`);
      } else if (sha256Buffer(bytes) !== normalizeHash(rawHash)) {
        problems.push(`${name} does not match its declared SHA-256`);
      }
      const declaredSize = entry.size ?? entry.bytes;
      if (typeof declaredSize !== 'number' || !Number.isSafeInteger(declaredSize)) {
        problems.push(`${name} has no size in the manifest`);
      } else if (bytes.length !== declaredSize) {
        problems.push(`${name} is ${bytes.length} bytes but the manifest declares ${declaredSize}`);
      }
    }
    for (const name of files.keys()) {
      if (!BUNDLE_CONTROL_FILES.has(name) && !listed.has(name)) {
        problems.push(`${name} is in the archive but not listed in the manifest`);
      }
    }
    checks.push({
      name: 'manifest_inventory',
      result: problems.length === 0 ? 'pass' : 'fail',
      detail:
        problems.length === 0
          ? `All ${entries.length} manifest entries match the archive contents by hash and size, and every archive file is listed`
          : problems.join('; '),
    });

    const signature = files.get('manifest.sig');
    const publicKeyPem = files.get('public_key.pem');
    if (!signature || !publicKeyPem) {
      // An unsigned bundle is not a verified one. This used to be `skipped`,
      // which left `verified: true` standing beside a scope statement claiming
      // the bundled key had signed the manifest.
      checks.push({
        name: 'manifest_signature',
        result: 'fail',
        detail:
          'Archive does not contain both manifest.sig and public_key.pem, so the manifest is unsigned',
      });
      return { files, manifest };
    }

    try {
      const key = parseEd25519PublicKey(publicKeyPem.toString('utf8'));
      const ok = cryptoVerify(null, manifestBytes, key, signature);
      checks.push({
        name: 'manifest_signature',
        result: ok ? 'pass' : 'fail',
        detail: ok
          ? 'manifest.sig is a valid Ed25519 signature over manifest.json under the key included in the bundle. This establishes that the bundled key signed the manifest; it does not establish who controls that key.'
          : 'manifest.sig did not verify against public_key.pem',
      });
    } catch (error) {
      checks.push({
        name: 'manifest_signature',
        result: 'fail',
        detail: `Signature verification errored: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    return { files, manifest };
  }

  /** Parse a JSON file from the bundle, or undefined if absent or malformed. */
  private bundleJson(opened: OpenedBundle, name: string): Record<string, unknown> | undefined {
    const bytes = opened.files.get(name);
    if (!bytes) return undefined;
    try {
      const value: unknown = JSON.parse(bytes.toString('utf8'));
      return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The bundle must describe this receipt.
   *
   * The hosted service records the receipt id in `manifest.json`
   * (`receipt_id`) and in `receipt.json` (`id`). A server that answered one
   * receipt id with another receipt's anchored bundle would otherwise pass every
   * other check.
   */
  private checkBundleReceiptId(
    receiptId: string,
    opened: OpenedBundle | undefined,
    checks: EvidenceCheck[],
  ): void {
    if (!opened) {
      checks.push({
        name: 'bundle_receipt_id',
        result: 'skipped',
        detail: 'Bundle contents were unavailable',
      });
      return;
    }
    const claims: [string, unknown][] = [];
    if (opened.manifest && 'receipt_id' in opened.manifest) {
      claims.push(['manifest.json receipt_id', opened.manifest['receipt_id']]);
    }
    const receiptJson = this.bundleJson(opened, 'receipt.json');
    if (receiptJson && 'id' in receiptJson) claims.push(['receipt.json id', receiptJson['id']]);

    if (claims.length === 0) {
      checks.push({
        name: 'bundle_receipt_id',
        result: 'skipped',
        detail: 'The bundle does not state which receipt it belongs to',
      });
      return;
    }
    const wrong = claims.filter(([, value]) => value !== receiptId);
    checks.push({
      name: 'bundle_receipt_id',
      result: wrong.length === 0 ? 'pass' : 'fail',
      detail:
        wrong.length === 0
          ? `The bundle names receipt ${receiptId} (${claims.map(([where]) => where).join(', ')})`
          : wrong
              .map(([where, value]) => `${where} is ${JSON.stringify(value)}, not ${receiptId}`)
              .join('; '),
    });
  }

  /**
   * The bundle must record the payment the caller made.
   *
   * A receipt id arrives in the paid server's own response, so on its own it
   * proves nothing about which payment it records. The bundle's `receipt.json`
   * and `tip.json` carry the settlement transaction (`tip_tx_hash`), covered by
   * the manifest hashes, the signature and the on-chain anchor.
   */
  private checkPaymentBinding(
    expected: string | undefined,
    opened: OpenedBundle | undefined,
    checks: EvidenceCheck[],
  ): void {
    if (expected === undefined) {
      checks.push({
        name: 'receipt_matches_payment',
        result: 'skipped',
        detail:
          'No expected payment transaction was supplied, so this receipt was not checked against a specific payment',
      });
      return;
    }
    if (!HASH_PATTERN.test(expected)) {
      checks.push({
        name: 'receipt_matches_payment',
        result: 'fail',
        detail: `expectedTransactionHash is not a transaction hash: ${expected.slice(0, 80)}`,
      });
      return;
    }
    if (!opened) {
      checks.push({
        name: 'receipt_matches_payment',
        result: 'fail',
        detail: 'Bundle contents were unavailable, so the payment binding could not be established',
      });
      return;
    }
    const want = normalizeHash(expected);
    const recorded: [string, unknown][] = [];
    for (const file of ['receipt.json', 'tip.json']) {
      const parsed = this.bundleJson(opened, file);
      if (parsed && 'tip_tx_hash' in parsed) recorded.push([file, parsed['tip_tx_hash']]);
    }
    if (recorded.length === 0) {
      checks.push({
        name: 'receipt_matches_payment',
        result: 'fail',
        detail: 'The bundle records no tip_tx_hash, so it cannot be tied to the payment',
      });
      return;
    }
    const wrong = recorded.filter(
      ([, value]) =>
        typeof value !== 'string' || !HASH_PATTERN.test(value) || normalizeHash(value) !== want,
    );
    checks.push({
      name: 'receipt_matches_payment',
      result: wrong.length === 0 ? 'pass' : 'fail',
      detail:
        wrong.length === 0
          ? `The bundle records payment transaction ${want} (${recorded.map(([file]) => file).join(', ')})`
          : wrong
              .map(([file, value]) => `${file} records ${JSON.stringify(value)}, not ${want}`)
              .join('; '),
    });
  }

  /**
   * Find the EvidenceAnchored event for this bundle on Flare mainnet.
   *
   * The event must come from the pinned contract, in a successful transaction,
   * read through an RPC that reports chain 14, and commit exactly the bundle
   * hash.
   */
  private async checkAnchor(
    receipt: ProofRailsReceipt,
    expectedHash: string | undefined,
    checks: EvidenceCheck[],
  ): Promise<void> {
    if (!receipt.flare_txid) {
      checks.push({
        name: 'onchain_anchor',
        result: 'skipped',
        detail: 'Receipt did not include flare_txid',
      });
      return;
    }
    if (!expectedHash) {
      checks.push({
        name: 'onchain_anchor',
        result: 'skipped',
        detail: 'No bundle hash was available to compare against the on-chain commitment',
      });
      return;
    }

    // The hosted service sends the hash without a 0x prefix, which an RPC
    // rejects. Normalize a well-formed hash; refuse anything else unsent.
    const txHash = HASH_PATTERN.test(receipt.flare_txid)
      ? (normalizeHash(receipt.flare_txid) as Hex)
      : undefined;
    if (!txHash) {
      checks.push({
        name: 'onchain_anchor',
        result: 'fail',
        detail: `Receipt flare_txid is not a transaction hash: ${receipt.flare_txid.slice(0, 80)}`,
      });
      return;
    }

    try {
      const anchor = await this.resolveAnchorContract();
      if (anchor.registry.status === 'mismatch') {
        checks.push({
          name: 'onchain_anchor',
          result: 'fail',
          detail: `The ProofRails registry lists EvidenceAnchor ${anchor.registry.address ?? 'unknown'} for chain ${anchor.chainId}, but this runtime pins ${anchor.address}. The registry is not followed; confirm the new contract and update the runtime before trusting anchors from it.`,
        });
        return;
      }

      const client =
        this.options.publicClient ??
        (createPublicClient({ transport: http(anchor.rpcUrl) }) as PublicClient);

      const rpcChainId = await client.getChainId();
      if (rpcChainId !== anchor.chainId) {
        checks.push({
          name: 'onchain_anchor',
          result: 'fail',
          detail: `The anchor RPC reports chain ${rpcChainId}, not Flare mainnet (chain ${anchor.chainId}); its receipts are not evidence of a Flare anchor`,
        });
        return;
      }

      const txReceipt = await client.getTransactionReceipt({ hash: txHash });
      if (txReceipt.status !== 'success') {
        checks.push({
          name: 'onchain_anchor',
          result: 'fail',
          detail: `Anchor transaction ${txHash} did not succeed (status ${String(txReceipt.status)})`,
        });
        return;
      }

      const committed = txReceipt.logs
        .filter((log) => log.address.toLowerCase() === anchor.address.toLowerCase())
        .map((log) => {
          try {
            return decodeEventLog({
              abi: EVIDENCE_ANCHOR_ABI,
              data: log.data,
              topics: log.topics,
            });
          } catch {
            return undefined;
          }
        })
        .filter((event) => event?.eventName === 'EvidenceAnchored')
        .map((event) =>
          normalizeHash((event?.args as unknown as { bundleHash?: string }).bundleHash),
        );

      if (committed.length === 0) {
        checks.push({
          name: 'onchain_anchor',
          result: 'fail',
          detail: `Transaction ${txHash} contains no EvidenceAnchored event from ${anchor.address}`,
        });
        return;
      }

      const matches = committed.includes(expectedHash);
      checks.push({
        name: 'onchain_anchor',
        result: matches ? 'pass' : 'fail',
        detail: matches
          ? `EvidenceAnchored from ${anchor.address} on chain ${anchor.chainId} committed ${expectedHash}, equal to the bundle hash. This establishes integrity and timing of that hash only, not the truth of anything the bundle asserts. Registry cross-check: ${anchor.registry.detail}.`
          : `EvidenceAnchored committed ${committed.join(', ')} but the bundle hash is ${expectedHash}`,
      });
    } catch (error) {
      checks.push({
        name: 'onchain_anchor',
        result: 'fail',
        detail: `Could not verify the on-chain anchor: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  private finish(
    receiptId: string,
    checks: EvidenceCheck[],
    extra: {
      bundleHash?: string | undefined;
      flareTxId?: string | undefined;
      anchoredAt?: string | undefined;
    },
    expectPayment: boolean,
  ): EvidenceVerification {
    const failed = checks.filter((check) => check.result === 'fail');
    const passed = checks.filter((check) => check.result === 'pass');
    // A verdict requires the substantive checks to have actually passed. The
    // signature is among them: an unsigned bundle is never `verified`.
    const required = [
      'receipt_anchored',
      'bundle_hash_matches_receipt',
      'manifest_inventory',
      'manifest_signature',
      'onchain_anchor',
      ...(expectPayment ? ['receipt_matches_payment'] : []),
    ];
    const allRequiredPassed = required.every((name) => passed.some((check) => check.name === name));

    return {
      receiptId,
      verified: failed.length === 0 && allRequiredPassed,
      checks,
      scope: `A passing result establishes that the served evidence.zip hashes to the value the receipt reports, that every archive file is listed in the manifest with a matching SHA-256 and size, that the bundled key signed the manifest, and that the same hash was committed by an EvidenceAnchored event from the pinned EvidenceAnchor contract ${EVIDENCE_ANCHOR_ADDRESS} on Flare mainnet${expectPayment ? ', and that the bundle records the expected payment transaction' : ''}. It does not establish that any statement inside the bundle is true, who controls the signing key, that the payer was authorised${expectPayment ? '' : ', which payment the receipt records'}, or that the record satisfies any accounting, tax or regulatory requirement.`,
      ...extra,
    };
  }
}
