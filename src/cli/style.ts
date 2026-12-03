/**
 * Terminal styling for the owner CLI.
 *
 * Colour and box-drawing characters are used only when the output is a
 * terminal that can show them. Piped output, `--json`, `NO_COLOR`,
 * `FORCE_COLOR=0` and `TERM=dumb` all get plain text, so scripts that read the
 * CLI see exactly what they saw before.
 *
 * Nothing here escapes text. Callers style strings they composed themselves
 * and pass every value that came from a record or the network through
 * `terminalSafe` first.
 */

export type ColorLevel = 0 | 1 | 2 | 3;

export interface StyleEnv {
  isTTY: boolean;
  columns: number | undefined;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}

export function currentStyleEnv(stream: NodeJS.WriteStream = process.stdout): StyleEnv {
  return {
    isTTY: Boolean(stream.isTTY),
    columns: stream.columns,
    env: process.env,
    platform: process.platform,
  };
}

/** 0 none, 1 basic 16 colours, 2 256 colours, 3 24-bit. */
export function colorLevel(target: StyleEnv): ColorLevel {
  const { env } = target;
  if (env['NO_COLOR'] !== undefined && env['NO_COLOR'] !== '') return 0;
  const force = env['FORCE_COLOR'];
  if (force !== undefined) {
    if (force === '0' || force === 'false') return 0;
    if (force === '1' || force === '' || force === 'true') return 1;
    if (force === '2') return 2;
    return 3;
  }
  if (!target.isTTY || env['TERM'] === 'dumb') return 0;
  const colorterm = (env['COLORTERM'] ?? '').toLowerCase();
  if (colorterm === 'truecolor' || colorterm === '24bit') return 3;
  // Windows 10 1703 and later render 24-bit colour in every console host.
  if (target.platform === 'win32') return 3;
  if (env['WT_SESSION'] || env['TERM_PROGRAM'] === 'iTerm.app') return 3;
  if (env['TERM_PROGRAM'] === 'vscode' || env['TERM_PROGRAM'] === 'WezTerm') return 3;
  if ((env['TERM'] ?? '').includes('256')) return 2;
  return 1;
}

/**
 * Whether symbols outside box drawing (check marks, bullets) will render.
 * The legacy Windows console font has box drawing but not these.
 */
export function richGlyphs(target: StyleEnv): boolean {
  if (target.platform !== 'win32') return true;
  return Boolean(target.env['WT_SESSION'] || target.env['TERM_PROGRAM']);
}

type Rgb = readonly [number, number, number];

/** Flare brand pink, used for the wordmark and headings. */
export const BRAND: Rgb = [230, 32, 88];
const BRAND_END: Rgb = [255, 122, 89];
const GREEN: Rgb = [63, 185, 120];
const AMBER: Rgb = [232, 170, 60];
const RED: Rgb = [235, 87, 87];
const MUTED: Rgb = [128, 132, 142];

function ansi256([r, g, b]: Rgb): number {
  const to6 = (value: number): number => Math.round((value / 255) * 5);
  return 16 + 36 * to6(r) + 6 * to6(g) + to6(b);
}

const BASIC: Record<string, number> = { brand: 35, green: 32, amber: 33, red: 31, muted: 90 };

export interface Styler {
  readonly level: ColorLevel;
  readonly rich: boolean;
  readonly columns: number;
  rgb(color: Rgb, text: string, basic?: number): string;
  brand(text: string): string;
  green(text: string): string;
  amber(text: string): string;
  red(text: string): string;
  muted(text: string): string;
  bold(text: string): string;
  /** Glyphs with an ASCII fallback for consoles that lack them. */
  readonly ok: string;
  readonly off: string;
  readonly warn: string;
  readonly bullet: string;
  readonly arrow: string;
}

export function createStyler(target: StyleEnv = currentStyleEnv()): Styler {
  const level = colorLevel(target);
  const rich = richGlyphs(target);
  const rgb = (color: Rgb, text: string, basic = 0): string => {
    if (level === 0 || text === '') return text;
    if (level === 3) return `\x1b[38;2;${color[0]};${color[1]};${color[2]}m${text}\x1b[39m`;
    if (level === 2) return `\x1b[38;5;${ansi256(color)}m${text}\x1b[39m`;
    return basic ? `\x1b[${basic}m${text}\x1b[39m` : text;
  };
  const bold = (text: string): string => (level === 0 ? text : `\x1b[1m${text}\x1b[22m`);
  return {
    level,
    rich,
    columns: target.columns ?? 80,
    rgb,
    brand: (text) => rgb(BRAND, text, BASIC['brand']),
    green: (text) => rgb(GREEN, text, BASIC['green']),
    amber: (text) => rgb(AMBER, text, BASIC['amber']),
    red: (text) => rgb(RED, text, BASIC['red']),
    muted: (text) => rgb(MUTED, text, BASIC['muted']),
    bold,
    ok: rich ? '✓' : '+',
    off: rich ? '○' : '-',
    warn: rich ? '!' : '!',
    bullet: rich ? '•' : '*',
    arrow: rich ? '→' : '->',
  };
}

/**
 * The wordmark, three rows of block characters: each row is two pixels
 * tall, so letters are five pixels high. A space separates letters.
 */
const GLYPHS: Record<string, readonly [string, string, string]> = {
  F: ['\u2588\u2580\u2580', '\u2588\u2580 ', '\u2580  '],
  L: ['\u2588  ', '\u2588  ', '\u2580\u2580\u2580'],
  A: ['\u2584\u2580\u2584', '\u2588\u2580\u2588', '\u2580 \u2580'],
  R: ['\u2588\u2580\u2584', '\u2588\u2580\u2584', '\u2580 \u2580'],
  E: ['\u2588\u2580\u2580', '\u2588\u2580 ', '\u2580\u2580\u2580'],
  G: ['\u2584\u2580\u2580', '\u2588 \u2588', ' \u2580\u2580'],
  N: ['\u2588\u2584 \u2588', '\u2588 \u2580\u2588', '\u2580  \u2580'],
  T: ['\u2580\u2588\u2580', ' \u2588 ', ' \u2580 '],
  ' ': ['  ', '  ', '  '],
};

export function wordmarkRows(text: string): [string, string, string] {
  const rows: [string, string, string] = ['', '', ''];
  const letters = [...text.toUpperCase()];
  letters.forEach((letter, index) => {
    const glyph = GLYPHS[letter] ?? GLYPHS[' ']!;
    const gap = index === letters.length - 1 ? '' : ' ';
    for (let row = 0; row < 3; row += 1) rows[row as 0 | 1 | 2] += glyph[row as 0 | 1 | 2] + gap;
  });
  return rows;
}

/** The wordmark with a left-to-right gradient, or `null` when it should not be drawn. */
export function wordmark(style: Styler, text: string, indent = '  '): string | null {
  const rows = wordmarkRows(text);
  const width = rows[0].length;
  if (style.columns < width + indent.length + 2) return null;
  return rows
    .map((row) => {
      if (style.level < 2) return indent + style.brand(row);
      let out = '';
      [...row].forEach((char, column) => {
        const t = width <= 1 ? 0 : column / (width - 1);
        const color: Rgb = [
          Math.round(BRAND[0] + (BRAND_END[0] - BRAND[0]) * t),
          Math.round(BRAND[1] + (BRAND_END[1] - BRAND[1]) * t),
          Math.round(BRAND[2] + (BRAND_END[2] - BRAND[2]) * t),
        ];
        out += char === ' ' ? char : style.rgb(color, char);
      });
      return indent + out;
    })
    .join('\n');
}

/** Pad a plain string to a width; for strings without escape sequences only. */
export function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}
