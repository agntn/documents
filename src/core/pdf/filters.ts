/** Unpacks streams. Image codecs stay packed: a JPEG inside a PDF is a JPEG file already. */
import { deflate } from "@agntn/compressions/deflate";
import { type Budget, inflate } from "../bytes.ts";

/** Numbers a filter reads from its parameters, with the defaults of the specification. */
export interface FilterParams {
  readonly predictor: number;
  readonly colors: number;
  readonly bits: number;
  readonly columns: number;
  readonly earlyChange: number;
}

/** What one filter gave. */
export interface Unpacked {
  readonly bytes: Uint8Array;
  /** Whether the data broke off early. */
  readonly damaged: boolean;
}

type Filter = (data: Uint8Array, params: FilterParams, budget: Budget) => Unpacked;

const FILTERS: Readonly<Record<string, Filter>> = {
  FlateDecode: flate,
  Fl: flate,
  LZWDecode: lzw,
  LZW: lzw,
  ASCII85Decode: ascii85,
  A85: ascii85,
  ASCIIHexDecode: asciiHex,
  AHx: asciiHex,
  RunLengthDecode: runLength,
  RL: runLength,
};

/**
 * Finds the function behind a filter name.
 * @param name - Full or short name
 * @returns {Filter | undefined} Nothing for an image codec or an unknown filter
 */
export function filterOf(name: string): Filter | undefined {
  return Object.hasOwn(FILTERS, name) ? FILTERS[name] : undefined;
}

/** Bytes that grow while a filter writes, charged to the budget as they do. */
class Sink {
  readonly #budget: Budget;
  #bytes = new Uint8Array(4096);
  #length = 0;

  constructor(budget: Budget) {
    this.#budget = budget;
  }

  push(byte: number): void {
    this.room(1);
    this.#bytes[this.#length++] = byte;
  }

  append(bytes: Uint8Array): void {
    this.room(bytes.length);
    this.#bytes.set(bytes, this.#length);
    this.#length += bytes.length;
  }

  /**
   * Makes room, doubling so that a long stream is copied only a few times.
   * @param count - Bytes about to be written
   */
  room(count: number): void {
    const needed = this.#length + count;
    if (needed <= this.#bytes.length) return;
    if (needed > this.#budget.left) throw this.#budget.exceeded();
    const grown = new Uint8Array(Math.max(needed, this.#bytes.length * 2));
    grown.set(this.#bytes.subarray(0, this.#length));
    this.#bytes = grown;
  }

  finish(damaged: boolean): Unpacked {
    this.#budget.spend(this.#length);
    return { bytes: this.#bytes.slice(0, this.#length), damaged };
  }
}

/**
 * Inflates, with or without the zlib header, which some writers leave out or get wrong.
 * @param data - Packed bytes
 * @param params - Predictor and its columns
 * @param budget - What may still be unpacked
 * @returns {Unpacked} The bytes, predictor undone
 */
function flate(data: Uint8Array, params: FilterParams, budget: Budget): Unpacked {
  const wrapped = ((data[0] ?? 0) & 15) === 8 && ((data[0]! << 8) | (data[1] ?? 0)) % 31 === 0;
  const plain = inflate(data, wrapped ? "zlib" : "raw", budget);
  if (!plain.damaged) return predicted(plain, params);
  if (plain.bytes.length === 0) {
    const again = inflate(data.subarray(2), "raw", budget);
    return predicted({ bytes: again.bytes, damaged: true }, params);
  }
  const damaged = !wrapped || !endsWhole(data, plain.bytes.length);
  return predicted({ bytes: plain.bytes, damaged }, params);
}

/** Bytes behind deflate data in a whole zlib stream: the checksum and a line end. */
const BEHIND_DATA = 6;

/**
 * Tells whether a zlib stream broke off only in its checksum, which is wrong or cut off: then the
 * data still ends where it says it does, at the end. Corrupted data may seem to end too, but early.
 * @param data - The whole stream
 * @param length - What the first run unpacked, so this one can't need more
 * @returns {boolean} Whether nothing is lost
 */
function endsWhole(data: Uint8Array, length: number): boolean {
  const options = { container: "raw", limit: length + 1, partial: true } as const;
  const { details } = deflate.decompress(data.subarray(2), options);
  return details["error"] === undefined && Number(details["trailing"] ?? 0) <= BEHIND_DATA;
}

/** Widest code of a PDF LZW stream. */
const LZW_BITS = 12;
const LZW_CLEAR = 256;
const LZW_END = 257;

/** LZW as TIFF and PDF write it: highest bit first, and codes grow one entry early. */
class LzwDecoder {
  readonly #data: Uint8Array;
  readonly #early: number;
  readonly #sink: Sink;
  readonly #prefix = new Uint16Array(1 << LZW_BITS);
  readonly #suffix = new Uint8Array(1 << LZW_BITS);
  readonly #stack = new Uint8Array((1 << LZW_BITS) + 1);
  #bit = 0;
  #width = 9;
  #next = 258;
  #before = -1;
  #first = 0;

  constructor(data: Uint8Array, early: number, budget: Budget) {
    this.#data = data;
    this.#early = early;
    this.#sink = new Sink(budget);
    for (let byte = 0; byte < 256; byte++) this.#suffix[byte] = byte;
  }

  run(): Unpacked {
    for (;;) {
      const code = this.#code();
      if (code === LZW_END) return this.#sink.finish(false);
      if (code === LZW_CLEAR) this.#clear();
      else if (code === -1 || code > this.#next) return this.#sink.finish(true);
      else this.#expand(code);
    }
  }

  #code(): number {
    const at = this.#bit >>> 3;
    if (this.#bit + this.#width > this.#data.length * 8) return -1;
    const word =
      (this.#data[at]! << 16) | ((this.#data[at + 1] ?? 0) << 8) | (this.#data[at + 2] ?? 0);
    const shift = 24 - (this.#bit & 7) - this.#width;
    this.#bit += this.#width;
    return (word >>> shift) & ((1 << this.#width) - 1);
  }

  #clear(): void {
    this.#width = 9;
    this.#next = 258;
    this.#before = -1;
  }

  #expand(incoming: number): void {
    let top = this.#stack.length;
    let code = incoming;
    if (code === this.#next && this.#before !== -1) {
      this.#stack[--top] = this.#first;
      code = this.#before;
    }
    for (; code > LZW_END; code = this.#prefix[code]!) this.#stack[--top] = this.#suffix[code]!;
    this.#first = code & 0xff;
    this.#stack[--top] = this.#first;
    this.#sink.append(this.#stack.subarray(top));
    if (this.#before !== -1 && this.#next < 1 << LZW_BITS) {
      this.#prefix[this.#next] = this.#before;
      this.#suffix[this.#next++] = this.#first;
      if (this.#next + this.#early >= 1 << this.#width && this.#width < LZW_BITS) this.#width++;
    }
    this.#before = incoming;
  }
}

function lzw(data: Uint8Array, params: FilterParams, budget: Budget): Unpacked {
  return predicted(new LzwDecoder(data, params.earlyChange, budget).run(), params);
}

function ascii85(data: Uint8Array, _: FilterParams, budget: Budget): Unpacked {
  const sink = new Sink(budget);
  let group: number[] = [];
  for (const byte of data) {
    if (byte === 0x7e) break;
    if (byte === 0x7a && group.length === 0) sink.append(new Uint8Array(4));
    if (byte < 0x21 || byte > 0x75) continue;
    group.push(byte - 0x21);
    if (group.length < 5) continue;
    sink.append(fourBytes(group));
    group = [];
  }
  /** A group cut short stands for one byte less than its digits, filled up with the highest one. */
  if (group.length > 1) {
    const filled = [...group, 84, 84, 84].slice(0, 5);
    sink.append(fourBytes(filled).subarray(0, group.length - 1));
  }
  return sink.finish(false);
}

function fourBytes(digits: readonly number[]): Uint8Array {
  const value = digits.reduce((sum, digit) => sum * 85 + digit, 0) >>> 0;
  return Uint8Array.of(value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function asciiHex(data: Uint8Array, _: FilterParams, budget: Budget): Unpacked {
  const sink = new Sink(budget);
  let high = -1;
  for (const byte of data) {
    if (byte === 0x3e) break;
    const digit = Number.parseInt(String.fromCodePoint(byte), 16);
    if (Number.isNaN(digit)) continue;
    if (high !== -1) sink.push(high * 16 + digit);
    high = high === -1 ? digit : -1;
  }
  if (high !== -1) sink.push(high * 16);
  return sink.finish(false);
}

function runLength(data: Uint8Array, _: FilterParams, budget: Budget): Unpacked {
  const sink = new Sink(budget);
  let at = 0;
  while (at < data.length) {
    const count = data[at++]!;
    if (count === 128) return sink.finish(false);
    if (count < 128) {
      sink.append(data.subarray(at, at + count + 1));
      at += count + 1;
    } else sink.append(new Uint8Array(257 - count).fill(data[at++] ?? 0));
  }
  return sink.finish(false);
}

function predicted(unpacked: Unpacked, params: FilterParams): Unpacked {
  const { predictor, colors, bits, columns } = params;
  if (predictor < 2 || unpacked.bytes.length === 0) return unpacked;
  const pixel = Math.max(1, (colors * bits) >> 3);
  const row = Math.max(1, Math.ceil((colors * bits * columns) / 8));
  if (predictor !== 2) return { ...unpacked, bytes: pngRows(unpacked.bytes, row, pixel) };
  const bytes = unpacked.bytes.slice();
  const undo = bits === 8 ? addBytes : bits === 16 ? addWords : addBits;
  for (let start = 0; start < bytes.length; start += row) {
    undo(bytes.subarray(start, start + row), params);
  }
  return { ...unpacked, bytes };
}

/**
 * Adds to every sample of a row the one a pixel before it, as the TIFF predictor needs.
 * @param row - Samples of one byte, changed in place
 * @param params - How many samples make a pixel
 */
function addBytes(row: Uint8Array, params: FilterParams): void {
  const { colors } = params;
  for (let at = colors; at < row.length; at++) row[at] = row[at]! + row[at - colors]!;
}

function addWords(row: Uint8Array, { colors }: FilterParams): void {
  const view = new DataView(row.buffer, row.byteOffset, row.length);
  for (let at = colors * 2; at + 1 < row.length; at += 2) {
    view.setUint16(at, view.getUint16(at) + view.getUint16(at - colors * 2));
  }
}

function addBits(row: Uint8Array, { colors, bits, columns }: FilterParams): void {
  const mask = (1 << bits) - 1;
  const before = new Uint8Array(colors);
  const samples = Math.min(columns * colors, Math.floor((row.length * 8) / bits));
  for (let index = 0; index < samples; index++) {
    const at = (index * bits) >> 3;
    const shift = 8 - bits - ((index * bits) & 7);
    const value = ((row[at]! >> shift) + before[index % colors]!) & mask;
    before[index % colors] = value;
    row[at] = (row[at]! & ~(mask << shift)) | (value << shift);
  }
}

/**
 * Undoes the filter each PNG row names in its first byte.
 * @param data - Rows with their filter byte
 * @param row - Bytes in a row without it
 * @param pixel - Bytes between a value and the one on its left
 * @returns {Uint8Array} Plain rows
 */
function pngRows(data: Uint8Array, row: number, pixel: number): Uint8Array {
  const rows = Math.ceil(data.length / (row + 1));
  const out = new Uint8Array(rows * row);
  for (let index = 0; index < rows; index++) {
    const from = index * (row + 1);
    const line = data.subarray(from + 1, from + 1 + row);
    out.set(line, index * row);
    unfilterRow(
      out,
      { start: index * row, stop: index * row + line.length, row, pixel },
      data[from]!,
    );
  }
  const last = data.length - (rows - 1) * (row + 1) - 1;
  return out.subarray(0, (rows - 1) * row + Math.max(0, last));
}

interface RowSpan {
  readonly start: number;
  readonly stop: number;
  readonly row: number;
  readonly pixel: number;
}

/** What PNG adds to a byte, by the filter of its row, from the bytes left, above and between. */
const PNG_FILTERS: Readonly<Record<number, (left: number, up: number, corner: number) => number>> =
  {
    1: (left) => left,
    2: (_, up) => up,
    3: (left, up) => (left + up) >> 1,
    4: paeth,
  };

function unfilterRow(out: Uint8Array, { start, stop, row, pixel }: RowSpan, filter: number): void {
  const added = PNG_FILTERS[filter];
  if (!added) return;
  const below = start >= row;
  for (let at = start; at < stop; at++) {
    const inside = at - pixel >= start;
    const left = inside ? out[at - pixel]! : 0;
    const up = below ? out[at - row]! : 0;
    const corner = below && inside ? out[at - row - pixel]! : 0;
    out[at] = out[at]! + added(left, up, corner);
  }
}

/**
 * Picks the neighbor closest to left + up - corner, as PNG defines it.
 * @param left - Value on the left
 * @param up - Value above
 * @param corner - Value above on the left
 * @returns {number} One of the three
 */
export function paeth(left: number, up: number, corner: number): number {
  const byLeft = Math.abs(up - corner);
  const byUp = Math.abs(left - corner);
  const byCorner = Math.abs(left + up - 2 * corner);
  if (byLeft <= byUp && byLeft <= byCorner) return left;
  return byUp <= byCorner ? up : corner;
}
