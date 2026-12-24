/** Fonts of a PDF: what the codes of a string say, how wide they are and how they look. */
import { symbolCharacter, symbolFont } from "../symbols.ts";
import { collectionText } from "./cjk.ts";
import { type CharacterMap, EmbeddedMap, IDENTITY, predefinedMap } from "./cmap.ts";
import type { PdfFile } from "./file.ts";
import { compactProgram, type FontProgram, trueTypeProgram, type1Program } from "./fontfile.ts";
import { glyphText } from "./glyphs.ts";
import { EMPTY_DICT, type PdfDict, PdfName, type PdfStream, type PdfValue } from "./objects.ts";
import { STANDARD_ENCODING, STANDARD_WIDTHS } from "./standard-data.ts";

/** One drawn character. */
export interface Glyph {
  /** Its text, or nothing when neither the file nor the font says what it is. */
  readonly text: string | undefined;
  /** How far it moves the pen, as a share of the font size. */
  readonly width: number;
  /** Whether it is the one-byte code 32, which word spacing widens. */
  readonly space: boolean;
}

/** Greek capitals, ligatures and accents at the codes 0 to 31 of a TeX text font. */
const TEX_LOW =
  "\u0393\u0394\u0398\u039B\u039E\u03A0\u03A3\u03A5\u03A6\u03A8\u03A9\uFB00\uFB01\uFB02\uFB03\uFB04" +
  "\u0131\u0237\u0060\u00B4\u02C7\u02D8\u00AF\u02DA\u00B8\u00DF\u00E6\u0153\u00F8\u00C6\u0152\u00D8";

/** Where a TeX text font leaves ASCII. A typewriter font doesn't. */
const TEX_HIGH: Readonly<Record<string, string>> = {
  '"': "\u201D",
  "'": "\u2019",
  "\\": "\u201C",
  "^": "\u02C6",
  _: "\u02D9",
  "`": "\u2018",
  "{": "\u2013",
  "|": "\u2014",
  "}": "\u02DD",
  "~": "\u02DC",
  "\u007F": "\u00A8",
};

/** The 14 fonts every viewer has, and common names that mean the same metrics. */
const FAMILIES: readonly (readonly [RegExp, string])[] = [
  [/^symbol/iu, "Symbol"],
  [/dingbats/iu, "ZapfDingbats"],
  [/times|serif|roman|georgia|garamond|palatino|bookman|cambria/iu, "Times"],
];

/** Fonts that hold pieces of lines, arcs and arrows, not letters. */
const LINES = /^(?:LINEW?|LCIRCLEW?|XY(?:DASH|[ABCELU]\w*TIP|LINE\w*|BSQL|CIRC))\d*\b/iu;

/** A font as one page refers to it. */
export class PdfFont {
  readonly name: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly mono: boolean;
  readonly vertical: boolean;
  /** Whether glyphs without a name are drawings: in a Type 3 font and in one made of lines. */
  readonly drawing: boolean;
  /**
   * Size of its letters against the size the page sets. Not 1 only for bitmap fonts, which scale
   * themselves.
   */
  readonly em: number;
  readonly #glyphs = new Map<number, Glyph>();
  readonly #codes: CharacterMap;
  readonly #text: (code: number) => string | undefined;
  readonly #width: (code: number, text: string | undefined) => number;

  /**
   * @param file - The PDF
   * @param dict - The font dictionary
   */
  constructor(file: PdfFile, dict: PdfDict) {
    const source = sourceOf(file, dict);
    const { composite, descriptor, name } = source;
    this.name = name;
    this.drawing = file.name(dict.get("Subtype")) === "Type3" || LINES.test(name);
    const look = fontLook(file, name, descriptor);
    this.bold = look.bold;
    this.italic = look.italic;
    this.mono = look.mono;
    this.#codes = composite ? encodingMap(file, dict.get("Encoding")) : ONE_BYTE;
    this.vertical = composite && this.#codes.vertical;
    this.#text = textLookup(source, this.#codes);
    const widths = composite ? compositeWidths(source) : simpleWidths(source);
    this.#width = (code, text) => widths.width(this.#codes.cid(code), text);
    this.em = widths.em;
  }

  /**
   * Splits a string into drawn characters, one at a time, as a string may be megabytes long.
   * @param raw - The string, one character per byte
   * @yields {Glyph} In the order they are drawn
   */
  *glyphs(raw: string): Generator<Glyph, void> {
    for (let at = 0; at < raw.length;) {
      const { value, size } = this.#codes.next(raw, at);
      yield this.#glyph(value, size);
      at += Math.max(1, size);
    }
  }

  #glyph(code: number, size: number): Glyph {
    const key = code * 8 + size;
    const known = this.#glyphs.get(key);
    if (known) return known;
    const text = this.#text(code);
    const glyph = { text, width: this.#width(code, text), space: size === 1 && code === 32 };
    if (this.#glyphs.size < 65_536) this.#glyphs.set(key, glyph);
    return glyph;
  }
}

/** Codes of a simple font. */
const ONE_BYTE: CharacterMap = {
  next: (raw, at) => ({ value: raw.codePointAt(at)!, size: 1 }),
  cid: (code) => code,
  text: () => undefined,
  vertical: false,
};

interface FontSource {
  readonly file: PdfFile;
  readonly dict: PdfDict;
  /** The font that holds the glyphs: the same, or the one below a composite font. */
  readonly own: PdfDict;
  readonly descriptor: PdfDict;
  readonly name: string;
  /** Whether codes pick glyphs of another font, and may take more than one byte. */
  readonly composite: boolean;
}

/**
 * Finds the parts of a font: a composite one keeps its glyphs and descriptor in the font below.
 * @param file - The PDF
 * @param dict - The font dictionary
 * @returns {FontSource} Where to read the rest from
 */
function sourceOf(file: PdfFile, dict: PdfDict): FontSource {
  const type = file.name(dict.get("Subtype"));
  const below = file.dict(file.list(dict.get("DescendantFonts"))[0]);
  const composite = type === "Type0" && below !== undefined;
  const own = composite ? below! : dict;
  const descriptor = file.dict(own.get("FontDescriptor")) ?? EMPTY_DICT;
  const full = file.name(dict.get("BaseFont")) ?? file.name(descriptor.get("FontName")) ?? "";
  return { file, dict, own, descriptor, name: full.replace(/^[A-Z]{6}\+/u, ""), composite };
}

/**
 * Finds the text of the codes: what a map to Unicode says, else what the font itself does.
 * @param source - The font
 * @param codes - Its encoding
 * @returns {(code: number) => string | undefined} The lookup
 */
function textLookup(source: FontSource, codes: CharacterMap): (code: number) => string | undefined {
  const { file, dict, name } = source;
  const map = file.stream(dict.get("ToUnicode"));
  const unicode = map ? embeddedMap(file, map) : namedUnicode(file, dict);
  const fallback = source.composite ? compositeText(source, codes) : simpleText(source);
  const lines = LINES.test(name);
  return (code) => {
    if (lines) return undefined;
    const said = unicode?.text(code);
    const clean = said === undefined ? undefined : cleaned(said, name);
    return clean ?? fallback(code);
  };
}

/**
 * Checks what a map says. Broken maps point at nothing, at control characters, or at the private
 * range, where only symbol fonts make sense.
 * @param text - What the map gave
 * @param font - Name of the font
 * @returns {string | undefined} Usable text, or nothing
 */
function cleaned(text: string, font: string): string | undefined {
  if (/^[\t\n\r\u00A0]$/u.test(text)) return " ";
  let out = "";
  for (const character of text) {
    const code = character.codePointAt(0)!;
    const isPrivate = code >= 0xe000 && code <= 0xf8ff;
    const real = isPrivate ? symbolCharacter(font, code) : character;
    if (real === undefined || code < 32 || NONCHARACTERS.has(code)) return undefined;
    out += real;
  }
  return out === "" ? undefined : out;
}

/** The replacement character and the code that stands for nothing. */
const NONCHARACTERS: ReadonlySet<number> = new Set([0xfffd, 0xffff]);

/**
 * Some writers name a predefined map where a written one belongs.
 * @param file - The PDF
 * @param dict - The font dictionary
 * @returns {CharacterMap | undefined} Codes as Unicode, when the entry is a name
 */
function namedUnicode(file: PdfFile, dict: PdfDict): CharacterMap | undefined {
  const name = file.name(dict.get("ToUnicode"));
  if (name === undefined) return undefined;
  return { ...IDENTITY, text: (code) => String.fromCodePoint(Math.min(code, 0x10ffff)) };
}

function encodingMap(file: PdfFile, value: PdfValue | undefined, depth = 0): CharacterMap {
  const stream = file.stream(value);
  if (stream) return embeddedMap(file, stream, depth);
  return predefinedMap(file.name(value) ?? "") ?? IDENTITY;
}

/** Maps written out in streams, each parsed once however many fonts share it. */
const embedded = new WeakMap<PdfStream, EmbeddedMap>();
/** Maps a map may build on, one below the other, so that one that names itself ends. */
const MAX_BASES = 4;

function embeddedMap(file: PdfFile, stream: PdfStream, depth = 0): EmbeddedMap {
  const known = embedded.get(stream);
  if (known) return known;
  const below = depth < MAX_BASES ? stream.dict.get("UseCMap") : undefined;
  const base = below === undefined ? undefined : encodingMap(file, below, depth + 1);
  const map = new EmbeddedMap(file.data(stream).bytes, file.budget, base);
  embedded.set(stream, map);
  return map;
}

/** How the letters of a font look. */
export interface FontLook {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly mono: boolean;
}

/** Words in a name, or the first letters of a TeX font such as cmbx, ecti and sftt. */
const BOLD =
  /bold|black|heavy|demi(?!light)|semibd|-bd|,bd|^(?:cm|ec|sf|tc|la|rm)(?:bx|b|ssbx|ssdc)\w*\d/iu;
const ITALIC =
  /italic|oblique|slanted|kursiv|-it$|-obl|^(?:cm|ec|sf|tc|la)(?:ti|sl|bxti|bxsl|ssi|ssqi|itt|sltt)\w*\d/iu;
const MONO =
  /mono|courier|consol|typewriter|menlo|terminal|lettergothic|(?:source|fira)code|^(?:cm|ec|sf|tc|la)(?:tt|sltt|itt|vtt|tcsc|btt)\w*\d/iu;
/** Fonts of formulas, whose slanted letters aren't emphasis. */
const MATH = /^(?:cmmi|cmsy|cmex|msam|msbm|eu[fr]|lmmath)|math/iu;

function fontLook(file: PdfFile, name: string, descriptor: PdfDict): FontLook {
  const read = (key: string): number => file.number(descriptor.get(key)) ?? 0;
  const [flags, weight, angle] = [read("Flags"), read("FontWeight"), read("ItalicAngle")];
  return {
    bold: BOLD.test(name) || weight >= 600 || (flags & 0x40000) !== 0,
    italic: !MATH.test(name) && (ITALIC.test(name) || Math.abs(angle) >= 4 || (flags & 64) !== 0),
    mono: MONO.test(name) || (flags & 1) !== 0,
  };
}

/** What reads each kind of font program, with those read so far: many fonts may share one. */
const PROGRAMS = [
  { key: "FontFile", parse: type1Program, known: new WeakMap<PdfStream, FontProgram>() },
  { key: "FontFile2", parse: trueTypeProgram, known: new WeakMap<PdfStream, FontProgram>() },
  {
    key: "FontFile3",
    parse: (bytes: Uint8Array) => (bytes[0] === 1 ? compactProgram(bytes) : trueTypeProgram(bytes)),
    known: new WeakMap<PdfStream, FontProgram>(),
  },
] as const;

/**
 * Reads the font program, when there is one.
 * @param source - The font
 * @returns {FontProgram} Empty for a font that is not embedded
 */
function program(source: FontSource): FontProgram {
  const { file, descriptor } = source;
  for (const { key, parse, known } of PROGRAMS) {
    const stream = file.stream(descriptor.get(key));
    if (!stream) continue;
    const before = known.get(stream);
    if (before) return before;
    const { bytes } = file.data(stream);
    const made = parse(bytes);
    file.budget.hold(made.steps ?? 0, bytes.length);
    known.set(stream, made);
    return made;
  }
  return {};
}

/**
 * Reads something once, when it is first asked for.
 * @param make - Reads it
 * @returns {() => T} Gives the same result every time
 */
function once<T>(make: () => T): () => T {
  let made: { readonly value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

/**
 * Finds the text of one-byte codes: names the font dictionary gives, then its encoding, then what
 * the font program has built in.
 * @param source - The font
 * @returns {(code: number) => string | undefined} The lookup
 */
function simpleText(source: FontSource): (code: number) => string | undefined {
  const { file, dict, name } = source;
  const encoding = file.resolve(dict.get("Encoding"));
  const entries = file.dict(encoding);
  const names = differences(file, entries?.get("Differences"));
  const label = file.name(encoding) ?? file.name(entries?.get("BaseEncoding"));
  const inside = once(() => program(source));
  const base = baseEncoding(label);
  const symbols = symbolFont(name);
  const codes = file.name(dict.get("Subtype")) === "Type3" ? texCodes(names) : undefined;
  if (codes) {
    const widths = file.numbers(dict.get("Widths")).filter((width) => width > 0);
    const widest = widths.reduce((most, width) => Math.max(most, width), 0);
    const typewriter = widths.length > 0 && widths.every((width) => widest - width < 0.02 * widest);
    return (code) => texText(codes.get(code) ?? 128, typewriter);
  }
  return (code) => {
    const given = names.get(code);
    if (given !== undefined) return glyphText(given);
    if (base && !symbols) return base(code);
    return builtIn(code, { name, symbols, inside: inside() });
  };
}

interface BuiltIn {
  readonly name: string;
  readonly symbols: readonly string[] | undefined;
  readonly inside: FontProgram;
}

/**
 * Finds the text of a code by the font itself.
 * @param code - One byte
 * @param font - What is known of the font
 * @returns {string | undefined} Nothing when the font doesn't say
 */
function builtIn(code: number, font: BuiltIn): string | undefined {
  const { symbols, inside } = font;
  const symbol = encoded(symbols, code);
  if (symbol !== undefined) return symbol;
  const named = inside.name?.(code);
  if (named !== undefined) return glyphText(named);
  const glyph = inside.glyph?.(code);
  const text = glyph === undefined ? undefined : inside.text?.(glyph);
  return text ?? encoded(STANDARD_ENCODING, code);
}

/**
 * Looks a code up in the table of an encoding.
 * @param table - A character for each code, `\0` where there is none
 * @param code - One byte
 * @returns {string | undefined} The character
 */
function encoded(table: ArrayLike<string> | undefined, code: number): string | undefined {
  const character = table?.[code];
  return character === "\0" ? undefined : character;
}

/**
 * Reads the codes a font names itself in `Differences`: a number, then names from there on.
 * @param file - The PDF
 * @param value - The list
 * @returns {ReadonlyMap<number, string>} Glyph names by code
 */
function differences(file: PdfFile, value: PdfValue | undefined): ReadonlyMap<number, string> {
  const names = new Map<number, string>();
  let code = 0;
  for (const item of file.list(value)) {
    const entry = file.resolve(item);
    if (typeof entry === "number") code = entry;
    else if (entry instanceof PdfName && code < 256) names.set(code++, entry.value);
  }
  return names;
}

/**
 * Finds the TeX codes of a bitmap font, whose glyph names only repeat them: `a65` wherever it
 * stands, or `65`, `#41`, `BT` in base 36 and the character itself at their own place.
 * @param names - Glyph names by code
 * @returns {ReadonlyMap<number, number> | undefined} TeX codes by code, or nothing for real names
 */
function texCodes(names: ReadonlyMap<number, string>): ReadonlyMap<number, number> | undefined {
  const entries = [...names].filter(([, name]) => name !== ".notdef");
  if (entries.every(([, name]) => /^a\d{1,3}$/u.test(name))) {
    return new Map(entries.map(([code, name]) => [code, Number(name.slice(1))] as const));
  }
  const areCodes =
    entries.length > 1 && entries.every(([code, name]) => writtenCodes(name).includes(code));
  return areCodes ? new Map(entries.map(([code]) => [code, code] as const)) : undefined;
}

/**
 * Reads a glyph name as a code in every notation TeX drivers use.
 * @param name - The glyph name
 * @returns {number[]} The codes it could mean
 */
function writtenCodes(name: string): number[] {
  const number = /^[a-zA-Z]{0,2}(\d{1,3})$/u.exec(name)?.[1];
  const hex = /^#([0-9A-F]{2})$/u.exec(name)?.[1];
  const base36 = /^[A-H][0-9A-Z]$/u.test(name) ? [Number.parseInt(name, 36) - 360] : [];
  return [
    ...base36,
    ...(number === undefined ? [] : [Number(number)]),
    ...(hex === undefined ? [] : [Number.parseInt(hex, 16)]),
    ...(name.length === 1 ? [name.codePointAt(0)!] : []),
  ];
}

function texText(code: number, typewriter: boolean): string | undefined {
  if (code < 32) return TEX_LOW[code];
  if (code > 127) return undefined;
  const character = String.fromCodePoint(code);
  return (typewriter ? undefined : TEX_HIGH[character]) ?? character;
}

function baseEncoding(
  label: string | undefined,
): ((code: number) => string | undefined) | undefined {
  if (label === "StandardEncoding") {
    return (code) => encoded(STANDARD_ENCODING, code);
  }
  const charset = label === "MacRomanEncoding" ? "macintosh" : "windows-1252";
  if (label !== "WinAnsiEncoding" && label !== "MacRomanEncoding") return undefined;
  const table = new TextDecoder(charset).decode(Uint8Array.from({ length: 256 }, (_, at) => at));
  return (code) => {
    if (code < 32) return undefined;
    /** Viewers draw a bullet for codes the encoding leaves out. */
    return /[\u007F-\u009F]/u.test(table[code]!) ? "\u2022" : table[code];
  };
}

/**
 * Finds the text of the codes of a composite font without a map to Unicode: by the encoding when it
 * is Unicode or an old one, else backwards through the font program.
 * @param source - The font
 * @param codes - Its encoding
 * @returns {(code: number) => string | undefined} The lookup
 */
function compositeText(
  source: FontSource,
  codes: CharacterMap,
): (code: number) => string | undefined {
  const { file, own } = source;
  const inside = once(() => program(source));
  const table = once(() => {
    const stream = file.stream(own.get("CIDToGIDMap"));
    return stream && file.data(stream).bytes;
  });
  const system = file.dict(own.get("CIDSystemInfo"));
  const collection = collectionText(file.text(system?.get("Ordering")) ?? "");
  return (code) => {
    const known = codes.text(code);
    if (known !== undefined) return known;
    const cid = codes.cid(code);
    if (collection) return collection[cid];
    const map = table();
    const glyph = map ? (map[cid * 2] ?? 0) * 256 + (map[cid * 2 + 1] ?? 0) : cid;
    return inside().text?.(glyph);
  };
}

/** How wide the codes of a font are. */
interface Widths {
  readonly width: (code: number, text: string | undefined) => number;
  readonly em: number;
}

function simpleWidths(source: FontSource): Widths {
  const { file, dict, descriptor, name } = source;
  const first = file.number(dict.get("FirstChar")) ?? 0;
  const widths = file.numbers(dict.get("Widths"));
  const isType3 = file.name(dict.get("Subtype")) === "Type3";
  const scale = isType3 ? Math.abs(file.numbers(dict.get("FontMatrix"))[0] ?? 0.001) : 0.001;
  const missing = (file.number(descriptor.get("MissingWidth")) ?? 0) * scale;
  const standard = once(() => standardWidths(name, dict.has("FontDescriptor")));
  return {
    em: isType3 ? bitmapEm(widths, scale) : 1,
    width: (code, text) => {
      const given = widths[code - first];
      if (given !== undefined) return given * scale;
      return widths.length > 0 || isType3 ? missing : standard()(code, text);
    },
  };
}

/**
 * Guesses the letter size of a Type 3 font from its widths, as its own scale may be anything.
 * @param widths - Widths in the units of the font
 * @param scale - What one unit is worth
 * @returns {number} Twice the average width, which is about one em
 */
function bitmapEm(widths: readonly number[], scale: number): number {
  const some = widths.filter((width) => width > 0);
  if (some.length === 0) return 1;
  return Math.max(0.01, (2 * scale * some.reduce((sum, width) => sum + width, 0)) / some.length);
}

/**
 * Finds the widths of a font that brings none: one of the standard fonts, or one like them.
 * @param name - Name of the font
 * @param described - Whether a descriptor came with it
 * @returns {(code: number, text: string | undefined) => number} The lookup
 */
function standardWidths(
  name: string,
  described: boolean,
): (code: number, text: string | undefined) => number {
  if (/courier|mono|typewriter/iu.test(name)) return () => 0.6;
  const family = FAMILIES.find(([pattern]) => pattern.test(name))?.[1] ?? "Helvetica";
  const bold = /bold|black/iu.test(name);
  const italic = /italic|oblique/iu.test(name);
  const table = STANDARD_WIDTHS[tableName(family, bold, italic)]!;
  const isSymbol = family === "Symbol" || family === "ZapfDingbats";
  return (code, text) => {
    const place = isSymbol ? code : windowsCode(text);
    const width = place === undefined ? 0 : (table[place - 32] ?? 0);
    return (width || (described ? 500 : 556)) / 1000;
  };
}

function tableName(family: string, bold: boolean, italic: boolean): string {
  if (family === "Helvetica") return bold ? "Helvetica-Bold" : family;
  if (family !== "Times") return family;
  if (bold) return italic ? "Times-BoldItalic" : "Times-Bold";
  return italic ? "Times-Italic" : "Times-Roman";
}

let windowsCodes: ReadonlyMap<string, number> | undefined;

/**
 * Finds the windows-1252 code of a character, which orders the width tables.
 * @param text - What a glyph says
 * @returns {number | undefined} Nothing for a character outside that set
 */
function windowsCode(text: string | undefined): number | undefined {
  windowsCodes ??= new Map(
    Array.from(
      new TextDecoder("windows-1252").decode(Uint8Array.from({ length: 256 }, (_, at) => at)),
      (character, at) => [character, at] as const,
    ),
  );
  return text === undefined ? undefined : windowsCodes.get(text);
}

/**
 * Reads the widths of a composite font.
 * @param source - The font
 * @returns {Widths} The lookup, by glyph number
 */
function compositeWidths(source: FontSource): Widths {
  const { file, own } = source;
  const usual = (file.number(own.get("DW")) ?? 1000) / 1000;
  const widths = listedWidths(file, file.list(own.get("W")));
  return { em: 1, width: (cid) => widths.get(cid) ?? usual };
}

/**
 * Reads the list behind `W`: runs of widths from a glyph number on, or one width for a range.
 * @param file - The PDF
 * @param items - The list
 * @returns {ReadonlyMap<number, number>} Widths by glyph number, in shares of the font size
 */
function listedWidths(file: PdfFile, items: readonly PdfValue[]): ReadonlyMap<number, number> {
  const widths = new Map<number, number>();
  /** Counts entries over all runs, as one array may be listed again and again. */
  let room = 1 << 18;
  for (const [cid, width] of widthEntries(file, items)) {
    widths.set(cid, width / 1000);
    if (--room === 0) break;
  }
  return widths;
}

function* widthEntries(
  file: PdfFile,
  items: readonly PdfValue[],
): Generator<readonly [number, number], void> {
  for (let at = 0; at + 1 < items.length;) {
    const first = file.number(items[at]) ?? 0;
    const second = file.resolve(items[at + 1]);
    if (Array.isArray(second)) {
      for (const [step, width] of (second as readonly PdfValue[]).entries()) {
        yield [first + step, file.number(width) ?? 0];
      }
      at += 2;
      continue;
    }
    const last = Math.min(typeof second === "number" ? second : first, first + 0xffff);
    const width = file.number(items[at + 2]) ?? 0;
    for (let cid = first; cid <= last; cid++) yield [cid, width];
    at += 3;
  }
}
