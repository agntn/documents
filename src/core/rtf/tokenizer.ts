/** Splits RTF bytes into groups, control words and runs of text, one token per call. */

export type TokenKind = "open" | "close" | "word" | "symbol" | "hex" | "text" | "bin" | "end";

const OPEN = 0x7b;
const CLOSE = 0x7d;
const BACKSLASH = 0x5c;
const CR = 0x0d;
const LF = 0x0a;
const TAB = 0x09;
const QUOTE = 0x27;
const MINUS = 0x2d;
const SPACE = 0x20;

/** Longest control word and number taken, well past anything a writer emits. */
const MAX_WORD = 64;
const MAX_DIGITS = 10;

function isLetter(byte: number): boolean {
  return (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x41 && byte <= 0x5a);
}

function isDigit(byte: number): boolean {
  return byte >= 0x30 && byte <= 0x39;
}

/** What ends a run of plain text. */
const TEXT_ENDS = new Set([OPEN, CLOSE, BACKSLASH, CR, LF, 0]);

function hexDigit(byte: number | undefined): number {
  if (byte === undefined) return -1;
  if (isDigit(byte)) return byte - 0x30;
  const lower = byte | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
}

export class RtfTokenizer {
  readonly bytes: Uint8Array;
  pos = 0;
  /** Control word or symbol of the last token. */
  name = "";
  /** Number after a control word, `undefined` without one. */
  param: number | undefined = undefined;
  /** Byte of a `\'hh` escape, or the start of a text or binary run. */
  start = 0;
  end = 0;
  /** Whether a `\bin` ran past the end of the file. */
  cut = false;

  /** @param bytes - The whole file */
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  next(): TokenKind {
    for (let byte = this.bytes[this.pos]; byte !== undefined; byte = this.bytes[this.pos]) {
      const token = this.#tokenAt(byte);
      if (token !== undefined) return token;
    }
    return "end";
  }

  #tokenAt(byte: number): TokenKind | undefined {
    if (byte === BACKSLASH) return this.#control();
    if (byte === OPEN || byte === CLOSE) {
      this.pos++;
      return byte === OPEN ? "open" : "close";
    }
    if (byte !== CR && byte !== LF && byte !== 0) return this.#text();
    this.pos++;
    return undefined;
  }

  /**
   * Jumps to the brace that closes the current group, past everything in it.
   * @returns {boolean} False when the file ends first
   */
  skipGroup(): boolean {
    const bytes = this.bytes;
    let depth = 0;
    for (let at = this.pos; at < bytes.length; at++) {
      const byte = bytes[at];
      if (byte === BACKSLASH) at = this.#skipControl(at + 1) - 1;
      else if (byte === OPEN) depth++;
      else if (byte === CLOSE && depth-- === 0) {
        this.pos = at;
        return true;
      }
    }
    this.pos = bytes.length;
    return false;
  }

  #skipControl(at: number): number {
    const bytes = this.bytes;
    if (bytes[at] !== 0x62 || bytes[at + 1] !== 0x69 || bytes[at + 2] !== 0x6e) return at + 1;
    this.pos = at - 1;
    return this.#control() === "bin" ? this.pos : at + 1;
  }

  #text(): TokenKind {
    const bytes = this.bytes;
    let at = this.pos + 1;
    while (at < bytes.length && !TEXT_ENDS.has(bytes[at]!)) at++;
    this.start = this.pos;
    this.end = at;
    this.pos = at;
    return "text";
  }

  #control(): TokenKind | undefined {
    const byte = this.bytes[this.pos + 1];
    if (byte === undefined) {
      this.pos = this.bytes.length;
      return "end";
    }
    if (isLetter(byte)) return this.#word();
    this.pos += 2;
    if (byte === QUOTE) return this.#hex();
    this.name = byte === CR || byte === LF ? "par" : byte === TAB ? "tab" : "";
    if (this.name !== "") {
      this.param = undefined;
      return "word";
    }
    this.name = String.fromCodePoint(byte);
    this.start = this.pos - 1;
    return "symbol";
  }

  #hex(): TokenKind | undefined {
    const high = hexDigit(this.bytes[this.pos]);
    const low = hexDigit(this.bytes[this.pos + 1]);
    if (high < 0) return undefined;
    this.pos += low < 0 ? 1 : 2;
    this.start = low < 0 ? high : high * 16 + low;
    return "hex";
  }

  #word(): TokenKind {
    const bytes = this.bytes;
    let at = this.pos + 1;
    let name = "";
    while (name.length < MAX_WORD && isLetter(bytes[at] ?? 0)) {
      name += String.fromCodePoint(bytes[at++]!);
    }
    this.name = name;
    this.param = undefined;
    this.pos = at;
    this.#number();
    if (bytes[this.pos] === SPACE) this.pos++;
    return name === "bin" ? this.#binary() : "word";
  }

  #number(): void {
    const bytes = this.bytes;
    const negative = bytes[this.pos] === MINUS;
    let at = negative ? this.pos + 1 : this.pos;
    if (!isDigit(bytes[at] ?? 0)) return;
    let value = 0;
    for (let digits = 0; digits < MAX_DIGITS && isDigit(bytes[at] ?? 0); digits++) {
      value = value * 10 + bytes[at++]! - 0x30;
    }
    this.param = negative ? -value : value;
    this.pos = at;
  }

  #binary(): TokenKind {
    const length = Math.max(0, this.param ?? 0);
    this.start = this.pos;
    this.end = Math.min(this.bytes.length, this.pos + length);
    this.cut ||= this.pos + length > this.bytes.length;
    this.pos = this.end;
    return "bin";
  }
}
