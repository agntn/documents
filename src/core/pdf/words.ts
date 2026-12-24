/** Joins drawn characters into words. A PDF has no words, only letters at positions. */
import type { Char } from "./content.ts";

/** Letters that stand together and look alike. */
export interface Piece {
  readonly text: string;
  readonly x0: number;
  readonly x1: number;
  /** Baseline of its line. For a raised letter that is the line it hangs on. */
  readonly base: number;
  readonly size: number;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly mono: boolean;
  readonly raise: "superscript" | "subscript" | undefined;
  readonly href: string | undefined;
  /** Whether a space stands in front of it. */
  readonly spaced: boolean;
  /** Whether that space is a character of its own, not only a gap. */
  readonly typed?: boolean;
  readonly artifact: boolean;
  /** Notes that hang on it. */
  readonly notes?: readonly string[];
}

/** Finds the link at a point of the page. */
export type LinkFinder = (x: number, y: number) => string | undefined;

/** A gap wider than this share of the letter size is a space. The thin space of TeX is 0.167. */
const SPACE = 0.19;
/** The narrowest gap that can be a space, on a line set tightly. */
const TIGHT = 0.1;
/** Gaps a line has at least before its own spacing counts. */
const MIN_GAPS = 5;
/** Share of letters with a gap behind them from which letters are spread, not words set tight. */
const SPREAD = 0.3;
/** Letters this close to an earlier copy were drawn twice, to look bold. */
const OVERPRINT = 0.12;
/** A gap up to this between two ideographs or kana comes from stretching the line. */
const STRETCHED = 0.5;
/** Scripts written without spaces. */
const UNSPACED = /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\u3000-\u303F\uFF00-\uFFEF]/u;

/** Accents that stand alone, and the marks that go onto a letter. */
const COMBINING: Readonly<Record<string, string>> = {
  "`": "\u0300",
  "\u00B4": "\u0301",
  "\u02CA": "\u0301",
  "\u02CB": "\u0300",
  "^": "\u0302",
  "\u02C6": "\u0302",
  "~": "\u0303",
  "\u02DC": "\u0303",
  "\u00AF": "\u0304",
  "\u02C9": "\u0304",
  "\u02D8": "\u0306",
  "\u02D9": "\u0307",
  "\u00A8": "\u0308",
  "\u02DA": "\u030A",
  "\u02DD": "\u030B",
  "\u02C7": "\u030C",
  "\u00B8": "\u0327",
  "\u02DB": "\u0328",
};

/** Signs that TeX draws as two, one into the other. */
const COMPOSED: Readonly<Record<string, string>> = {
  "=\u21D2": "\u27F9",
  "\u21D0=": "\u27F8",
  "\u21D0\u21D2": "\u27FA",
  "\u2212\u2192": "\u27F6",
  "\u2190\u2212": "\u27F5",
  "\u2190\u2192": "\u27F7",
  "\u21A6\u2192": "\u21A6",
  "|=": "\u22A8",
  "\u223C=": "\u2245",
  "=\u02D9": "\u2250",
  "\u2208/": "\u2209",
  "/\u2208": "\u2209",
  "=/": "\u2260",
};

/** Strokes drawn through the letter or sign that comes next. */
const NEGATION = "\u0338";
const STROKE = "\u0337";

/** A piece that still grows. */
interface OpenPiece {
  /** Its text, one letter after the other. */
  readonly parts: string[];
  x0: number;
  x1: number;
  base: number;
  size: number;
  readonly first: Char;
  /** Start of the last letter, to see an accent drawn over it. */
  lastX: number;
  readonly raise: Piece["raise"];
  readonly href: string | undefined;
  readonly spaced: boolean;
  readonly typed: boolean;
  /** Notes that hang on its last letter, and so end it. */
  notes: readonly string[] | undefined;
}

/** Cuts a stream of characters into pieces. */
class Cutter {
  readonly #links: LinkFinder;
  readonly #pieces: Piece[] = [];
  #open: OpenPiece | undefined;
  /** Baseline and size of the full-size letters on the line. */
  #base = Number.NaN;
  #size = 0;
  #space = false;
  /** A stroke that waits for the letter it goes through. */
  #stroke: Char | undefined;
  /** Gap that counts as a space on the line at hand, as a share of the letter size. */
  #limit = SPACE;

  constructor(links: LinkFinder) {
    this.#links = links;
  }

  add(char: Char, limit: number): void {
    this.#limit = limit;
    if (char.text === NEGATION || char.text === STROKE) return void (this.#stroke = char);
    const text = this.#struck(char, readable(char.text));
    if (text.trim() === "") this.#space ||= text !== "";
    else if (!this.#merged(char, text)) this.#place(char, text);
  }

  /**
   * Puts a sign or an accent into the last one, when the two are drawn into each other.
   * @param char - The character that follows
   * @param text - Its text
   * @returns {boolean} Whether it went in there
   */
  #merged(char: Char, text: string): boolean {
    const open = this.#open;
    if (!open) return false;
    return this.#compose(open, char, text) || this.#accent(open, char, text);
  }

  #place(char: Char, text: string): void {
    const open = this.#open;
    if (open && this.#dropCap(open, char)) this.#base = char.y;
    const raise = this.#raise(char);
    if (raise === undefined) this.#measure(char);
    if (open && this.#goesOn(open, char, raise)) this.#append(open, char, text);
    else this.#start(char, text, raise);
    this.#space = false;
  }

  #measure(char: Char): void {
    /** A letter off the line sets a new one, a smaller one on it shrinks it slowly. */
    if (this.#onLine(char)) {
      this.#size = Math.max(this.#size * 0.8, char.size);
      return;
    }
    this.#base = char.y;
    this.#size = char.size;
  }

  /**
   * Puts the stroke drawn just before onto a letter: `=` becomes a sign for unequal.
   * @param char - The letter
   * @param text - Its text
   * @returns {string} The text, struck through when a stroke waited
   */
  #struck(char: Char, text: string): string {
    const stroke = this.#stroke;
    this.#stroke = undefined;
    if (!stroke || Math.abs(char.x - stroke.x) > 0.6 * char.size) return text;
    if (stroke.text === NEGATION) return `${text}${NEGATION}`.normalize("NFC");
    return text.replace("l", "\u0142").replace("L", "\u0141");
  }

  finish(): Piece[] {
    this.#flush();
    return this.#pieces;
  }

  /**
   * Tells whether a letter is on the line, or a lowered one inside a word, as in the TeX logo.
   * @param char - The letter
   * @returns {boolean} False for one above or below
   */
  #onLine(char: Char): boolean {
    const size = Math.max(char.size, this.#size);
    const off = Math.abs(char.y - this.#base);
    if (off <= 0.12 * size) return true;
    const open = this.#open;
    if (!open || off > 0.3 * size || char.size < 0.87 * size) return false;
    const gap = char.x - open.x1;
    return !this.#space && gap > -0.4 * size && gap < 0.1 * size;
  }

  /**
   * Tells whether a small letter hangs above or below the line it follows.
   * @param char - The letter
   * @returns {Piece["raise"]} Nothing for one on the line, or on a line of its own
   */
  #raise(char: Char): Piece["raise"] {
    const open = this.#open;
    if (!open || char.size > 0.87 * this.#size || this.#onLine(char)) return undefined;
    const gap = char.x - open.x1;
    if (Math.abs(gap) > 0.6 * this.#size) return undefined;
    const lift = (this.#base - char.y) / this.#size;
    if (lift > 0.1 && lift < 0.9) return "superscript";
    return lift < 0 && lift > -0.45 ? "subscript" : undefined;
  }

  #goesOn(open: OpenPiece, char: Char, raise: Piece["raise"]): boolean {
    const { first } = open;
    const gap = char.x - open.x1;
    const size = Math.max(open.size, char.size);
    if (
      this.#space ||
      open.notes !== undefined ||
      open.raise !== raise ||
      Math.abs(char.y - first.y) > 0.3 * size
    )
      return false;
    if (gap > this.#limit * size || gap < -0.5 * size) return false;
    return looksLike(first, char) && this.#links(char.x + char.width / 2, char.y) === open.href;
  }

  #append(open: OpenPiece, char: Char, text: string): void {
    open.parts.push(text);
    open.lastX = char.x;
    open.x1 = Math.max(open.x1, char.x + char.width);
    open.size = Math.max(open.size, char.size);
    open.notes = char.notes;
  }

  #start(char: Char, text: string, raise: Piece["raise"]): void {
    const before = this.#open;
    const gap = before ? char.x - before.x1 : 0;
    const near = before !== undefined && before.base === this.#base;
    const wide = gap > this.#limit * char.size || gap < -0.5 * char.size;
    const spaced = this.#space || !near || wide;
    const typed = this.#space;
    this.#flush();
    this.#open = {
      parts: [text],
      x0: char.x,
      x1: char.x + char.width,
      base: this.#base,
      size: char.size,
      first: char,
      lastX: char.x,
      raise,
      href: this.#links(char.x + char.width / 2, char.y),
      spaced,
      typed,
      notes: char.notes,
    };
  }

  #flush(): void {
    const open = this.#open;
    this.#open = undefined;
    if (!open) return;
    const { x0, x1, base, size, first, raise, href, spaced, typed, notes } = open;
    const text = open.parts.join("");
    const { bold, italic } = first.font;
    /** All letters of an East Asian font are equally wide, which doesn't make them code. */
    const mono =
      first.font.mono && !/[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/u.test(text);
    const { artifact } = first;
    this.#pieces.push({
      text,
      x0,
      x1,
      base,
      size,
      bold,
      italic,
      mono,
      raise,
      href,
      spaced,
      ...(typed && { typed }),
      artifact,
      ...(notes !== undefined && { notes }),
    });
  }

  /**
   * Joins two signs drawn into each other, such as an arrow and its longer tail.
   * @param open - The piece at hand
   * @param char - The character that follows
   * @param text - Its text
   * @returns {boolean} Whether they became one
   */
  #compose(open: OpenPiece, char: Char, text: string): boolean {
    const last = open.parts.at(-1)!;
    const pair = last + text;
    if (this.#space || !Object.hasOwn(COMPOSED, pair)) return false;
    /** A sign without a width of its own is made to be followed by the rest. */
    const touches = open.x1 - open.lastX < 0.01 || open.x1 - char.x >= 0.05 * char.size;
    if (!touches || Math.abs(char.y - open.first.y) > 0.6 * open.size) return false;
    open.parts[open.parts.length - 1] = COMPOSED[pair]!;
    open.x1 = Math.max(open.x1, char.x + char.width);
    return true;
  }

  /**
   * Puts an accent and a letter drawn over each other into one character.
   * @param open - The piece at hand
   * @param char - The character that follows
   * @param text - Its text
   * @returns {boolean} Whether they became one
   */
  #accent(open: OpenPiece, char: Char, text: string): boolean {
    const last = open.parts.at(-1)!;
    const overlap = open.x1 - char.x;
    if (this.#space || overlap < 0.3 * Math.min(char.width, open.x1 - open.lastX)) return false;
    if (Math.abs(char.y - open.first.y) > 0.6 * open.size) return false;
    const joined = accented(last, text) ?? accented(text, last);
    if (joined === undefined) return false;
    open.parts[open.parts.length - 1] = joined;
    open.x1 = Math.max(open.x1, char.x + char.width);
    open.lastX = Math.min(open.lastX, char.x);
    open.notes ??= char.notes;
    /** The letter, not the accent, says which line this is. */
    if (Object.hasOwn(COMBINING, last)) {
      this.#base = char.y;
      open.base = char.y;
    }
    return true;
  }

  /**
   * Pulls a big initial onto the line it starts: its own baseline is two or three lines below.
   * @param open - The piece at hand
   * @param char - The character that follows
   * @returns {boolean} Whether it was an initial
   */
  #dropCap(open: OpenPiece, char: Char): boolean {
    const alone = open.parts.length === 1 && /^\p{Lu}$/u.test(open.parts[0]!);
    const tall = alone && open.size > 1.7 * char.size;
    const above = open.base - char.y;
    if (!tall || above < 0.8 * char.size || above > open.size) return false;
    if (char.x < open.x0 || char.x > open.x1 + char.size) return false;
    open.base = char.y;
    open.size = char.size;
    open.x1 = Math.max(open.x0 + 1, Math.min(open.x1, char.x));
    return true;
  }
}

/** Letters a spread out word has at least. */
const MIN_SPREAD = 4;
/** The widest gap between them, as a share of their size. A space of a typewriter font is wider. */
const MAX_SPREAD = 0.4;
/** How narrow it is next to the gap between two words. */
const NARROW = 0.7;

/**
 * Joins words set with space between all letters, such as `T I T L E`. Letters that are words of
 * their own, as in `a b c d`, stand as far apart as all other words.
 * @param pieces - Pieces in drawing order
 * @returns {Piece[]} With spread out words as one piece each
 */
function gathered(pieces: readonly Piece[]): Piece[] {
  const out: Piece[] = [];
  let start = 0;
  for (let at = 1; at <= pieces.length; at++) {
    if (at < pieces.length && pieces[at]!.base === pieces[at - 1]!.base) continue;
    for (const piece of gatheredLine(pieces.slice(start, at))) out.push(piece);
    start = at;
  }
  return out;
}

function gatheredLine(line: readonly Piece[]): readonly Piece[] {
  if (line.length < MIN_SPREAD) return line;
  const out: Piece[] = [];
  let run: Piece[] = [];
  const close = (): void => {
    for (const piece of run.length < MIN_SPREAD ? run : joinedRun(run, line)) out.push(piece);
    run = [];
  };
  for (const piece of line) {
    const last = run.at(-1);
    if (last && !isSpread(last, piece)) close();
    run.push(piece);
  }
  close();
  return out;
}

function median(values: readonly number[]): number | undefined {
  return values.toSorted((a, b) => a - b)[values.length >> 1];
}

/**
 * Finds how far apart the words of a line stand.
 * @param line - Its pieces
 * @returns {number | undefined} The usual gap next to a longer word, nothing without one
 */
function wordGap(line: readonly Piece[]): number | undefined {
  const gaps: number[] = [];
  for (const [at, piece] of line.slice(1).entries()) {
    const before = line[at]!;
    const gap = piece.x0 - before.x1;
    const isWord = piece.text.length > 1 || before.text.length > 1;
    if (piece.spaced && isWord && gap > 0 && gap < 2 * piece.size) gaps.push(gap);
  }
  return median(gaps);
}

/**
 * Tells whether a letter may be the next one of a spread out word.
 * @param before - The letter in front
 * @param piece - The letter
 * @returns {boolean} False behind a space somebody typed
 */
function isSpread(before: Piece, piece: Piece): boolean {
  if (!piece.spaced || piece.typed === true) return false;
  const gap = piece.x0 - before.x1;
  const isNear = gap > 0 && gap < 1.5 * piece.size;
  const isLetters = /^[\p{L}\p{N}]$/u.test(before.text) && /^[\p{L}\p{N}]\p{P}?$/u.test(piece.text);
  return isNear && isLetters && looksAlike(before, piece);
}

function looksAlike(a: Piece, b: Piece): boolean {
  const isSized = Math.abs(a.size - b.size) < 0.25 * b.size;
  return isSized && a.bold === b.bold && a.href === b.href;
}

/**
 * Joins the letters of a run when they are a spread out word, or several.
 * @param run - Single letters with a gap between each
 * @param line - The line they stand on
 * @returns {readonly Piece[]} The words, or the letters as they were
 */
function joinedRun(run: readonly Piece[], line: readonly Piece[]): readonly Piece[] {
  const { size } = run[0]!;
  const gaps = run.slice(1).map((piece, at) => piece.x0 - run[at]!.x1);
  const usual = median(gaps)!;
  const wide = usual + SPACE * size;
  const letters = run.filter(({ text }) => /^\p{L}/u.test(text));
  if (usual > MAX_SPREAD * size || letters.length < 0.6 * run.length) return run;
  const between = median(gaps.filter((gap) => gap > wide)) ?? wordGap(line);
  const isNarrow =
    between === undefined
      ? letters.every(({ text }) => /^\p{Lu}/u.test(text))
      : usual <= NARROW * between;
  if (!isNarrow) return run;
  const words: Piece[] = [run[0]!];
  for (const [at, piece] of run.slice(1).entries()) {
    const last = words.at(-1)!;
    if (gaps[at]! > wide) words.push(piece);
    else words[words.length - 1] = { ...last, text: last.text + piece.text, x1: piece.x1 };
  }
  return words;
}

function isUnspaced(char: Char | undefined): boolean {
  return char !== undefined && char.text > "\u2E80" && UNSPACED.test(char.text);
}

function looksLike(a: Char, b: Char): boolean {
  if (a.font !== b.font) {
    const same = a.font.bold === b.font.bold && a.font.italic === b.font.italic;
    if (!same || a.font.mono !== b.font.mono) return false;
  }
  return a.artifact === b.artifact && Math.abs(a.size - b.size) <= 0.25 * Math.max(a.size, b.size);
}

/**
 * Puts an accent onto a letter.
 * @param letter - The letter, a dotless one too
 * @param accent - The accent on its own
 * @returns {string | undefined} Nothing when they don't go together
 */
function accented(letter: string, accent: string): string | undefined {
  if (!Object.hasOwn(COMBINING, accent) || !/^\p{L}$/u.test(letter)) return undefined;
  const dotted = letter === "\u0131" ? "i" : letter === "\u0237" ? "j" : letter;
  return (dotted + COMBINING[accent]!).normalize("NFC");
}

/**
 * Spells out ligatures and turns presentation forms back into letters.
 * @param text - Text of one drawn character
 * @returns {string} The same in plain letters
 */
function readable(text: string): string {
  if (/^[\u0020-\u00AC\u00AE-\u02FF]*$/u.test(text)) return text;
  return text
    .replaceAll(/[\uFB00-\uFB06\uFB13-\uFB17\uFB1D-\uFDFF\uFE70-\uFEFC]/gu, (form) =>
      form.normalize("NFKC"),
    )
    .replaceAll(/[\u00AD\u2010\u2011]/gu, "-")
    .replaceAll(/^[\u200C\u200D]+$|[\u200B\u200E\u200F\u2060\uFEFF\p{Cc}]/gu, "");
}

/** Remembers what was drawn where, to find letters drawn again on the same spot. */
class DrawnLetters {
  readonly #cells = new Map<number, Char>();

  add(char: Char): void {
    const [column, row] = cellOf(char);
    this.#cells.set(cellKey(column, row, char), char);
  }

  has(char: Char): boolean {
    const [column, row] = cellOf(char);
    const reach = OVERPRINT * char.size;
    for (let x = column - 1; x <= column + 1; x++) {
      for (let y = row - 1; y <= row + 1; y++) {
        const twin = this.#cells.get(cellKey(x, y, char));
        if (twin?.text !== char.text) continue;
        if (Math.abs(twin.x - char.x) < reach && Math.abs(twin.y - char.y) < reach) return true;
      }
    }
    return false;
  }
}

function cellOf({ x, y, size }: Char): readonly [number, number] {
  const step = Math.max(1, size / 4);
  return [Math.round(x / step), Math.round(y / step)];
}

function cellKey(column: number, row: number, { text }: Char): number {
  return ((column & 0xffff) * 0x10000 + (row & 0xffff)) * 256 + (text.codePointAt(0)! & 0xff);
}

/**
 * Drops letters drawn twice on the same spot, a common way to fake bold and shadows. A second copy
 * starts where the pen jumps back, so letters that just go on aren't looked up.
 * @param chars - Characters as drawn
 * @returns {Char[]} Each once
 */
function once(chars: readonly Char[]): Char[] {
  const drawn = new DrawnLetters();
  let before: Char | undefined;
  let doubling = false;
  return chars.filter((char) => {
    const goesOn = before?.y === char.y && char.x > before.x && char.x - before.x < 3 * char.size;
    doubling = (doubling || !goesOn) && drawn.has(char);
    before = char;
    if (!doubling) drawn.add(char);
    return !doubling;
  });
}

/**
 * Finds how wide a space is on each line. Most lines need no more than a fixed limit, but a tightly
 * set one has spaces as narrow as the gaps inside a formula.
 * @param chars - Characters in drawing order
 * @returns {Float32Array} The limit in front of every character
 */
function spaceLimits(chars: readonly Char[]): Float32Array {
  const limits = new Float32Array(chars.length).fill(SPACE);
  let start = 0;
  let gaps: number[] = [];
  const close = (end: number): void => {
    const usual = gaps.sort((a, b) => a - b)[gaps.length >> 1];
    const isText = gaps.length < SPREAD * (end - start);
    if (usual !== undefined && gaps.length >= MIN_GAPS && isText) {
      limits.fill(Math.min(SPACE, Math.max(TIGHT, 0.75 * usual)), start, end);
    }
    start = end;
    gaps = [];
  };
  for (let at = 1; at < chars.length; at++) {
    const [before, char] = [chars[at - 1]!, chars[at]!];
    if (Math.abs(char.y - before.y) > 0.5 * char.size) close(at);
    const gap = (char.x - before.x - before.width) / char.size;
    if (gap > TIGHT && gap < 1) gaps.push(gap);
  }
  close(chars.length);
  return limits;
}

/**
 * Cuts characters into words and changes of look, in the order they were drawn.
 * @param chars - Characters of one direction, turned so that lines run to the right
 * @param links - What is linked where
 * @returns {Piece[]} The pieces
 */
export function piecesOf(chars: readonly Char[], links: LinkFinder): Piece[] {
  const cutter = new Cutter(links);
  const letters = once(chars);
  const limits = spaceLimits(letters);
  for (const [at, char] of letters.entries()) {
    const isStretched = isUnspaced(char) && isUnspaced(letters[at - 1]);
    cutter.add(char, isStretched ? STRETCHED : limits[at]!);
  }
  return gathered(cutter.finish());
}
