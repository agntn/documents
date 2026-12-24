/** Draws a page and turns it so that most of its text runs to the right. */
import { annotationsOf, linkAt, type PageAnnotations } from "./annotations.ts";
import {
  type Char,
  type DrawContext,
  type DrawnImage,
  drawPage,
  type PageContent,
  pageMatrix,
} from "./content.ts";
import type { PdfPage } from "./file.ts";
import { type Box, boxAround } from "./geometry.ts";
import { rowPieces, rowsOf } from "./rows.ts";
import type { PageRows } from "./running.ts";
import { type Piece, piecesOf } from "./words.ts";

/** Turns a page so that one direction of text runs to the right. */
export class Frame {
  readonly width: number;
  readonly height: number;
  readonly #cos: number;
  readonly #sin: number;
  readonly #left: number;
  readonly #top: number;

  /**
   * @param turn - Direction of the text in degrees
   * @param size - Size of the page
   */
  constructor(turn: number, { width, height }: Pick<PageContent, "width" | "height">) {
    const angle = (turn * Math.PI) / 180;
    const square = turn % 90 === 0;
    this.#cos = square ? Math.round(Math.cos(angle)) : Math.cos(angle);
    this.#sin = square ? Math.round(Math.sin(angle)) : Math.sin(angle);
    const turned = boxAround([
      ...this.#turn(0, 0),
      ...this.#turn(width, 0),
      ...this.#turn(0, height),
      ...this.#turn(width, height),
    ]);
    this.#left = turned.x0;
    this.#top = turned.y0;
    this.width = turned.x1 - turned.x0;
    this.height = turned.y1 - turned.y0;
  }

  #turn(x: number, y: number): readonly [number, number] {
    return [x * this.#cos + y * this.#sin, y * this.#cos - x * this.#sin];
  }

  /**
   * Turns a character.
   * @param char - Where it is on the page
   * @returns {Char} Where it is in this frame
   */
  char(char: Char): Char {
    const [x, y] = this.#turn(char.x, char.y);
    return { ...char, x: x - this.#left, y: y - this.#top };
  }

  /**
   * Turns a box.
   * @param area - Where it is on the page
   * @returns {Box} Where it is in this frame
   */
  box(area: Box): Box {
    const { x0, y0, x1, y1 } = area;
    const box = boxAround([...this.#turn(x0, y0), ...this.#turn(x1, y1)]);
    const [left, top] = [this.#left, this.#top];
    return { x0: box.x0 - left, y0: box.y0 - top, x1: box.x1 - left, y1: box.y1 - top };
  }

  /**
   * Turns a point back.
   * @param x - Horizontal position in this frame
   * @param y - Vertical position in this frame
   * @returns {readonly [number, number]} Where it is on the page
   */
  back(x: number, y: number): readonly [number, number] {
    const [across, down] = [x + this.#left, y + this.#top];
    return [across * this.#cos - down * this.#sin, across * this.#sin + down * this.#cos];
  }
}

/** A page as drawn, turned to the direction of most of its text. */
export interface PageScan extends PageRows {
  readonly number: number;
  readonly content: Omit<PageContent, "chars" | "ghosts">;
  readonly annotations: PageAnnotations;
  readonly frame: Frame;
  readonly pieces: readonly Piece[];
  /** The characters themselves, kept only when a structure tree refers to them. */
  readonly chars: readonly Char[];
  /** Text of annotations without an appearance, as characters, kept like the others. */
  readonly fields: readonly Char[];
  /** Link targets that no word of the page carries. */
  readonly unlinked: number;
  /** Text in other directions, such as a stamp up the margin. */
  readonly asides: readonly (readonly Piece[])[];
  readonly rules: readonly Box[];
  readonly images: readonly DrawnImage[];
  readonly width: number;
  /** Whether invisible text was left out. */
  readonly unseen: boolean;
}

/** What a scan needs besides the page. */
export interface ScanSource {
  readonly context: DrawContext;
  readonly page: PdfPage;
  /** Counted from 1. */
  readonly number: number;
  /** Number printed on it. */
  readonly label: string;
  /** Whether a structure tree refers to the characters. */
  readonly tagged: boolean;
}

/**
 * Draws a page and joins its characters into words.
 * @param source - The page and its file
 * @returns {PageScan} What is on it
 */
export function scanPage(source: ScanSource): PageScan {
  const { context, page, number, label, tagged } = source;
  const annotations = annotationsOf(context, { page, matrix: pageMatrix(page), number });
  const { chars, ghosts, ...content } = drawPage(context, page, annotations.appearances);
  const recognized =
    ghosts.length > 0 && isRecognized(content, visible(chars), visible(ghosts).length);
  const letters = aligned(stacked(recognized ? [...ghosts, ...chars] : chars));
  const [main = 0, ...others] = turnCounts(letters).map(([turn]) => turn);
  const turns = new Set([main, ...others, ...letters.map((char) => char.turn)]);
  const frames = new Map([...turns].map((turn) => [turn, new Frame(turn, content)] as const));
  const frame = frames.get(main)!;
  const cut = (turn: number, own: Frame): Piece[] =>
    piecesOf(
      letters.filter((char) => char.turn === turn).map((char) => own.char(char)),
      (x, y) => linkAt(annotations.links, ...own.back(x, y)),
    );
  const fields = annotations.texts.flatMap(({ text, box, mark }) =>
    fieldPieces(text, frame.box(box)).map((piece) => ({ piece, mark })),
  );
  const rows = rowsOf([...cut(main, frame), ...fields.map(({ piece }) => piece)]);
  /** The words of the rows themselves, so that a row can be taken out of them. */
  const pieces = rows.flatMap((row) => rowPieces(row));
  const asides = others.map((turn) => cut(turn, frames.get(turn)!));
  return {
    number,
    label,
    content,
    annotations,
    frame,
    pieces,
    /** Each direction in a frame of its own, so that every line of an element runs to the right. */
    chars: tagged ? letters.map((char) => frames.get(char.turn)!.char(char)) : [],
    fields: tagged ? fields.map(({ piece, mark }) => fieldChar(piece, mark)) : [],
    unlinked: unused(annotations.links, [...pieces, ...asides.flat()]),
    asides,
    rows,
    rules: main === 0 ? content.rules : content.rules.map((rule) => frame.box(rule)),
    images: content.images.map((image) => ({ ...image, box: frame.box(image.box) })),
    width: frame.width,
    height: frame.height,
    unseen: ghosts.length > 0 && !recognized,
  };
}

/** Letters below each other that make a vertical line, at least. */
const MIN_STACK = 3;
const EAST_ASIAN =
  /^[\u3000-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]$/u;

/**
 * Turns East Asian letters set upright below each other into vertical text. Some programs place
 * each one by itself and never say that the line runs downwards.
 * @param chars - Characters as drawn
 * @returns {readonly Char[]} The same ones, such stacks with their direction set
 */
function stacked(chars: readonly Char[]): readonly Char[] {
  if (!chars.some((char, at) => isBelow(chars[at - 1], char))) return chars;
  const out: Char[] = [];
  let run: Char[] = [];
  const close = (): void => {
    const isStack = run.length >= MIN_STACK;
    for (const char of run) out.push(isStack ? { ...char, turn: 90, width: char.size } : char);
    run = [];
  };
  for (const char of chars) {
    if (run.length > 0 && !isBelow(run.at(-1), char)) close();
    run.push(char);
  }
  close();
  return out;
}

function isBelow(above: Char | undefined, char: Char): boolean {
  if (above?.turn !== 0 || char.turn !== 0) return false;
  if (!EAST_ASIAN.test(above.text) || !EAST_ASIAN.test(char.text)) return false;
  const step = (char.y - above.y) / char.size;
  return Math.abs(char.x - above.x) < 0.25 * char.size && step > 0.8 && step < 1.6;
}

/**
 * Counts the letters of each direction of text.
 * @param chars - Characters of a page
 * @returns {[number, number][]} Turns in degrees with their letters, the most common first
 */
function turnCounts(chars: readonly Char[]): [number, number][] {
  const counts = new Map<number, number>();
  for (const { turn, text } of chars) {
    if (text.trim() !== "") counts.set(turn, (counts.get(turn) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]);
}

/** Directions this close may be one, in degrees: a scanned page lies a little askew. */
const SKEW = 3;

/**
 * Turns the lines that lean a few degrees off a more common direction onto it, each about its own
 * middle, so that every line stands at its place with its words in order.
 * @param chars - Characters as drawn
 * @returns {readonly Char[]} The same ones, leaning lines made straight
 */
function aligned(chars: readonly Char[]): readonly Char[] {
  const mains: number[] = [];
  const leaning: (readonly [number, number])[] = [];
  for (const [turn] of turnCounts(chars)) {
    const main = mains.find((one) => Math.abs(apart(turn, one)) <= SKEW);
    if (main === undefined) mains.push(turn);
    else leaning.push([turn, main]);
  }
  if (leaning.length === 0) return chars;
  const out = [...chars];
  for (const [turn, main] of leaning) {
    for (const line of linesAt(chars, turn)) {
      for (const { at, char } of straightened(line, main)) out[at] = char;
    }
  }
  return out;
}

/** A character of a leaning line, with its place along and across the line. */
interface Placed {
  readonly at: number;
  readonly along: number;
  readonly across: number;
  readonly char: Char;
}

/**
 * Gathers the lines of one direction.
 * @param chars - Characters of the page
 * @param turn - The direction in degrees
 * @returns {Placed[][]} Characters by line
 */
function linesAt(chars: readonly Char[], turn: number): Placed[][] {
  const angle = (turn * Math.PI) / 180;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const own = chars.flatMap((char, at) => {
    if (char.turn !== turn) return [];
    const along = char.x * cos + char.y * sin;
    return [{ at, along, across: char.y * cos - char.x * sin, char }];
  });
  const lines: Placed[][] = [];
  for (const one of own.toSorted((a, b) => a.across - b.across)) {
    const last = lines.at(-1)?.at(-1);
    if (last && one.across - last.across <= 0.5 * one.char.size) lines.at(-1)!.push(one);
    else lines.push([one]);
  }
  return lines;
}

/**
 * Turns a line about its middle into another direction.
 * @param line - Characters of one leaning line
 * @param main - The direction to turn into, in degrees
 * @returns {{ at: number; char: Char }[]} The turned characters with their places in the page
 */
function straightened(line: readonly Placed[], main: number): { at: number; char: Char }[] {
  const { char } = line[0]!;
  const angle = (apart(main, char.turn) * Math.PI) / 180;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const low = line.reduce((least, one) => Math.min(least, one.along), Infinity);
  const high = line.reduce((most, one) => Math.max(most, one.along), -Infinity);
  const across = line.reduce((sum, one) => sum + one.across, 0) / line.length;
  const [along, lean] = [(low + high) / 2, (char.turn * Math.PI) / 180];
  const x = along * Math.cos(lean) - across * Math.sin(lean);
  const y = along * Math.sin(lean) + across * Math.cos(lean);
  return line.map(({ at, char: own }) => {
    const [right, down] = [own.x - x, own.y - y];
    const moved = { x: x + right * cos - down * sin, y: y + right * sin + down * cos };
    return { at, char: { ...own, ...moved, turn: main } };
  });
}

/**
 * Measures the angle from one direction to another.
 * @param turn - A direction in degrees
 * @param main - The one measured from
 * @returns {number} From -180 to 180
 */
function apart(turn: number, main: number): number {
  return ((turn - main + 540) % 360) - 180;
}

/**
 * Picks the characters one could read, spaces left out.
 * @param chars - Characters
 * @returns {Char[]} Those with ink
 */
function visible(chars: readonly Char[]): Char[] {
  return chars.filter((char) => char.text.trim() !== "");
}

/**
 * Counts the link targets that no word carries, such as a link over a picture.
 * @param links - Links of the page
 * @param words - All words of the page
 * @returns {number} Targets that would be lost
 */
function unused(links: PageAnnotations["links"], words: readonly Piece[]): number {
  const targets = new Set(links.map((link) => link.href));
  for (const { href } of words) if (href !== undefined) targets.delete(href);
  return targets.size;
}

/**
 * Tells how much of the page its pictures cover.
 * @param content - Pictures and size of the page
 * @returns {number} From 0 to 1
 */
export function coverage(content: Pick<PageContent, "images" | "width" | "height">): number {
  const { images, width, height } = content;
  const area = images.reduce((sum, { box }) => sum + (box.x1 - box.x0) * (box.y1 - box.y0), 0);
  return Math.min(1, area / Math.max(1, width * height));
}

/** Visible letters a scan may show beside recognized text, such as a stamp or a page number. */
const MAX_STAMP = 100;
/** Share of the page along each side where stamps and page numbers stand. */
const STAMP_MARGIN = 0.1;

/**
 * Tells whether invisible text is what a scanner recognized: the page shows no text of its own, or
 * a picture covers it and what shows is short, stands in the margins, or is far less than what
 * doesn't. Else invisible text is hidden text.
 * @param content - Pictures and size of the page
 * @param shown - Characters one can see
 * @param invisible - How many one can't
 * @returns {boolean} True when the invisible ones are the text of the page
 */
function isRecognized(
  content: Pick<PageContent, "images" | "width" | "height">,
  shown: readonly Char[],
  invisible: number,
): boolean {
  if (shown.length === 0) return true;
  if (coverage(content) <= 0.5) return false;
  if (shown.length <= MAX_STAMP || invisible > 3 * shown.length) return true;
  const { width, height } = content;
  return shown.every(
    ({ x, y }) => Math.min(x / width, 1 - x / width, y / height, 1 - y / height) < STAMP_MARGIN,
  );
}

/**
 * Stands for the text of an annotation among the characters, where the structure tree finds it.
 * @param piece - Its word on the page
 * @param mark - What the tree calls the annotation
 * @returns {Char} One character that holds the whole text
 */
function fieldChar(piece: Piece, mark: number | undefined): Char {
  const { text, x0, x1, base, size, bold, italic, mono } = piece;
  const font = { bold, italic, mono };
  return { text, x: x0, y: base, width: x1 - x0, size, turn: 0, font, mark, artifact: false };
}

/**
 * Puts the text of an annotation on the page, such as the value of a form field.
 * @param text - What it says
 * @param box - Its box
 * @returns {Piece[]} A word for each line, from the top of the box
 */
function fieldPieces(text: string, box: Box): Piece[] {
  const lines = text.split(/\r\n?|\n/u).filter((line) => line.trim() !== "");
  const height = box.y1 - box.y0;
  const size = Math.min(10, Math.max(4, 0.8 * height));
  /** A viewer centers the capitals of one line in its box, and starts more lines a line down. */
  const centered = lines.length === 1 && height <= 3 * size;
  const first = centered ? (box.y0 + box.y1) / 2 + 0.36 * size : box.y0 + 1.2 * size;
  return lines.map((line, at) => ({
    text: line,
    x0: box.x0 + 2,
    x1: Math.max(box.x0 + 3, Math.min(box.x1, box.x0 + 2 + line.length * size * 0.5)),
    base: first + at * 1.2 * size,
    size,
    bold: false,
    italic: false,
    mono: false,
    raise: undefined,
    href: undefined,
    spaced: true,
    artifact: false,
  }));
}
