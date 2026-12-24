/** Puts hyperlinks, comments and merged ranges onto the filled cells. */
import type { LossLog } from "../../losses.ts";
import type { Inline, NoteReference, TableCell } from "../../model.ts";
import type { PlacedCell, PlacedRow } from "../../sheet.ts";
import { lowerBound, MAX_COLUMN, type Range, sortedRows } from "./grid.ts";

/** Cells all hyperlink ranges together may visit. */
const MAX_LINK_VISITS = 4_000_000;
/** A span may pass the last filled row or column by this much, not by a whole sheet. */
const SPAN_SLACK = 64;
/** Columns all cells spanning rows together may cover. */
const MAX_TALL_WIDTH = 4_000_000;

export interface Placement {
  readonly row: number;
  readonly column: number;
  readonly notes: readonly NoteReference[];
}

export interface Link extends Range {
  /** Where it leads, or nothing for a place inside the workbook. */
  readonly href: string | undefined;
}

interface Row {
  readonly row: number;
  cells: PlacedCell[];
}

const paragraphOf = (cell: TableCell): readonly Inline[] => {
  const block = cell.blocks[0];
  return block?.type === "paragraph" ? block.content : [];
};

function cellWith(column: number, content: readonly Inline[], cell?: TableCell): PlacedCell {
  return { column, cell: { ...cell, blocks: [{ type: "paragraph", content }] } };
}

function linkedCell({ column, cell }: PlacedCell, href: string): PlacedCell {
  const content = paragraphOf(cell);
  if (content[0]?.type === "link") return { column, cell };
  return cellWith(column, [{ type: "link", href, content }], cell);
}

/** Note references by row and column, each cell's in order. */
type ByCell = ReadonlyMap<number, ReadonlyMap<number, readonly NoteReference[]>>;

function byCell(placements: readonly Placement[]): ByCell {
  const rows = new Map<number, Map<number, NoteReference[]>>();
  for (const { row, column, notes } of placements) {
    const columns = rows.get(row) ?? new Map<number, NoteReference[]>();
    rows.set(row, columns);
    const known = columns.get(column) ?? [];
    columns.set(column, known);
    for (const note of notes) known.push(note);
  }
  return rows;
}

function withNotes(
  cells: readonly PlacedCell[],
  columns: ReadonlyMap<number, readonly NoteReference[]>,
): PlacedCell[] {
  const added = new Map(columns);
  const kept = cells.map((placed) => {
    const notes = added.get(placed.column);
    if (!notes) return placed;
    added.delete(placed.column);
    return cellWith(placed.column, [...paragraphOf(placed.cell), ...notes], placed.cell);
  });
  if (added.size === 0) return kept;
  for (const [column, notes] of added) kept.push(cellWith(column, notes));
  return kept.sort((a, b) => a.column - b.column);
}

/** Which merge covers a column, as a Fenwick tree of range additions. */
class Cover {
  readonly #tree = new Int32Array(MAX_COLUMN + 2);

  add({ left, right }: Range, value: number): void {
    this.#bump(left, value);
    this.#bump(right + 1, -value);
  }

  at(column: number): number {
    let sum = 0;
    for (let index = column; index > 0; index -= index & -index) sum += this.#tree[index]!;
    return sum;
  }

  #bump(column: number, value: number): void {
    for (let index = column; index <= MAX_COLUMN + 1; index += index & -index) {
      this.#tree[index]! += value;
    }
  }
}

/** Merges as a sweep down the rows meets them. */
class Sweep {
  readonly #merges: readonly Range[];
  readonly #starts: readonly number[];
  readonly #ends: readonly number[];
  readonly #cover = new Cover();
  #started = 0;
  #ended = 0;

  constructor(merges: readonly Range[]) {
    this.#merges = merges;
    const order = (by: (range: Range) => number): number[] =>
      Array.from(merges.keys()).sort((a, b) => by(merges[a]!) - by(merges[b]!));
    this.#starts = order(({ top }) => top);
    this.#ends = order(({ bottom }) => bottom);
  }

  moveTo(row: number): void {
    const merges = this.#merges;
    while (this.#started < merges.length && merges[this.#starts[this.#started]!]!.top <= row) {
      const index = this.#starts[this.#started++]!;
      this.#cover.add(merges[index]!, index + 1);
    }
    while (this.#ended < merges.length && merges[this.#ends[this.#ended]!]!.bottom < row) {
      const index = this.#ends[this.#ended++]!;
      this.#cover.add(merges[index]!, -(index + 1));
    }
  }

  covering(row: number, column: number): Range | undefined {
    const merge = this.#merges[this.#cover.at(column) - 1];
    if (!merge || column < merge.left || column > merge.right) return undefined;
    if (row < merge.top || row > merge.bottom) return undefined;
    return merge.top === row && merge.left === column ? undefined : merge;
  }
}

interface Extent {
  readonly row: number;
  readonly column: number;
}

const clamped = (size: number, filled: number): number =>
  Math.min(size, Math.max(filled, SPAN_SLACK));

/** Gives the first cell of each merge its span. */
class Spans {
  readonly #origins = new Map<number, Range>();
  readonly #extent: Extent;
  #tallWidth = MAX_TALL_WIDTH;
  /** Spans given up to keep the layout bounded. */
  flattened = 0;

  constructor(merges: readonly Range[], extent: Extent) {
    this.#extent = extent;
    for (const merge of merges) {
      this.#origins.set(merge.top * (MAX_COLUMN + 1) + merge.left, merge);
    }
  }

  apply(row: number, placed: PlacedCell): PlacedCell {
    const merge = this.#origins.get(row * (MAX_COLUMN + 1) + placed.column);
    if (!merge) return placed;
    const colSpan = clamped(merge.right - merge.left + 1, this.#extent.column - merge.left + 1);
    const rowSpan = this.#rowSpan(merge, colSpan);
    const span = { ...(colSpan > 1 && { colSpan }), ...(rowSpan > 1 && { rowSpan }) };
    return { column: placed.column, cell: { ...placed.cell, ...span } };
  }

  #rowSpan({ top, bottom }: Range, width: number): number {
    const rows = clamped(bottom - top + 1, this.#extent.row - top + 1);
    if (rows === 1) return 1;
    this.#tallWidth -= width;
    if (this.#tallWidth >= 0) return rows;
    this.flattened++;
    return 1;
  }
}

/** The filled cells of one sheet, as what hangs off them lands on them. */
export class Grid {
  #rows: Row[];
  readonly #losses: LossLog;
  readonly #page: number;

  /**
   * @param rows - Filled rows as the file has them
   * @param losses - Where what gets lost goes
   * @param page - Number of the sheet
   */
  constructor(rows: readonly PlacedRow[], losses: LossLog, page: number) {
    this.#rows = sortedRows(rows);
    this.#losses = losses;
    this.#page = page;
  }

  /**
   * Gives the filled rows.
   * @returns {readonly PlacedRow[]} In ascending order
   */
  rows(): readonly PlacedRow[] {
    return this.#rows.filter(({ cells }) => cells.length > 0);
  }

  /**
   * Wraps the cells of each range in its link.
   * @param links - Ranges and where they lead
   */
  link(links: readonly Link[]): void {
    let visits = MAX_LINK_VISITS;
    for (const link of links) {
      let at = lowerBound(this.#rows, ({ row }) => row, link.top);
      while (visits > 0 && at < this.#rows.length && this.#rows[at]!.row <= link.bottom) {
        visits -= this.#linkRow(at++, link);
      }
    }
    if (visits <= 0) this.#losses.add("link-target", { page: this.#page });
  }

  #linkRow(index: number, { left, right, href }: Link): number {
    const { cells } = this.#rows[index]!;
    let at = lowerBound(cells, ({ column }) => column, left);
    const start = at;
    for (; at < cells.length && cells[at]!.column <= right; at++) {
      if (href === undefined) this.#losses.add("internal-link", { page: this.#page });
      else cells[at] = linkedCell(cells[at]!, href);
    }
    return at - start + 1;
  }

  /**
   * Hangs note references on cells, adding cells that were empty.
   * @param placements - Where the notes go
   */
  place(placements: readonly Placement[]): void {
    if (placements.length === 0) return;
    const rows = new Map(this.#rows.map((item) => [item.row, item] as const));
    const size = rows.size;
    for (const [row, columns] of byCell(placements)) {
      const item = rows.get(row) ?? { row, cells: [] };
      item.cells = withNotes(item.cells, columns);
      rows.set(row, item);
    }
    if (rows.size > size) this.#rows = [...rows.values()].sort((a, b) => a.row - b.row);
  }

  /**
   * Lays merged ranges onto the cells: only the first cell of each keeps its content.
   * @param merges - Merged ranges
   */
  merge(merges: readonly Range[]): void {
    if (merges.length === 0) return;
    this.#dropCovered(merges);
    const spans = new Spans(merges, this.#extent());
    for (const item of this.#rows) {
      item.cells = item.cells.map((cell) => spans.apply(item.row, cell));
    }
    if (spans.flattened === 0) return;
    this.#losses.add("merged-cell", { page: this.#page, count: spans.flattened });
  }

  #dropCovered(merges: readonly Range[]): void {
    const sweep = new Sweep(merges);
    const moved: Placement[] = [];
    let hidden = 0;
    for (const item of this.#rows) {
      sweep.moveTo(item.row);
      const kept: PlacedCell[] = [];
      for (const placed of item.cells) {
        const merge = sweep.covering(item.row, placed.column);
        if (!merge) {
          kept.push(placed);
          continue;
        }
        const content = paragraphOf(placed.cell);
        const notes = content.filter((part) => part.type === "note");
        if (notes.length > 0) moved.push({ row: merge.top, column: merge.left, notes });
        if (content.length > notes.length) hidden++;
      }
      item.cells = kept;
    }
    if (hidden > 0) this.#losses.add("hidden-text", { page: this.#page, count: hidden });
    this.place(moved);
  }

  #extent(): Extent {
    let column = 0;
    for (const { cells } of this.#rows) column = Math.max(column, cells.at(-1)?.column ?? 0);
    return { row: this.#rows.at(-1)?.row ?? 0, column };
  }
}
