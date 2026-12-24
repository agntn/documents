/** The filled cells of a sheet, placed by row and column. */
import { cellAddress, type PlacedCell, type PlacedRow } from "../../sheet.ts";

export const MAX_ROW = 1_048_576;
export const MAX_COLUMN = 16_384;

/** A block of cells such as `A1:C3`, counted from 1. */
export interface Range {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

/**
 * Reads a range address, a single cell as a range of one.
 * @param ref - Such as `A1:C3`
 * @returns {Range | undefined} Its corners, or nothing when it names no cells
 */
export function rangeOf(ref: string | undefined): Range | undefined {
  const [first = "", second = first] = (ref ?? "").split(":");
  const from = cellAddress(first);
  const to = cellAddress(second);
  if (!from || !to) return undefined;
  return {
    top: Math.min(from[1], to[1], MAX_ROW),
    left: Math.min(from[0], to[0], MAX_COLUMN),
    bottom: Math.min(Math.max(from[1], to[1]), MAX_ROW),
    right: Math.min(Math.max(from[0], to[0]), MAX_COLUMN),
  };
}

/**
 * Finds where a number is, or belongs, in a sorted list.
 * @param items - In ascending order of `at`
 * @param at - Reads the number of an item
 * @param target - The number
 * @returns {number} Index of the first item not below it
 */
export function lowerBound<T>(
  items: readonly T[],
  at: (item: T) => number,
  target: number,
): number {
  let [low, high] = [0, items.length];
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (at(items[middle]!) < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function lastPerColumn(cells: readonly PlacedCell[]): PlacedCell[] {
  const byColumn = new Map(cells.map((cell) => [cell.column, cell] as const));
  return [...byColumn.values()].sort((a, b) => a.column - b.column);
}

function ascending<T>(items: readonly T[], at: (item: T) => number): boolean {
  return items.every((item, index) => index === 0 || at(items[index - 1]!) < at(item));
}

/**
 * Puts rows and cells in order, joining rows a file names twice. Office writes them sorted.
 * @param rows - As the file has them
 * @returns {{ readonly row: number; cells: PlacedCell[] }[]} One per row number and column
 */
export function sortedRows(
  rows: readonly PlacedRow[],
): { readonly row: number; cells: PlacedCell[] }[] {
  const copy = ({ row, cells }: PlacedRow): { row: number; cells: PlacedCell[] } => ({
    row,
    cells: ascending(cells, ({ column }) => column) ? [...cells] : lastPerColumn(cells),
  });
  if (ascending(rows, ({ row }) => row)) return rows.map(copy);
  const joined = new Map<number, PlacedCell[]>();
  for (const { row, cells } of rows) {
    const known = joined.get(row);
    if (known) for (const cell of cells) known.push(cell);
    else joined.set(row, [...cells]);
  }
  return [...joined]
    .sort((a, b) => a[0] - b[0])
    .map(([row, cells]) => ({ row, cells: lastPerColumn(cells) }));
}
