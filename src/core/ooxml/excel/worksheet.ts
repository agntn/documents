/** Walks a sheet part once: the rows one at a time, then what hangs off them. */
import {
  cellAddress,
  type CellBudget,
  type HeaderRow,
  type PlacedCell,
  type PlacedRow,
} from "../../sheet.ts";
import { child, elements, type XmlElement, type XmlReader } from "../../xml.ts";
import { cellContent, type CellSource } from "./cells.ts";
import { MAX_COLUMN, MAX_ROW, type Range, rangeOf } from "./grid.ts";

/** A `x:hyperlink`, still to be followed. */
export interface SheetLink {
  readonly range: Range;
  readonly id: string | undefined;
  readonly location: string | undefined;
}

/** Ranges a sheet may merge. More than its cells could fill mean nothing. */
const MAX_MERGES = 1_000_000;
/** Hyperlinks past this are left out. Excel takes 65,530 on a sheet. */
const MAX_LINKS = 100_000;
/** Header rows a sheet may name. */
const MAX_HEADERS = 1000;

/** What a sheet part holds. */
export class Sheet {
  readonly rows: PlacedRow[] = [];
  /** Rows past the cell limit. */
  omitted = 0;
  readonly merges: Range[] = [];
  readonly links: SheetLink[] = [];
  readonly headers: HeaderRow[] = [];
  /** Relationship ids of table parts. */
  readonly tables: string[] = [];
  drawing: string | undefined;
  headerFooter: XmlElement | undefined;
  /** Shape ids of embedded objects and form controls. */
  readonly objects = new Set<string>();
  /** Sparkline groups. */
  charts = 0;
  readonly #budget: CellBudget;
  readonly #source: CellSource;
  #row = 0;
  #column = 0;
  #cells: PlacedCell[] = [];
  /** Whether the row holds anything, kept or not. */
  #filled = false;

  /**
   * @param budget - Cells the read may still hold
   * @param source - Strings, styles and losses of the workbook
   */
  constructor(budget: CellBudget, source: CellSource) {
    this.#budget = budget;
    this.#source = source;
  }

  /**
   * Reads the element that just opened as a tree, charged to the read's budget.
   * @param reader - The part
   * @returns {XmlElement} The element
   */
  element(reader: XmlReader): XmlElement {
    return reader.element(this.#source.budget);
  }

  /**
   * Ends the row before and starts the one of an `x:row`.
   * @param address - Its `r`, if it has one
   */
  startRow(address: string | undefined): void {
    this.endRow();
    const number = Number(address ?? this.#row + 1);
    const valid = Number.isInteger(number) && number >= 1 && number <= MAX_ROW;
    this.#row = valid ? number : this.#row + 1;
    this.#column = 0;
  }

  /**
   * Adds one `x:c` to the current row.
   * @param node - The cell
   */
  addCell(node: XmlElement): void {
    this.#column = cellAddress(node.attributes["r"] ?? "")?.[0] ?? this.#column + 1;
    if (elements(node).length === 0) return;
    this.#filled = true;
    if (!this.#budget.take(0)) return;
    if (this.#column > MAX_COLUMN || this.#cells.length >= MAX_COLUMN) {
      this.#source.losses.add("damaged", { page: this.#source.page, detail: "cell past XFD" });
      return;
    }
    const content = cellContent(node, this.#source);
    if (content.length === 0) return;
    this.#cells.push({ column: this.#column, cell: { blocks: [{ type: "paragraph", content }] } });
  }

  /** Keeps the current row if the read may still hold it. */
  endRow(): void {
    const cells = this.#cells;
    if (!this.#budget.take(0)) this.omitted += this.#filled ? 1 : 0;
    else if (cells.length > 0 && this.#budget.take(cells.length)) {
      this.rows.push({ row: Math.max(1, this.#row), cells });
    } else if (cells.length > 0) this.omitted++;
    this.#cells = [];
    this.#filled = false;
  }

  /**
   * Keeps a merged range, up to the limit.
   * @param range - The cells, if the address was one
   */
  addMerge(range: Range | undefined): void {
    if (!range) return;
    if (this.merges.length < MAX_MERGES) this.merges.push(range);
    else this.#source.losses.add("merged-cell", { page: this.#source.page });
  }

  /**
   * Keeps a hyperlink, up to the limit.
   * @param link - The link
   */
  addLink(link: SheetLink): void {
    if (this.links.length < MAX_LINKS) this.links.push(link);
    else this.#source.losses.add("link-target", { page: this.#source.page });
  }

  /**
   * Keeps a header row, up to the limit.
   * @param header - The row, if there is one
   */
  addHeader(header: HeaderRow | undefined): void {
    if (header && this.headers.length < MAX_HEADERS) this.headers.push(header);
  }
}

function frozenRow(view: XmlElement): HeaderRow | undefined {
  const { state = "", ySplit } = child(view, "x:pane")?.attributes ?? {};
  if (!state.startsWith("frozen") || ySplit !== "1") return undefined;
  const top = cellAddress(view.attributes["topLeftCell"] ?? "A1")?.[1] ?? 1;
  return { row: top, from: 1, to: MAX_COLUMN };
}

type Handler = (sheet: Sheet, reader: XmlReader) => void;

const addObject: Handler = (sheet, { attributes }) => {
  sheet.objects.add(attributes["shapeId"] ?? attributes["r:id"] ?? "");
};

/** Elements by name. Everything else is passed through. */
const HANDLERS: Readonly<Record<string, Handler>> = {
  "x:row": (sheet, { attributes }) => sheet.startRow(attributes["r"]),
  "x:c": (sheet, reader) => sheet.addCell(sheet.element(reader)),
  "x:sheetView": (sheet, reader) => sheet.addHeader(frozenRow(sheet.element(reader))),
  "x:mergeCell": (sheet, { attributes }) => sheet.addMerge(rangeOf(attributes["ref"])),
  "x:hyperlink": (sheet, { attributes }) => {
    const range = rangeOf(attributes["ref"]);
    const { "r:id": id, location } = attributes;
    if (range) sheet.addLink({ range, id, location });
  },
  "x:autoFilter": (sheet, { attributes }) => {
    const range = rangeOf(attributes["ref"]);
    sheet.addHeader(range && { row: range.top, from: range.left, to: range.right });
  },
  "x:tablePart": (sheet, { attributes }) => {
    if (sheet.tables.length < MAX_HEADERS) sheet.tables.push(attributes["r:id"] ?? "");
  },
  "x:drawing": (sheet, { attributes }) => {
    sheet.drawing = attributes["r:id"];
  },
  "x:headerFooter": (sheet, reader) => {
    sheet.headerFooter = sheet.element(reader);
  },
  "x:oleObject": addObject,
  "x:control": addObject,
  "x14:sparklineGroup": (sheet) => {
    sheet.charts++;
  },
  "x:customSheetViews": (_, reader) => reader.skip(),
  "x:conditionalFormatting": (_, reader) => reader.skip(),
  "x:dataValidations": (_, reader) => reader.skip(),
};

/**
 * Reads a worksheet, a chart sheet or a dialog sheet into an empty `Sheet`.
 * @param reader - The part
 * @param sheet - Where its cells and what goes with them land
 */
export function walkSheet(reader: XmlReader, sheet: Sheet): void {
  while (reader.next()) {
    if (reader.kind !== "open" || !Object.hasOwn(HANDLERS, reader.name)) continue;
    HANDLERS[reader.name]!(sheet, reader);
  }
  sheet.endRow();
}
