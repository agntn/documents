/** Finds what repeats at the edge of every page: running headers, footers and page numbers. */
import { isPageName, isPageWords, PAGE_JOINT, PAGE_NAME } from "../page-words.ts";
import { romanValue } from "./markers.ts";
import { piecesText, type Row, rowPieces } from "./rows.ts";
import type { Piece } from "./words.ts";

/** The rows of one page, as far as this needs them. */
export interface PageRows {
  readonly rows: readonly Row[];
  readonly height: number;
  /** Counted from 1. */
  readonly number: number;
  /** Number printed on the page, when the file knows it. */
  readonly label: string;
}

/** A running line as header or footer. */
export interface RunningLine {
  /** Its words without the number of the page. */
  readonly pieces: readonly Piece[];
  /** Its text with the number of the page left open, the same on every page of it. */
  readonly shape: string;
}

/** What was found at the edges of a page. */
export interface RunningText {
  /** Words that belong to the edge and not to the text. */
  readonly pieces: ReadonlySet<Piece>;
  /** Lines at the top and at the bottom. */
  readonly header: readonly RunningLine[];
  readonly footer: readonly RunningLine[];
}

/**
 * Tells a title, which stays in the text even when it repeats. A line whose page number stands
 * apart from its words may be big and still a running head.
 */
export type TitleTest = (row: Row, numberApart: boolean) => boolean;

/** Lines looked at on each edge. */
const MAX_LINES = 4;
/** Share of the page height where running lines stand. */
const MARGIN = 0.16;
/** How far a line may move between pages, in points. */
const MOVE = 3;
/** How far a number beside other words may be from the place of its page, such as a preface. */
const MAX_OFFSET = 100;
/** A word that names the page number behind it, at the end of a text. */
const NAMED = new RegExp(String.raw`${PAGE_NAME}\s*$`, "iu");
/** A sign that joins the numbers of a date, a time or a code. */
const JOINER = /^\s*[.\-/:,\u2010-\u2015]\s*$/u;
/** A number, or a word that may be a roman one. */
const NUMBER = /(\d+|\b[ivxlcdm]+\b)/u;
/** The count of all pages behind a page number. */
const TOTAL = new RegExp(String.raw`${PAGE_JOINT}\s*(?:\d+|[ivxlcdm]+)\b`, "gu");

/** A line near the edge. */
interface EdgeLine {
  readonly row: Row;
  /** Distance from the edge to the baseline. */
  readonly distance: number;
  /** Its words at even places and its numbers at odd ones. A tab stands for a wide gap. */
  readonly parts: readonly string[];
  /** Whether the number of the page stands at one of its ends. */
  readonly numbered: boolean;
  /** Whether it stands farther from the next line than the text there is spaced. */
  readonly clear: boolean;
  /** Whether it stands farther from the next line than most lines of the page do. */
  readonly loose: boolean;
  readonly page: number;
  readonly label: string;
}

/** A line taken for a running one, with the places of its page number. */
interface Running {
  readonly line: EdgeLine;
  readonly places: readonly number[];
}

/**
 * Looks at the lines next to an edge, one more than may run.
 * @param page - The page
 * @param top - Whether the upper edge is meant
 * @returns {EdgeLine[]} From the edge inwards
 */
function edgeLines(page: PageRows, top: boolean): EdgeLine[] {
  const { rows, height, label, number } = page;
  const inward = top ? rows : rows.toReversed();
  const usual = usualSpacing(rows);
  /** Three more than may run, to see how the rows behind stand. */
  return inward.slice(0, MAX_LINES + 3).map((row, at) => ({
    row,
    distance: top ? row.base : height - row.base,
    parts: partsOf(row),
    numbered: isNumbered(row, label),
    clear: standsClear(inward.slice(at, at + 3)),
    loose: spacing(row, inward[at + 1]) > Math.max(1.35 * row.size, 1.2 * usual),
    page: number,
    label,
  }));
}

function spacing(row: Row, next: Row | undefined): number {
  return next ? Math.abs(next.base - row.base) : Infinity;
}

/**
 * Measures how far the lines of a page are from each other.
 * @param rows - All of them
 * @returns {number} The middle of all distances, 0 for a page of one line
 */
function usualSpacing(rows: readonly Row[]): number {
  const steps = rows.slice(1).map((row, at) => spacing(rows[at]!, row));
  return steps.sort((a, b) => a - b)[steps.length >> 1] ?? 0;
}

/**
 * Tells whether a row stands clearly apart from the text next to it: farther than the first two
 * lines of that text are from each other.
 * @param rows - The row and up to two behind it
 * @returns {boolean} True without text behind it
 */
function standsClear(rows: readonly Row[]): boolean {
  const [row, next, after] = rows;
  if (!row || !next) return true;
  const behind = after ? spacing(next, after) : 0;
  return spacing(row, next) > Math.max(1.35 * row.size, 1.1 * behind);
}

/**
 * Cuts the text of a row around its numbers.
 * @param row - The row
 * @returns {string[]} Words and numbers in turn
 */
function partsOf(row: Row): string[] {
  return row.segments
    .map((segment) => piecesText(segment.pieces))
    .join("\t")
    .normalize("NFKC")
    .replaceAll(/[^\S\t]+/gu, " ")
    .trim()
    .toLowerCase()
    .split(NUMBER);
}

/**
 * Finds the running lines of a page.
 * @param page - The page
 * @param neighbors - Pages up to two before and behind it
 * @param isTitle - Tells the lines that are titles
 * @returns {RunningText} Its running lines
 */
export function runningText(
  page: PageRows,
  neighbors: readonly PageRows[],
  isTitle: TitleTest,
): RunningText {
  const header = edge(page, neighbors, { top: true, isTitle });
  const footer = edge(page, neighbors, { top: false, isTitle });
  const words = (found: readonly Running[]): RunningLine[] =>
    found.map((one) => wording(one)).filter(({ pieces }) => pieces.length > 0);
  return {
    pieces: new Set([...header, ...footer].flatMap(({ line }) => rowPieces(line.row))),
    header: words(header),
    footer: words(footer).toReversed(),
  };
}

/** Which edge is read, and what a title looks like. */
interface Edge {
  readonly top: boolean;
  readonly isTitle: TitleTest;
}

/**
 * Collects running lines from the edge inwards, up to the first that doesn't repeat.
 * @param page - The page
 * @param neighbors - Pages around it
 * @param side - Which edge
 * @returns {Running[]} Lines from the edge inwards
 */
function edge(page: PageRows, neighbors: readonly PageRows[], side: Edge): readonly Running[] {
  const { top, isTitle } = side;
  const own = edgeLines(page, top);
  const others = neighbors.map((neighbor) => edgeLines(neighbor, top));
  const matched: Running[] = [];
  for (const line of own.slice(0, MAX_LINES)) {
    const places = line.distance < MARGIN * page.height ? repeats(line, others) : undefined;
    if (
      !places ||
      isTitle(
        line.row,
        places.some((at) => isApart(line.parts, at)),
      )
    )
      break;
    matched.push({ line, places });
  }
  const found = beforeRows(matched);
  if (!runsOn(own.slice(found.length - 1, found.length + 3))) return found;
  /**
   * When all lines looked at run on into the text, they are rows of it, up to the last one that
   * holds the page number or that the file calls decoration.
   */
  const sure = found.findLastIndex(({ line, places }) => places.length > 0 || isArtifact(line.row));
  const kept = found.length === MAX_LINES ? 0 : found.length - 1;
  return found.slice(0, Math.max(sure + 1, kept));
}

/**
 * Stops in front of lines that say the same as others on the page: such are rows.
 * @param matched - Lines that repeat on other pages
 * @returns {Running[]} Those before the first one said twice
 */
function beforeRows(matched: readonly Running[]): readonly Running[] {
  const texts = matched.map(({ line }) => line.parts.join(""));
  const twice = texts.findIndex((text) => texts.indexOf(text) !== texts.lastIndexOf(text));
  return twice === -1 ? matched : matched.slice(0, twice);
}

/**
 * Tells whether the last running line goes on into the text below, as a repeated table head or a
 * row does: it is as close to the next line as letters are, or as the closest of the rows behind.
 * @param lines - The last running line and up to three behind it
 * @returns {boolean} False when there is no line behind
 */
function runsOn(lines: readonly EdgeLine[]): boolean {
  const [last, ...behind] = lines;
  const [next] = behind;
  if (!last || !next) return false;
  const gap = Math.abs(next.row.base - last.row.base);
  if (gap < 1.35 * last.row.size) return true;
  const steps = behind.slice(1).map((line, at) => Math.abs(line.row.base - behind[at]!.row.base));
  return gap <= 1.05 * Math.min(...steps, Infinity) && steps.length > 0;
}

/**
 * Tells whether the file calls every word of a row decoration.
 * @param row - The row
 * @returns {boolean} True for page furniture
 */
function isArtifact(row: Row): boolean {
  return rowPieces(row).every((piece) => piece.artifact);
}

/**
 * Tells whether a line runs from page to page.
 * @param line - The line
 * @param others - Lines at the same edge of the pages around
 * @returns {number[] | undefined} Places of its page number, nothing when it is text
 */
function repeats(
  line: EdgeLine,
  others: readonly (readonly EdgeLine[])[],
): readonly number[] | undefined {
  const sameHeight = others
    .map((lines) => lines.find((other) => Math.abs(other.distance - line.distance) <= MOVE))
    .filter((other) => other !== undefined);
  const matches = sameHeight
    .map((other) => pageNumbers(line, other))
    .filter((places) => places !== undefined);
  if (matches.length > 0) return matches.find((places) => places.length > 0) ?? [];
  if (isArtifact(line.row)) return labelPlaces(line);
  /** A chapter that is one page long has a header of its own, next to its page number. */
  const alike = sameHeight.filter(
    (other) => other.numbered && Math.abs(other.row.size - line.row.size) < 0.3,
  );
  const places = line.numbered && alike.length >= 2 ? labelPlaces(line) : [];
  return places.length > 0 ? places : undefined;
}

/**
 * Compares the lines of two pages: they are one line when nothing but the page numbers differs.
 * @param line - A line
 * @param other - The line at the same place of another page
 * @returns {number[] | undefined} Places of the page numbers, nothing for two different lines
 */
function pageNumbers(line: EdgeLine, other: EdgeLine): number[] | undefined {
  if (line.parts.length !== other.parts.length) return undefined;
  const places: number[] = [];
  for (const [at, part] of line.parts.entries()) {
    if (part === other.parts[at]) continue;
    if (at % 2 === 0 || !isMarked(line, at)) return undefined;
    if (!isLabelled(line, other, at) && !isCounted(line, other, at)) return undefined;
    places.push(at);
  }
  return places;
}

/**
 * Tells whether a number is set as a page number: behind a word such as `page`, alone on its line,
 * or in a gap of its own where more speaks for it. The number of a title, a date or a value is
 * none of these.
 * @param line - The line
 * @param at - Place of the number
 * @returns {boolean} True when it may number the page
 */
function isMarked(line: EdgeLine, at: number): boolean {
  const { parts } = line;
  if (isJoined(parts, at)) return false;
  if (NAMED.test(parts.slice(0, at).join(""))) return true;
  if (isPageWords(parts.map((part, place) => (place === at ? " " : part)).join(""))) return true;
  return isApart(parts, at) && isConfirmed(line, at);
}

/**
 * Tells whether a number belongs to a date, a time or a code: a sign joins it to another number.
 * The `10` of `3 / 10` counts the pages, which leaves the `3`.
 * @param parts - The line
 * @param at - Place of the number
 * @returns {boolean} True for a part of a bigger number
 */
function isJoined(parts: readonly string[], at: number): boolean {
  const before = at > 1 && JOINER.test(parts[at - 1]!);
  if (before || at + 2 >= parts.length || !JOINER.test(parts[at + 1]!)) return before;
  const longer = at + 4 < parts.length && JOINER.test(parts[at + 3]!);
  const total = parts[at + 1]!.trim() === "/" && valueOf(parts[at + 2]!) >= valueOf(parts[at]!);
  return longer || !total;
}

/**
 * Tells whether more than its place speaks for a number beside other words: the file or the place
 * of the page confirms it, the words don't ask for a value with a colon, and the line stands clear
 * of the text. The very number of the page needs less room, and a wrong guess loses nothing there.
 * @param line - The line
 * @param at - Place of the number
 * @returns {boolean} True for a page number
 */
function isConfirmed(line: EdgeLine, at: number): boolean {
  const number = line.parts[at]!;
  const near = Math.abs(valueOf(number) - line.page) <= MAX_OFFSET;
  const isOwn = line.loose && isLabel(number, line.label);
  if (!isOwn && !(line.clear && near)) return false;
  return !line.parts
    .join("")
    .split("\t")
    .some((segment) => segment.trim().endsWith(":"));
}

/**
 * Tells whether two numbers are the ones the file gives their pages.
 * @param line - A line
 * @param other - The line of the other page
 * @param at - Place of the numbers
 * @returns {boolean} True when both match their label
 */
function isLabelled(line: EdgeLine, other: EdgeLine, at: number): boolean {
  return isLabel(line.parts[at]!, line.label) && isLabel(other.parts[at]!, other.label);
}

/**
 * Tells whether a number goes up by one from page to page, as a page number does.
 * @param line - A line
 * @param other - The line of the other page
 * @param at - Place of the numbers
 * @returns {boolean} True for a page number the file doesn't name
 */
function isCounted(line: EdgeLine, other: EdgeLine, at: number): boolean {
  return valueOf(other.parts[at]!) - valueOf(line.parts[at]!) === other.page - line.page;
}

function valueOf(number: string): number {
  return /^\d/u.test(number) ? Number(number) : romanValue(number);
}

/**
 * Tells whether a number is the label of a page, or the number the label ends with.
 * @param number - A number of a line
 * @param label - Number printed on the page
 * @returns {boolean} True for the number of the page
 */
function isLabel(number: string, label: string): boolean {
  if (number === label.toLowerCase()) return true;
  return Number(number) === Number(/\d+$/u.exec(label)?.[0]);
}

/**
 * Tells whether no words stand with a number between the gaps around it.
 * @param parts - The line
 * @param at - Place of the number
 * @returns {boolean} True for a number alone, or with page words and signs
 */
function isApart(parts: readonly string[], at: number): boolean {
  const before = parts.slice(0, at).join("").split("\t").at(-1)!;
  const behind = parts
    .slice(at + 1)
    .join("")
    .split("\t")[0]!;
  /** Other numbers, such as those of a date, are no words. */
  return isPageWords(`${before} ${behind}`.replaceAll(/\p{N}+/gu, " "));
}

function labelPlaces(line: EdgeLine): number[] {
  return line.parts.flatMap((part, at) =>
    at % 2 === 1 && isLabel(part, line.label) && isMarked(line, at) ? [at] : [],
  );
}

/**
 * Gives the words of a running line without the number of its page.
 * @param running - The line and the places of the number
 * @returns {RunningLine} No words for a line that only numbers the page
 */
function wording(running: Running): RunningLine {
  const { line, places } = running;
  const pieces = rowPieces(line.row);
  const shape = line.parts.map((part, at) => (places.includes(at) ? "#" : part)).join("");
  if (places.length === 0) return { pieces, shape };
  if (isPageWords(shape.replaceAll(TOTAL, ""))) return { pieces: [], shape };
  const numbers = new Set(places.map((at) => line.parts[at]!));
  return { pieces: withoutNumber(pieces, numbers), shape };
}

/**
 * Tells whether a row starts or ends with the number of its page, apart from the rest.
 * @param row - The row
 * @param label - Number printed on the page
 * @returns {boolean} True when the number stands on its own
 */
function isNumbered(row: Row, label: string): boolean {
  const { segments } = row;
  const ends = [segments[0], segments.at(-1)];
  return (
    segments.length > 1 && ends.some((segment) => segment && piecesText(segment.pieces) === label)
  );
}

/**
 * Drops the page number from the ends of a running line, with the signs around it and a word such
 * as `page` in front of the last one.
 * @param pieces - The line
 * @param numbers - The number of the page
 * @returns {Piece[]} What is left of it
 */
function withoutNumber(pieces: readonly Piece[], numbers: ReadonlySet<string>): Piece[] {
  /** The words without their signs, so that `[3]` reads as a number and `|` as nothing. */
  const bare = pieces.map(({ text }) =>
    text
      .normalize("NFKC")
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}]/gu, ""),
  );
  const from = behindNumber(bare, numbers);
  return pieces.slice(from, beforeNumber(bare, numbers, from));
}

/**
 * Finds where a line goes on behind a page number at its start.
 * @param bare - Its words
 * @param numbers - The number of the page
 * @returns {number} 0 when no number stands there, or one that counts `of` something
 */
function behindNumber(bare: readonly string[], numbers: ReadonlySet<string>): number {
  const at = bare.findIndex((word) => word !== "");
  if (!numbers.has(bare[at] ?? "") || bare[at + 1] === "of") return 0;
  const next = bare.findIndex((word, place) => place > at && word !== "");
  return next === -1 ? bare.length : next;
}

/**
 * Finds where a line ends in front of a page number at its end.
 * @param bare - Its words
 * @param numbers - The number of the page
 * @param from - Where the line starts
 * @returns {number} The whole length when no number stands there
 */
function beforeNumber(bare: readonly string[], numbers: ReadonlySet<string>, from: number): number {
  let to = bare.findLastIndex((word) => word !== "");
  if (to < from || !numbers.has(bare[to]!)) return bare.length;
  while (to > from && (bare[to - 1] === "" || isPageName(bare[to - 1]!))) to--;
  return to;
}
