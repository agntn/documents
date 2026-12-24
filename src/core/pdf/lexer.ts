/** Splits PDF syntax into values. It never throws: broken syntax reads as the nearest sane thing. */
import { binaryString, type Budget } from "../bytes.ts";
import { type PdfDict, PdfKeyword, PdfName, PdfRef, PdfString, type PdfValue } from "./objects.ts";

const SPACE = 1;
const DELIMITER = 2;

/** What each byte is: white space, a delimiter, or part of a word. */
const KINDS = /* @__PURE__ */ kinds();

function kinds(): Uint8Array {
  const table = new Uint8Array(256);
  for (const byte of [0, 9, 10, 12, 13, 32]) table[byte] = SPACE;
  for (const mark of "()<>[]{}/%") table[mark.codePointAt(0)!] = DELIMITER;
  return table;
}

/** Arrays and dictionaries inside each other. Real files stay under ten. */
const MAX_DEPTH = 64;
/** Values counted between two charges. */
const STEP = 4096;

/**
 * Makes a counter for the values a parser keeps, which charges every few thousand of them for the
 * memory they take beyond their text.
 * @param budget - What pays
 * @param text - Length of the text the values came from so far, which is charged already
 * @returns {() => void} To call once for each value kept
 */
export function holder(budget: Budget, text: () => number): () => void {
  let count = 0;
  let charged = 0;
  return () => {
    if (++count % STEP === 0) charged = budget.hold(count, text(), charged);
  };
}

/** Escapes of a literal string by the byte behind the backslash. */
const ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
};

/** Ends an array or a dictionary, or the input. */
const CLOSE_ARRAY = new PdfKeyword("]");
const CLOSE_DICT = new PdfKeyword(">>");
/** Words that only stand behind a dictionary. */
const AFTER_DICT = /^(?:endobj|stream|endstream)$/u;

const digitOf = (byte: number): number => {
  if (byte >= 48 && byte <= 57) return byte - 48;
  const letter = byte | 32;
  return letter >= 97 && letter <= 102 ? letter - 87 : -1;
};

/** Reads values one after the other. */
export class Lexer {
  readonly bytes: Uint8Array;
  /** Where the next read starts. */
  at: number;
  readonly end: number;
  /** Whether `1 0 R` is a reference, as in a file, or three words, as in a page. */
  readonly #references: boolean;
  #depth = 0;
  /** Told about each object that stays inside an array or a dictionary, to charge for it. */
  keep: (() => void) | undefined;

  /**
   * @param bytes - The file, or an unpacked stream
   * @param at - Where to start
   * @param references - Whether to look for references
   */
  constructor(bytes: Uint8Array, at = 0, references = true) {
    this.bytes = bytes;
    this.at = at;
    this.end = bytes.length;
    this.#references = references;
  }

  /** Moves past white space and comments. */
  skipSpace(): void {
    const { bytes, end } = this;
    let at = this.at;
    while (at < end) {
      const byte = bytes[at]!;
      if (byte === 0x25) while (at < end && bytes[at] !== 10 && bytes[at] !== 13) at++;
      else if (KINDS[byte] === SPACE) at++;
      else break;
    }
    this.at = at;
  }

  /**
   * Reads the next value or word.
   * @returns {PdfValue | PdfKeyword | undefined} Nothing at the end
   */
  read(): PdfValue | PdfKeyword | undefined {
    this.#skipStray();
    if (this.at >= this.end) return undefined;
    const byte = this.bytes[this.at]!;
    if (KINDS[byte] === DELIMITER) return this.#delimited(byte);
    const isNumber = (byte >= 48 && byte <= 57) || byte === 43 || byte === 45 || byte === 46;
    return isNumber ? this.#number() : this.#word();
  }

  /** Moves past white space, comments and every lone `>`, which closes nothing. */
  #skipStray(): void {
    this.skipSpace();
    while (this.bytes[this.at] === 0x3e && this.bytes[this.at + 1] !== 0x3e) {
      this.at++;
      this.skipSpace();
    }
  }

  /**
   * Reads the next value, taking a stray word for nothing.
   * @returns {PdfValue} `null` when there is none
   */
  value(): PdfValue {
    const value = this.read();
    return value === undefined || value instanceof PdfKeyword ? null : value;
  }

  /**
   * Tells whether a word comes next, and moves past it if so.
   * @param word - Such as `obj`
   * @returns {boolean} Whether it was there
   */
  take(word: string): boolean {
    this.skipSpace();
    for (let index = 0; index < word.length; index++) {
      if (this.bytes[this.at + index] !== word.codePointAt(index)) return false;
    }
    this.at += word.length;
    return true;
  }

  #delimited(byte: number): PdfValue | PdfKeyword | undefined {
    this.at++;
    switch (byte) {
      case 0x2f:
        return this.#name();
      case 0x28:
        return this.#literal();
      case 0x5b:
        return this.#nested(() => this.#array());
      case 0x3c:
        if (this.bytes[this.at] !== 0x3c) return this.#hex();
        this.at++;
        return this.#nested(() => this.#dict());
      case 0x5d:
        return CLOSE_ARRAY;
      case 0x3e:
        this.at++;
        return CLOSE_DICT;
      default:
        return new PdfKeyword(String.fromCodePoint(byte));
    }
  }

  /**
   * Reads something with values inside. Past the depth cap the inside is dropped.
   * @param inside - Reads the content
   * @returns {PdfValue} The value
   */
  #nested(inside: () => PdfValue): PdfValue {
    if (this.#depth >= MAX_DEPTH) return null;
    this.#depth++;
    const value = inside();
    this.#depth--;
    return value;
  }

  #array(): PdfValue[] {
    const items: PdfValue[] = [];
    for (;;) {
      const item = this.read();
      if (item === undefined || item === CLOSE_ARRAY) return items;
      if (item === CLOSE_DICT) continue;
      if (item instanceof PdfKeyword) {
        if (item.value === "endobj" || item.value === "endstream") return items;
        continue;
      }
      items.push(item);
      this.#keepItem(items);
    }
  }

  /**
   * Counts the item just added to an array: each object, and one number in eight, as a number takes
   * about that much less memory.
   * @param items - The array so far
   */
  #keepItem(items: readonly PdfValue[]): void {
    if (typeof items.at(-1) === "object" || items.length % 8 === 0) this.keep?.();
  }

  #dict(): PdfDict {
    const entries = new Map<string, PdfValue>();
    for (let key = this.#key(); key !== undefined; key = this.#key()) {
      const value = this.read();
      if (value === CLOSE_DICT) break;
      if (value === undefined || value instanceof PdfKeyword || entries.has(key)) continue;
      entries.set(key, value);
      /** An entry is as dear as an object, whatever it holds. */
      this.keep?.();
    }
    return entries;
  }

  /**
   * Reads up to the next key. A word that only stands behind a dictionary shows that this one was
   * never closed, and stays to be read again.
   * @returns {string | undefined} Nothing where the dictionary ends
   */
  #key(): string | undefined {
    for (;;) {
      const key = this.read();
      if (key === undefined || key === CLOSE_DICT) return undefined;
      if (key instanceof PdfName) return key.value;
      if (key instanceof PdfKeyword && AFTER_DICT.test(key.value)) {
        this.at -= key.value.length;
        return undefined;
      }
    }
  }

  #name(): PdfName {
    const { bytes } = this;
    const start = this.at;
    while (this.at < this.end && KINDS[bytes[this.at]!] === 0) this.at++;
    const raw = binaryString(bytes.subarray(start, this.at));
    if (!raw.includes("#")) return new PdfName(raw);
    return new PdfName(
      raw.replaceAll(/#[0-9a-fA-F]{2}/gu, (code) =>
        String.fromCodePoint(Number.parseInt(code.slice(1), 16)),
      ),
    );
  }

  /**
   * Reads a number the way viewers do: a second sign or a second point ends it.
   * @returns {PdfValue} A number, or the reference it starts
   */
  #number(): PdfValue {
    const { bytes } = this;
    const start = this.at;
    const sign = this.#sign();
    let value = this.#digits(0);
    if (bytes[this.at] === 46) {
      this.at++;
      const from = this.at;
      const fraction = this.#digits(0);
      value += fraction / 10 ** (this.at - from);
    } else if (this.#references && sign === 1 && this.at > start) {
      const reference = this.#reference(value);
      if (reference) return reference;
    }
    while (this.at < this.end && this.#joined()) this.at++;
    return Number.isFinite(value) ? sign * value : 0;
  }

  /**
   * Moves past the signs of a number. A minus anywhere among them makes it negative.
   * @returns {1 | -1} The sign
   */
  #sign(): 1 | -1 {
    let sign: 1 | -1 = 1;
    while (this.bytes[this.at] === 43 || this.bytes[this.at] === 45) {
      if (this.bytes[this.at] === 45) sign = -1;
      this.at++;
    }
    return sign;
  }

  /**
   * Tells whether the byte at hand is junk stuck to a number, not a word right behind it.
   * @returns {boolean} True for digits, signs and points
   */
  #joined(): boolean {
    const byte = this.bytes[this.at]!;
    return (byte >= 48 && byte <= 57) || byte === 45 || byte === 46;
  }

  #digits(from: number): number {
    let value = from;
    for (; this.at < this.end; this.at++) {
      const digit = this.bytes[this.at]! - 48;
      if (digit < 0 || digit > 9) break;
      value = value * 10 + digit;
    }
    return value;
  }

  /**
   * Looks ahead for the rest of `12 0 R`.
   * @param number - The object number already read
   * @returns {PdfRef | undefined} Nothing, and no move, when it is a plain number
   */
  #reference(number: number): PdfRef | undefined {
    const back = this.at;
    this.#blanks();
    const from = this.at;
    const generation = this.#digits(0);
    const some = this.at > from && this.at - from < 6;
    const apart = this.#blanks();
    const { bytes } = this;
    if (some && apart && bytes[this.at] === 0x52 && KINDS[bytes[this.at + 1] ?? 32] !== 0) {
      this.at++;
      return new PdfRef(number, generation);
    }
    this.at = back;
    return undefined;
  }

  /**
   * Moves past white space, but not past comments.
   * @returns {boolean} Whether there was any
   */
  #blanks(): boolean {
    const start = this.at;
    while (KINDS[this.bytes[this.at] ?? 47] === SPACE) this.at++;
    return this.at > start;
  }

  #word(): PdfValue | PdfKeyword {
    const { bytes } = this;
    const start = this.at;
    while (this.at < this.end && KINDS[bytes[this.at]!] === 0) this.at++;
    const word = binaryString(bytes.subarray(start, Math.min(this.at, start + 128)));
    if (word === "true") return true;
    if (word === "false") return false;
    return word === "null" ? null : new PdfKeyword(word);
  }

  #hex(): PdfString {
    const codes: number[] = [];
    let high = -1;
    while (this.at < this.end) {
      const byte = this.bytes[this.at++]!;
      if (byte === 0x3e) break;
      const digit = digitOf(byte);
      if (digit === -1) continue;
      if (high === -1) high = digit;
      else {
        codes.push(high * 16 + digit);
        high = -1;
      }
    }
    if (high !== -1) codes.push(high * 16);
    return new PdfString(binaryString(Uint8Array.from(codes)));
  }

  #literal(): PdfString {
    const { bytes, end } = this;
    let text = "";
    let from = this.at;
    let open = 1;
    while (this.at < end) {
      const byte = bytes[this.at]!;
      if (byte === 0x5c) {
        text += binaryString(bytes.subarray(from, this.at)) + this.#escape();
        from = this.at;
        continue;
      }
      if (byte === 0x28) open++;
      else if (byte === 0x29 && --open === 0) break;
      this.at++;
    }
    text += binaryString(bytes.subarray(from, this.at));
    this.at++;
    return new PdfString(text);
  }

  /**
   * Reads one escape and moves past it.
   * @returns {string} The character it stands for, nothing for a line end
   */
  #escape(): string {
    const { bytes } = this;
    const next = bytes[this.at + 1] ?? 10;
    this.at += 2;
    if (next === 13 && bytes[this.at] === 10) this.at++;
    if (next === 10 || next === 13) return "";
    if (next < 48 || next > 55) {
      const mark = String.fromCodePoint(next);
      return ESCAPES[mark] ?? mark;
    }
    return this.#octal(next - 48);
  }

  /**
   * Reads the rest of an escape written in octal.
   * @param first - Value of its first digit
   * @returns {string} The character, one byte
   */
  #octal(first: number): string {
    const { bytes } = this;
    let code = first;
    for (let digits = 1; digits < 3; digits++) {
      const digit = (bytes[this.at] ?? 0) - 48;
      if (digit < 0 || digit > 7) break;
      code = code * 8 + digit;
      this.at++;
    }
    return String.fromCodePoint(code & 0xff);
  }
}
