/** Reads Excel workbooks: one page per sheet, its cells as tables as Excel shows them. */
import { Reading, type Inspection, type InspectOptions, type ReadOptions } from "../format.ts";
import type { Block, Document, Metadata, Note, OutlineEntry, Page } from "../model.ts";
import { CellBudget, type HeaderRow, type PlacedRow, sheetTables } from "../sheet.ts";
import { outsideHref } from "../walk.ts";
import type { CellSource } from "./excel/cells.ts";
import { persons, sheetComments } from "./excel/comments.ts";
import { drawingBlocks } from "./excel/drawing.ts";
import { rangeOf } from "./excel/grid.ts";
import { headerTexts } from "./excel/headers.ts";
import { Grid } from "./excel/layout.ts";
import { Relations } from "./excel/relations.ts";
import { sharedStrings } from "./excel/strings.ts";
import { Styles } from "./excel/styles.ts";
import { readWorkbook, type SheetEntry, type Workbook } from "./excel/workbook.ts";
import { Sheet, type SheetLink, walkSheet } from "./excel/worksheet.ts";
import { OfficePackage, type Relationship } from "./package.ts";

/** Sheet parts read by their relationship alone, so a missing one loses something. */
const COMMENT_PARTS = ["comments", "threadedComment"];

/** A workbook open for reading. */
interface Book {
  readonly reading: Reading;
  readonly pkg: OfficePackage;
  readonly relations: Relations;
  readonly workbook: Workbook;
}

function open(bytes: Uint8Array, options: ReadOptions | undefined): Book {
  const reading = new Reading("xlsx", "sheet", options);
  const pkg = new OfficePackage(bytes, reading, "xl/workbook.xml");
  const relations = new Relations(pkg);
  if (relations.of(pkg.main, "vbaProject").found || pkg.zip.has("xl/vbaProject.bin")) {
    reading.losses.add("macro");
  }
  const workbook = readWorkbook(pkg, relations);
  if (workbook.cut) reading.losses.add("damaged", { detail: "too many sheets, the rest left out" });
  return { reading, pkg, relations, workbook };
}

function about({ pkg, workbook }: Book): { metadata: Metadata; outline: OutlineEntry[] } {
  const outline = workbook.sheets.map(({ name }, at) => ({ title: name, level: 1, page: at + 1 }));
  return { metadata: { ...pkg.metadata(), pages: workbook.sheets.length }, outline };
}

/** What all sheets of one read share. */
class Sheets {
  readonly notes: Note[] = [];
  readonly header = new Set<string>();
  readonly footer = new Set<string>();
  readonly #book: Book;
  readonly #budget = new CellBudget();
  readonly #source: Omit<CellSource, "page">;
  readonly #people: ReadonlyMap<string, string>;
  /** Header rows of each table part, read once however many sheets list it. */
  readonly #tableHeaders = new Map<string, HeaderRow | undefined>();

  constructor(book: Book) {
    this.#book = book;
    const { pkg, workbook, reading } = book;
    const [strings] = pkg.related(pkg.main, "sharedStrings");
    const [styles] = pkg.related(pkg.main, "styles");
    this.#source = {
      strings: sharedStrings(strings && pkg.reader(strings.target), reading.budget),
      styles: new Styles(styles && pkg.xml(styles.target), workbook.date1904),
      date1904: workbook.date1904,
      losses: reading.losses,
      budget: reading.budget,
    };
    this.#people = persons(pkg);
  }

  page({ name, hidden, part }: SheetEntry, number: number): Page {
    const blocks = part ? this.#blocks(part, name, number) : [];
    if (!part) this.#book.reading.losses.add("damaged", { page: number, detail: "missing sheet" });
    return { kind: "sheet", number, title: name, ...(hidden && { hidden }), blocks };
  }

  #blocks({ target, type }: Relationship, name: string, page: number): Block[] {
    const { pkg, reading } = this.#book;
    const reader = pkg.reader(target)!;
    const sheet = new Sheet(this.#budget, { ...this.#source, page });
    walkSheet(reader, sheet);
    if (reader.damaged) reading.losses.add("damaged", { page, detail: target });
    if (/macrosheet$/iu.test(type)) reading.losses.add("macro");
    this.#collect(sheet, name, page);
    this.#missing(target, page);
    const rows = this.#rows(sheet, target, page);
    const tables = sheetTables(rows, this.#headers(sheet, target), this.#budget);
    const { blocks, omitted } = tables;
    if (omitted > 0) reading.losses.add("truncated", { page, count: omitted, detail: "rows" });
    return [...blocks, ...this.#drawing(sheet, target, page)];
  }

  #collect(sheet: Sheet, name: string, page: number): void {
    const { losses } = this.#book.reading;
    if (sheet.omitted > 0) losses.add("truncated", { page, count: sheet.omitted, detail: "rows" });
    if (sheet.objects.size > 0) losses.add("object", { page, count: sheet.objects.size });
    if (sheet.charts > 0) losses.add("chart", { page, count: sheet.charts, detail: "sparklines" });
    const { header, footer } = headerTexts(sheet.headerFooter, name);
    for (const text of header) this.header.add(text);
    for (const text of footer) this.footer.add(text);
  }

  #missing(part: string, page: number): void {
    const { relations, reading } = this.#book;
    for (const type of COMMENT_PARTS) {
      const { missing } = relations.of(part, type);
      if (missing) reading.losses.add("damaged", { page, detail: missing.target });
    }
  }

  #rows(sheet: Sheet, part: string, page: number): readonly PlacedRow[] {
    const { pkg, relations, reading } = this.#book;
    const grid = new Grid(sheet.rows, reading.losses, page);
    grid.link(sheet.links.map((link) => ({ ...link.range, href: this.#href(part, link) })));
    const source = { pkg, relations, people: this.#people };
    const { notes, placements } = sheetComments(source, part, page);
    for (const note of notes) this.notes.push(note);
    grid.place(placements);
    grid.merge(sheet.merges);
    return grid.rows();
  }

  #href(part: string, { id, location }: SheetLink): string | undefined {
    const relation = this.#book.relations.get(part, id);
    if (!relation?.external) return undefined;
    /** Many links can name one target, each with an ending of its own. */
    this.#book.reading.budget.spend(relation.target.length);
    return outsideHref(location ? `${relation.target}#${location}` : relation.target);
  }

  #headers(sheet: Sheet, part: string): HeaderRow[] {
    const { relations } = this.#book;
    const targets = new Set(sheet.tables.map((id) => relations.get(part, id)?.target));
    const tables = [...targets].flatMap((target) => this.#tableHeader(target) ?? []);
    return [...sheet.headers, ...tables];
  }

  #tableHeader(target: string | undefined): HeaderRow | undefined {
    if (target === undefined) return undefined;
    if (!this.#tableHeaders.has(target)) {
      const table = this.#book.pkg.xml(target);
      const range = rangeOf(table?.attributes["ref"]);
      const headed = range && table?.attributes["headerRowCount"] !== "0";
      const header = headed ? { row: range.top, from: range.left, to: range.right } : undefined;
      this.#tableHeaders.set(target, header);
    }
    return this.#tableHeaders.get(target);
  }

  #drawing(sheet: Sheet, part: string, page: number): Block[] {
    const { pkg, relations, reading, workbook } = this.#book;
    const relation = relations.get(part, sheet.drawing);
    if (!relation) return [];
    const { losses, budget } = reading;
    if (!pkg.zip.has(relation.target))
      losses.add("damaged", { page, detail: "missing drawing part" });
    const { date1904 } = workbook;
    const target = relation.target;
    return drawingBlocks({ pkg, relations, part: target, losses, budget, page, date1904 });
  }
}

function paragraphs(texts: ReadonlySet<string>): Block[] {
  return [...texts].map((text) => ({
    type: "paragraph",
    content: text
      .split("\n")
      .flatMap((line, at) => [
        ...(at > 0 ? [{ type: "break" as const }] : []),
        { type: "text" as const, text: line },
      ]),
  }));
}

/**
 * Reads a workbook.
 * @param bytes - The file
 * @param options - Sheets and size limit
 * @returns {Document} One page per wanted sheet
 */
export function read(bytes: Uint8Array, options?: ReadOptions): Document {
  const book = open(bytes, options);
  const { metadata, outline } = about(book);
  const wanted = book.reading.picker(book.workbook.sheets.length);
  const sheets = new Sheets(book);
  const pages = book.workbook.sheets.flatMap((sheet, at) =>
    wanted(at + 1) ? [sheets.page(sheet, at + 1)] : [],
  );
  const header = paragraphs(sheets.header);
  const footer = paragraphs(sheets.footer);
  return book.reading.document({ metadata, outline, pages, header, footer, notes: sheets.notes });
}

/**
 * Reads the properties and sheet names of a workbook, no cells.
 * @param bytes - The file
 * @param options - Size limit
 * @returns {Inspection} Metadata and one outline entry per sheet
 */
export function inspect(bytes: Uint8Array, options?: InspectOptions): Inspection {
  const book = open(bytes, options);
  const { metadata, outline } = about(book);
  return book.reading.inspection(metadata, outline);
}
