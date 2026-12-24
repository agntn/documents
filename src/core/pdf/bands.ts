/** Tells columns of text from columns of a table, by what stands between the empty strips. */
import type { Box } from "./geometry.ts";
import { cellsOf, type Gutter, guttersOf, quantile, refinedCuts, stripMiddles } from "./gutters.ts";
import { hasLeader, piecesText, type Row, rowPieces, type Segment } from "./rows.ts";

/** A stretch of rows with columns next to each other. */
export interface Band {
  readonly from: number;
  readonly to: number;
  /** Middle of every strip, from left to right. */
  readonly cuts: readonly number[];
  readonly kind: "columns" | "table";
  /** Where the right column of two starts. */
  readonly right?: number;
}

/**
 * Finds the most prominent band of columns in a region.
 * @param rows - Rows of the region
 * @param blocks - Pictures and tables in it
 * @returns {Band | undefined} Nothing when the text runs in one column
 */
export function bandOf(rows: readonly Row[], blocks: readonly Box[]): Band | undefined {
  const all = guttersOf(rows, blocks);
  const gutters = all
    .filter((gutter) => gutter.both >= 2)
    .sort((a, b) => b.both - a.both || b.x1 - b.x0 - (a.x1 - a.x0));
  for (const main of gutters) {
    const peers = gutters.filter((other) => shares(main, other));
    const band = rows.slice(main.from, main.to + 1);
    const cuts = stripMiddles(peers);
    const between = indexCut(band, cuts);
    if (between !== undefined)
      return { ...reach(rows, main), cuts: [between], kind: "columns", right: between };
    const kind = bandKind(band, cuts);
    if (kind === "columns") {
      const middle = (main.x0 + main.x1) / 2;
      return { ...reach(rows, main), cuts: [middle], kind, right: main.x1 };
    }
    if (kind === "table")
      return { from: main.from, to: main.to, cuts: refinedCuts(band, cuts), kind };
  }
  const apart = all.find((gutter) => isApart(rows, gutter));
  if (!apart) return undefined;
  const cut = (apart.x0 + apart.x1) / 2;
  return { ...reach(rows, apart), cuts: [cut], kind: "columns", right: apart.x1 };
}

/** Width of the space between two blocks that only stand next to each other, in letter sizes. */
const APART = 5;

/**
 * Tells whether two blocks stand side by side though hardly any of their lines share a baseline, as
 * a sender and an invoice number do.
 * @param rows - Rows of the region
 * @param gutter - The space between them
 * @returns {boolean} True for two lines or more on both sides of a wide space
 */
function isApart(rows: readonly Row[], gutter: Gutter): boolean {
  const { x0, x1, from, end, left, right } = gutter;
  const { size } = rows[from]!;
  return left > 1 && right > 1 && end > from && x1 - x0 > APART * size;
}

/**
 * Tells whether two strips run through mostly the same rows.
 * @param main - The strip with the most rows
 * @param other - Any strip
 * @returns {boolean} True when they part the same band
 */
function shares(main: Gutter, other: Gutter): boolean {
  const common = Math.min(main.to, other.to) - Math.max(main.from, other.from) + 1;
  return common >= 0.6 * (main.to - main.from + 1) && other.both >= 0.4 * main.both;
}

/**
 * Stretches a band of text columns over the rows where only one column goes on. A line or two at
 * the end that belong to the text below stay out.
 * @param rows - Rows of the region
 * @param gutter - The strip
 * @returns {Pick<Band, "from" | "to">} The rows it covers
 */
function reach(rows: readonly Row[], gutter: Gutter): Pick<Band, "from" | "to"> {
  return { from: firstRow(rows, gutter), to: lastRow(rows, gutter) };
}

function firstRow(rows: readonly Row[], { from, x0, x1 }: Gutter): number {
  let start = from;
  while (
    start > 0 &&
    rowPieces(rows[start - 1]!).every((one) => one.x1 <= x0 + 1 || one.x0 >= x1 - 1)
  ) {
    start--;
  }
  const onRight = rows
    .slice(start, from)
    .some((row) => rowPieces(row).some((one) => one.x0 >= x1 - 1));
  return onRight || start === 0 || from - start > 2 ? start : from;
}

function lastRow(rows: readonly Row[], { to, end }: Gutter): number {
  const [before, after] = [rows[to]!, rows[to + 1]];
  const loose = after !== undefined && after.base - before.base > 2.2 * before.size;
  return end - to <= 2 && loose && end < rows.length - 1 ? to : end;
}

/** What the lines of one column look like. */
interface ColumnShape {
  readonly texts: readonly string[];
  readonly lines: number;
  /** How much of the column a line fills, at the shorter end: seven of ten lines fill more. */
  readonly fill: number;
  readonly letters: number;
  readonly x0: number;
  readonly width: number;
  /** Share of cells that hold a number. */
  readonly numeric: number;
  /** Whether every cell is a bullet or a list number. */
  readonly markers: boolean;
  /** Share of cells that are part of a formula. */
  readonly math: number;
  /** Whether every cell is the number of an equation, or the same sign over and over. */
  readonly aside: boolean;
}

/** Pieces of big brackets, signs that need more than one line, and cells with nothing but signs. */
const MATH =
  /[\u221A\u2211\u220F\u222B\u2202\u239B-\u23B3\uFFFD]|^[=+\u2212\u00B1\u00D7\u2264\u2265<>()[\]{}|\s]+$/u;
const EQUATION_NUMBER = /^\(?\d+(?:\.\d+)*[a-z]?\)$/u;

const NUMERIC = /^[\s\d.,:%$\u20AC\u00A3()+\-\u2212\u2013\u2014*/]+$/u;
const MARKER =
  /^(?:[\u2022\u25E6\u25AA\u2023\u25CF\u25CB\u25A0\u25A1\u2013\u2014\-*\u27A2\u2713\u2714]|\(?(?:\d{1,3}|[a-z]|[ivxl]{1,5})[.)])$/iu;

function shapesOf(rows: readonly Row[], cuts: readonly number[]): ColumnShape[] {
  const columns: Segment[][][] = Array.from({ length: cuts.length + 1 }, () => []);
  for (const row of rows) {
    for (const [at, cell] of cellsOf(row, cuts).entries())
      if (cell.length > 0) columns[at]!.push(cell);
  }
  return columns.map((cells) => {
    const spans = cells.map((cell) => [cell[0]!.x0, cell.at(-1)!.x1] as const);
    const x0 = spans.reduce((least, [start]) => Math.min(least, start), Infinity);
    const width = spans.reduce((most, [, end]) => Math.max(most, end), -Infinity) - x0;
    const texts = cells.map((cell) => piecesText(cell.flatMap((one) => one.pieces)));
    const sizes = cells.map((cell) => Math.max(...cell.map((one) => sizeOf(one))));
    /** Footnotes at the end say little about the text above them. */
    const usual = 0.9 * quantile(sizes, 0.5);
    const end = sizes.findLastIndex((size) => size >= usual) + 1;
    return {
      texts,
      lines: cells.length,
      fill: quantile(
        spans.slice(0, end).map(([from, to]) => (to - from) / Math.max(1, width)),
        0.3,
      ),
      letters: quantile(
        texts.slice(0, end).map((text) => text.length),
        0.5,
      ),
      x0,
      width,
      numeric:
        texts.filter((text) => NUMERIC.test(text) && /\d/u.test(text)).length /
        Math.max(1, texts.length),
      markers: texts.every((text) => MARKER.test(text)),
      math: texts.filter((text) => MATH.test(text)).length / Math.max(1, texts.length),
      aside: isAside(texts),
    };
  });
}

function sizeOf({ pieces }: Segment): number {
  return pieces.reduce((most, piece) => Math.max(most, piece.size), 0);
}

function isAside(texts: readonly string[]): boolean {
  if (texts.every((text) => EQUATION_NUMBER.test(text))) return true;
  const [first = ""] = texts;
  return (
    texts.length > 2 && /^[^\p{L}\p{N}]$/u.test(first) && texts.every((text) => text === first)
  );
}

/**
 * Tells whether a column holds running text: long lines that reach its edge.
 * @param shape - The column
 * @returns {boolean} True for prose
 */
function isProse(shape: ColumnShape): boolean {
  const { lines, fill, letters } = shape;
  return lines >= 4 && fill >= 0.8 && letters >= 20;
}

/**
 * Decides what a band is.
 * @param rows - Its rows
 * @param cuts - Its strips
 * @returns {Band["kind"] | undefined} Nothing for a list, whose markers form a column of their own
 */
export function bandKind(rows: readonly Row[], cuts: readonly number[]): Band["kind"] | undefined {
  const shapes = shapesOf(rows, cuts);
  if (isOneColumn(rows, shapes)) return undefined;
  const prose = shapes.filter((shape) => isProse(shape)).length;
  if (prose >= 2 || isIndex(shapes, rows.length)) return "columns";
  return tableOrPair(rows, shapes, prose);
}

/**
 * Tells whether strips part no columns: list markers, code, a table of contents or a formula.
 * @param rows - Rows of the band
 * @param shapes - What the strips part
 * @returns {boolean} True when the band reads as one column
 */
function isOneColumn(rows: readonly Row[], shapes: readonly ColumnShape[]): boolean {
  const isCode = rows.every((row) => row.segments.every((one) => one.pieces.every((p) => p.mono)));
  if (shapes[0]!.markers || isCode) return true;
  if (rows.filter((row) => hasLeader(row)).length >= rows.length / 2) return true;
  return isFormula(shapes) || hasLimits(rows);
}

/**
 * Decides what columns are that aren't plainly text.
 * @param rows - Rows of the band
 * @param shapes - Its columns
 * @param prose - How many of them hold running text
 * @returns {Band["kind"] | undefined} Nothing for two lines without a sign of a table
 */
function tableOrPair(
  rows: readonly Row[],
  shapes: readonly ColumnShape[],
  prose: number,
): Band["kind"] | undefined {
  const isNumeric = shapes.slice(1).some((shape) => shape.numeric >= 0.6 && shape.lines >= 2);
  const tabular = isNumeric || shapes.length > 2;
  if (rows.length < 3) return tabular ? "table" : undefined;
  if (tabular) return prose === 1 && !isNumeric ? pairKind(rows, shapes) : "table";
  return pairKind(rows, shapes);
}

/**
 * Tells whether a row holds nothing but the small bounds of sums and integrals in the next one.
 * @param rows - Rows of the band
 * @returns {boolean} True for a formula
 */
function hasLimits(rows: readonly Row[]): boolean {
  if (rows.length > 3) return false;
  const largest = rows.reduce((size, row) => Math.max(size, row.size), 0);
  return rows.some((row) =>
    rowPieces(row).every(({ text, size }) => size <= 0.8 * largest && text.length <= 4),
  );
}

/**
 * Tells whether a band is a matrix, an equation with its number, or lines behind a prompt.
 * @param shapes - Its columns
 * @returns {boolean} True for a formula
 */
function isFormula(shapes: readonly ColumnShape[]): boolean {
  const cells = shapes.reduce((sum, shape) => sum + shape.lines, 0);
  const math = shapes.reduce((sum, shape) => sum + shape.math * shape.lines, 0);
  if (math >= 0.15 * cells) return true;
  return shapes.length === 2 && shapes.some((shape) => shape.aside);
}

/**
 * Tells independent columns from labels with their explanation. Labels share baselines with the
 * text they belong to.
 * @param rows - Rows of the band
 * @param shapes - Its columns
 * @returns {Band["kind"]} What it is
 */
function pairKind(rows: readonly Row[], shapes: readonly ColumnShape[]): Band["kind"] {
  const paired = rows.filter((row) => row.segments.length > 1).length;
  const [fewer, more] = shapes.map((shape) => shape.lines).sort((a, b) => a - b) as [
    number,
    number,
  ];
  if (paired < 0.75 * fewer) return "columns";
  const first = shapes[0]!;
  const labels = areLabels(shapes);
  if (fewer <= 0.7 * more) return labels && first.lines === fewer ? "table" : "columns";
  if (labels && !isProse(first) && paired >= 0.9 * more) return "table";
  return shapes.some((shape) => isProse(shape) && shape.lines >= 8) ? "columns" : "table";
}

/**
 * Tells whether the first column holds short labels for what stands in the others.
 * @param shapes - The columns
 * @returns {boolean} True when no other column is shorter in all cells
 */
function areLabels(shapes: readonly ColumnShape[]): boolean {
  const [first, ...others] = shapes;
  return first!.letters <= 30 && others.some((shape) => shape.letters >= first!.letters);
}

/** Rows an index has at least on a page. */
const INDEX_ROWS = 12;

/**
 * Finds where the columns of an index part. Its entries go on in the alphabet from one column to
 * the next, while a table has nothing to do with the alphabet in more than one column.
 * @param rows - Rows of the band
 * @param cuts - Its strips
 * @returns {number | undefined} The strip in front of the second column of entries
 */
function indexCut(rows: readonly Row[], cuts: readonly number[]): number | undefined {
  if (rows.length < INDEX_ROWS) return undefined;
  const entries = shapesOf(rows, cuts).map(({ texts }) =>
    texts
      .map((text) => text.toLowerCase().replaceAll(/[^\p{L}]/gu, ""))
      .filter((text) => text !== ""),
  );
  const isSorted = (words: readonly string[]): boolean =>
    words.length > INDEX_ROWS / 2 &&
    words.slice(1).filter((word, at) => word >= words[at]!).length >= 0.65 * (words.length - 1);
  const first = entries.findIndex((words) => isSorted(words));
  const second = entries.findIndex((words, at) => at > first && isSorted(words));
  if (first === -1 || second === -1) return undefined;
  const goesOn = entries[second]![0]!.slice(0, 1) >= entries[first]!.at(-1)!.slice(0, 1);
  return goesOn ? cuts[second - 1] : undefined;
}

/**
 * Tells whether columns repeat one shape, as the entries of an index do.
 * @param shapes - The columns
 * @param rows - Rows of the band
 * @returns {boolean} True for even columns of words
 */
function isIndex(shapes: readonly ColumnShape[], rows: number): boolean {
  if (rows < INDEX_ROWS || shapes.length > 4) return false;
  if (shapes.some((shape) => shape.letters < 10 || shape.numeric > 0.2)) return false;
  const pitches = shapes.slice(1).map((shape, at) => shape.x0 - shapes[at]!.x0);
  const widths = shapes.map((shape) => shape.width);
  const even = (values: readonly number[]): boolean =>
    Math.max(...values) - Math.min(...values) <= 0.12 * Math.max(...values);
  return even(pitches) && even(widths);
}
