/**
 * Flare read client.
 *
 * Everything here is free and signature-free, so an agent can inspect state
 * before it proposes anything that moves value. Nothing in this file can write.
 */

import {
  createPublicClient,
  formatUnits,
  http,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import { ERC20_ABI } from '../actions/normalize.js';
import { RpcError } from '../core/errors.js';
import { redactString, registerSensitiveEndpoint, urlOrigin } from '../core/redact.js';
import type { Address, Hex } from '../core/types.js';
import { networkConfig, resolveRpcUrl, type FlareNetworkName } from './chains.js';
import { FtsoReader } from './ftso.js';
import { ContractRegistry } from './registry.js';

export interface TokenMetadata {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
}

export interface BalanceResult {
  address: Address;
  /** Base units. */
  raw: string;
  /** Human-readable. */
  formatted: string;
  symbol: string;
  decimals: number;
}

export interface NetworkInfo {
  network: FlareNetworkName;
  chainId: number;
  caip2: string;
  displayName: string;
  nativeSymbol: string;
  /**
   * Origin (scheme, host, port) of the configured RPC endpoint. Never the full
   * URL: providers carry the API key in the path or query, and this value is
   * returned to the agent by `flare_status` (D4).
   */
  rpcUrl: string;
  explorerUrl: string;
  isTestnet: boolean;
  blockNumber: string;
  contractRegistry: Address;
}

export class FlareClient {
  readonly network: FlareNetworkName;
  readonly publicClient: PublicClient;
  readonly registry: ContractRegistry;
  readonly ftso: FtsoReader;
  private readonly rpcUrl: string;
  /** What may be shown of `rpcUrl` outside the process. */
  readonly rpcOrigin: string;
  private readonly tokenCache = new Map<string, TokenMetadata>();
  private readonly policyMetadataCache = new Map<string, { decimals: number; symbol?: string }>();
  /** Block of the last receipt seen per sender, see {@link waitPastOwnWrite}. */
  private readonly lastWriteBlock = new Map<string, bigint>();

  constructor(network: FlareNetworkName, options: { rpcUrl?: string } = {}) {
    const config = networkConfig(network);
    this.network = network;
    this.rpcUrl = resolveRpcUrl(network, options.rpcUrl);
    this.rpcOrigin = urlOrigin(this.rpcUrl);
    // Every log line, audit record, tool result and CLI output goes through
    // redaction, which now reduces this URL to its origin wherever it appears,
    // including inside viem error messages.
    registerSensitiveEndpoint(this.rpcUrl);
    this.publicClient = createPublicClient({
      chain: config.chain,
      transport: http(this.rpcUrl),
    }) as PublicClient;
    this.registry = new ContractRegistry(this.publicClient);
    this.ftso = new FtsoReader(this.publicClient, this.registry);
  }

  get chainId(): number {
    return networkConfig(this.network).chainId;
  }

  async networkInfo(): Promise<NetworkInfo> {
    const config = networkConfig(this.network);
    let blockNumber = '0';
    try {
      blockNumber = (await this.publicClient.getBlockNumber()).toString();
    } catch (error) {
      throw new RpcError(
        `Cannot reach ${this.network} RPC at ${this.rpcOrigin}: ${redactString(error instanceof Error ? error.message : String(error))}`,
        { network: this.network },
      );
    }
    return {
      network: this.network,
      chainId: config.chainId,
      caip2: config.caip2,
      displayName: config.displayName,
      nativeSymbol: config.nativeSymbol,
      rpcUrl: this.rpcOrigin,
      explorerUrl: config.explorerUrl,
      isTestnet: config.isTestnet,
      blockNumber,
      contractRegistry: await this.registry
        .tryAddress('FlareContractRegistry')
        .then((address) => address ?? ('0x' as Address)),
    };
  }

  async getNativeBalance(address: Address): Promise<BalanceResult> {
    const config = networkConfig(this.network);
    const raw = await this.publicClient.getBalance({ address });
    return {
      address,
      raw: raw.toString(),
      formatted: formatUnits(raw, 18),
      symbol: config.nativeSymbol,
      decimals: 18,
    };
  }

  async getTokenMetadata(token: Address): Promise<TokenMetadata> {
    const key = token.toLowerCase();
    const cached = this.tokenCache.get(key);
    if (cached) return cached;

    const [symbol, name, decimals] = await Promise.all([
      this.publicClient
        .readContract({ address: token, abi: ERC20_ABI, functionName: 'symbol' })
        .catch(() => 'UNKNOWN'),
      this.publicClient
        .readContract({ address: token, abi: ERC20_ABI, functionName: 'name' })
        .catch(() => 'Unknown Token'),
      this.publicClient
        .readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' })
        .catch(() => 18),
    ]);

    const metadata: TokenMetadata = {
      address: token,
      symbol: String(symbol),
      name: String(name),
      decimals: Number(decimals),
    };
    this.tokenCache.set(key, metadata);
    return metadata;
  }

  /**
   * Decimals and symbol read from the token contract, for policy.
   *
   * Unlike `getTokenMetadata`, nothing here falls back to a guess: a token
   * whose `decimals()` cannot be read is reported as such, so the policy engine
   * treats it as unpriced rather than valuing it at an assumed 18 (T2-02).
   */
  async readTokenPolicyMetadata(
    token: Address,
  ): Promise<{ decimals: number; symbol?: string } | undefined> {
    const key = token.toLowerCase();
    const cached = this.policyMetadataCache.get(key);
    if (cached) return cached;
    let decimals: number;
    try {
      decimals = Number(
        await this.publicClient.readContract({
          address: token,
          abi: ERC20_ABI,
          functionName: 'decimals',
        }),
      );
    } catch {
      return undefined;
    }
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return undefined;
    const symbol = await this.publicClient
      .readContract({ address: token, abi: ERC20_ABI, functionName: 'symbol' })
      .then((value) => String(value))
      .catch(() => undefined);
    const metadata = { decimals, ...(symbol ? { symbol } : {}) };
    this.policyMetadataCache.set(key, metadata);
    return metadata;
  }

  async getTokenBalance(token: Address, address: Address): Promise<BalanceResult> {
    const metadata = await this.getTokenMetadata(token);
    const raw = (await this.publicClient.readContract({
      address: token,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [address],
    })) as bigint;
    return {
      address,
      raw: raw.toString(),
      formatted: formatUnits(raw, metadata.decimals),
      symbol: metadata.symbol,
      decimals: metadata.decimals,
    };
  }

  async getAllowance(token: Address, owner: Address, spender: Address): Promise<string> {
    const raw = (await this.publicClient.readContract({
      address: token,
      abi: ERC20_ABI,
      functionName: 'allowance',
      args: [owner, spender],
    })) as bigint;
    return raw.toString();
  }

  async getTransactionReceipt(hash: Hex): Promise<TransactionReceipt | undefined> {
    try {
      return await this.publicClient.getTransactionReceipt({ hash });
    } catch {
      return undefined;
    }
  }

  /** Wait for inclusion. Returns the receipt, or throws on timeout. */
  async waitForReceipt(
    hash: Hex,
    options: { timeoutMs?: number; confirmations?: number } = {},
  ): Promise<TransactionReceipt> {
    try {
      const receipt = await this.publicClient.waitForTransactionReceipt({
        hash,
        timeout: options.timeoutMs ?? 120_000,
        confirmations: options.confirmations ?? 1,
      });
      const sender = receipt.from.toLowerCase();
      if ((this.lastWriteBlock.get(sender) ?? -1n) < receipt.blockNumber) {
        this.lastWriteBlock.set(sender, receipt.blockNumber);
      }
      return receipt;
    } catch (error) {
      throw new RpcError(
        `Timed out waiting for receipt ${hash}: ${error instanceof Error ? error.message : String(error)}. The transaction may still be pending; do not resubmit without checking.`,
        { transactionHash: hash },
      );
    }
  }

  /**
   * Wait until the chain head is past the block of `from`'s last confirmed
   * write, so a gas estimate does not run in that block.
   *
   * eth_estimateGas executes in the head block. Contracts that keep per-block
   * checkpoints (WNat vote power, balance and supply history) update an existing
   * checkpoint when a write already happened in that block, and push a new one
   * otherwise. Estimating right after our own write therefore prices the cheap
   * path, and the transaction lands in a later block on the expensive one: on
   * Coston2 an unwrap right after a wrap estimated 114521 gas and used 176600.
   * Gives up after `timeoutMs`, or when the head cannot be read, and lets the
   * estimate run anyway.
   */
  async waitPastOwnWrite(from: Address, timeoutMs = 15_000): Promise<void> {
    const block = this.lastWriteBlock.get(from.toLowerCase());
    if (block === undefined) return;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let head: bigint;
      try {
        head = await this.publicClient.getBlockNumber({ cacheTime: 0 });
      } catch {
        // Without a head the wait cannot be judged; let the estimate run.
        return;
      }
      if (head > block) return;
      if (Date.now() >= deadline) {
        return;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(500, Math.max(0, deadline - Date.now()))),
      );
    }
  }

  /** Explorer URL for a transaction, for owner-facing output. */
  explorerTxUrl(hash: string): string {
    return `${networkConfig(this.network).explorerUrl}/tx/${hash}`;
  }
}
