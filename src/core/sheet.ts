/** Turns the cells of a spreadsheet into tables, the same way for Excel and OpenDocument. */
import type { Block, Table, TableCell, TableRow } from "./model.ts";

/** Cells one read holds at most. A sheet past it is cut, which the reader notes as a loss. */
export const MAX_SHEET_CELLS = 1_000_000;
/** Empty cells one read adds at most to bring the filled ones under their columns. */
const MAX_PADDING = 16_000_000;

/** Empty columns that part two tables. One or two are spacing inside a table. */
const COLUMN_GAP = 3;
/** Empty rows a merged cell can bridge. */
const ROW_REACH = 100;
const EMPTY_CELL: TableCell = { blocks: [] };

/** A cell with something in it. */
export interface PlacedCell {
  /** Counted from 1. */
  readonly column: number;
  readonly cell: TableCell;
}

/** A row with at least one filled cell, cells in ascending order. */
export interface PlacedRow {
  /** Counted from 1. */
  readonly row: number;
  readonly cells: readonly PlacedCell[];
}

/** What the sheets of one read may still hold. Once one row doesn't fit, no later row does. */
export class CellBudget {
  #filled = MAX_SHEET_CELLS;
  #empty = MAX_PADDING;

  /**
   * Filled cells still allowed.
   * @returns {number} Zero or more
   */
  get left(): number {
    return Math.max(0, this.#filled);
  }

  /**
   * Takes the filled cells of one row.
   * @param cells - How many
   * @returns {boolean} False once the limit is reached
   */
  take(cells: number): boolean {
    this.#filled = cells > this.#filled ? -1 : this.#filled - cells;
    return this.#filled >= 0;
  }

  /**
   * Takes the empty cells of one row.
   * @param cells - How many
   * @returns {boolean} False once the limit is reached
   */
  pad(cells: number): boolean {
    this.#empty = cells > this.#empty ? -1 : this.#empty - cells;
    return this.#empty >= 0;
  }
}

/** The tables of one sheet. */
export interface SheetTables {
  readonly blocks: readonly Block[];
  /** Rows left out, since the empty cells between the filled ones passed the limit. */
  readonly omitted: number;
}

/** A row the file marks as naming the columns: a table header, a filter, a frozen first row. */
export interface HeaderRow {
  readonly row: number;
  /** First and last column it names. */
  readonly from: number;
  readonly to: number;
}

/**
 * Names a column the way a spreadsheet does.
 * @param column - Counted from 1
 * @returns {string} `A` for 1, `AA` for 27
 */
export function columnName(column: number): string {
  let name = "";
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    name = String.fromCodePoint(65 + ((rest - 1) % 26)) + name;
  }
  return name;
}

/**
 * Reads a cell address, dollar signs allowed.
 * @param address - Such as `B12` or `$C$4`
 * @returns {readonly [number, number] | undefined} Column and row, counted from 1
 */
export function cellAddress(address: string): readonly [number, number] | undefined {
  const [, letters, digits] = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/u.exec(address) ?? [];
  if (letters === undefined || digits === undefined) return undefined;
  let column = 0;
  for (const letter of letters.toUpperCase()) column = column * 26 + letter.codePointAt(0)! - 64;
  return [column, Number(digits)];
}

function bottomOf({ row, cells }: PlacedRow): number {
  const tallest = cells.reduce((most, { cell }) => Math.max(most, cell.rowSpan ?? 1), 1);
  return row + tallest - 1;
}

/**
 * Splits rows where one is empty, since that is how people put two tables on one sheet.
 * @param rows - Filled rows in ascending order
 * @returns {PlacedRow[][]} One group per table
 */
function splitAtEmptyRows(rows: readonly PlacedRow[]): PlacedRow[][] {
  const groups: PlacedRow[][] = [];
  let covered = 0;
  for (const row of rows) {
    if (row.row > covered + 1 || groups.length === 0) groups.push([]);
    groups.at(-1)!.push(row);
    covered = Math.max(covered, Math.min(bottomOf(row), row.row + ROW_REACH));
  }
  return groups;
}

/**
 * Finds the columns some rows use, spans counted.
 * @param rows - The rows
 * @returns {(readonly [number, number])[]} First and last column of each band between wide gaps
 */
function columnBands(rows: readonly PlacedRow[]): (readonly [number, number])[] {
  const reach = new Map<number, number>();
  for (const { cells } of rows) {
    for (const { column, cell } of cells) {
      const last = column + (cell.colSpan ?? 1) - 1;
      reach.set(column, Math.max(reach.get(column) ?? 0, last));
    }
  }
  const bands: [number, number][] = [];
  for (const [from, to] of [...reach].sort((a, b) => a[0] - b[0])) {
    const band = bands.at(-1);
    if (band && from <= band[1] + COLUMN_GAP) band[1] = Math.max(band[1], to);
    else bands.push([from, to]);
  }
  return bands;
}

function splitAtWideGaps(rows: readonly PlacedRow[]): PlacedRow[][] {
  const bands = columnBands(rows);
  if (bands.length < 2) return [[...rows]];
  /** For each column, the number of its band. */
  const bandOf: number[] = [];
  for (const [band, [from, to]] of bands.entries()) {
    for (let column = from; column <= to; column++) bandOf[column] = band;
  }
  const groups = bands.map((): PlacedRow[] => []);
  for (const { row, cells } of rows) {
    const parts = Map.groupBy(cells, ({ column }) => bandOf[column]!);
    for (const [band, part] of parts) groups[band]!.push({ row, cells: part });
  }
  return groups;
}

/** Lays rows out from their first column, with an empty cell wherever nothing else is. */
class TableLayout {
  readonly #left: number;
  /** For each column, the first row no span from above covers. */
  readonly #free = new Map<number, number>();

  constructor(left: number) {
    this.#left = left;
  }

  /**
   * Lays out one row.
   * @param row - Its number
   * @param cells - Its filled cells
   * @param budget - Pays for the empty ones, and for the columns a merged cell covers further down
   * @returns {TableCell[] | undefined} The cells, or nothing once the limit is reached
   */
  row(row: number, cells: readonly PlacedCell[], budget: CellBudget): TableCell[] | undefined {
    const laid: TableCell[] = [];
    let at = this.#left;
    let covered = 0;
    for (const { column, cell } of cells) {
      for (; at < column; at++) if ((this.#free.get(at) ?? 0) <= row) laid.push(EMPTY_CELL);
      laid.push(cell);
      at = column + (cell.colSpan ?? 1);
      if (cell.rowSpan !== undefined) covered += this.#cover(column, at, row + cell.rowSpan);
    }
    return budget.pad(laid.length - cells.length + covered) ? laid : undefined;
  }

  #cover(from: number, to: number, until: number): number {
    for (let column = from; column < to; column++) this.#free.set(column, until);
    return to - from;
  }
}

/** The columns a table takes, counted from 1. */
interface Width {
  readonly left: number;
  readonly right: number;
}

/**
 * Lays out the rows of one table, the empty ones between them included.
 * @param group - Its filled rows
 * @param left - Its first column
 * @param budget - Pays for the empty cells
 * @returns {TableRow[]} Fewer than the table has once the limit is reached
 */
function laidRows(group: readonly PlacedRow[], left: number, budget: CellBudget): TableRow[] {
  const layout = new TableLayout(left);
  const byRow = new Map(group.map(({ row, cells }) => [row, cells] as const));
  const rows: TableRow[] = [];
  for (let row = group[0]!.row; row <= group.at(-1)!.row; row++) {
    const cells = layout.row(row, byRow.get(row) ?? [], budget);
    if (!cells) break;
    rows.push({ cells });
  }
  return rows;
}

/**
 * Names the range a table covers, a merged cell that reaches below its last row included.
 * @param group - Its filled rows
 * @param width - Its columns
 * @param rows - How many rows it kept
 * @returns {string} Such as `A1:C10`
 */
function rangeName(group: readonly PlacedRow[], width: Width, rows: number): string {
  const top = group[0]!.row;
  const last = top + rows - 1;
  const isWhole = group.at(-1)!.row === last;
  const bottom = isWhole ? group.reduce((most, row) => Math.max(most, bottomOf(row)), last) : last;
  return `${columnName(width.left)}${top}:${columnName(width.right)}${bottom}`;
}

function tableOf(
  group: readonly PlacedRow[],
  headers: ReadonlyMap<number, readonly HeaderRow[]>,
  budget: CellBudget,
): Table | undefined {
  const bands = columnBands(group);
  const width = { left: bands[0]![0], right: bands.at(-1)![1] };
  const rows = laidRows(group, width.left, budget);
  if (rows.length === 0) return undefined;
  const named = headers
    .get(group[0]!.row)
    ?.some(({ from, to }) => from <= width.right && to >= width.left);
  return {
    type: "table",
    rows,
    caption: [{ type: "text", text: rangeName(group, width, rows.length) }],
    ...(named && { headerRows: 1 }),
  };
}

/**
 * Lays out a sheet as tables, split at empty rows and wide empty gaps, each named by its range.
 * @param rows - Filled rows in ascending order. No cell a merge covers
 * @param headers - Rows the file marks as headers
 * @param budget - What the read may still hold
 * @returns {SheetTables} One table per block of cells
 */
export function sheetTables(
  rows: readonly PlacedRow[],
  headers: readonly HeaderRow[],
  budget: CellBudget,
): SheetTables {
  const byRow = Map.groupBy(headers, ({ row }) => row);
  const blocks: Block[] = [];
  let omitted = 0;
  for (const group of splitAtEmptyRows(rows).flatMap(splitAtWideGaps).flatMap(splitAtEmptyRows)) {
    const table = tableOf(group, byRow, budget);
    omitted += group.at(-1)!.row - group[0]!.row + 1 - (table?.rows.length ?? 0);
    if (table) blocks.push(table);
  }
  return { blocks, omitted };
}
