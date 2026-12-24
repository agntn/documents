/** Lines words up into rows, and rows into stretches without a wide gap. */
import type { Piece } from "./words.ts";

/** Words side by side with ordinary spaces between them. */
export interface Segment {
  readonly pieces: readonly Piece[];
  readonly x0: number;
  readonly x1: number;
}

/** Everything on one baseline, across all columns. */
export interface Row {
  readonly segments: readonly Segment[];
  readonly base: number;
  /** Size of most of its letters. */
  readonly size: number;
  readonly top: number;
  readonly bottom: number;
}

/** A gap wider than this many letter sizes may separate columns. */
const WIDE = 1;
/** Baselines this close, in letter sizes, are one row. */
const SAME_ROW = 0.3;
/** Lines this close stand next to each other: below each other they would overlap. */
export const SIDE_BY_SIDE = 0.75;

/**
 * Sorts pieces into rows from top to bottom, each from left to right.
 * @param pieces - Pieces of one region, in any order
 * @param reach - How far apart baselines of one row may be, in letter sizes
 * @returns {Row[]} The rows
 */
export function rowsOf(pieces: readonly Piece[], reach = SAME_ROW): Row[] {
  const sorted = pieces.toSorted((a, b) => a.base - b.base || a.x0 - b.x0);
  const groups: Piece[][] = [];
  for (const piece of sorted) {
    const group = groups.at(-1);
    const first = group?.[0];
    if (first && piece.base - first.base <= reach * Math.min(piece.size, first.size)) {
      group!.push(piece);
    } else groups.push([piece]);
  }
  return hung(groups).map((group) => rowOf(group));
}

/**
 * Hangs rows of small letters, such as exponents drawn after the line, onto the line they touch.
 * @param groups - Pieces by baseline
 * @returns {Piece[][]} Fewer groups, raised letters marked
 */
function hung(groups: readonly (readonly Piece[])[]): Piece[][] {
  const out: Piece[][] = [];
  const waiting: Piece[][] = [];
  for (const group of groups) {
    const line = [...group];
    while (waiting.length > 0) {
      const small = waiting.pop()!;
      if (hangs(small, line)) for (const piece of small) line.push(raised(piece, line[0]!));
      else out.push(small);
    }
    const above = out.at(-1);
    if (above && hangs(line, above)) {
      for (const piece of line) above.push(raised(piece, above[0]!));
    } else waiting.push(line);
  }
  return [...out, ...waiting].sort((a, b) => a[0]!.base - b[0]!.base);
}

/**
 * Tells whether all pieces are small and stand right next to a letter of the line.
 * @param small - Pieces on a baseline of their own
 * @param line - Pieces of the line they may belong to
 * @returns {boolean} True when they hang on it
 */
function hangs(small: readonly Piece[], line: readonly Piece[]): boolean {
  const [first] = line;
  if (!first || small.length > 8 * line.length) return false;
  const distance = Math.abs(small[0]!.base - first.base);
  if (distance > 0.7 * first.size || distance < 0.05 * first.size) return false;
  const start = line.reduce((least, letter) => Math.min(least, letter.x0), Infinity);
  return small.every((piece) => {
    if (piece.size >= 0.82 * first.size) return false;
    /** The number of a footnote may stand a little apart from its text. */
    if (piece.x1 <= start) return start - piece.x1 < 1.5 * first.size;
    return line.some((letter) => {
      const [before, after] = [piece.x0 - letter.x1, letter.x0 - piece.x1];
      return Math.abs(before) < 0.25 * first.size || Math.abs(after) < 0.1 * first.size;
    });
  });
}

function raised(piece: Piece, line: Piece): Piece {
  if (piece.raise !== undefined) return { ...piece, base: line.base };
  const raise = piece.base < line.base ? "superscript" : "subscript";
  return { ...piece, base: line.base, raise, spaced: false };
}

/** Dots in a row that lead the eye to a page number. */
const LEADER_DOTS = 4;

/**
 * Joins the dots between a title and its page number into one piece that fills the gap.
 * @param pieces - A row from left to right
 * @returns {Piece[]} The row with every leader as one piece
 */
function withLeaders(pieces: readonly Piece[]): readonly Piece[] {
  const isDots = (piece: Piece | undefined): boolean =>
    /^[.\u2024\u00B7]+$/u.test(piece?.text ?? "");
  if (
    !pieces.some((piece, at) => isDots(piece) && (piece.text.length > 3 || isDots(pieces[at + 1])))
  ) {
    return pieces;
  }
  const out: Piece[] = [];
  for (let at = 0; at < pieces.length; at++) {
    let end = at;
    while (isDots(pieces[end])) end++;
    const text = pieces.slice(at, end).reduce((all, piece) => all + piece.text, "");
    if (text.length < LEADER_DOTS) {
      out.push(pieces[at]!);
      continue;
    }
    const [x0, x1] = [out.at(-1)?.x1 ?? pieces[at]!.x0, pieces[end]?.x0 ?? pieces[end - 1]!.x1];
    out.push({ ...pieces[at]!, text, x0, x1 });
    at = end - 1;
  }
  return out;
}

/**
 * Tells whether dots lead to a page number in a row.
 * @param row - The row
 * @returns {boolean} True for a line of a table of contents
 */
export function hasLeader(row: Row): boolean {
  return rowPieces(row).some(({ text }) => /\.{4}$/u.test(text));
}

function rowOf(pieces: readonly Piece[]): Row {
  const sorted = withLeaders(pieces.toSorted((a, b) => a.x0 - b.x0));
  const segments: Piece[][] = [];
  let edge = -Infinity;
  for (const piece of sorted) {
    const gap = piece.x0 - edge;
    if (gap > WIDE * piece.size) segments.push([{ ...piece, spaced: true }]);
    else segments.at(-1)!.push({ ...piece, spaced: isSpaced(piece, gap) });
    edge = Math.max(edge, piece.x1);
  }
  const size = usualSize(sorted);
  const { base } = pieces[0]!;
  return {
    segments: segments.map((group) => segmentOf(group)),
    base,
    size,
    top: base - 0.8 * size,
    bottom: base + 0.25 * size,
  };
}

/**
 * Tells whether a space stands in front of a piece of a row. The order on the page may differ from
 * the order of drawing, so the gap has the last word.
 * @param piece - The piece
 * @param gap - Room left of it
 * @returns {boolean} True for a space
 */
function isSpaced(piece: Piece, gap: number): boolean {
  if (gap > 0.25 * piece.size) return true;
  return piece.spaced && gap > 0.05 * piece.size;
}

/**
 * Makes a segment out of pieces in order.
 * @param pieces - At least one
 * @returns {Segment} With its extent
 */
export function segmentOf(pieces: readonly Piece[]): Segment {
  const x1 = pieces.reduce((most, piece) => Math.max(most, piece.x1), -Infinity);
  return { pieces, x0: pieces[0]!.x0, x1 };
}

/**
 * Finds the letter size most of the text has.
 * @param pieces - Any pieces
 * @returns {number} In points, 0 without text
 */
export function usualSize(pieces: readonly Piece[]): number {
  const letters = new Map<number, number>();
  for (const { size, text, raise } of pieces) {
    if (raise === undefined) letters.set(size, (letters.get(size) ?? 0) + text.length);
  }
  let best = 0;
  let most = 0;
  for (const [size, count] of letters) {
    if (count > most) [best, most] = [size, count];
  }
  return best || (pieces[0]?.size ?? 0);
}

/**
 * Reads what of a line is set in its own size. A sum sign is big, the formula around it isn't.
 * @param pieces - The line
 * @param size - Its size
 * @returns {string} Without raised and smaller parts
 */
export function mainText(pieces: readonly Piece[], size: number): string {
  return piecesText(
    pieces.filter((piece) => piece.raise === undefined && piece.size >= 0.9 * size),
  );
}

/**
 * Reads pieces as plain text.
 * @param pieces - In reading order
 * @returns {string} With single spaces
 */
export function piecesText(pieces: readonly Piece[]): string {
  return pieces.map((piece, at) => (at > 0 && piece.spaced ? " " : "") + piece.text).join("");
}

/**
 * Lists the pieces of a row across its segments.
 * @param row - The row
 * @returns {Piece[]} From left to right
 */
export function rowPieces(row: Row): Piece[] {
  return row.segments.flatMap((segment) => segment.pieces);
}
