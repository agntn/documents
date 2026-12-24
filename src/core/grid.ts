import type { Table, TableCell, TableRow } from "./model.ts";

/** A table with every cell at its column. */
export interface Grid {
  readonly columns: number;
  /** `undefined` where a span covers the place, or a row ends early. */
  readonly rows: readonly (readonly (TableCell | undefined)[])[];
  /** How many places the rows have together, empty ones included. */
  readonly places: number;
  /** Cells that cover more than their own place. */
  readonly merged: number;
}

/** What HTML allows, far above any real table. */
const MAX_SPAN = 1000;
/** The widest sheet Excel has. Further right a span counts as one cell. */
const MAX_WIDTH = 16_384;
/** Places all spans of one table cover at most, or a few kilobytes of `colspan` fill the memory. */
const MAX_COVERED = 1_000_000;
/** Places a table has at most when every row is made as wide as the widest. */
const MAX_EVEN = 4_000_000;

class Placement {
  columns = 0;
  merged = 0;
  /** For each column, the first row that no span from above covers. */
  readonly #free: number[] = [];
  #room = MAX_COVERED;

  row(row: TableRow, at: number): (TableCell | undefined)[] {
    const cells: (TableCell | undefined)[] = [];
    let column = 0;
    for (const cell of row.cells) {
      for (; this.#room > 0 && (this.#free[column] ?? 0) > at; this.#room--) column++;
      cells[column] = cell;
      this.columns = Math.max(this.columns, column + 1);
      column += this.#cover(cell, column, at);
    }
    return cells;
  }

  #cover({ colSpan = 1, rowSpan = 1 }: TableCell, column: number, at: number): number {
    const wide = column < MAX_WIDTH ? Math.min(colSpan, MAX_SPAN, this.#room + 1) : 1;
    this.#room -= wide - 1;
    if (colSpan > 1 || rowSpan > 1) this.merged++;
    if (rowSpan > 1) {
      for (let step = 0; step < wide; step++) this.#free[column + step] = at + rowSpan;
    }
    return wide;
  }
}

/**
 * Lays a table out as a grid. Its width is where the last cell starts, so a span that reaches past
 * every other cell adds no empty columns.
 * @param table - The table
 * @returns {Grid} Rows of equal width, except in a huge table with few cells in it
 */
export function gridOf(table: Table): Grid {
  const placement = new Placement();
  const placed = table.rows.map((row, at) => placement.row(row, at));
  const { columns, merged } = placement;
  const isEven = columns * placed.length <= MAX_EVEN;
  const rows = placed.map((cells) =>
    Array.from({ length: isEven ? columns : cells.length }, (_, at) => cells[at]),
  );
  return { columns, rows, places: rows.reduce((sum, row) => sum + row.length, 0), merged };
}
