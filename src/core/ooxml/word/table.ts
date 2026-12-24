/** Word tables: grid spans, vertical and horizontal merges, header rows. */
import { arrange } from "../../arrange.ts";
import type { Block, Table, TableCell } from "../../model.ts";
import { child, elements, type XmlElement } from "../../xml.ts";
import { chosen, type PageState, type Placed, type Story } from "./story.ts";
import { onOff } from "./styles.ts";

/** Widest span a cell may claim. Word stops at 63 columns. */
const MAX_SPAN = 1000;

/** Elements that wrap rows and cells without meaning anything here. */
const WRAPPERS = new Set([
  "w:sdt",
  "w:sdtContent",
  "w:customXml",
  "w:smartTag",
  "w:ins",
  "w:moveTo",
]);

function unwrapped(node: XmlElement, name: string, story: Story): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (parent: XmlElement): void => {
    for (const part of elements(parent)) {
      if (part.name === name) found.push(part);
      else if (WRAPPERS.has(part.name)) visit(part);
      else if (part.name === "mc:AlternateContent") visit(chosen(part, story) ?? NOTHING);
    }
  };
  visit(node);
  return found;
}

const NOTHING: XmlElement = { name: "", attributes: {}, children: [] };

interface Cell {
  readonly blocks: Block[];
  colSpan: number;
  rowSpan: number;
  /** Last row a vertical merge reached. */
  last: number;
}

function span(tcPr: XmlElement | undefined, name: string): number {
  const value = Number(child(tcPr, name)?.attributes["w:val"] ?? 1);
  return Number.isInteger(value) && value > 0 ? Math.min(value, MAX_SPAN) : 1;
}

function continues(merge: XmlElement | undefined): boolean {
  return merge !== undefined && merge.attributes["w:val"] !== "restart";
}

/** Rows of a table being put together. */
class Grid {
  readonly #rows: Cell[][] = [];
  /** Open vertical merges by the column they start in. */
  readonly #merged = new Map<number, Cell>();
  #column = 0;
  #page: number | undefined;

  /**
   * Page the first content of the table is on.
   * @returns {number | undefined} Nothing for an empty table
   */
  get page(): number | undefined {
    return this.#page;
  }

  /** @param page - Page of something in a cell */
  met(page: number): void {
    this.#page = Math.min(this.#page ?? page, page);
  }

  row(before: number): void {
    this.#rows.push([]);
    this.#column = 0;
    if (before <= 0) return;
    const gap = Math.min(before, MAX_SPAN);
    this.#rows.at(-1)!.push({ blocks: [], colSpan: gap, rowSpan: 1, last: 0 });
    this.#column = gap;
  }

  cell(tcPr: XmlElement | undefined, blocks: readonly Block[]): void {
    const width = span(tcPr, "w:gridSpan");
    const merge = child(tcPr, "w:vMerge");
    const column = this.#column;
    this.#column += width;
    if (this.#joined(tcPr, { blocks, column, width })) return;
    const row = this.#rows.length - 1;
    const cell = { blocks: [...blocks], colSpan: width, rowSpan: 1, last: row };
    this.#rows[row]!.push(cell);
    if (merge) this.#merged.set(column, cell);
    else this.#merged.delete(column);
  }

  #joined(
    tcPr: XmlElement | undefined,
    part: { readonly blocks: readonly Block[]; readonly column: number; readonly width: number },
  ): boolean {
    const row = this.#rows.length - 1;
    const left = this.#rows[row]!.at(-1);
    if (left && continues(child(tcPr, "w:hMerge"))) {
      left.colSpan = Math.min(left.colSpan + part.width, MAX_SPAN);
      for (const block of part.blocks) left.blocks.push(block);
      return true;
    }
    const above = this.#merged.get(part.column);
    if (!above || above.last !== row - 1 || !continues(child(tcPr, "w:vMerge"))) return false;
    above.rowSpan++;
    above.last = row;
    for (const block of part.blocks) above.blocks.push(block);
    return true;
  }

  table(headerRows: number): Table | undefined {
    const blank = this.#rows.every((row) => row.every((cell) => cell.blocks.length === 0));
    if (blank) return undefined;
    const rows = this.#rows.map((row) => ({
      cells: row.map(({ blocks, colSpan, rowSpan }): TableCell => ({
        blocks,
        ...(colSpan > 1 && { colSpan }),
        ...(rowSpan > 1 && { rowSpan }),
      })),
    }));
    return { type: "table", ...(headerRows > 0 && { headerRows }), rows };
  }
}

/** Reads the block content of one cell. */
export type CellReader = (cell: XmlElement) => Placed[];

function droppedRow(row: XmlElement, story: Story): boolean {
  const trPr = child(row, "w:trPr");
  if (child(trPr, "w:del")) {
    story.lose("deleted-text");
    return true;
  }
  if (onOff(child(trPr, "w:hidden")) !== true) return false;
  story.lose("hidden-text");
  return true;
}

function furthest(states: readonly PageState[], fallback: PageState): PageState {
  let found = fallback;
  for (const state of states) if (state.page >= found.page) found = state;
  return found;
}

function readRow(
  row: XmlElement,
  story: Story,
  into: { readonly grid: Grid; readonly read: CellReader },
): void {
  const trPr = child(row, "w:trPr");
  into.grid.row(Number(child(trPr, "w:gridBefore")?.attributes["w:val"] ?? 0));
  const start = story.pager.state;
  const ends: PageState[] = [];
  for (const cell of unwrapped(row, "w:tc", story)) {
    if (child(cell, "w:tcPr", "w:cellDel")) {
      story.lose("deleted-text");
      continue;
    }
    story.pager.restore(start);
    const placed = into.read(cell);
    ends.push(story.pager.state);
    for (const { page } of placed) into.grid.met(page);
    into.grid.cell(child(cell, "w:tcPr"), arrange(placed));
  }
  story.pager.restore(furthest(ends, start));
}

/**
 * Reads a table.
 * @param node - `w:tbl`
 * @param story - Where it stands
 * @param read - Reads a cell
 * @returns {Placed | undefined} Nothing when no cell shows anything
 */
export function tableOf(node: XmlElement, story: Story, read: CellReader): Placed | undefined {
  const grid = new Grid();
  const start = story.pager.page;
  let rows = 0;
  let headerRows = 0;
  for (const row of unwrapped(node, "w:tr", story)) {
    if (droppedRow(row, story)) continue;
    if (rows === headerRows && onOff(child(row, "w:trPr", "w:tblHeader")) === true) headerRows++;
    rows++;
    readRow(row, story, { grid, read });
  }
  const table = grid.table(headerRows);
  if (!table) return undefined;
  return { block: table, page: grid.page ?? start };
}
