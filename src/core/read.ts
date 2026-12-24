import { EncryptedError, UnsupportedFormatError } from "./errors.ts";
import type { Inspection, InspectOptions, ReadOptions } from "./format.ts";
import { identify, whyUnreadable } from "./identify.ts";
import type { Document } from "./model.ts";
import { create } from "./registry.ts";

/** The registry key to read by, for bytes `identify` gets wrong or can't tell. */
interface Forced {
  readonly format?: string;
}

function formatOf(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("a document is read from a Uint8Array");
  const found = identify(bytes);
  if (found?.readable === true) return found.format;
  const problem = whyUnreadable(bytes);
  if (found?.format !== "office-encrypted") throw new UnsupportedFormatError(problem);
  throw new EncryptedError(problem, { reason: "unsupported" });
}

/**
 * Reads a document of any registered format. Only that format's parser gets loaded.
 * @param bytes - The file
 * @param options - Pages, password, size limit, or the format when you know better
 * @returns {Promise<Document>} Its content and what got lost
 * @throws {UnsupportedFormatError} When no format reads it
 * @throws {EncryptedError} When it takes a password
 * @throws {MalformedError} When nothing can be saved
 * @throws {LimitError} When it unpacks to more than `maxBytes`
 */
export async function read(
  bytes: Uint8Array,
  options: ReadOptions & Forced = {},
): Promise<Document> {
  const format = await create(options.format ?? formatOf(bytes));
  return format.read(bytes, options);
}

/**
 * Reads what a document says about itself: title, authors, dates, page count and contents.
 * @param bytes - The file
 * @param options - Password, size limit, or the format when you know better
 * @returns {Promise<Inspection>} Metadata and table of contents
 * @throws {UnsupportedFormatError} When no format reads it
 * @throws {EncryptedError} When it takes a password
 */
export async function inspect(
  bytes: Uint8Array,
  options: InspectOptions & Forced = {},
): Promise<Inspection> {
  const format = await create(options.format ?? formatOf(bytes));
  return format.inspect(bytes, options);
}
