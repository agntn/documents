/** Character maps: how a string splits into codes, and what each code stands for. */
import type { Budget } from "../bytes.ts";
import { Lexer } from "./lexer.ts";
import { PdfKeyword, PdfName, PdfString, type PdfValue } from "./objects.ts";

/** One code cut out of a string. */
export interface Code {
  readonly value: number;
  /** Bytes it took. */
  readonly size: number;
}

/** Codes of one length between two bounds, each byte within its own. */
interface CodeSpace {
  readonly size: number;
  readonly low: number;
  readonly high: number;
}

/** What a map gives. */
export interface CharacterMap {
  /** Cuts the next code out of a string. */
  readonly next: (raw: string, at: number) => Code;
  /** The glyph number of a code. */
  readonly cid: (code: number) => number;
  /** The text of a code, when the map knows it. */
  readonly text: (code: number) => string | undefined;
  /** Whether lines run from top to bottom. */
  readonly vertical: boolean;
}

/** Codes one map may define, repeated ones too. A font has 65,536 at most. */
const MAX_CODES = 1 << 18;
/** Bytes a single code may stand for. */
const MAX_TARGET = 512;
/** What a defined code costs in memory, its text aside. */
const ENTRY_BYTES = 64;

const byteAt = (raw: string, at: number): number => raw.codePointAt(at) ?? 0;

/**
 * Reads bytes of a string as one number, highest byte first.
 * @param raw - One character per byte
 * @param at - First byte to read
 * @param size - How many to read
 * @returns {number} Their value
 */
function numberOf(raw: string, at = 0, size: number = raw.length): number {
  let value = 0;
  for (let index = 0; index < size; index++) value = value * 256 + byteAt(raw, at + index);
  return value;
}

/**
 * Reads the target of a mapping: UTF-16, or a single byte from sloppy writers.
 * @param raw - One character per byte
 * @returns {string} The text
 */
function targetText(raw: string): string {
  if (raw.length === 1) return raw;
  let text = "";
  for (let at = 0; at + 1 < Math.min(raw.length, MAX_TARGET); at += 2) {
    text += String.fromCodePoint((byteAt(raw, at) << 8) | byteAt(raw, at + 1));
  }
  return text;
}

/**
 * Moves the last character of a mapping's target on by a number of steps.
 * @param text - The target of the first code of a range
 * @param step - How far into the range
 * @returns {string} The target of that code
 */
function stepped(text: string, step: number): string {
  if (step === 0 || text === "") return text;
  /** Found without splitting the text, as a range may ask for this sixty thousand times. */
  const at = text.length - ((text.codePointAt(text.length - 2) ?? 0) > 0xffff ? 2 : 1);
  const code = text.codePointAt(at)! + step;
  return text.slice(0, at) + String.fromCodePoint(Math.min(code, 0x10ffff));
}

/** A map written out in the file. */
export class EmbeddedMap implements CharacterMap {
  readonly #spaces: CodeSpace[] = [];
  readonly #texts = new Map<number, string>();
  readonly #cids = new Map<number, number>();
  /** Codes that may still be defined. */
  #room = MAX_CODES;
  #vertical = false;
  readonly #budget: Budget;

  /**
   * @param bytes - The unpacked map
   * @param budget - Pays for every code, as a few bytes of a range define thousands
   * @param base - The map it builds on
   */
  constructor(bytes: Uint8Array, budget: Budget, base?: CharacterMap) {
    this.#base = base;
    this.#budget = budget;
    const lexer = new Lexer(bytes, 0, false);
    const operands: PdfValue[] = [];
    for (let token = lexer.read(); token !== undefined; token = lexer.read()) {
      if (!(token instanceof PdfKeyword)) {
        operands.push(token);
        if (operands.length > 512) operands.splice(0, 256);
        continue;
      }
      this.#section(token.value, lexer, operands);
      operands.length = 0;
    }
  }

  readonly #base: CharacterMap | undefined;

  get vertical(): boolean {
    return this.#vertical || this.#base?.vertical === true;
  }

  next(raw: string, at: number): Code {
    if (this.#spaces.length === 0) return this.#base?.next(raw, at) ?? twoBytes(raw, at);
    for (let size = 1; size <= 4 && at + size <= raw.length; size++) {
      const value = numberOf(raw, at, size);
      if (this.#spaces.some((space) => space.size === size && within(value, space))) {
        return { value, size };
      }
    }
    const size = Math.min(...this.#spaces.map((space) => space.size), raw.length - at);
    return { value: numberOf(raw, at, size), size };
  }

  cid(code: number): number {
    return this.#cids.get(code) ?? this.#base?.cid(code) ?? 0;
  }

  text(code: number): string | undefined {
    return this.#texts.get(code) ?? this.#base?.text(code);
  }

  #section(word: string, lexer: Lexer, operands: readonly PdfValue[]): void {
    switch (word) {
      case "def": {
        const [key, value] = operands.slice(-2);
        if (key instanceof PdfName && key.value === "WMode") this.#vertical = value === 1;
        return;
      }
      case "begincodespacerange":
        return this.#entries(lexer, 2, ([low, high]) => this.#space(low, high));
      case "beginbfchar":
        return this.#entries(lexer, 2, ([code, target]) => this.#text([code, code, target]));
      case "beginbfrange":
        return this.#entries(lexer, 3, (entry) => this.#text(entry));
      case "begincidchar":
        return this.#entries(lexer, 2, ([code, cid]) => this.#cid([code, code, cid]));
      case "begincidrange":
        return this.#entries(lexer, 3, (entry) => this.#cid(entry));
    }
  }

  /**
   * Reads entries of a fixed length up to the word that ends the section.
   * @param lexer - Behind the word that starts it
   * @param size - Values in one entry
   * @param use - Takes one entry
   */
  #entries(lexer: Lexer, size: number, use: (entry: readonly PdfValue[]) => void): void {
    let entry: PdfValue[] = [];
    for (let token = lexer.read(); token !== undefined; token = lexer.read()) {
      if (token instanceof PdfKeyword) return;
      entry.push(token);
      if (entry.length < size) continue;
      use(entry);
      entry = [];
    }
  }

  #space(low: PdfValue | undefined, high: PdfValue | undefined): void {
    if (!(low instanceof PdfString) || !(high instanceof PdfString)) return;
    const size = low.raw.length;
    if (size < 1 || size > 4 || this.#spaces.length > 256) return;
    this.#spaces.push({ size, low: numberOf(low.raw), high: numberOf(high.raw) });
  }

  /**
   * Maps a run of codes to text.
   * @param entry - The first code, the last one, and the text of the first or a list with all of them
   */
  #text(entry: readonly (PdfValue | undefined)[]): void {
    const [low, high, target] = entry;
    const [from, to] = range(low, high);
    const textAt = targetsOf(target);
    for (let code = from; code <= to && this.#room-- > 0; code++) {
      const text = textAt(code - from);
      if (text === undefined) continue;
      this.#budget.spend(ENTRY_BYTES + 2 * text.length);
      this.#texts.set(code, text);
    }
  }

  /**
   * Maps a run of codes to glyph numbers.
   * @param entry - The first code, the last one, and the glyph number of the first
   */
  #cid(entry: readonly (PdfValue | undefined)[]): void {
    const [low, high, cid] = entry;
    if (typeof cid !== "number") return;
    const [from, to] = range(low, high);
    for (let code = from; code <= to && this.#room-- > 0; code++) {
      this.#budget.spend(ENTRY_BYTES);
      this.#cids.set(code, cid + code - from);
    }
  }
}

/**
 * Gives the text of each code of a range: its own from a list, or the first one moved on.
 * @param target - What the map says behind the range
 * @returns {(step: number) => string | undefined} The text by place in the range
 */
function targetsOf(target: PdfValue | undefined): (step: number) => string | undefined {
  if (Array.isArray(target)) {
    return (step) => {
      const one = (target as readonly PdfValue[])[step];
      return one instanceof PdfString ? targetText(one.raw) : undefined;
    };
  }
  if (!(target instanceof PdfString)) return () => undefined;
  const first = targetText(target.raw);
  return (step) => stepped(first, step);
}

function range(low: PdfValue | undefined, high: PdfValue | undefined): [number, number] {
  if (!(low instanceof PdfString) || !(high instanceof PdfString)) return [1, 0];
  const from = numberOf(low.raw);
  return [from, Math.min(numberOf(high.raw), from + 0xffff)];
}

/**
 * Compares byte by byte, as code spaces are boxes, not intervals.
 * @param value - A code of the length of the space
 * @param space - The bounds
 * @returns {boolean} Whether every byte lies within its own
 */
function within(value: number, space: CodeSpace): boolean {
  const { size, low, high } = space;
  for (let shift = 0; shift < size * 8; shift += 8) {
    const byte = Math.floor(value / 2 ** shift) & 0xff;
    const least = Math.floor(low / 2 ** shift) & 0xff;
    const most = Math.floor(high / 2 ** shift) & 0xff;
    if (byte < least || byte > most) return false;
  }
  return true;
}

function twoBytes(raw: string, at: number): Code {
  const size = Math.min(2, raw.length - at);
  return { value: numberOf(raw, at, size), size };
}

/** Codes are glyph numbers already. */
export const IDENTITY: CharacterMap = {
  next: twoBytes,
  cid: (code) => code,
  text: () => undefined,
  vertical: false,
};

/** Glyph numbers of a run of codes: its first and last code, and the glyph of the first. */
type CidRun = readonly [number, number, number];

const PROPORTIONAL: readonly CidRun[] = [[0x20, 0x7e, 1]];
const KATAKANA: CidRun = [0xa0, 0xdf, 326];

/**
 * The codes of each predefined map that are narrower than a Han character: Latin letters and
 * half width katakana, as Adobe's maps number them. Widths are listed by these numbers.
 */
const NARROW: readonly (readonly [RegExp, readonly CidRun[]])[] = [
  [
    /^GBK?-EUC-/u,
    [
      [0x20, 0x20, 7716],
      [0x21, 0x7e, 814],
    ],
  ],
  [/^(?:GBpc|GBKp|GBK2K|UniGB|UniCNS|UniKS|B5pc|HKscs|ETenms|KSCpc)/u, PROPORTIONAL],
  [/^KSCms-UHC-[HV]$/u, PROPORTIONAL],
  [/^(?:ETen|CNS-EUC)-/u, [[0x20, 0x7e, 13648]]],
  [/^(?:KSC-EUC|KSCms-UHC-HW)-/u, [[0x20, 0x7e, 8094]]],
  [/^90ms-/u, [[0x20, 0x7d, 231], [0x7e, 0x7e, 631], KATAKANA]],
  [/^(?:90msp|90pv|83pv)-/u, [[0x20, 0x7e, 1], KATAKANA]],
  [/^(?:Add|Ext)-RKSJ-/u, [[0x20, 0x7e, 231], KATAKANA]],
  [
    /^EUC-/u,
    [
      [0x20, 0x7e, 231],
      [0x8ea0, 0x8edf, 326],
    ],
  ],
  [
    /^UniJIS-UCS2-HW-/u,
    [
      [0x20, 0x5b, 231],
      [0x5c, 0x5c, 8719],
      [0x5d, 0x7e, 292],
      [0xff61, 0xff9f, 327],
    ],
  ],
  [
    /^UniJIS/u,
    [
      [0x20, 0x5b, 1],
      [0x5c, 0x5c, 97],
      [0x5d, 0x7e, 62],
      [0xff61, 0xff9f, 327],
    ],
  ],
];

/** Encodings behind the predefined maps that aren't Unicode, by a piece of their name. */
const LEGACY: readonly (readonly [RegExp, string])[] = [
  [/^GB/u, "gb18030"],
  [/B5/u, "big5"],
  [/RKSJ/u, "shift_jis"],
  [/^EUC-/u, "euc-jp"],
  [/^KSC/u, "euc-kr"],
];

/**
 * Finds a map by its name. Unicode maps and the old encodings read without their tables. Glyph
 * numbers, which only the widths need, are known for the narrow characters.
 * @param name - Such as `Identity-H` or `UniGB-UTF16-H`
 * @returns {CharacterMap | undefined} Nothing for an unknown name
 */
export function predefinedMap(name: string): CharacterMap | undefined {
  const vertical = name === "V" || name.endsWith("-V");
  if (name.startsWith("Identity")) return { ...IDENTITY, vertical };
  const cid = narrowCids(name);
  if (name.startsWith("Uni")) return { ...unicodeMap(name), cid, vertical };
  if (name.startsWith("CNS")) return { ...cnsMap(name), cid, vertical };
  if (name === "H" || name === "V") {
    const text = decoded("euc-jp");
    return { next: twoBytes, cid, text: (code) => text(code | 0x8080), vertical };
  }
  const label = LEGACY.find(([pattern]) => pattern.test(name))?.[1];
  if (label === undefined) return undefined;
  return { next: legacyCodes(label), cid, text: decoded(label), vertical };
}

/**
 * Numbers the narrow glyphs of a predefined map. Every other code gets glyph 0, which takes the
 * usual width.
 * @param name - Name of the map
 * @returns {CharacterMap["cid"]} The lookup
 */
function narrowCids(name: string): CharacterMap["cid"] {
  const runs = NARROW.find(([pattern]) => pattern.test(name))?.[1] ?? [];
  return (code) => {
    const run = runs.find(([first, last]) => code >= first && code <= last);
    return run ? run[2] + code - run[0] : 0;
  };
}

/**
 * Cuts the codes of a CNS 11643 map. Its planes have no decoder here, so only the ASCII of the EUC
 * form is sure.
 * @param name - Name of the map
 * @returns {Pick<CharacterMap, "next" | "text">} How to cut and read
 */
function cnsMap(name: string): Pick<CharacterMap, "next" | "text"> {
  if (!name.startsWith("CNS-EUC")) return { next: twoBytes, text: () => undefined };
  const text = (code: number): string | undefined =>
    code >= 32 && code < 127 ? String.fromCodePoint(code) : undefined;
  return { next: legacyCodes("euc-tw"), text };
}

function unicodeMap(name: string): Pick<CharacterMap, "next" | "text"> {
  const text = (code: number): string | undefined =>
    code > 0x10ffff ? undefined : String.fromCodePoint(code);
  if (name.includes("UTF32")) {
    return { next: (raw, at) => ({ value: numberOf(raw, at, 4), size: 4 }), text };
  }
  if (name.includes("UTF8")) return { next: legacyCodes("utf-8"), text: decoded("utf-8") };
  const next = (raw: string, at: number): Code => {
    const high = numberOf(raw, at, 2);
    if (high < 0xd800 || high > 0xdbff) return { value: high, size: 2 };
    const low = numberOf(raw, at + 2, 2);
    return { value: ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000, size: 4 };
  };
  return { next, text };
}

/**
 * Cuts codes out of a string in an old encoding by the first byte.
 * @param label - The encoding
 * @returns {CharacterMap["next"]} The cutter
 */
function legacyCodes(label: string): CharacterMap["next"] {
  const length = LENGTHS[label];
  return (raw, at) => {
    const first = byteAt(raw, at);
    const long = first < 0x80 ? 1 : (length?.(first, byteAt(raw, at + 1)) ?? 2);
    const size = Math.min(long, raw.length - at);
    return { value: numberOf(raw, at, size), size };
  };
}

/** Bytes of a code that doesn't start in ASCII, where an encoding doesn't always take two. */
const LENGTHS: Readonly<Record<string, (first: number, second: number) => number>> = {
  "utf-8": (first) => (first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : 2),
  shift_jis: (first) => (first >= 0xa1 && first <= 0xdf ? 1 : 2),
  "euc-tw": (first) => (first === 0x8e ? 4 : 2),
  gb18030: (_, second) => (second >= 0x30 && second <= 0x39 ? 4 : 2),
};

function decoded(label: string): (code: number) => string | undefined {
  const decoder = new TextDecoder(label);
  return (code) => {
    const bytes: number[] = [];
    for (let rest = code; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
    const text = decoder.decode(Uint8Array.from(bytes));
    return text === "" || text.includes("\uFFFD") ? undefined : text;
  };
}
