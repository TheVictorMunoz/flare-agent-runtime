/**
 * What a person sees first: the welcome screen, the command reference, the
 * starter policy written by `init`, and readable forms of the first read
 * commands (`status`, `ftso`, `balances`).
 *
 * Every value that came from the chain, the store or the environment passes
 * through `terminalSafe` before it is styled (D2).
 */

import type { Styler } from './style.js';
import { pad, wordmark } from './style.js';
import { terminalSafe } from './terminal.js';

const REPO = 'https://github.com/TheVictorMunoz/flare-agent-runtime';

const safe = (value: unknown): string => terminalSafe(String(value ?? ''));

/** Thousands separators on a decimal integer string. */
function groupDigits(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export interface WelcomeContext {
  version: string;
  network: string;
  policyPath: string;
  policyFound: boolean;
  evmSigner: boolean;
  xrplSigner: boolean;
  proofrailsKey: boolean;
  mainnetAllowed: boolean;
}

export function welcomeContext(
  version: string,
  network: string,
  policyPath: string,
  policyFound: boolean,
  env: NodeJS.ProcessEnv = process.env,
): WelcomeContext {
  return {
    version,
    network,
    policyPath,
    policyFound,
    evmSigner: Boolean(env['FLARE_AGENT_EVM_PRIVATE_KEY']),
    xrplSigner: Boolean(env['FLARE_AGENT_XRPL_SEED']),
    proofrailsKey: Boolean(env['PROOFRAILS_API_KEY']),
    mainnetAllowed: env['FLARE_AGENT_ALLOW_MAINNET'] === 'true',
  };
}

function header(style: Styler, version: string): string[] {
  const mark = style.rich ? wordmark(style, 'flare agent') : null;
  const lines: string[] = [''];
  if (mark) {
    lines.push(mark, '');
    lines.push(`  ${style.bold('Agent Runtime')} ${style.muted(`v${safe(version)}`)}`);
  } else {
    lines.push(`  ${style.brand(style.bold('flare-agent'))} ${style.muted(`v${safe(version)}`)}`);
  }
  lines.push(
    `  ${style.muted('Spending policy for AI agents on Flare, XRPL and x402, enforced outside the model.')}`,
  );
  return lines;
}

function section(style: Styler, title: string): string {
  return `  ${style.brand(style.bold(title))}`;
}

const SGR = /\x1b\[[0-9;]*m/g;

/** Length as shown, ignoring colour codes. */
function visibleLength(text: string): number {
  return text.replace(SGR, '').length;
}

function row(style: Styler, mark: string, label: string, value: string, hint = ''): string {
  const gap = hint ? ' '.repeat(Math.max(2, 24 - visibleLength(value))) : '';
  return `    ${mark} ${pad(label, 13)}${value}${hint ? `${gap}${style.muted(hint)}` : ''}`;
}

/** The screen `flare-agent` prints with no arguments. Makes no network calls. */
export function renderWelcome(style: Styler, ctx: WelcomeContext): string {
  const on = style.green(style.ok);
  const off = style.muted(style.off);
  const lines = header(style, ctx.version);
  const testnet = ctx.network === 'coston2' || ctx.network === 'coston';

  lines.push('', section(style, 'This folder'));
  lines.push(
    row(
      style,
      testnet ? on : style.amber(style.warn),
      'network',
      `${safe(ctx.network)}${testnet ? style.muted(' (testnet)') : style.amber(' (mainnet)')}`,
      'change with --network',
    ),
  );
  lines.push(
    ctx.policyFound
      ? row(style, on, 'policy', safe(ctx.policyPath))
      : row(style, off, 'policy', style.muted('none'), 'flare-agent init writes one'),
  );
  lines.push(
    ctx.evmSigner
      ? row(style, on, 'EVM signer', 'development key from the environment')
      : row(style, off, 'EVM signer', style.muted('none'), 'reads work without one'),
  );
  lines.push(
    ctx.xrplSigner
      ? row(style, on, 'XRPL signer', 'development seed from the environment')
      : row(style, off, 'XRPL signer', style.muted('none')),
  );
  lines.push(
    ctx.proofrailsKey
      ? row(style, on, 'ProofRails', 'API key set')
      : row(style, off, 'ProofRails', style.muted('off'), 'set PROOFRAILS_API_KEY for receipts'),
  );

  const step = (n: number, command: string, what: string): string =>
    `    ${style.brand(String(n))}  ${pad(command, 28)}${style.muted(what)}`;
  lines.push('', section(style, 'Start here'));
  lines.push(step(1, 'flare-agent ftso FLR/USD', 'read a live FTSO price, no key needed'));
  lines.push(step(2, 'flare-agent init', 'write a starter policy for Coston2'));
  lines.push(step(3, 'flare-agent status', 'network, signers and anything left open'));
  lines.push(step(4, 'flare-agent policy show', 'the limits your agent runs under'));

  lines.push('', section(style, 'Connect your agent'));
  const add =
    'claude mcp add flare-agent -- node node_modules/flare-agent-runtime/bin/flare-agent-mcp.mjs';
  if (style.columns >= add.length + 6) {
    lines.push(`    ${style.muted('Claude Code, from the folder with agent-policy.yaml:')}`);
    lines.push(`    ${add}`);
  } else {
    lines.push(`    ${style.muted('Add the MCP server to your client:')}`);
    lines.push(`    ${REPO}#connect-an-mcp-client`);
  }
  lines.push(
    `    ${style.muted('The agent gets 29 tools. Approvals stay here, in this CLI, out of its reach.')}`,
  );

  lines.push('');
  lines.push(
    `  ${style.muted('All commands')}  flare-agent help     ${style.muted('Docs')}  ${REPO}`,
  );
  lines.push('');
  return lines.join('\n');
}

interface HelpEntry {
  usage: string;
  what: string;
}

const HELP_GROUPS: readonly { title: string; entries: readonly HelpEntry[] }[] = [
  {
    title: 'Read',
    entries: [
      { usage: 'status', what: 'Network, signers, addresses, anything left open' },
      { usage: 'balances [address] [--token a,b]', what: 'Native balance, plus listed tokens' },
      { usage: 'ftso <feed>', what: 'Read an FTSO feed, e.g. FLR/USD' },
      { usage: 'resolve <name>', what: 'Flare contract address by registry name' },
      { usage: 'policy show', what: 'The policy currently in force' },
    ],
  },
  {
    title: 'Set up',
    entries: [{ usage: 'init [--force]', what: 'Write a starter agent-policy.yaml for --network' }],
  },
  {
    title: 'Actions',
    entries: [
      { usage: 'simulate --file <action.json>', what: 'Simulate an action described in JSON' },
      { usage: 'evaluate --file <action.json>', what: 'Evaluate an action against policy' },
      { usage: 'execute  --file <action.json>', what: 'Run the full pipeline for an action' },
      {
        usage: 'reconcile [--in-flight-lease-minutes <n>]',
        what: 'Settle EVM, XRPL and x402 payments a run left open',
      },
    ],
  },
  {
    title: 'Approvals (owner only)',
    entries: [
      { usage: 'approvals list [--status <s>]', what: 'List approval requests' },
      { usage: 'approvals show <id>', what: 'Show one request in full' },
      { usage: 'approvals approve <id>', what: 'Grant approval for that exact action, once' },
      { usage: 'approvals reject <id>', what: 'Reject approval' },
    ],
  },
  {
    title: 'x402 and ProofRails',
    entries: [
      { usage: 'x402 inspect <url> [--method M] [--body-file F]', what: 'Read the challenge' },
      {
        usage: 'x402 fetch <url> [--method M] [--body-file F]',
        what: 'Pay and fetch (--reference R, --idempotency-key K)',
      },
      { usage: 'x402 payments', what: 'Recorded payments and their settlement state' },
      { usage: 'proofrails receipt <id>', what: 'Receipt state' },
      { usage: 'proofrails wait <id>', what: 'Poll until anchored or failed' },
      { usage: 'proofrails verify <id>', what: 'Verify evidence and report every check' },
    ],
  },
  {
    title: 'XRPL Smart Accounts and FAssets',
    entries: [
      { usage: 'smart-account lookup <xrpl-address>', what: 'Personal account on Flare' },
      {
        usage: 'smart-account prepare <xrpl-address> --drops <n>',
        what: '--wallet-id <0-255> --executor-fee <uba> --user-op <file.json> [--opcode 0xFE|0xFF]',
      },
      { usage: 'fassets status', what: 'FXRP minting and Core Vault state' },
      { usage: 'fassets prepare-mint --lots <n> [--agent <address>]', what: 'Plan a mint' },
      { usage: 'fassets prepare-redeem --lots <n> --to <xrpl-address>', what: 'Plan a redemption' },
    ],
  },
  {
    title: 'Records and server',
    entries: [
      { usage: 'workflows list [--status <s>]', what: 'Multi-step workflows' },
      { usage: 'workflows show <id>', what: 'One workflow in full' },
      { usage: 'audit [--limit <n>]', what: 'Recent audit records' },
      { usage: 'mcp', what: 'Run the MCP server on stdio' },
    ],
  },
];

const HELP_OPTIONS: readonly HelpEntry[] = [
  { usage: '--policy <path>', what: 'Policy file (default ./agent-policy.yaml)' },
  { usage: '--network <name>', what: 'flare | coston2 | songbird | coston (default coston2)' },
  { usage: '--store <path>', what: 'SQLite path (default .flare-agent/runtime.db)' },
  { usage: '--json', what: 'Machine-readable output only' },
  { usage: '--version', what: 'Print the installed version' },
];

const HELP_ENV: readonly HelpEntry[] = [
  {
    usage: 'FLARE_AGENT_EVM_PRIVATE_KEY',
    what: 'Development EVM signer (testnet only unless FLARE_AGENT_ALLOW_MAINNET=true)',
  },
  { usage: 'FLARE_AGENT_XRPL_SEED', what: 'Development XRPL signer' },
  { usage: 'FLARE_AGENT_ALLOW_MAINNET', what: '"true" permits development signers on mainnet' },
  { usage: 'PROOFRAILS_API_KEY', what: 'Enables ProofRails write routes' },
];

/** The full command reference, `flare-agent help`. */
export function renderHelp(style: Styler, version: string): string {
  const lines = [
    '',
    `  ${style.brand(style.bold('flare-agent'))} ${style.muted(`v${safe(version)}`)}  owner console for the Flare Agent Runtime`,
    '',
    `  ${style.muted('Usage')}  flare-agent <command> [options]`,
  ];
  const wide = style.columns >= 100;
  const entry = (item: HelpEntry, width: number): string[] =>
    wide || item.usage.length < width
      ? [`    ${pad(item.usage, width)}${style.muted(item.what)}`]
      : [`    ${item.usage}`, `    ${' '.repeat(width)}${style.muted(item.what)}`];

  for (const group of HELP_GROUPS) {
    lines.push('', section(style, group.title));
    for (const item of group.entries) lines.push(...entry(item, wide ? 56 : 34));
  }
  lines.push('', section(style, 'Options'));
  for (const item of HELP_OPTIONS) lines.push(...entry(item, 20));
  lines.push('', section(style, 'Environment'));
  for (const item of HELP_ENV) lines.push(...entry(item, 30));
  lines.push('', `  ${style.muted('Docs')}  ${REPO}`, '');
  return lines.join('\n');
}

const NATIVE_SYMBOL: Record<string, string> = {
  flare: 'FLR',
  coston2: 'C2FLR',
  songbird: 'SGB',
  coston: 'CFLR',
};

/** Per-transaction cap on the native coin in the starter policy. */
function nativeCap(network: string): { units: string; label: string } {
  const symbol = NATIVE_SYMBOL[network] ?? 'native';
  const testnet = network === 'coston2' || network === 'coston';
  return testnet
    ? { units: '200000000000000000000', label: `200 ${symbol}` }
    : { units: '10000000000000000000', label: `10 ${symbol}` };
}

/**
 * The policy `flare-agent init` writes. Small limits, contracts denied by
 * default, one registry contract allowed, an approval threshold, and an expiry
 * 30 days out, so a forgotten policy stops granting anything on its own.
 */
export function starterPolicy(network: string, now: Date = new Date()): string {
  const expires = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  expires.setUTCHours(23, 59, 59, 0);
  const { units: perTx, label: perTxLabel } = nativeCap(network);
  return `# Owner policy for flare-agent-runtime.
# The agent cannot read or change this file through the runtime. Keep it in a
# folder the agent cannot write, and pass --policy <path> when it is elsewhere.
# Every field: ${REPO}#configure-policy

agent:
  name: my-agent
  expiresAt: "${expires.toISOString().replace('.000Z', 'Z')}"   # every write is denied after this

networks: [${network}]

spending:
  perTransactionUsd: "1"
  dailyUsd: "10"
  perAsset:
    ${network}:native:
      perTransactionUnits: "${perTx}"   # ${perTxLabel}

contracts:
  default: deny
  allow:
    - registry: WNat
      methods:
        - deposit()        # wrap only; withdraw is not listed, so it is denied

x402:
  maxPaymentUsd: "0.25"
  allowedDomains: [app.proofrails.com]
  requireFacilitator: true

approval:
  requiredAboveUsd: "0.50"   # above this, the agent waits for: flare-agent approvals approve <id>
`;
}

/** What `init` prints after writing the file. */
export function renderInitDone(style: Styler, path: string, network: string): string {
  return [
    '',
    `  ${style.green(style.ok)} Wrote ${style.bold(safe(path))} for ${safe(network)}`,
    '',
    `    ${style.muted('per payment')}   $1, and ${nativeCap(network).label} at most`,
    `    ${style.muted('per day')}       $10`,
    `    ${style.muted('contracts')}     only WNat deposit()`,
    `    ${style.muted('x402')}          $0.25 per call, app.proofrails.com only`,
    `    ${style.muted('approval')}      you approve anything above $0.50`,
    `    ${style.muted('expires')}       in 30 days`,
    '',
    `  ${style.muted('Next')}  flare-agent policy show   ${style.muted('then')}   flare-agent status`,
    '',
  ].join('\n');
}

/** Readable `status`. */
export function renderStatus(
  style: Styler,
  status: Record<string, unknown>,
  storePath: string,
): string {
  const network = (status['network'] ?? {}) as Record<string, unknown>;
  const signers = (status['signers'] ?? {}) as Record<string, { kind?: string } | undefined>;
  const open = Array.isArray(status['openActions'])
    ? (status['openActions'] as Record<string, unknown>[])
    : [];
  const on = style.green(style.ok);
  const off = style.muted(style.off);
  const testnet = network['isTestnet'] === true;
  const block = typeof network['blockNumber'] === 'string' ? network['blockNumber'] : '';

  const lines = [
    '',
    `  ${style.brand(style.bold(safe(network['displayName'] ?? network['network'])))}  ${style.muted(
      `chain ${safe(network['chainId'])}${block ? `, block ${groupDigits(safe(block))}` : ''}${
        testnet ? ', testnet' : ''
      }`,
    )}`,
    '',
    row(style, on, 'RPC', safe(network['rpcUrl'])),
    status['policyAgent'] === 'dry-run'
      ? row(
          style,
          off,
          'policy',
          style.muted('read-only'),
          'no agent-policy.yaml; flare-agent init',
        )
      : row(
          style,
          on,
          'policy',
          safe(status['policyAgent']),
          status['policyExpiresAt'] ? `expires ${safe(status['policyExpiresAt'])}` : '',
        ),
    signers['evm']
      ? row(style, on, 'EVM', safe(status['evmAddress']), safe(signers['evm']?.kind))
      : row(style, off, 'EVM', style.muted('no signer'), 'set FLARE_AGENT_EVM_PRIVATE_KEY'),
    signers['xrpl']
      ? row(
          style,
          on,
          'XRPL',
          safe(status['xrplAddress']),
          `${safe(signers['xrpl']?.kind)}, ${safe(status['xrplNetwork'])}`,
        )
      : row(style, off, 'XRPL', style.muted('no signer'), safe(status['xrplNetwork'])),
    status['proofrails']
      ? row(style, on, 'ProofRails', safe(status['proofrails']))
      : row(style, off, 'ProofRails', style.muted('off')),
    row(style, on, 'store', `${safe(status['store'])} ${safe(storePath)}`),
    open.length === 0
      ? row(style, on, 'open', 'nothing left open')
      : row(
          style,
          style.amber(style.warn),
          'open',
          style.amber(`${open.length} action${open.length === 1 ? '' : 's'} not settled`),
          'flare-agent reconcile',
        ),
    '',
  ];
  return lines.join('\n');
}

/** Readable `ftso <feed>`. */
export function renderFeed(style: Styler, feed: Record<string, unknown>): string {
  const timestamp = Number(feed['timestamp']);
  const age = Number.isFinite(timestamp)
    ? Math.max(0, Math.round(Date.now() / 1000 - timestamp))
    : null;
  return [
    '',
    `  ${style.bold(safe(feed['feed']))}  ${style.brand(style.bold(safe(feed['price'])))}`,
    `  ${style.muted(
      `FTSO v2${age === null ? '' : `, updated ${age}s ago`}, feed id ${safe(feed['feedId'])}`,
    )}`,
    '',
  ].join('\n');
}

/** Readable `balances`. */
export function renderBalances(style: Styler, result: Record<string, unknown>): string {
  const native = (result['native'] ?? {}) as Record<string, unknown>;
  const tokens = Array.isArray(result['tokens'])
    ? (result['tokens'] as Record<string, unknown>[])
    : [];
  const all = [native, ...tokens];
  const symbolWidth = Math.max(...all.map((entry) => safe(entry['symbol']).length), 4) + 2;
  return [
    '',
    `  ${style.muted('address')}  ${safe(result['address'])}`,
    '',
    ...all.map(
      (entry) =>
        `    ${style.bold(pad(safe(entry['symbol']), symbolWidth))}${safe(entry['formatted'])}`,
    ),
    '',
  ].join('\n');
}

/**
 * An amount in base units as a decimal, e.g. `1500000000000000000` with 18
 * decimals is `1.5`. Returns `null` for anything that is not a base-unit
 * integer or a sane decimals count.
 */
export function formatBaseUnits(amount: unknown, decimals: unknown): string | null {
  if (typeof amount !== 'string' || !/^\d+$/.test(amount)) return null;
  if (
    typeof decimals !== 'number' ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 36
  ) {
    return null;
  }
  if (decimals === 0) return groupDigits(amount);
  const padded = amount.padStart(decimals + 1, '0');
  const whole = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals).replace(/0+$/, '');
  return `${groupDigits(whole)}${fraction ? `.${fraction}` : ''}`;
}
