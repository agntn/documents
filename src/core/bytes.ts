import { deflate } from "@agntn/compressions/deflate";
import { crc32 } from "@agntn/hashes/crc";
import { InvalidOptionError, LimitError } from "./errors.ts";

/** Most bytes a file may unpack to when `maxBytes` isn't set: 256 MiB. */
export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
/** Elements a file may turn into: tags, paragraphs, runs of text. Each takes a few hundred bytes. */
const MAX_OBJECTS = 4 * 1024 * 1024;
/** Characters an element has in an ordinary file. One with fewer counts as part of an element. */
const USUAL_LENGTH = 64;

/** Counts what a file unpacks to over all its parts, so a zip bomb stops early. */
export class Budget {
  readonly limit: number;
  #left: number;
  /** Elements the file may turn into, fewer under a small limit and more under a huge one. */
  readonly #objects: number;
  #held = 0;

  /** @param limit - Most bytes in total */
  constructor(limit: number = DEFAULT_MAX_BYTES) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new InvalidOptionError("maxBytes", "must be a positive integer");
    }
    this.limit = limit;
    this.#left = limit;
    const usual = Math.min(limit / USUAL_LENGTH, MAX_OBJECTS);
    this.#objects = Math.ceil(Math.max(usual, limit / (2 * USUAL_LENGTH)));
  }

  /**
   * Bytes still allowed.
   * @returns {number} Zero or more
   */
  get left(): number {
    return this.#left;
  }

  /**
   * Takes unpacked bytes off the budget.
   * @param bytes - How many
   * @throws {LimitError} When fewer are left
   */
  spend(bytes: number): void {
    if (bytes > this.#left) throw this.exceeded();
    this.#left -= bytes;
  }

  /**
   * Counts the objects built from a text, less what its length pays for. A megabyte of empty tags
   * makes a tree a hundred times as big, an ordinary document stays far below the limit.
   * @param objects - How many were built from this text so far
   * @param text - Length of the text
   * @param counted - What an earlier call for the same text gave back
   * @returns {number} How many of this text count by now, for the next call
   * @throws {LimitError} When there are too many to keep in memory
   */
  hold(objects: number, text: number, counted = 0): number {
    const due = Math.max(counted, objects - Math.floor(text / USUAL_LENGTH));
    this.#held += due - counted;
    if (this.#held <= this.#objects) return due;
    throw new LimitError(
      `the file holds more than ${this.#objects} elements, raise maxBytes if you trust it`,
    );
  }

  /**
   * Makes a full one with the same limit, for a file that is taken out of the document.
   * @returns {Budget} A budget of its own
   */
  renewed(): Budget {
    return new Budget(this.limit);
  }

  /**
   * Builds the error for a file that is too big.
   * @returns {LimitError} The error, for the caller to throw
   */
  exceeded(): LimitError {
    return new LimitError(
      `the file unpacks to more than ${this.limit} bytes, raise maxBytes if you trust it`,
    );
  }
}

/** What inflating gave. */
export interface Inflated {
  readonly bytes: Uint8Array;
  /** Whether the stream broke off, so `bytes` is only its start. */
  readonly damaged: boolean;
}

/**
 * Inflates a deflate stream and charges the budget for the output. With `partial`, compressions
 * reports a hit limit the same way as damage, so a full budget is what tells them apart.
 * @param data - The packed bytes
 * @param container - `raw` in a ZIP, `zlib` in a PDF
 * @param budget - What the file may still unpack to
 * @returns {Inflated} The bytes, or their start when the stream is broken
 * @throws {LimitError} When the output passes the budget
 */
export function inflate(data: Uint8Array, container: "raw" | "zlib", budget: Budget): Inflated {
  if (budget.left === 0) throw budget.exceeded();
  const { bytes, details } = deflate.decompress(data, {
    container,
    limit: budget.left,
    partial: true,
  });
  const damaged = details["error"] !== undefined;
  if (damaged && bytes.length === budget.left) throw budget.exceeded();
  budget.spend(bytes.length);
  return { bytes, damaged };
}

/**
 * Computes the CRC-32 a ZIP and a PNG carry.
 * @param bytes - The data
 * @returns {number} Unsigned 32-bit value
 */
export function checksum(bytes: Uint8Array): number {
  const digest = crc32(bytes);
  return new DataView(digest.buffer, digest.byteOffset, 4).getUint32(0);
}

/**
 * Maps every byte to the character with the same number, which `TextDecoder` can't: its latin1
 * is windows-1252.
 * @param bytes - The data
 * @returns {string} One character per byte
 */
export function binaryString(bytes: Uint8Array): string {
  const step = 8192;
  let text = "";
  for (let at = 0; at < bytes.length; at += step) {
    text += String.fromCodePoint(...bytes.subarray(at, at + step));
  }
  return text;
}

/**
 * Turns a string of byte values back into bytes.
 * @param text - One character per byte
 * @returns {Uint8Array} The data
 */
export function binaryBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let at = 0; at < text.length; at++) bytes[at] = text.codePointAt(at)!;
  return bytes;
}

/**
 * Joins byte arrays.
 * @param parts - The arrays in order
 * @returns {Uint8Array} One array
 */
export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const [first] = parts;
  if (first && parts.length === 1) return first;
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}
