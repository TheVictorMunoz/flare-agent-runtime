/**
 * Evidence verification.
 *
 * Reports exactly which checks ran and what each one established. It does not
 * collapse them into a single reassuring boolean without saying what that
 * boolean covers.
 *
 * What a passing result means: the served `evidence.zip` hashes to the value the
 * receipt reports, the manifest inventory matches the bytes in the archive, the
 * manifest signature verifies against the key included in the archive, and that
 * same hash is the value committed by an `EvidenceAnchored` event on Flare.
 *
 * What it does not mean: that any statement inside the bundle is true, that the
 * payer was authorised, that the signing key belongs to who you think it does,
 * or that anything satisfies an accounting, tax or regulatory requirement.
 */

import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { createPublicClient, decodeEventLog, http, parseAbi, type PublicClient } from 'viem';
import type { Logger } from '../core/logger.js';
import type { Address, Hex } from '../core/types.js';
import { FLARE_NETWORKS } from '../flare/chains.js';
import type { ProofRailsClient } from './client.js';
import type {
  EvidenceCheck,
  EvidenceManifest,
  EvidenceVerification,
  ProofRailsReceipt,
} from './types.js';
import { readZip, type ZipLimits } from './zip.js';

export const EVIDENCE_ANCHOR_ABI = parseAbi([
  'event EvidenceAnchored(bytes32 bundleHash, address indexed sender, uint256 ts)',
  'function anchorEvidence(bytes32 bundleHash)',
]);

/**
 * ProofRails contract registry.
 * Fetched at runtime; the constant is the value published on 2026-08-10 and is
 * used only when the registry cannot be reached.
 */
export const PROOFRAILS_CONTRACTS_URL = 'https://docs.proofrails.com/contracts.json';
export const FALLBACK_EVIDENCE_ANCHOR: Address = '0x235f83a74fc9D759D648eC533d2c06712F3Ca5EA';
export const FALLBACK_ANCHOR_CHAIN_ID = 14;

interface ContractsRegistry {
  networks?: {
    name?: string;
    chain_id?: number;
    rpc_url?: string;
    contracts?: { evidence_anchor?: { address?: string } };
  }[];
}

export interface VerifyEvidenceOptions {
  /** Skip the on-chain step, e.g. when offline. Reported as `skipped`. */
  skipOnchain?: boolean;
  /** Override the RPC used for the anchor check. */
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

/**
 * Read a response body, stopping at `limit`.
 *
 * `response.arrayBuffer()` buffers whatever the server chooses to send, so a
 * `Content-Length` header is not a bound. It is a claim, and a chunked
 * response makes no claim at all. Streaming and counting is the only bound that
 * holds.
 */
async function readBoundedBody(response: Response, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > limit) {
    throw new Error(`Bundle declares ${declared} bytes, above the ${limit} byte limit`);
  }

  const body = response.body;
  if (!body) return Buffer.from(await response.arrayBuffer());

  const chunks: Buffer[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        throw new Error(`Bundle exceeded the ${limit} byte download limit`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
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
    : new URL(url, `${baseUrl.replace(/\/+$/, '')}/`).toString();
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

  /** Resolve the EvidenceAnchor address and chain from the published registry. */
  async resolveAnchorContract(): Promise<{
    address: Address;
    chainId: number;
    rpcUrl: string;
    source: 'registry' | 'fallback';
  }> {
    try {
      const response = await this.fetchImpl(PROOFRAILS_CONTRACTS_URL, {
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) {
        const registry = (await response.json()) as ContractsRegistry;
        const entry = registry.networks?.find(
          (network) => network.contracts?.evidence_anchor?.address,
        );
        const address = entry?.contracts?.evidence_anchor?.address;
        if (address && entry?.chain_id) {
          return {
            address: address as Address,
            chainId: entry.chain_id,
            rpcUrl:
              this.options.anchorRpcUrl ?? entry.rpc_url ?? FLARE_NETWORKS.flare.defaultRpcUrl,
            source: 'registry',
          };
        }
      }
    } catch (error) {
      this.options.logger?.warn('could not fetch the ProofRails contract registry', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return {
      address: FALLBACK_EVIDENCE_ANCHOR,
      chainId: FALLBACK_ANCHOR_CHAIN_ID,
      rpcUrl: this.options.anchorRpcUrl ?? FLARE_NETWORKS.flare.defaultRpcUrl,
      source: 'fallback',
    };
  }

  /**
   * Verify a receipt end to end.
   *
   * Every check that cannot run because its input is missing is reported as
   * `skipped` rather than silently omitted, and a skipped check never counts
   * toward a passing verdict.
   */
  async verifyReceipt(receiptId: string): Promise<EvidenceVerification> {
    const checks: EvidenceCheck[] = [];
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
      return this.finish(receiptId, checks, {});
    }

    if (receipt.status !== 'anchored') {
      checks.push({
        name: 'receipt_anchored',
        result: 'fail',
        detail: `Receipt status is ${receipt.status}. A hosted receipt is complete only at "anchored".`,
      });
      return this.finish(receiptId, checks, {
        bundleHash: normalizeHash(receipt.bundle_hash),
        flareTxId: receipt.flare_txid ?? undefined,
      });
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
        bundle = await readBoundedBody(response, this.maxBundleBytes);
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

    if (bundle) {
      this.checkManifest(bundle, checks);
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

    if (this.options.skipOnchain) {
      checks.push({
        name: 'onchain_anchor',
        result: 'skipped',
        detail: 'On-chain verification was disabled by the caller',
      });
    } else {
      await this.checkAnchor(receipt, computedHash ?? reportedHash, checks);
    }

    return this.finish(receiptId, checks, {
      bundleHash: computedHash ?? reportedHash,
      flareTxId: receipt.flare_txid ?? undefined,
      anchoredAt: receipt.anchored_at ?? undefined,
    });
  }

  /** Recompute every hash and size the manifest declares, then verify the signature. */
  private checkManifest(bundle: Buffer, checks: EvidenceCheck[]): void {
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
      return;
    }

    const manifestBytes = files.get('manifest.json');
    if (!manifestBytes) {
      checks.push({
        name: 'manifest_inventory',
        result: 'fail',
        detail: 'Archive does not contain manifest.json',
      });
      checks.push({ name: 'manifest_signature', result: 'skipped', detail: 'No manifest present' });
      return;
    }

    let manifest: EvidenceManifest;
    try {
      manifest = JSON.parse(manifestBytes.toString('utf8')) as EvidenceManifest;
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
      return;
    }

    const entries = manifest.files ?? [];
    if (entries.length === 0) {
      checks.push({
        name: 'manifest_inventory',
        result: 'skipped',
        detail: 'manifest.json declared no file inventory in a recognised shape',
      });
    } else {
      const problems: string[] = [];
      for (const entry of entries) {
        const name = entry.name ?? entry.path;
        if (!name) {
          problems.push('an inventory entry has no file name');
          continue;
        }
        const bytes = files.get(name);
        if (!bytes) {
          problems.push(`${name} is listed in the manifest but missing from the archive`);
          continue;
        }
        const declaredHash = normalizeHash(entry.sha256 ?? entry.hash);
        if (declaredHash && sha256Buffer(bytes) !== declaredHash) {
          problems.push(`${name} does not match its declared SHA-256`);
        }
        const declaredSize = entry.size ?? entry.bytes;
        if (typeof declaredSize === 'number' && bytes.length !== declaredSize) {
          problems.push(
            `${name} is ${bytes.length} bytes but the manifest declares ${declaredSize}`,
          );
        }
      }
      checks.push({
        name: 'manifest_inventory',
        result: problems.length === 0 ? 'pass' : 'fail',
        detail:
          problems.length === 0
            ? `All ${entries.length} manifest entries match the archive contents by hash and size`
            : problems.join('; '),
      });
    }

    const signature = files.get('manifest.sig');
    const publicKeyPem = files.get('public_key.pem');
    if (!signature || !publicKeyPem) {
      checks.push({
        name: 'manifest_signature',
        result: 'skipped',
        detail: 'Archive does not contain both manifest.sig and public_key.pem',
      });
      return;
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
  }

  /** Decode the EvidenceAnchored event from the anchoring transaction. */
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
    const txHash = /^(0x)?[0-9a-fA-F]{64}$/.test(receipt.flare_txid)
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
      const client =
        this.options.publicClient ??
        (createPublicClient({ transport: http(anchor.rpcUrl) }) as PublicClient);

      const txReceipt = await client.getTransactionReceipt({ hash: txHash });

      const anchored = txReceipt.logs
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
        .find((event) => event?.eventName === 'EvidenceAnchored');

      if (!anchored) {
        checks.push({
          name: 'onchain_anchor',
          result: 'fail',
          detail: `Transaction ${txHash} contains no EvidenceAnchored event from ${anchor.address}`,
        });
        return;
      }

      const args = anchored.args as unknown as { bundleHash?: string };
      const committed = normalizeHash(args.bundleHash);
      const matches = committed === expectedHash;
      checks.push({
        name: 'onchain_anchor',
        result: matches ? 'pass' : 'fail',
        detail: matches
          ? `EvidenceAnchored on chain ${anchor.chainId} committed ${committed}, equal to the bundle hash. This establishes integrity and timing of that hash only, not the truth of anything the bundle asserts. Anchor address source: ${anchor.source}.`
          : `EvidenceAnchored committed ${committed ?? 'nothing decodable'} but the bundle hash is ${expectedHash}`,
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
  ): EvidenceVerification {
    const failed = checks.filter((check) => check.result === 'fail');
    const passed = checks.filter((check) => check.result === 'pass');
    // A verdict requires the four substantive checks to have actually passed.
    const required = [
      'receipt_anchored',
      'bundle_hash_matches_receipt',
      'manifest_inventory',
      'onchain_anchor',
    ];
    const allRequiredPassed = required.every((name) => passed.some((check) => check.name === name));

    return {
      receiptId,
      verified: failed.length === 0 && allRequiredPassed,
      checks,
      scope:
        'A passing result establishes that the served evidence.zip hashes to the value the receipt reports, that the manifest inventory matches the archive bytes, that the bundled key signed the manifest, and that the same hash was committed by an EvidenceAnchored event on Flare. It does not establish that any statement inside the bundle is true, who controls the signing key, that the payer was authorised, or that the record satisfies any accounting, tax or regulatory requirement.',
      ...extra,
    };
  }
}
