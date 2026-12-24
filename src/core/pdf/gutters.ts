/** Finds the empty strips between columns, and splits rows at them. */
import type { Box } from "./geometry.ts";
import { type Row, rowPieces, type Segment, segmentOf } from "./rows.ts";
import type { Piece } from "./words.ts";

/** An empty strip that runs through several rows. */
export interface Gutter {
  readonly x0: number;
  readonly x1: number;
  /** First and last row with text on both sides. */
  readonly from: number;
  readonly to: number;
  /** Last row it isn't blocked in, though text may stand on one side only. */
  readonly end: number;
  /** Rows with text on both sides. */
  readonly both: number;
  /** Rows with text on the left, and on the right, up to the end. */
  readonly left: number;
  readonly right: number;
}

/** Narrowest strip, in letter sizes. */
const NARROW = 0.8;
/** Narrowest strip where the text behind it starts at the edge of its column. */
const NARROW_ALIGNED = 0.4;
/** Strips followed at once. A page of scattered words could open thousands. */
const MAX_OPEN = 256;

/** Something that takes up a stretch of a row. */
type Span = Pick<Box, "x0" | "x1">;

/** Where the walk down the rows is. */
interface RowStep {
  readonly index: number;
  readonly least: number;
}

/** A strip followed down the rows, narrowed by what stands in them. */
class OpenGutter {
  readonly #from: number;
  #x0: number;
  #x1: number;
  #to: number;
  #both = 1;
  #left = 1;
  #right = 1;
  /** Where the text behind it started last. */
  #edge: number;

  constructor({ x0, x1 }: Span, from: number) {
    this.#x0 = x0;
    this.#x1 = x1;
    this.#edge = x1;
    this.#from = from;
    this.#to = from;
  }

  get x0(): number {
    return this.#x0;
  }

  get x1(): number {
    return this.#x1;
  }

  /**
   * Narrows the strip to what the pictures and tables next to it leave free.
   * @param blocks - Those next to the row at hand
   * @param least - Narrowest strip, in points
   * @returns {boolean} Whether it goes on
   */
  passes(blocks: readonly Box[], least: number): boolean {
    if (blocks.length === 0) return true;
    const free = widestFree(
      this,
      blocks.toSorted((a, b) => a.x0 - b.x0),
    );
    this.#x0 = free.x0;
    this.#x1 = free.x1;
    return free.x1 - free.x0 >= least;
  }

  /**
   * Narrows the strip to what a row leaves free.
   * @param row - The next row
   * @param step - Its place, and the narrowest strip
   * @returns {boolean} Whether enough of it is left
   */
  narrowed(row: Row, step: RowStep): boolean {
    const pieces = rowPieces(row);
    const { x0, x1 } = widestFree(this, pieces);
    const onLeft = pieces.some((piece) => piece.x1 <= x0 + 0.1);
    const next = pieces.find((piece) => piece.x0 >= x1 - 0.1);
    const aligned = next !== undefined && Math.abs(next.x0 - this.#edge) < 2;
    if (x1 - x0 < (aligned ? NARROW_ALIGNED : step.least) * row.size) return false;
    this.#x0 = x0;
    this.#x1 = x1;
    if (next) this.#edge = next.x0;
    if (onLeft) this.#left++;
    if (next) this.#right++;
    if (onLeft && next) {
      this.#both++;
      this.#to = step.index;
    }
    return true;
  }

  /**
   * Ends the strip.
   * @param end - Last row it isn't blocked in
   * @returns {Gutter} What it was
   */
  closed(end: number): Gutter {
    return {
      x0: this.#x0,
      x1: this.#x1,
      from: this.#from,
      to: this.#to,
      both: this.#both,
      left: this.#left,
      right: this.#right,
      end,
    };
  }
}

/**
 * Follows empty strips down the rows.
 * @param rows - Rows from top to bottom
 * @param blocks - Pictures and tables, which narrow a strip or end it
 * @param least - Narrowest strip, in letter sizes
 * @returns {Gutter[]} Every strip with text on both sides of it in some row
 */
export function guttersOf(
  rows: readonly Row[],
  blocks: readonly Box[] = [],
  least = NARROW,
): Gutter[] {
  const done: Gutter[] = [];
  let open: OpenGutter[] = [];
  for (const [index, row] of rows.entries()) {
    const above = index === 0 ? row.top : rows[index - 1]!.bottom;
    const between = blocks.filter((box) => box.y0 < row.top && box.y1 > above - 1);
    const still: OpenGutter[] = [];
    for (const gutter of open) {
      const goesOn = gutter.passes(between, least * row.size);
      if (goesOn && gutter.narrowed(row, { index, least })) still.push(gutter);
      else done.push(gutter.closed(index - 1));
    }
    open = [...still, ...started(row, { index, least }, still)].slice(0, MAX_OPEN);
  }
  for (const gutter of open) done.push(gutter.closed(rows.length - 1));
  return done;
}

/**
 * Finds the widest stretch of a strip that nothing stands in.
 * @param strip - The strip
 * @param spans - Words or pictures from left to right
 * @returns {Span} What is left of it
 */
function widestFree(strip: Span, spans: readonly Span[]): Span {
  let best = { x0: strip.x0, x1: strip.x0 };
  let edge = strip.x0;
  const take = (x0: number, x1: number): void => {
    if (x1 - x0 > best.x1 - best.x0) best = { x0, x1 };
  };
  for (const { x0, x1 } of spans) {
    if (x1 <= strip.x0 || x0 >= strip.x1) continue;
    take(edge, x0);
    edge = Math.max(edge, x1);
  }
  take(edge, strip.x1);
  return best;
}

function started(row: Row, { index, least }: RowStep, open: readonly Span[]): OpenGutter[] {
  const parts = least < NARROW ? rowPieces(row) : row.segments;
  return parts.slice(1).flatMap((part, at) => {
    const [x0, x1] = [parts[at]!.x1, part.x0];
    const known = open.some((gutter) => gutter.x0 >= x0 - 1 && gutter.x1 <= x1 + 1);
    if (known || x1 - x0 < least * row.size) return [];
    return [new OpenGutter({ x0, x1 }, index)];
  });
}

/** Narrowest strip between two columns of a known table, in letter sizes. */
const NARROW_IN_TABLE = 0.45;

/**
 * Finds the narrow strips of a table as well, such as the one between two columns of numbers.
 * @param rows - Rows of the table
 * @param cuts - Strips already found
 * @returns {number[]} All of them, from left to right
 */
export function refinedCuts(rows: readonly Row[], cuts: readonly number[]): number[] {
  const all = [...cuts];
  for (const { x0, x1, both } of guttersOf(rows, [], NARROW_IN_TABLE)) {
    const cut = (x0 + x1) / 2;
    if (both < 3 || all.some((known) => Math.abs(known - cut) < 2)) continue;
    const from = Math.max(-Infinity, ...all.filter((known) => known < cut));
    const to = Math.min(Infinity, ...all.filter((known) => known > cut));
    if (isStrip(rows, { from, cut, to })) all.push(cut);
  }
  return all.sort((a, b) => a - b);
}

/**
 * Tells whether a cut splits a column in two: most of its rows have words on both sides, and one
 * side is straight.
 * @param rows - Rows of the table
 * @param column - Edges of the column, and the cut
 * @returns {boolean} False for a gap between words that only happen to line up
 */
function isStrip(
  rows: readonly Row[],
  column: Readonly<{ from: number; cut: number; to: number }>,
): boolean {
  const { from, cut, to } = column;
  const ends: number[] = [];
  const starts: number[] = [];
  let filled = 0;
  for (const row of rows) {
    const own = rowPieces(row).filter(({ x0, x1 }) => x0 >= from - 1 && x1 <= to + 1);
    const before = own.filter((piece) => piece.x1 <= cut).map((piece) => piece.x1);
    const behind = own.filter((piece) => piece.x0 >= cut).map((piece) => piece.x0);
    if (own.length > 0) filled++;
    if (before.length === 0 || behind.length === 0) continue;
    ends.push(Math.max(...before));
    starts.push(Math.min(...behind));
  }
  if (ends.length < 3 || ends.length < 0.7 * filled) return false;
  return [ends, starts].some((edge) => quantile(edge, 0.9) - quantile(edge, 0.1) < 2);
}

/**
 * Lists where strips run.
 * @param gutters - The strips
 * @returns {number[]} The middle of each, from left to right, twins once
 */
export function stripMiddles(gutters: readonly Gutter[]): number[] {
  return gutters
    .map((gutter) => (gutter.x0 + gutter.x1) / 2)
    .sort((a, b) => a - b)
    .filter((cut, at, sorted) => at === 0 || cut - sorted[at - 1]! > 2);
}

/**
 * Splits a row at the cuts. Text that runs across a cut stays whole, in the column of its middle.
 * @param row - The row
 * @param cuts - Middle of every strip
 * @returns {Segment[][]} Segments by column
 */
export function cellsOf(row: Row, cuts: readonly number[]): Segment[][] {
  const cells: Segment[][] = Array.from({ length: cuts.length + 1 }, () => []);
  for (const segment of row.segments.flatMap((one) => atCuts(one, cuts, row.size))) {
    const middle = (segment.x0 + segment.x1) / 2;
    const place = cuts.findIndex((cut) => middle < cut);
    cells[place === -1 ? cuts.length : place]!.push(segment);
  }
  return cells;
}

/**
 * Splits a segment where a cut falls between two of its words.
 * @param segment - Words side by side
 * @param cuts - Middle of every strip
 * @param size - Letter size of the row
 * @returns {Segment[]} The parts
 */
function atCuts(segment: Segment, cuts: readonly number[], size: number): Segment[] {
  if (!cuts.some((cut) => cut > segment.x0 && cut < segment.x1)) return [segment];
  const parts: Piece[][] = [[]];
  let edge = Infinity;
  for (const piece of segment.pieces) {
    const end = edge;
    const free = piece.x0 - end >= 0.3 * size;
    if (free && cuts.some((cut) => cut >= end - 1 && cut <= piece.x0 + 1)) parts.push([]);
    parts.at(-1)!.push(piece);
    edge = end === Infinity ? piece.x1 : Math.max(end, piece.x1);
  }
  return parts.map((pieces) => segmentOf(pieces));
}

/**
 * Finds the value that a share of all values stays below.
 * @param values - In any order
 * @param share - From 0 to 1
 * @returns {number} 0 without values
 */
export function quantile(values: readonly number[], share: number): number {
  return values.toSorted((a, b) => a - b)[Math.floor(values.length * share)] ?? 0;
}
