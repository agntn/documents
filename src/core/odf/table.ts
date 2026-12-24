/** Tables of text documents and slides. */
import type { Block, TableCell, TableRow } from "../model.ts";
import { elements, type XmlElement } from "../xml.ts";
import type { OdfContext } from "./context.ts";
import { countOf } from "./package.ts";

/** Columns a span covers at most. */
const MAX_COL_SPAN = 1000;
/** Times a row or a cell repeats at most. */
const MAX_REPEAT = 1000;
/** Rows a span covers at most. */
const MAX_ROW_SPAN = 10_000;
/** Empty cells a repeat count writes out at most. */
const MAX_EMPTY_CELLS = 64;

class TableRows {
  readonly rows: TableRow[] = [];
  headerRows = 0;
  /** The first row no row span reaches. */
  spanned = 0;

  add(cells: readonly TableCell[]): void {
    for (const cell of cells) {
      if (cell.rowSpan !== undefined) {
        this.spanned = Math.max(this.spanned, this.rows.length + cell.rowSpan);
      }
    }
    this.rows.push({ cells });
  }
}

/**
 * Counts how often a repeated row or cell is written out.
 * @param context - The read
 * @param count - How often it should be
 * @param cells - Cells one copy adds, charged against the limit
 * @returns {number} At least 1
 */
function copiesOf(context: OdfContext, count: number, cells: number): number {
  const most = Math.min(count, MAX_REPEAT);
  let copies = 1;
  while (copies < most && context.copy(cells)) copies++;
  if (copies < count) context.lose("truncated");
  return copies;
}

function cellOf(context: OdfContext, cell: XmlElement): TableCell {
  const colSpan = countOf(cell.attributes["table:number-columns-spanned"], MAX_COL_SPAN);
  const rowSpan = countOf(cell.attributes["table:number-rows-spanned"], MAX_ROW_SPAN);
  return {
    blocks: context.box(() => context.blocks(elements(cell))),
    ...(colSpan > 1 && { colSpan }),
    ...(rowSpan > 1 && { rowSpan }),
  };
}

function cellsOf(context: OdfContext, row: XmlElement): TableCell[] {
  const cells: TableCell[] = [];
  for (const node of elements(row, "table:table-cell")) {
    const cell = cellOf(context, node);
    const repeat = countOf(
      node.attributes["table:number-columns-repeated"],
      Number.MAX_SAFE_INTEGER,
    );
    const wanted = cell.blocks.length === 0 ? Math.min(repeat, MAX_EMPTY_CELLS) : repeat;
    const copies = copiesOf(context, wanted, 1);
    for (let at = 0; at < copies; at++) cells.push(cell);
  }
  return cells;
}

function addRow(context: OdfContext, row: XmlElement, out: TableRows): void {
  const cells = cellsOf(context, row);
  const repeat = countOf(row.attributes["table:number-rows-repeated"], Number.MAX_SAFE_INTEGER);
  const filled = cells.some((cell) => cell.blocks.length > 0);
  /** An empty row is written once, and once more for every row a span above still covers. */
  const covered = Math.max(0, out.spanned - out.rows.length);
  const wanted = filled ? repeat : Math.min(repeat, covered + 1);
  const copies = copiesOf(context, wanted, Math.max(1, cells.length));
  for (let at = 0; at < copies; at++) out.add(cells);
}

function readRows(
  context: OdfContext,
  container: XmlElement,
  { out, header }: { readonly out: TableRows; readonly header: boolean },
): void {
  for (const node of elements(container)) {
    if (node.name === "table:table-row") {
      const before = out.rows.length;
      addRow(context, node, out);
      if (header && out.headerRows === before) out.headerRows = out.rows.length;
    } else if (node.name === "table:table-header-rows") {
      readRows(context, node, { out, header: true });
    } else if (node.name === "table:table-rows" || node.name === "table:table-row-group") {
      readRows(context, node, { out, header });
    } else if (node.name === "text:soft-page-break") context.softBreak();
  }
}

/**
 * Keeps a row span from reaching below the table.
 * @param rows - The rows
 * @returns {TableRow[]} With every span inside
 */
function clamped(rows: readonly TableRow[]): TableRow[] {
  return rows.map(({ cells }, at) => ({
    cells: cells.map((cell) => {
      const left = rows.length - at;
      if ((cell.rowSpan ?? 1) <= left) return cell;
      const { rowSpan: _, ...rest } = cell;
      return left > 1 ? { ...rest, rowSpan: left } : rest;
    }),
  }));
}

/**
 * Reads a table. One with no content at all gives nothing.
 * @param context - The read
 * @param table - `table:table`
 * @returns {Block[]} The table, or nothing
 */
export function readTable(context: OdfContext, table: XmlElement): Block[] {
  const style = context.styles.table(table.attributes["table:style-name"]);
  context.startBlock(style.master, style.breakBefore);
  const out = new TableRows();
  readRows(context, table, { out, header: false });
  if (out.rows.every(({ cells }) => cells.every((cell) => cell.blocks.length === 0))) return [];
  return [
    {
      type: "table",
      rows: clamped(out.rows),
      ...(out.headerRows > 0 && { headerRows: out.headerRows }),
    },
  ];
}
