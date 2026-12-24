/** Code pages behind `\ansicpg`, `\fcharset` and `\cpg`, and symbol fonts. */
import { symbolFont } from "../symbols.ts";

/** IBM PC code pages `TextDecoder` lacks, bytes 0x80 to 0xFF. */
const DOS: Readonly<Record<number, string>> = {
  437:
    "\u00C7\u00FC\u00E9\u00E2\u00E4\u00E0\u00E5\u00E7\u00EA\u00EB\u00E8\u00EF\u00EE\u00EC\u00C4\u00C5" +
    "\u00C9\u00E6\u00C6\u00F4\u00F6\u00F2\u00FB\u00F9\u00FF\u00D6\u00DC\u00A2\u00A3\u00A5\u20A7\u0192" +
    "\u00E1\u00ED\u00F3\u00FA\u00F1\u00D1\u00AA\u00BA\u00BF\u2310\u00AC\u00BD\u00BC\u00A1\u00AB\u00BB" +
    "\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255D\u255C\u255B\u2510" +
    "\u2514\u2534\u252C\u251C\u2500\u253C\u255E\u255F\u255A\u2554\u2569\u2566\u2560\u2550\u256C\u2567" +
    "\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256B\u256A\u2518\u250C\u2588\u2584\u258C\u2590\u2580" +
    "\u03B1\u00DF\u0393\u03C0\u03A3\u03C3\u00B5\u03C4\u03A6\u0398\u03A9\u03B4\u221E\u03C6\u03B5\u2229" +
    "\u2261\u00B1\u2265\u2264\u2320\u2321\u00F7\u2248\u00B0\u2219\u00B7\u221A\u207F\u00B2\u25A0\u00A0",
  850:
    "\u00C7\u00FC\u00E9\u00E2\u00E4\u00E0\u00E5\u00E7\u00EA\u00EB\u00E8\u00EF\u00EE\u00EC\u00C4\u00C5" +
    "\u00C9\u00E6\u00C6\u00F4\u00F6\u00F2\u00FB\u00F9\u00FF\u00D6\u00DC\u00F8\u00A3\u00D8\u00D7\u0192" +
    "\u00E1\u00ED\u00F3\u00FA\u00F1\u00D1\u00AA\u00BA\u00BF\u00AE\u00AC\u00BD\u00BC\u00A1\u00AB\u00BB" +
    "\u2591\u2592\u2593\u2502\u2524\u00C1\u00C2\u00C0\u00A9\u2563\u2551\u2557\u255D\u00A2\u00A5\u2510" +
    "\u2514\u2534\u252C\u251C\u2500\u253C\u00E3\u00C3\u255A\u2554\u2569\u2566\u2560\u2550\u256C\u00A4" +
    "\u00F0\u00D0\u00CA\u00CB\u00C8\u0131\u00CD\u00CE\u00CF\u2518\u250C\u2588\u2584\u00A6\u00CC\u2580" +
    "\u00D3\u00DF\u00D4\u00D2\u00F5\u00D5\u00B5\u00FE\u00DE\u00DA\u00DB\u00D9\u00FD\u00DD\u00AF\u00B4" +
    "\u00AD\u00B1\u2017\u00BE\u00B6\u00A7\u00F7\u00B8\u00B0\u00A8\u00B7\u00B9\u00B3\u00B2\u25A0\u00A0",
};

/** Code page numbers and the `TextDecoder` label that reads each. */
const LABELS: Readonly<Record<number, string>> = {
  708: "iso-8859-6",
  819: "windows-1252",
  866: "ibm866",
  874: "windows-874",
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
  10000: "macintosh",
  10001: "shift_jis",
  10002: "big5",
  10003: "euc-kr",
  10007: "x-mac-cyrillic",
  10008: "gbk",
  10017: "x-mac-cyrillic",
  20866: "koi8-r",
  21866: "koi8-u",
  28591: "windows-1252",
  28592: "iso-8859-2",
  28595: "iso-8859-5",
  28597: "iso-8859-7",
  28605: "iso-8859-15",
  54936: "gb18030",
  65001: "utf-8",
};

/** `\fcharset` values and the code page each means. */
const CHARSET_PAGES: Readonly<Record<number, number>> = {
  0: 1252,
  77: 10000,
  78: 10001,
  79: 10003,
  80: 10008,
  81: 10002,
  85: 10006,
  86: 10081,
  89: 10007,
  128: 932,
  129: 949,
  130: 1361,
  134: 936,
  136: 950,
  161: 1253,
  162: 1254,
  163: 1258,
  177: 1255,
  178: 1256,
  186: 1257,
  204: 1251,
  222: 874,
  238: 1250,
  254: 437,
  255: 850,
};

/** What a font says about the bytes set in it. */
export interface FontInfo {
  readonly charset: number | undefined;
  readonly cpg: number | undefined;
  readonly glyphs: Glyphs | undefined;
}

/**
 * Picks the code page for text in a font.
 * @param font - The font, if the table has it
 * @param fallback - Code page of the document
 * @returns {number} A Windows code page number
 */
export function codePageOf(font: FontInfo | undefined, fallback: number): number {
  if (font?.cpg !== undefined) return font.cpg;
  const charset = font?.charset;
  if (charset === undefined || !Object.hasOwn(CHARSET_PAGES, charset)) return fallback;
  return CHARSET_PAGES[charset]!;
}

const decoders = new Map<string, TextDecoder>();

/** Reads plain ASCII, most of any file, faster than spreading it into code points. */
const ascii = new TextDecoder();

/**
 * Reads bytes in a code page. Bytes past ASCII in a code page nothing here reads become U+FFFD.
 * @param bytes - The data
 * @param codePage - Windows code page number
 * @returns {string} The text
 */
export function decodeBytes(bytes: Uint8Array, codePage: number): string {
  if (bytes.every((byte) => byte < 0x80)) return ascii.decode(bytes);
  if (Object.hasOwn(LABELS, codePage)) {
    const label = LABELS[codePage]!;
    const decoder = decoders.get(label) ?? new TextDecoder(label, { ignoreBOM: true });
    decoders.set(label, decoder);
    return decoder.decode(bytes);
  }
  const high = Object.hasOwn(DOS, codePage) ? DOS[codePage]! : "";
  let text = "";
  for (const byte of bytes) {
    text += byte < 0x80 ? String.fromCodePoint(byte) : (high[byte - 0x80] ?? "\uFFFD");
  }
  return text;
}

/** The glyphs of a symbol font. */
export interface Glyphs {
  readonly table: readonly string[];
  /** Named a symbol font, so its ASCII bytes are glyphs too and not letters. */
  readonly named: boolean;
}

/**
 * Finds the glyphs a font draws instead of letters. A font that only claims a symbol charset is
 * read as Symbol where it uses private codes.
 * @param name - Name of the font
 * @param charset - Its `\fcharset`
 * @returns {Glyphs | undefined} Nothing for a font of letters
 */
export function glyphsOf(name: string, charset: number | undefined): Glyphs | undefined {
  const table = symbolFont(name);
  if (table) return { table: shared(table), named: true };
  if (/^(?:wingdings [23]|webdings)$/iu.test(name)) return { table: [], named: true };
  return charset === 2 ? { table: shared(symbolFont("Symbol")!), named: false } : undefined;
}

/** The core hands out a new array for every font, so fonts share the first of each. */
const tables = new Map<string, readonly string[]>();

function shared(table: readonly string[]): readonly string[] {
  const key = table.join("");
  const known = tables.get(key);
  if (known) return known;
  tables.set(key, table);
  return table;
}

/**
 * Maps the glyph codes of a symbol font to Unicode.
 * @param codes - Bytes, or the code points `\u` gave
 * @param glyphs - The symbol font
 * @returns {string} The text, U+FFFD for each glyph without a mapping
 */
export function symbolText(codes: Iterable<number>, glyphs: Glyphs): string {
  let text = "";
  for (const value of codes) text += glyphText(value, glyphs);
  return text;
}

function glyphText(value: number, { table, named }: Glyphs): string {
  const inPrivate = value >= 0xf000 && value <= 0xf0ff;
  const byte = inPrivate ? value - 0xf000 : value;
  if (byte > 0xff) return String.fromCodePoint(value);
  if (byte === 0x09) return "\t";
  if (!named && !inPrivate) return decodeBytes(Uint8Array.of(byte), 1252);
  const glyph = table[byte];
  return glyph === undefined || glyph === "\0" ? "\uFFFD" : glyph;
}
