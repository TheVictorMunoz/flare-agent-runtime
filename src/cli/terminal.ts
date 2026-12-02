/**
 * Terminal-safe output.
 *
 * Approval records, policy reasons, x402 endpoints and other fields printed by
 * the owner CLI carry strings the agent chose. A raw ESC or CSI sequence in one
 * of them lets the agent move the cursor, erase lines and redraw the amount or
 * destination the owner is about to approve; a bidi override reorders what is
 * shown. Everything the CLI prints therefore passes through `terminalSafe`
 * (D2).
 *
 * Escaped: C0 controls (U+0000-U+001F), DEL (U+007F), C1 controls
 * (U+0080-U+009F), and the Unicode format characters that change how text is
 * displayed without being visible: bidi marks, embeddings, overrides and
 * isolates, zero-width characters, the line and paragraph separators, the
 * word joiner family, the BOM, and the interlinear annotation and tag
 * characters. Each UTF-16 code unit becomes `\uXXXX`, which in JSON output is
 * the standard escape for the same character, so machine output still parses
 * to the exact data.
 */

/** [first, last] code unit ranges to escape. Kept numeric so the source stays ASCII. */
const UNSAFE_RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f], // C0 controls, including ESC, CR, LF, TAB
  [0x007f, 0x009f], // DEL and C1 controls, including the 8-bit CSI
  [0x00ad, 0x00ad], // soft hyphen
  [0x061c, 0x061c], // Arabic letter mark
  [0x115f, 0x1160], // Hangul fillers
  [0x180e, 0x180e], // Mongolian vowel separator
  [0x200b, 0x200f], // zero-width space/joiners, LRM, RLM
  [0x2028, 0x202e], // line/paragraph separators, LRE, RLE, PDF, LRO, RLO
  [0x2060, 0x206f], // word joiner, invisible operators, LRI, RLI, FSI, PDI
  [0x3164, 0x3164], // Hangul filler
  [0xfe00, 0xfe0f], // variation selectors
  [0xfeff, 0xfeff], // BOM / zero-width no-break space
  [0xfff9, 0xfffb], // interlinear annotation
];

const hex4 = (code: number): string => `\\u${code.toString(16).padStart(4, '0')}`;

const UNSAFE = new RegExp(
  `[${UNSAFE_RANGES.map(([first, last]) => (first === last ? hex4(first) : `${hex4(first)}-${hex4(last)}`)).join('')}]|${hex4(0xdb40)}[${hex4(0xdc00)}-${hex4(0xdc7f)}]`,
  'g',
);

/**
 * `\uXXXX` per UTF-16 code unit, so a tag character (a surrogate pair) becomes
 * the pair of escapes JSON itself would use.
 */
function escapeChar(char: string): string {
  let out = '';
  for (let index = 0; index < char.length; index += 1) out += hex4(char.charCodeAt(index));
  return out;
}

/**
 * Escape every control and invisible formatting character. With
 * `keepNewlines`, `\n` is left alone so a multi-line block the CLI composed
 * itself still prints as lines; field values never use that option.
 */
export function terminalSafe(text: string, options: { keepNewlines?: boolean } = {}): string {
  return text.replace(UNSAFE, (char) =>
    options.keepNewlines && char === '\n' ? char : escapeChar(char),
  );
}

/** True when a string contains nothing `terminalSafe` would escape. */
export function isTerminalSafe(text: string): boolean {
  UNSAFE.lastIndex = 0;
  const unsafe = UNSAFE.test(text);
  UNSAFE.lastIndex = 0;
  return !unsafe;
}
