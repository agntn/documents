/** Reads PDF files: text by position, tables, pictures, bookmarks and what the file can't tell. */
import { type InspectOptions, type Inspection, Reading, type ReadOptions } from "../format.ts";
import type { Document, Page } from "../model.ts";
import { PdfBook } from "./book.ts";
import { pageBytes } from "./content.ts";
import { PdfFile, type PdfPage } from "./file.ts";

function open(bytes: Uint8Array, reading: Reading): { file: PdfFile; book: PdfBook } {
  const { budget, losses, options } = reading;
  const file = new PdfFile(bytes, { budget, losses, password: options.password });
  const book = new PdfBook(file, reading);
  if (book.catalog.hasScripts()) losses.add("macro");
  if (file.dict(file.catalog.get("AcroForm"))?.has("XFA") === true) {
    losses.add("object", { detail: "XFA form" });
  }
  return { file, book };
}

/**
 * Reads a PDF.
 * @param bytes - The file
 * @param options - Pages, limits and the password
 * @returns {Document} Its text, tables and pictures
 * @throws {MalformedError} When it is no PDF, or too little of it is left
 * @throws {EncryptedError} When it takes a password
 */
export function read(bytes: Uint8Array, options?: ReadOptions): Document {
  const reading = new Reading("pdf", "page", options);
  const { book } = open(bytes, reading);
  const count = book.pages.length;
  const wanted = reading.picker(count);
  const pages: Page[] = [];
  for (let number = 1; number <= count; number++) {
    if (wanted(number)) pages.push(book.page(number));
  }
  for (const [at, attached] of book.catalog.files().entries()) book.attach(attached, at);
  return reading.document({
    metadata: book.catalog.metadata(count),
    outline: book.catalog.outline(),
    pages,
    ...book.running,
    notes: book.notes,
  });
}

/**
 * Reads what a PDF says about itself, without its text.
 * @param bytes - The file
 * @param options - Limits and the password
 * @returns {Inspection} Metadata and bookmarks
 * @throws {MalformedError} When it is no PDF, or too little of it is left
 * @throws {EncryptedError} When it takes a password
 */
export function inspect(bytes: Uint8Array, options?: InspectOptions): Inspection {
  const reading = new Reading("pdf", "page", options);
  const { file, book } = open(bytes, reading);
  for (const [at, page] of book.pages.entries()) {
    if (isPicture(file, page)) reading.losses.add("no-text-layer", { page: at + 1 });
  }
  return reading.inspection(book.catalog.metadata(book.pages.length), book.catalog.outline());
}

/**
 * Tells whether a page can only be a picture: it draws pictures and no text.
 * @param file - The PDF
 * @param page - One of its pages
 * @returns {boolean} True for a page without a text layer
 */
function isPicture(file: PdfFile, page: PdfPage): boolean {
  const { resources } = page;
  const objects = [...(file.dict(resources.get("XObject"))?.values() ?? [])];
  const kinds = objects.map((value) => file.name(file.dict(value)?.get("Subtype")));
  if (kinds.length === 0 || kinds.some((kind) => kind !== "Image")) return false;
  const fonts = file.dict(resources.get("Font"))?.size ?? 0;
  return fonts === 0 || !hasText(pageBytes(file, page));
}

/**
 * Looks for the operators that show text, `Tj` and `TJ`.
 * @param bytes - What a page is written in
 * @returns {boolean} Whether one is there
 */
function hasText(bytes: Uint8Array): boolean {
  let at = bytes.indexOf(0x54);
  while (at !== -1) {
    if (bytes[at + 1] === 0x6a || bytes[at + 1] === 0x4a) return true;
    at = bytes.indexOf(0x54, at + 1);
  }
  return false;
}
