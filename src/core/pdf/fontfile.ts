/** Reads what an embedded font program says about its glyphs: their names and characters. */
import { binaryString } from "../bytes.ts";
import { glyphText } from "./glyphs.ts";
import { CFF_STRINGS, MAC_GLYPHS } from "./standard-data.ts";

/** The parts of a font program text extraction needs. */
export interface FontProgram {
  /** Glyph name of a one-byte code, by the encoding built into the font. */
  readonly name?: (code: number) => string | undefined;
  /** Text of a glyph by its number. */
  readonly text?: (glyph: number) => string | undefined;
  /** Glyph number of a one-byte code, in a TrueType font with its own encoding. */
  readonly glyph?: (code: number) => number | undefined;
  /** Glyphs and characters gone through to read it. A few bytes can ask for thousands. */
  readonly steps?: number;
}

/** Entries of one table a font may make this read. */
const MAX_ENTRIES = 1 << 17;
/** Characters all maps of a font may make this go through. */
const MAX_STEPS = 1 << 19;
/** Bytes of a glyph name that are read: PostScript allows 127. */
const MAX_NAME = 127;

/** Reads big-endian numbers, 0 past the end. */
class FontReader {
  readonly bytes: Uint8Array;
  at: number;

  constructor(bytes: Uint8Array, at = 0) {
    this.bytes = bytes;
    this.at = at;
  }

  number(size: number): number {
    let value = 0;
    for (let index = 0; index < size; index++) value = value * 256 + (this.bytes[this.at++] ?? 0);
    return value;
  }

  signed16(): number {
    const value = this.number(2);
    return value > 0x7fff ? value - 0x10000 : value;
  }

  get done(): boolean {
    return this.at >= this.bytes.length;
  }
}

/**
 * Reads the encoding in the clear part of a Type 1 font.
 * @param bytes - The program
 * @returns {FontProgram} Names by code, none for a font with the standard encoding
 */
export function type1Program(bytes: Uint8Array): FontProgram {
  const head = binaryString(bytes.subarray(0, 1 << 16));
  const clear = head.slice(0, Math.max(0, head.indexOf("eexec")) || head.length);
  const names = new Map<number, string>();
  const start = clear.indexOf("/Encoding");
  if (start === -1) return {};
  for (const [, code, name] of clear.slice(start).matchAll(/dup\s+(\d+)\s*\/(\S+)\s+put/gu)) {
    names.set(Number(code), name!);
  }
  return names.size > 0 ? { name: (code) => names.get(code) } : {};
}

type TopDict = ReadonlyMap<number, readonly number[]>;

/** Operators of a compact font's top dictionary. Two-byte ones are 1200 and up. */
const CHARSET = 15;
const ENCODING = 16;
const CHAR_STRINGS = 17;
const CID_KEYED = 1230;

/** A compact font, CFF. */
class CompactFont {
  readonly #reader: FontReader;
  /** Where each string of the font's own lies. */
  readonly #strings: readonly (readonly [number, number])[];
  readonly #top: TopDict;
  /** Characters its names may still have. A font uses each byte once, unless its strings overlap. */
  #left: number;

  constructor(bytes: Uint8Array) {
    this.#left = bytes.length;
    this.#reader = new FontReader(bytes, bytes[2] ?? 4);
    this.#index();
    const [top] = this.#index();
    this.#strings = this.#index();
    this.#top = topDict(new FontReader(bytes.subarray(0, top?.[1] ?? 0), top?.[0] ?? 0));
  }

  program(): FontProgram {
    const count = this.#glyphCount();
    if (this.#top.has(CID_KEYED) || count === 0) return {};
    const names = this.#charset(count);
    const codes = this.#encoding(names);
    return {
      steps: names.length,
      text: (glyph) => glyphText(names[glyph] ?? ""),
      ...(codes && { name: (code: number) => codes.get(code) }),
    };
  }

  /**
   * Reads a list of byte ranges and moves behind it.
   * @returns {[number, number][]} Start and end of each item
   */
  #index(): [number, number][] {
    const reader = this.#reader;
    const count = reader.number(2);
    if (count === 0) return [];
    const size = reader.number(1);
    if (size < 1 || size > 4 || reader.at + count * size > reader.bytes.length) return [];
    const offsets = Array.from({ length: count + 1 }, () => reader.number(size));
    const base = reader.at - 1;
    reader.at = base + offsets[count]!;
    return offsets.slice(0, -1).map((offset, at) => [base + offset, base + offsets[at + 1]!]);
  }

  #glyphCount(): number {
    const at = this.#top.get(CHAR_STRINGS)?.[0];
    if (at === undefined) return 0;
    this.#reader.at = at;
    return this.#reader.number(2);
  }

  #string(id: number): string {
    standardStrings ??= CFF_STRINGS.split(" ");
    const standard = standardStrings[id];
    if (standard !== undefined) return standard;
    const [from = 0, to = 0] = this.#strings[id - standardStrings.length] ?? [];
    const end = Math.min(to, from + MAX_NAME, from + this.#left);
    const name = binaryString(this.#reader.bytes.subarray(from, end));
    this.#left -= name.length;
    return name;
  }

  /**
   * Reads the name of every glyph.
   * @param count - Number of glyphs
   * @returns {string[]} By glyph number
   */
  #charset(count: number): string[] {
    const names = [".notdef"];
    const at = this.#top.get(CHARSET)?.[0] ?? 0;
    if (at <= 2) {
      return Array.from({ length: count }, (_, glyph) =>
        glyph === 0 ? ".notdef" : this.#string(glyph),
      );
    }
    const reader = this.#reader;
    reader.at = at;
    const format = reader.number(1);
    while (names.length < count && !reader.done) {
      const first = reader.number(2);
      const more = format === 0 ? 0 : reader.number(format);
      for (let step = 0; step <= more && names.length < count; step++) {
        names.push(this.#string(first + step));
      }
    }
    return names;
  }

  /**
   * Reads the built-in encoding.
   * @param names - Glyph names by number
   * @returns {ReadonlyMap<number, string> | undefined} Nothing for a predefined one
   */
  #encoding(names: readonly string[]): ReadonlyMap<number, string> | undefined {
    const at = this.#top.get(ENCODING)?.[0] ?? 0;
    if (at <= 1) return undefined;
    const reader = this.#reader;
    reader.at = at;
    const codes = new Map<number, string>();
    const format = reader.number(1);
    const count = reader.number(1);
    let glyph = 1;
    for (let index = 0; index < count; index++) {
      const first = reader.number(1);
      const more = (format & 0x7f) === 0 ? 0 : reader.number(1);
      for (let step = 0; step <= more; step++) codes.set(first + step, names[glyph++] ?? "");
    }
    for (const [code, name] of this.#supplements(format)) codes.set(code, name);
    return codes;
  }

  /**
   * Reads the codes added one by one behind the ranges, when the format says so.
   * @param format - First byte of the encoding
   * @returns {[number, string][]} Codes with their glyph names
   */
  #supplements(format: number): [number, string][] {
    if ((format & 0x80) === 0) return [];
    const reader = this.#reader;
    return Array.from({ length: reader.number(1) }, () => [
      reader.number(1),
      this.#string(reader.number(2)),
    ]);
  }
}

let standardStrings: readonly string[] | undefined;

function topDict(reader: FontReader): TopDict {
  const entries = new Map<number, readonly number[]>();
  let operands: number[] = [];
  while (!reader.done) {
    const byte = reader.number(1);
    if (byte > 21) {
      operands.push(dictNumber(reader, byte));
      continue;
    }
    entries.set(byte === 12 ? 1200 + reader.number(1) : byte, operands);
    operands = [];
  }
  return entries;
}

/**
 * Reads an operand of a font dictionary.
 * @param reader - Behind its first byte
 * @param first - That byte
 * @returns {number} Its value, 0 for a fraction, which no needed entry uses
 */
function dictNumber(reader: FontReader, first: number): number {
  if (first === 28) return reader.signed16();
  if (first === 29) return reader.number(4) | 0;
  if (first === 30) {
    while (!reader.done && (reader.number(1) & 15) !== 15);
    return 0;
  }
  if (first < 247) return first - 139;
  const low = reader.number(1) + 108;
  return first < 251 ? (first - 247) * 256 + low : -(first - 251) * 256 - low;
}

/**
 * Reads the names and the encoding of a compact font.
 * @param bytes - The program, bare CFF
 * @returns {FontProgram} Empty for a font keyed by glyph numbers
 */
export function compactProgram(bytes: Uint8Array): FontProgram {
  return new CompactFont(bytes).program();
}

/** One table of the character maps: which platform it is for and what it holds. */
interface GlyphMap {
  readonly platform: number;
  readonly encoding: number;
  readonly glyphs: ReadonlyMap<number, number>;
}

/**
 * Reads the character maps and glyph names of a TrueType or OpenType font.
 * @param bytes - The program
 * @returns {FontProgram} What it maps
 */
export function trueTypeProgram(bytes: Uint8Array): FontProgram {
  const tables = tableRanges(bytes);
  const compact = tables.get("CFF ");
  const named: FontProgram = compact ? compactProgram(compact) : {};
  const cmap = new GlyphMaps(tables.get("cmap") ?? new Uint8Array());
  const maps = cmap.all();
  const names = postNames(tables.get("post"));
  const byGlyph = reversed(maps);
  /** The maps that go by the codes of the font itself: Windows symbol, then Macintosh. */
  const symbol = maps.find((map) => map.platform === 3 && map.encoding === 0)?.glyphs;
  const mac = maps.find((map) => map.platform === 1)?.glyphs;
  return {
    ...named,
    steps: (named.steps ?? 0) + cmap.steps + names.length,
    text: (glyph) => byGlyph.get(glyph) ?? glyphText(names[glyph] ?? "") ?? named.text?.(glyph),
    glyph: (code) =>
      [symbol?.get(code), symbol?.get(0xf000 + code), mac?.get(code)].find((glyph) => glyph),
  };
}

function tableRanges(bytes: Uint8Array): ReadonlyMap<string, Uint8Array> {
  const reader = new FontReader(bytes, 4);
  const count = Math.min(reader.number(2), 64);
  reader.at = 12;
  const tables = new Map<string, Uint8Array>();
  for (let index = 0; index < count; index++) {
    const tag = binaryString(bytes.subarray(reader.at, reader.at + 4));
    reader.at += 8;
    const offset = reader.number(4);
    tables.set(tag, bytes.subarray(offset, offset + reader.number(4)));
  }
  return tables;
}

/** Reads the character maps of a TrueType font. */
class GlyphMaps {
  readonly #table: Uint8Array;
  /** Maps by where they start: several platforms often share one. */
  readonly #known = new Map<number, ReadonlyMap<number, number>>();
  #left = MAX_STEPS;

  /** @param table - The `cmap` table, empty when the font has none */
  constructor(table: Uint8Array) {
    this.#table = table;
  }

  /**
   * How many characters were gone through. Ranges may overlap, or lead to nothing.
   * @returns {number} For all maps together
   */
  get steps(): number {
    return MAX_STEPS - this.#left;
  }

  /**
   * Reads all of them.
   * @returns {readonly GlyphMap[]} In the order of the table
   */
  all(): readonly GlyphMap[] {
    const reader = new FontReader(this.#table, 2);
    const count = Math.min(reader.number(2), 32);
    return Array.from({ length: count }, (_, index) => {
      reader.at = 4 + index * 8;
      const [platform, encoding, offset] = [reader.number(2), reader.number(2), reader.number(4)];
      const glyphs = this.#known.get(offset) ?? this.#map(offset);
      this.#known.set(offset, glyphs);
      return { platform, encoding, glyphs };
    });
  }

  #map(start: number): ReadonlyMap<number, number> {
    const reader = new FontReader(this.#table, start);
    switch (reader.number(2)) {
      case 0:
        reader.at = start + 6;
        return this.#row(reader, { first: 0, length: 256, size: 1 });
      case 4:
        return this.#segments(start);
      case 6: {
        reader.at = start + 6;
        const [first, length] = [reader.number(2), reader.number(2)];
        return this.#row(reader, { first, length, size: 2 });
      }
      case 12:
        return this.#groups(start);
      default:
        return new Map();
    }
  }

  /**
   * Reads glyphs that stand one after another.
   * @param reader - At the first one
   * @param row - Code of the first, how many there are and bytes of each
   * @returns {ReadonlyMap<number, number>} Glyphs by code
   */
  #row(
    reader: FontReader,
    row: { readonly first: number; readonly length: number; readonly size: number },
  ): ReadonlyMap<number, number> {
    const glyphs = new Map<number, number>();
    const length = Math.min(row.length, this.#left);
    this.#left -= length;
    for (let at = 0; at < length; at++) glyphs.set(row.first + at, reader.number(row.size));
    return glyphs;
  }

  /**
   * Reads format 4, the usual map of the first 65536 characters.
   * @param start - Where the map starts
   * @returns {ReadonlyMap<number, number>} Glyphs by code
   */
  #segments(start: number): ReadonlyMap<number, number> {
    const table = this.#table;
    const glyphs = new Map<number, number>();
    const size = new FontReader(table, start + 6).number(2);
    const field = (part: number, index: number): FontReader =>
      new FontReader(table, start + 14 + part * size + (part > 0 ? 2 : 0) + index * 2);
    for (let index = 0; index * 2 < size && this.#left > 0; index++) {
      const end = field(0, index).number(2);
      const first = field(1, index).number(2);
      const delta = field(2, index).number(2);
      const offsets = field(3, index);
      const base = offsets.at;
      const offset = offsets.number(2);
      const length = Math.min(Math.min(end, 0xfffe) - first + 1, this.#left);
      this.#left -= Math.max(1, length);
      for (let at = 0; at < length; at++) {
        const code = first + at;
        const raw = offset === 0 ? code : new FontReader(table, base + offset + at * 2).number(2);
        if (raw !== 0) glyphs.set(code, (raw + delta) & 0xffff);
      }
    }
    return glyphs;
  }

  /**
   * Reads format 12, the map of all planes.
   * @param start - Where the map starts
   * @returns {ReadonlyMap<number, number>} Glyphs by code
   */
  #groups(start: number): ReadonlyMap<number, number> {
    const glyphs = new Map<number, number>();
    const reader = new FontReader(this.#table, start + 12);
    const count = reader.number(4);
    for (let index = 0; index < count && !reader.done && this.#left > 0; index++) {
      const [first, last, glyph] = [reader.number(4), reader.number(4), reader.number(4)];
      const length = Math.min(last - first + 1, this.#left);
      this.#left -= Math.max(1, length);
      for (let at = 0; at < length; at++) glyphs.set(first + at, glyph + at);
    }
    return glyphs;
  }
}

/**
 * Tells whether a map holds Unicode, so that it can be read backwards.
 * @param map - A character map of the font
 * @returns {boolean} True for the Unicode platform and the Windows encodings of Unicode
 */
function isUnicode(map: GlyphMap): boolean {
  const { platform, encoding } = map;
  return platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
}

/**
 * Turns the Unicode maps around: the character of each glyph, the lowest when there are more.
 * @param maps - All maps of the font
 * @returns {ReadonlyMap<number, string>} Text by glyph number
 */
function reversed(maps: readonly GlyphMap[]): ReadonlyMap<number, string> {
  const byGlyph = new Map<number, number>();
  for (const { glyphs } of maps.filter((map) => isUnicode(map))) {
    for (const [code, glyph] of glyphs) {
      const known = byGlyph.get(glyph);
      const isPrivate = code >= 0xe000 && code <= 0xf8ff;
      if (!isPrivate && code <= 0x10ffff && (known === undefined || code < known)) {
        byGlyph.set(glyph, code);
      }
    }
  }
  return new Map([...byGlyph].map(([glyph, code]) => [glyph, String.fromCodePoint(code)] as const));
}

function postNames(table: Uint8Array | undefined): readonly string[] {
  if (!table || new FontReader(table).number(4) !== 0x20000) return [];
  const reader = new FontReader(table, 32);
  const count = reader.number(2);
  const indexes = Array.from({ length: count }, () => reader.number(2));
  const own: string[] = [];
  while (!reader.done && own.length < MAX_ENTRIES) {
    const length = reader.number(1);
    own.push(binaryString(table.subarray(reader.at, reader.at + length)));
    reader.at += length;
  }
  const standard = MAC_GLYPHS.split(" ");
  return indexes.map((index) => standard[index] ?? own[index - standard.length] ?? "");
}
