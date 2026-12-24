/** OpenDocument spreadsheets, walked row by row, so a large sheet never sits in memory as a tree. */
import { MalformedError } from "../errors.ts";
import { type Draft, type Inspection, type InspectOptions, Reading } from "../format.ts";
import type { ReadOptions } from "../format.ts";
import type { Document, Page } from "../model.ts";
import { parsePart } from "../parts.ts";
import { cellAddress, CellBudget, type HeaderRow } from "../sheet.ts";
import { XmlReader } from "../xml.ts";
import { joined, rawBlocks, readBlocks } from "./blocks.ts";
import { OdfContext } from "./context.ts";
import { openPackage, PREFIXES, readMeta } from "./package.ts";
import { SheetRows } from "./rows.ts";
import { mastersInUse, readRunning } from "./running.ts";
import { stylesOf } from "./styles.ts";

/** A database range with a header, on the sheet it names. */
interface Range {
  readonly sheet: string;
  readonly header: HeaderRow;
}

interface Sheet {
  readonly name: string;
  readonly number: number;
  readonly hidden: boolean;
  readonly master: string;
  /** Absent for a sheet nobody asked for. */
  readonly grid?: SheetRows;
}

const ADDRESS =
  /^\$?(?:'((?:[^']|'')*)'|([^.':]*))\.(\$?[A-Za-z]{1,3}\$?\d{1,7})(?::(?:\$?(?:'(?:[^']|'')*'|[^.':]*))?\.(\$?[A-Za-z]{1,3}\$?\d{1,7}))?$/u;

/**
 * Reads the header row of a range address.
 * @param address - Such as `Sheet1.A1:Sheet1.C9`
 * @returns {Range | undefined} Its sheet and first row
 */
function rangeOf(address: string): Range | undefined {
  const match = ADDRESS.exec(address);
  if (!match) return undefined;
  const [, quoted, plain = "", first = "", last = first] = match;
  const from = cellAddress(first);
  const to = cellAddress(last);
  if (!from || !to) return undefined;
  const sheet = quoted === undefined ? plain : quoted.replaceAll("''", "'");
  return { sheet, header: { row: from[1], from: from[0], to: to[0] } };
}

/** Walks `content.xml` once, sheet by sheet. */
class BookReader {
  readonly sheets: Sheet[] = [];
  readonly ranges: Range[] = [];
  spreadsheet = false;
  readonly #reader: XmlReader;
  readonly #context: OdfContext;
  readonly #wanted: (page: number) => boolean;
  readonly #budget = new CellBudget();

  constructor(reader: XmlReader, context: OdfContext, wanted: (page: number) => boolean) {
    this.#reader = reader;
    this.#context = context;
    this.#wanted = wanted;
  }

  read(): void {
    const reader = this.#reader;
    while (reader.next()) if (reader.kind === "open") this.#open();
  }

  #open(): void {
    const reader = this.#reader;
    const styles = this.#context.styles;
    if (reader.name === "table:table") this.#sheet();
    else if (reader.name === "table:dde-links") reader.skip();
    else if (reader.name === "office:spreadsheet") this.spreadsheet = true;
    else if (reader.name === "office:automatic-styles")
      styles.add(reader.element(this.#context.reading.budget), true);
    else if (reader.name === "office:font-face-decls")
      styles.addFonts(reader.element(this.#context.reading.budget));
    else if (reader.name === "table:tracked-changes") this.#deletions();
    else if (reader.name === "table:database-range") this.#range();
  }

  #range(): void {
    const attributes = this.#reader.attributes;
    if (attributes["table:contains-header"] === "false") return;
    const range = rangeOf(attributes["table:target-range-address"] ?? "");
    if (range) this.ranges.push(range);
  }

  #deletions(): void {
    const changes = this.#reader.element(this.#context.reading.budget).children;
    for (const change of changes) {
      if (typeof change !== "string" && change.name === "table:deletion") {
        this.#context.lose("deleted-text");
      }
    }
  }

  #sheet(): void {
    const reader = this.#reader;
    /**
     * LibreOffice keeps the cells it cached from a linked workbook as a table named like
     * `'file:///a.ods'#Sheet1`, a name no sheet can have.
     */
    const cached = reader.attributes["table:name"] ?? "";
    if (cached.startsWith("'") && cached.includes("'#")) {
      reader.skip();
      return;
    }
    const number = this.sheets.length + 1;
    const style = this.#context.styles.table(reader.attributes["table:style-name"]);
    this.#context.at(number);
    const sheet: Sheet = {
      name: this.#context.characters(reader.attributes["table:name"] ?? `Sheet${number}`),
      number,
      hidden: style.hidden,
      master: style.master ?? "Default",
    };
    if (!this.#wanted(number)) {
      reader.skip();
      this.sheets.push(sheet);
      return;
    }
    const grid = new SheetRows(this.#context, this.#budget);
    this.#rows(grid);
    this.sheets.push({ ...sheet, grid });
    this.#context.at(undefined);
  }

  /**
   * Reads up to the end of the element that just opened, a sheet or its header rows.
   * @param grid - Collects the rows and drawings
   * @param header - Whether the rows repeat as a header
   */
  #rows(grid: SheetRows, header = false): void {
    const reader = this.#reader;
    const depth = reader.depth;
    while (reader.next() && reader.depth >= depth) {
      if (reader.kind === "open") this.#inSheet(grid, header);
    }
  }

  #inSheet(grid: SheetRows, header: boolean): void {
    const reader = this.#reader;
    if (reader.name === "table:table-row")
      grid.add(reader.element(this.#context.reading.budget), header);
    else if (reader.name === "table:table-header-rows") this.#rows(grid, true);
    else if (reader.name === "table:shapes") this.#shapes(grid);
    else if (reader.name === "office:forms") reader.skip();
  }

  #shapes(grid: SheetRows): void {
    const shapes = this.#reader.element(this.#context.reading.budget).children;
    grid.draw(shapes.filter((shape) => typeof shape !== "string"));
  }
}

type Headers = ReadonlyMap<string, readonly HeaderRow[]>;

function pageOf({ name, number, hidden, grid }: Sheet, ranged: Headers): Page[] {
  if (!grid) return [];
  const headers = ranged.get(name) ?? [];
  return [
    {
      kind: "sheet",
      number,
      title: name,
      ...(hidden && { hidden }),
      blocks: [...grid.tables(headers), ...joined(grid.drawings)],
    },
  ];
}

function pagesOf(sheets: readonly Sheet[], ranges: readonly Range[]): Page[] {
  const ranged = new Map<string, HeaderRow[]>();
  for (const { sheet, header } of ranges) {
    const known = ranged.get(sheet);
    if (known) known.push(header);
    else ranged.set(sheet, [header]);
  }
  return sheets.flatMap((sheet) => pageOf(sheet, ranged));
}

function parse(bytes: Uint8Array, reading: Reading, wanted: (page: number) => boolean): Draft {
  const source = openPackage(bytes, reading);
  const content = source.zip.read("content.xml");
  if (!content) throw new MalformedError("the file has no content.xml");
  const named = parsePart(source, "styles.xml");
  const { metadata } = readMeta(source);
  const context = new OdfContext({
    reading,
    source,
    styles: stylesOf(named, undefined),
    blocks: readBlocks,
    raw: rawBlocks,
  });
  context.at(undefined);
  const xml = new XmlReader(content, PREFIXES);
  const book = new BookReader(xml, context, wanted);
  book.read();
  if (xml.damaged) reading.losses.add("damaged", { detail: "content.xml" });
  if (!book.spreadsheet) throw new MalformedError("content.xml has no office:spreadsheet body");
  const pageStyles = stylesOf(named, named);
  const used = book.sheets.filter((sheet) => sheet.grid).map((sheet) => sheet.master);
  const masters = mastersInUse(pageStyles, used, false);
  return {
    metadata: { ...metadata, pages: book.sheets.length },
    outline: book.sheets.map(({ name, number }) => ({ title: name, level: 1, page: number })),
    pages: pagesOf(book.sheets, book.ranges),
    ...readRunning(context, pageStyles, masters),
    notes: context.notes,
  };
}

/**
 * Reads an OpenDocument spreadsheet.
 * @param bytes - The file
 * @param options - Sheets and size limit
 * @returns {Document} Its content and what got lost
 */
export function read(bytes: Uint8Array, options: ReadOptions = {}): Document {
  const reading = new Reading("ods", "sheet", options);
  return reading.document(parse(bytes, reading, reading.picker(Number.MAX_SAFE_INTEGER)));
}

/**
 * Reads the metadata and sheet names of an OpenDocument spreadsheet.
 * @param bytes - The file
 * @param options - Size limit
 * @returns {Inspection} Metadata and one entry per sheet
 */
export function inspect(bytes: Uint8Array, options: InspectOptions = {}): Inspection {
  const reading = new Reading("ods", "sheet", options);
  const { metadata, outline } = parse(bytes, reading, () => false);
  return reading.inspection(metadata, outline);
}
