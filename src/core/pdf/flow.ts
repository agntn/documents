/** Builds paragraphs, headings, lists and code out of the rows of one column. */
import type { TextLine } from "./compose.ts";
import { type Box, union } from "./geometry.ts";
import { follows, markedLine, type Marker } from "./markers.ts";
import type { Block, CodeBlock } from "../model.ts";
import { mainText, piecesText, type Row, rowPieces, usualSize } from "./rows.ts";
import { boldLevel, headingLevel, type TextStyles } from "./styles.ts";
import type { Piece } from "./words.ts";

/** A line of one column. */
export interface Line extends TextLine {
  readonly x0: number;
  readonly x1: number;
  readonly base: number;
  readonly size: number;
  readonly text: string;
  readonly marker?: Marker;
  /** Whether dots led from a title to a page number here. */
  readonly leader?: boolean;
}

/** A block that isn't final: it may still go on in the next column. */
export interface Draft {
  readonly kind: "text" | "heading" | "item" | "code" | "block";
  readonly lines: readonly Line[];
  readonly box: Box;
  readonly level?: number;
  readonly marker?: Marker;
  /** Whether the text runs to the edge at the end and so may go on elsewhere. */
  readonly open?: boolean;
  /** Set on a table or a picture. */
  readonly block?: Block;
}

/** Rows this much further apart than usual start a new paragraph. */
const LOOSE = 1.3;
/** Longest heading, in letters. */
const MAX_HEADING = 250;

/**
 * Turns the rows of a column into blocks.
 * @param rows - From top to bottom
 * @param styles - Sizes of the document
 * @param right - How far the text could reach, when the column is wider than its lines
 * @returns {Draft[]} Blocks in order
 */
export function flowOf(rows: readonly Row[], styles: TextStyles, right = -Infinity): Draft[] {
  const lines = rows.map((row) => lineOf(rowPieces(row), row.base));
  const pitch = usualPitch(lines);
  const edge = lines.reduce((most, line) => Math.max(most, line.x1), -Infinity);
  const start = lines.reduce((least, line) => Math.min(least, line.x0), Infinity);
  const paragraphs = new Paragraphs(styles, { start, end: Math.max(edge, right) });
  const drafts: Draft[] = [];
  for (const { mono, group } of byLook(lines)) {
    if (mono) {
      drafts.push(codeOf(group, pitch));
      continue;
    }
    for (const chunk of chunksOf(group, pitch)) {
      for (const draft of paragraphs.blocksOf(chunk)) drafts.push(draft);
    }
  }
  return drafts.map((draft) => ({ ...draft, open: isOpen(draft, edge) }));
}

/**
 * Tells whether a block ends at the edge of its column in the middle of a sentence.
 * @param draft - The block
 * @param edge - Right end of the longest line
 * @returns {boolean} True when it may go on elsewhere
 */
function isOpen(draft: Draft, edge: number): boolean {
  const { kind, lines } = draft;
  const last = lines.at(-1);
  if (!last || (kind !== "text" && kind !== "item")) return false;
  return last.x1 > edge - 2 * last.size && !/[.!?:]$/u.test(last.text);
}

/**
 * Splits pieces in reading order into lines.
 * @param pieces - Pieces of one paragraph
 * @param room - From where to where text runs on the page
 * @returns {Line[]} With the breaks the author made marked
 */
export function linesFrom(pieces: readonly Piece[], room?: Room): Line[] {
  const groups: Piece[][] = [];
  for (const piece of pieces) {
    const last = groups.at(-1)?.at(-1);
    const same = last && Math.abs(piece.base - last.base) < 0.5 * Math.max(piece.size, last.size);
    if (same === true) groups.at(-1)!.push(piece);
    else groups.push([piece]);
  }
  const lines = groups.map((group) => lineOf(group, group[0]!.base));
  if (lines.length < 2) return lines;
  const shape = shapeOf(lines, room);
  return lines.map((line, at) =>
    at > 0 && endsEarly(lines[at - 1]!, line, shape) ? { ...line, broken: true } : line,
  );
}

function lineOf(all: readonly Piece[], base: number): Line {
  const { pieces, leader } = withoutLeader(all);
  const x1 = pieces.reduce((most, piece) => Math.max(most, piece.x1), -Infinity);
  return {
    pieces,
    x0: pieces[0]!.x0,
    x1,
    base,
    size: usualSize(pieces),
    text: piecesText(pieces),
    ...(leader && { leader }),
  };
}

/** Dots that lead from a title to a page number, alone or at the end of a word. */
const LEADER = /[.\u2024\u00B7]{4}$/u;

function withoutDots(text: string): string {
  if (!LEADER.test(text)) return text;
  let end = text.length;
  while (/^[.\u2024\u00B7]/u.test(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

/**
 * Takes out the dots between a title and its page number.
 * @param pieces - A line
 * @returns {{ pieces: readonly Piece[]; leader: boolean }} The line, and whether dots were there
 */
function withoutLeader(pieces: readonly Piece[]): { pieces: readonly Piece[]; leader: boolean } {
  if (!pieces.some((piece) => LEADER.test(piece.text))) return { pieces, leader: false };
  const kept = pieces.flatMap((piece) => {
    const text = withoutDots(piece.text);
    return text === "" ? [] : [{ ...piece, text, spaced: true }];
  });
  return kept.length > 0 ? { pieces: kept, leader: true } : { pieces, leader: false };
}

/**
 * Finds the usual distance between two lines, in letter sizes.
 * @param lines - Lines of a column
 * @returns {number} The median step, 1.2 without one
 */
function usualPitch(lines: readonly Line[]): number {
  const steps = lines
    .slice(1)
    .map((line, at) => (line.base - lines[at]!.base) / line.size)
    .filter((step) => step > 0.8 && step < 2.5)
    .sort((a, b) => a - b);
  return steps[steps.length >> 1] ?? 1.2;
}

/**
 * Splits lines into runs of code, set in a typewriter font, and of everything else.
 * @param lines - Lines of a column
 * @returns {{ mono: boolean; group: Line[] }[]} The runs in order
 */
function byLook(lines: readonly Line[]): { mono: boolean; group: Line[] }[] {
  const runs: { mono: boolean; group: Line[] }[] = [];
  for (const line of lines) {
    const mono = line.pieces.every((piece) => piece.mono);
    const run = runs.at(-1);
    if (run?.mono === mono) run.group.push(line);
    else runs.push({ mono, group: [line] });
  }
  return runs;
}

/**
 * Puts code on a grid, so that its spaces are as wide as on the page.
 * @param lines - Lines in a typewriter font
 * @param pitch - Usual distance between lines, in letter sizes
 * @returns {Draft} One block of code
 */
export function codeOf(lines: readonly Line[], pitch = 1.2): Draft & { readonly block: CodeBlock } {
  const left = lines.reduce((least, line) => Math.min(least, line.x0), Infinity);
  /** Long words give the width of a letter best: the last letter may be narrower than its cell. */
  const widths = lines.flatMap(({ pieces }) =>
    pieces.map(({ x0, x1, text }) => (x1 - x0) / text.length),
  );
  const usual = widths.sort((a, b) => a - b)[Math.floor(widths.length * 0.9)] ?? 0;
  const cell = usual || 6;
  const step = lines
    .slice(1)
    .reduce((least, line, at) => Math.min(least, (line.base - lines[at]!.base) / line.size), pitch);
  const text = lines.map((line, at) => {
    const gap = at === 0 ? 1 : (line.base - lines[at - 1]!.base) / line.size / Math.max(1, step);
    const blank = "\n".repeat(Math.min(3, Math.max(0, Math.round(gap) - 1)));
    return blank + codeLine(line, left, cell);
  });
  return {
    kind: "code",
    lines,
    box: boxOf(lines),
    block: { type: "code", text: text.join("\n") },
  };
}

function codeLine({ pieces }: Line, left: number, cell: number): string {
  let out = "";
  let edge = left;
  for (const piece of pieces) {
    const gap = Math.round((piece.x0 - edge) / cell);
    const column = Math.min(400, Math.round((piece.x0 - left) / cell));
    /** A wide gap lines up with the rows above, a small one is only a space. */
    const spaces = gap > 2 ? column - out.length : gap;
    out += " ".repeat(Math.max(piece.spaced && out !== "" ? 1 : 0, spaces)) + piece.text;
    edge = piece.x1;
  }
  return out;
}

/**
 * Splits lines where the distance or the letter size changes.
 * @param lines - Lines in order
 * @param pitch - Usual distance between lines, in letter sizes
 * @returns {Line[][]} Lines at an even distance
 */
function chunksOf(lines: readonly Line[], pitch: number): Line[][] {
  const chunks: Line[][] = [];
  for (const line of lines) {
    const chunk = chunks.at(-1);
    const last = chunk?.at(-1);
    const usual = Math.max(pitch, 1.1) * line.size;
    const near = last !== undefined && line.base - last.base <= LOOSE * usual;
    const alike = last !== undefined && Math.abs(line.size - last.size) <= 0.08 * line.size;
    if (near && alike) chunk!.push(line);
    else chunks.push([line]);
  }
  return chunks;
}

function boxOf(lines: readonly Line[]): Box {
  return lines
    .map(({ x0, x1, base, size }) => ({ x0, x1, y0: base - 0.8 * size, y1: base + 0.25 * size }))
    .reduce((all, box) => union(all, box));
}

/** From where to where the lines of a column could run. */
export interface Room {
  readonly start: number;
  readonly end: number;
}

/** How the lines of a chunk stand to each other. */
interface Shape {
  readonly left: number;
  readonly right: number;
  /** Lines are set around the middle. */
  readonly centered: boolean;
  /** First lines stick out to the left, as in a bibliography. */
  readonly hanging: boolean;
  /** No line comes near the edge of the column, so none was broken by it. */
  readonly narrow: boolean;
  /** Every line is one of its own, as in an address. */
  readonly loose: boolean;
}

function shapeOf(lines: readonly Line[], room?: Room): Shape {
  const left = lines.reduce((least, line) => Math.min(least, line.x0), Infinity);
  const right = lines.reduce((most, line) => Math.max(most, line.x1), -Infinity);
  const { size } = lines[0]!;
  const isOut = (line: Line): boolean => line.x0 <= left + 0.4 * size;
  const off = lines.filter((line) => !isOut(line));
  const centered =
    off.length > 0 && lines.every((line) => Math.abs(line.x0 - left - (right - line.x1)) < size);
  const ending = (some: readonly Line[]): number =>
    some.filter((line) => line.x1 < right - 2 * size).length;
  const outside = lines.filter((line) => isOut(line));
  const hanging = off.length > 0 && !centered && ending(off) > ending(outside);
  const narrow = room !== undefined && right - room.start < 0.65 * (room.end - room.start);
  /** Wrapped lines are all about as long, but for the last one. */
  const uneven = lines.slice(0, -1).some((line) => line.x1 < right - 0.2 * (right - left));
  return {
    left,
    right,
    centered,
    hanging: hanging || off.length > 1.5 * outside.length,
    narrow,
    loose: (narrow && uneven) || isFlushRight(lines, right),
  };
}

/**
 * Tells whether lines end in line but start anywhere, as a date and a place at the right edge do.
 * @param lines - Lines of a chunk
 * @param right - Right end of the longest
 * @returns {boolean} True for three starts or more
 */
function isFlushRight(lines: readonly Line[], right: number): boolean {
  const starts = new Set(lines.map((line) => Math.round(line.x0 / 2)));
  return starts.size > 2 && lines.every((line) => right - line.x1 < 0.3 * line.size);
}

/** Splits the chunks of a column into paragraphs and list items, one chunk after the other. */
class Paragraphs {
  readonly #styles: TextStyles;
  readonly #room: Room;
  /** The last list marker of each kind, so that a list goes on behind a nested one. */
  readonly #markers = new Map<Marker["kind"], Marker>();

  constructor(styles: TextStyles, room: Room) {
    this.#styles = styles;
    this.#room = room;
  }

  /**
   * Splits a chunk.
   * @param lines - Lines at an even distance
   * @returns {Draft[]} The blocks
   */
  blocksOf(lines: readonly Line[]): Draft[] {
    const shape = shapeOf(lines, this.#room);
    const marked = this.#withMarkers(lines, shape);
    const drafts: Draft[] = [];
    let open: Line[] = [];
    const close = (): void => {
      if (open.length > 0) drafts.push(draftOf(open, this.#styles));
      open = [];
    };
    for (const [at, line] of marked.entries()) {
      const last = open.at(-1);
      const step = last && stepOf(open, line, shape);
      if (step === "new") close();
      open.push(step === "break" ? { ...line, broken: true } : line);
      if (line.leader === true || at === marked.length - 1) close();
    }
    return drafts;
  }

  /**
   * Reads markers, and drops the ones that are only a number or a letter at the start of a line.
   * @param lines - Lines of a chunk
   * @param shape - How the chunk is set
   * @returns {Line[]} The lines, list items with their marker cut off
   */
  #withMarkers(lines: readonly Line[], shape: Shape): Line[] {
    const found = lines.map((line) => markedLine(line.pieces));
    return lines.map((line, at) => {
      const own = found[at];
      if (!own) return line;
      const [above, below] = [lines[at - 1], lines[at + 1]];
      const early = above === undefined || endsEarly(above, line, shape);
      const more = found
        .slice(at + 1, at + 40)
        .some((next) => next && follows(own.marker, next.marker));
      const hangs =
        below !== undefined && !found[at + 1] && below.x0 > own.marker.x + 0.5 * line.size;
      const follow = [...this.#markers.values()].some((before) => follows(before, own.marker));
      const signs = { follow, early, first: above === undefined, more, hangs };
      if (!isMarker(own.marker, signs)) return line;
      this.#markers.set(own.marker.kind, own.marker);
      return { ...line, pieces: own.rest, text: piecesText(own.rest), marker: own.marker };
    });
  }
}

interface MarkerSigns {
  /** The item above has the number before. */
  readonly follow: boolean;
  /** The line above ended before the edge. */
  readonly early: boolean;
  /** It starts a paragraph, set apart from what is above. */
  readonly first: boolean;
  /** An item below has the number behind. */
  readonly more: boolean;
  /** The next line starts under the text, not under the marker. */
  readonly hangs: boolean;
}

function isMarker(marker: Marker, signs: MarkerSigns): boolean {
  if (marker.kind === "bullet" || signs.follow) return true;
  if (marker.kind === "dash") return signs.more || signs.hangs;
  return signs.early && startsList(marker, signs);
}

function startsList({ kind, number }: Marker, { first, more, hangs }: MarkerSigns): boolean {
  /** A number may start a list in several ways, a letter only as `a` with a `b` below. */
  if (kind === "decimal") return first || more || hangs || number === 1;
  return number === 1 && more;
}

/**
 * Tells whether the next word would still have fitted, so that the author broke the line.
 * @param line - A line
 * @param next - The one below
 * @param shape - How the chunk is set
 * @returns {boolean} True for a break the width of the column didn't force
 */
function endsEarly(line: Line, next: Line, shape: Shape): boolean {
  const { left, right, centered, narrow, loose } = shape;
  if (loose && !line.text.endsWith("-")) return true;
  if (narrow && /^[\p{Lu}\d(["\u201C\u201E\u00AB]/u.test(next.text) && !/[,-]$/u.test(line.text))
    return true;
  const word = next.pieces.findIndex((piece, at) => at > 0 && piece.spaced);
  const first = next.pieces.slice(0, word === -1 ? undefined : word);
  const wide = first.at(-1)!.x1 - first[0]!.x0;
  const used = centered ? line.x1 - line.x0 + left : line.x1;
  return used + 0.3 * line.size + wide < right - 0.5 * line.size;
}

/** New paragraph, line break, or running text. */
type Step = "new" | "break" | "join";

/**
 * Decides how a line goes on from the one above.
 * @param open - Lines of the paragraph at hand
 * @param line - The next one
 * @param shape - How the chunk is set
 * @returns {Step} How they meet
 */
function stepOf(open: readonly Line[], line: Line, shape: Shape): Step {
  const [first, last] = [open[0]!, open.at(-1)!];
  if (line.marker || last.leader === true || line.leader === true) return "new";
  const early = endsEarly(last, line, shape);
  if (!first.marker) return textStep(last, line, { shape, early });
  if (!early) return "join";
  if (line.x0 < first.marker.text - 0.6 * line.size) return "new";
  return last.text.endsWith("-") ? "join" : "break";
}

/**
 * Decides how a line of running text goes on from the one above.
 * @param last - The line above
 * @param line - The next one
 * @param above - How the chunk is set, and whether the line above ended before the edge
 * @returns {Step} How they meet
 */
function textStep(
  last: Line,
  line: Line,
  above: { readonly shape: Shape; readonly early: boolean },
): Step {
  const { shape, early } = above;
  if (early && isBold(last) !== isBold(line)) return "new";
  if (!shape.centered && isIndented(last, line, shape)) return "new";
  if (!early) return "join";
  return /[.!?:;\u2026][\u201D"\u2019')\]]*$/u.test(last.text) && !shape.centered ? "new" : "break";
}

function isBold(line: Line): boolean {
  return line.pieces.every((piece) => piece.bold || !/[\p{L}\d]/u.test(piece.text));
}

/**
 * Tells whether the indent of a line starts a paragraph: in for running text, out for a list.
 * @param last - The line above
 * @param line - The line at hand
 * @param shape - How the chunk is set
 * @returns {boolean} True for the first line of a paragraph
 */
function isIndented(last: Line, line: Line, shape: Shape): boolean {
  const { left, hanging } = shape;
  const reach = 0.4 * line.size;
  if (hanging) return line.x0 <= left + reach;
  return (
    line.x0 > left + 0.8 * line.size && last.x0 <= left + reach && line.x0 < left + 6 * line.size
  );
}

function draftOf(lines: readonly Line[], styles: TextStyles): Draft {
  const first = lines[0]!;
  const box = boxOf(lines);
  const level = levelOf(lines, styles);
  if (level !== undefined) return { kind: "heading", lines: lines.map(restored), box, level };
  const { marker, leader } = first;
  if (marker) return { kind: "item", lines, box, marker };
  if (leader)
    return { kind: "item", lines, box, marker: { kind: "dash", x: first.x0, text: first.x0 } };
  return { kind: "text", lines, box };
}

/**
 * Puts a number back in front of a heading that looked like a list item.
 * @param line - A line of the heading
 * @returns {Line} The line with its marker as words again
 */
function restored(line: Line): Line {
  const { marker } = line;
  if (!marker) return line;
  const text = marker.label ?? (marker.number === undefined ? "" : `${marker.number}.`);
  const [first] = line.pieces;
  if (text === "" || !first) return line;
  return {
    ...line,
    pieces: [{ ...first, text, x1: first.x0 }, { ...first, spaced: true }, ...line.pieces.slice(1)],
  };
}

/**
 * Tells whether a paragraph is a heading.
 * @param lines - Its lines
 * @param styles - Sizes of the document
 * @returns {number | undefined} Its level, or nothing for running text
 */
export function levelOf(lines: readonly Line[], styles: TextStyles): number | undefined {
  const letters = lines.reduce((sum, { text }) => sum + text.length, 0);
  if (!mayHead(lines, letters)) return undefined;
  const level = headingLevel(styles, lines[0]!.size);
  if (level !== undefined) return level;
  return isBoldHeading(lines, letters, styles.body) ? boldLevel(styles) : undefined;
}

/**
 * Tells whether a paragraph is short enough and has words enough to be a heading.
 * @param lines - Its lines
 * @param letters - Its length
 * @returns {boolean} False for a long one, a bullet or a line of contents
 */
function mayHead(lines: readonly Line[], letters: number): boolean {
  const first = lines[0]!;
  if (lines.length > 4 || letters > MAX_HEADING) return false;
  if (!/\p{L}{2}|\d\.\d/u.test(mainText(first.pieces, first.size))) return false;
  return first.leader !== true && first.marker?.kind !== "bullet";
}

/**
 * Tells whether a short bold paragraph that doesn't end like a sentence is a heading.
 * @param lines - Its lines
 * @param letters - Its length
 * @param body - Size of the running text
 * @returns {boolean} True for a heading set in the size of the text
 */
function isBoldHeading(lines: readonly Line[], letters: number, body: number): boolean {
  if (lines.length > 2 || letters >= 120 || !lines.every((line) => isBold(line))) return false;
  return !/[.,;:]$/u.test(lines.at(-1)!.text) && lines[0]!.size >= 0.95 * body;
}
