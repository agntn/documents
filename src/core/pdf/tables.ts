/** Fills tables: words into the cells of a grid, or aligned rows into columns. */
import type { Block, Table, TableCell, TableRow } from "../model.ts";
import { cellsOf } from "./gutters.ts";
import type { Grid } from "./lattice.ts";
import type { Row } from "./rows.ts";
import type { Piece } from "./words.ts";

/** Writes the content of a cell. */
export type CellWriter = (pieces: readonly Piece[]) => readonly Block[];

/** A table with the words it took. */
export interface FilledTable {
  readonly table: Table;
  readonly used: ReadonlySet<Piece>;
}

/**
 * Puts words into a ruled table.
 * @param grid - Its cells
 * @param pieces - Words of the page
 * @param write - Writes a cell
 * @returns {FilledTable | undefined} Nothing when fewer than two rows or columns hold text
 */
export function gridTable(
  grid: Grid,
  pieces: readonly Piece[],
  write: CellWriter,
): FilledTable | undefined {
  const inside = pieces.filter(({ x0, x1, base, size }) => {
    const [x, y] = [(x0 + x1) / 2, base - 0.3 * size];
    return x > grid.box.x0 && x < grid.box.x1 && y > grid.box.y0 && y < grid.box.y1;
  });
  const words = grid.cells.map(() => [] as Piece[]);
  for (const piece of inside) {
    const [x, y] = [(piece.x0 + piece.x1) / 2, piece.base - 0.3 * piece.size];
    const place = grid.cells.findIndex(
      ({ box }) => x >= box.x0 && x < box.x1 && y >= box.y0 && y < box.y1,
    );
    words[place]?.push(piece);
  }
  const filled = grid.cells.filter((_, at) => words[at]!.length > 0);
  if (new Set(filled.map((cell) => cell.row)).size < 2) return undefined;
  if (new Set(filled.map((cell) => cell.column)).size < 2) return undefined;
  const rows: TableCell[][] = Array.from({ length: grid.rows }, () => []);
  for (const [at, { row, rowSpan, colSpan }] of grid.cells.entries()) {
    rows[row]!.push({
      blocks: write(words[at]!),
      ...(colSpan > 1 && { colSpan }),
      ...(rowSpan > 1 && { rowSpan }),
    });
  }
  const table = headed(rows.map((cells) => ({ cells })));
  return { table, used: new Set(inside) };
}

/**
 * Makes the first row a header when all of it is bold and the next one isn't.
 * @param rows - Rows of the table
 * @param headerRows - Rows already known to be its header
 * @returns {Table} The table
 */
function headed(rows: readonly TableRow[], headerRows = 0): Table {
  const [first, second] = rows;
  const known = headerRows > 0 || (allBold(first) && !allBold(second));
  return { type: "table", rows, ...(known && { headerRows: Math.max(1, headerRows) }) };
}

function allBold(row: TableRow | undefined): boolean {
  const parts = (row?.cells ?? []).flatMap((cell) =>
    cell.blocks.flatMap((block) => (block.type === "paragraph" ? block.content : [])),
  );
  return (
    parts.length > 0 &&
    parts.every((part) => part.type !== "text" || part.marks?.includes("bold") === true)
  );
}

/** One line of a table or more, cell by cell. */
interface CellLines {
  readonly cells: readonly (readonly Piece[])[];
  readonly base: number;
}

/** A row of a table on its way. */
interface DraftRow extends CellLines {
  readonly cells: Piece[][];
}

/** A line that follows, and how far below the one before. */
interface NextLine extends CellLines {
  readonly size: number;
  readonly step: number;
}

/** How the lines of a table stand. */
interface Spacing {
  /** Distance up to which a line goes on with the cells above, 0 when rows are evenly apart. */
  readonly tight: number;
  /** Height of the line under the header. */
  readonly headerLine: number;
}

/** What is known of a table without vertical lines. */
export interface BandOptions {
  readonly cuts: readonly number[];
  readonly write: CellWriter;
  /** Height of the line under the header, when there is one. */
  readonly headerLine?: number;
}

/**
 * Turns aligned rows into a table.
 * @param rows - Rows from top to bottom
 * @param options - Where the columns part, and how to write a cell
 * @returns {Table} The table
 */
export function bandTable(rows: readonly Row[], options: BandOptions): Table {
  const { cuts, write, headerLine = -Infinity } = options;
  const drafts = draftsOf(rows, cuts, headerLine);
  const headerRows = drafts.filter((row) => row.base < headerLine).length;
  return headed(
    drafts.map(({ cells }) => ({ cells: cells.map((cell) => ({ blocks: write(cell) })) })),
    headerRows < drafts.length ? headerRows : 0,
  );
}

/**
 * Puts the lines of each row together.
 * @param rows - Rows from top to bottom
 * @param cuts - Where the columns part
 * @param headerLine - Height of the line under the header
 * @returns {DraftRow[]} The rows of the table
 */
function draftsOf(rows: readonly Row[], cuts: readonly number[], headerLine: number): DraftRow[] {
  const spacing = { tight: tightStep(rows), headerLine };
  const drafts: DraftRow[] = [];
  for (const [at, row] of rows.entries()) {
    const cells = cellsOf(row, cuts).map((cell) => cell.flatMap((segment) => segment.pieces));
    const last = drafts.at(-1);
    const step = at === 0 ? Infinity : row.base - rows[at - 1]!.base;
    if (last && isSameRow(last, { cells, base: row.base, size: row.size, step }, spacing)) {
      for (const [column, cell] of cells.entries()) {
        for (const piece of cell) last.cells[column]!.push(piece);
      }
    } else drafts.push({ cells, base: row.base });
  }
  return drafts;
}

/**
 * Tells whether a line goes on with the row above.
 * @param above - That row
 * @param line - The line
 * @param spacing - How the lines of the table stand
 * @returns {boolean} False when it starts a row of its own
 */
function isSameRow(above: CellLines, line: NextLine, spacing: Spacing): boolean {
  const { tight, headerLine } = spacing;
  if (above.base < headerLine && line.base > headerLine) return false;
  /** The lines of a header stay one row, even when each column fills them differently. */
  if (line.base < headerLine && line.step < 1.6 * line.size) return true;
  if (line.cells.every((cell) => cell.length > 0)) return false;
  return line.step <= tight || isRest(line.cells, above.cells);
}

/**
 * Finds the distance up to which a row goes on with the cells above. Tables with wrapped cells set
 * the lines of a cell closer than their rows.
 * @param rows - The rows
 * @returns {number} In points, 0 when all rows are evenly apart
 */
function tightStep(rows: readonly Row[]): number {
  const steps = rows.slice(1).map((row, at) => row.base - rows[at]!.base);
  const least = steps.toSorted((a, b) => a - b)[Math.floor(steps.length / 10)] ?? 0;
  const close = steps.filter((step) => step <= 1.15 * least).length;
  const wide = steps.filter((step) => step >= 1.35 * least).length;
  return wide >= 0.2 * steps.length && close >= 0.2 * steps.length ? 1.2 * least : 0;
}

/**
 * Tells whether a row only holds the rest of a long cell above: few cells, none in the first one.
 * @param cells - Cells of the row
 * @param above - Cells of the row above
 * @returns {boolean} True when every filled cell has text above it
 */
function isRest(
  cells: readonly (readonly Piece[])[],
  above: readonly (readonly Piece[])[],
): boolean {
  const filled = cells.flatMap((cell, at) => (cell.length > 0 ? [at] : []));
  if (filled[0] === 0 || filled.length > cells.length / 2) return false;
  return filled.every((at) => above[at]!.length > 0);
}
