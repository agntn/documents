/** Reads an EPUB book: its spine as chapters, its contents and its footnotes. */
import { Reading, type Inspection, type InspectOptions, type ReadOptions } from "../format.ts";
import { Converter } from "../html/convert.ts";
import { Footnotes } from "../html/notes.ts";
import { LossLog } from "../losses.ts";
import type { Document, Note, OutlineEntry, Page } from "../model.ts";
import { headingOutline } from "../walk.ts";
import type { XmlElement } from "../xml.ts";
import { Book, type Chapter } from "./book.ts";
import type { Entry } from "./navigation.ts";

function footnotesOf(book: Book): Footnotes {
  const footnotes = new Footnotes({
    load: (path) => book.root(path),
    locate: (href, from) => book.locate(href, from),
  });
  for (const { path } of book.chapters) {
    if (book.text(path)?.includes("noteref")) footnotes.scan(path);
  }
  return footnotes;
}

/** The chapters of one reading and the notes they refer to. */
interface Converted {
  readonly pages: readonly Page[];
  readonly notes: readonly Note[];
}

/** What a reading converts and where its losses go. */
interface Request {
  readonly footnotes: Footnotes;
  readonly chapters: readonly Chapter[];
  readonly losses: LossLog;
}

function convert(book: Book, { footnotes, chapters, losses }: Request): Converted {
  const selection = footnotes.select(chapters.map((chapter) => chapter.path));
  const pages = chapters.map((chapter): Page => {
    const root = book.root(chapter.path);
    const converter = new Converter({
      ...book.context(chapter.path, chapter.number, losses),
      note: (reference) => selection.reference(reference, chapter.number),
      skip: (element) => selection.moved(element),
    });
    const blocks = root ? converter.blocks(root.children) : [];
    return { kind: "chapter", number: chapter.number, blocks };
  });
  const notes = selection.notes(({ nodes, path, page, backlink }) => {
    const skip = (element: XmlElement) => selection.moved(element) || backlink(element);
    const note = (reference: XmlElement) => selection.reference(reference, page);
    return new Converter({ ...book.context(path, page, losses), note, skip }).blocks(nodes);
  });
  return { pages, notes };
}

function whole(book: Book, footnotes: Footnotes): Converted {
  const losses = new LossLog("chapter");
  return convert(book, { footnotes, chapters: book.chapters, losses });
}

function outlineOf(book: Book, entries: readonly Entry[]): OutlineEntry[] {
  return entries.map(({ title, level, path }) => {
    const page = path === undefined ? undefined : book.numberOf(path);
    return { title, level, ...(page !== undefined && { page }) };
  });
}

function titlesOf(outline: readonly OutlineEntry[]): Map<number, string> {
  const titles = new Map<number, string>();
  for (const { title, page } of outline) {
    if (page !== undefined && !titles.has(page)) titles.set(page, title);
  }
  return titles;
}

function titled(pages: readonly Page[], outline: readonly OutlineEntry[]): Page[] {
  const titles = titlesOf(outline);
  return pages.map((page) => {
    const title = titles.get(page.number) ?? headingOutline([page])[0]?.title;
    return title === undefined ? page : { ...page, title };
  });
}

/**
 * Reads an EPUB book.
 * @param bytes - The file
 * @param options - Chapters and size limit
 * @returns {Document} Its content and what got lost
 * @throws {MalformedError} When there is no package document
 * @throws {EncryptedError} When every chapter is encrypted
 */
export function read(bytes: Uint8Array, options?: ReadOptions): Document {
  const reading = new Reading("epub", "chapter", options);
  const book = new Book(bytes, reading);
  const wanted = reading.picker(book.chapters.length);
  const footnotes = footnotesOf(book);
  const chapters = book.chapters.filter((chapter) => wanted(chapter.number));
  /* Converting every chapter first names each picture as a full read does. */
  const full = chapters.length < book.chapters.length ? whole(book, footnotes) : undefined;
  const made = convert(book, { footnotes, chapters, losses: reading.losses });
  const listed = outlineOf(book, book.contents());
  const outline = listed.length > 0 ? listed : headingOutline((full ?? made).pages);
  const pages = titled(made.pages, outline);
  return reading.document({ metadata: book.metadata, outline, pages, notes: made.notes });
}

/**
 * Reads what a book says about itself and its contents.
 * @param bytes - The file
 * @param options - Size limit
 * @returns {Inspection} Metadata and table of contents
 * @throws {MalformedError} When there is no package document
 * @throws {EncryptedError} When every chapter is encrypted
 */
export function inspect(bytes: Uint8Array, options?: InspectOptions): Inspection {
  const reading = new Reading("epub", "chapter", options);
  const book = new Book(bytes, reading);
  const listed = outlineOf(book, book.contents());
  const outline = listed.length > 0 ? listed : headingOutline(whole(book, footnotesOf(book)).pages);
  return reading.inspection(book.metadata, outline);
}
