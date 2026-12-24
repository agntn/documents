/** Turns lines of words into the text of a paragraph. */
import { InlineBuilder, trimInlines } from "../inline.ts";
import type { Inline, Mark } from "../model.ts";
import type { Piece } from "./words.ts";

/** A line on its way into a paragraph. */
export interface TextLine {
  /** From left to right. */
  readonly pieces: readonly Piece[];
  /** Whether the author broke the line here, and not the width of the page. */
  readonly broken?: boolean;
}

/** What the text around says about joining. */
export interface ComposeOptions {
  /** Words of the page in lower case, to tell `exam-ple` from `well-known`. */
  readonly words: ReadonlySet<string>;
  /** Marks the whole block implies, such as bold in a heading. */
  readonly without?: readonly Mark[];
}

const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/u;
/** Scripts written without spaces. */
const UNSPACED = /[\u3000-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u;

/**
 * Collects the words of a page.
 * @param pieces - Everything on it
 * @returns {ReadonlySet<string>} Lower case, hyphens inside kept
 */
export function wordsOf(pieces: readonly Piece[]): ReadonlySet<string> {
  const words = new Set<string>();
  for (const { text } of pieces) {
    for (const word of text.match(/\p{L}[\p{L}\p{M}-]*\p{L}/gu) ?? [])
      words.add(word.toLowerCase());
  }
  return words;
}

/**
 * Joins lines into one run of text.
 * @param lines - From top to bottom
 * @param options - Words of the page and marks to leave out
 * @returns {Inline[]} The content
 */
export function composed(lines: readonly TextLine[], options: ComposeOptions): Inline[] {
  const writer = new Writer(options.without ?? []);
  for (const { piece, broken } of joined(lines, options.words)) writer.add(piece, broken);
  return trimInlines(writer.finish());
}

/** A piece in the run of a paragraph. */
interface RunPiece {
  readonly piece: Piece;
  /** Whether the author broke the line in front of it. */
  readonly broken: boolean;
}

/**
 * Puts the lines behind each other.
 * @param lines - From top to bottom
 * @param words - Words of the page
 * @returns {RunPiece[]} All pieces, joined where lines meet
 */
function joined(lines: readonly TextLine[], words: ReadonlySet<string>): RunPiece[] {
  const run: RunPiece[] = [];
  for (const { pieces, broken = false } of lines) {
    for (const [at, piece] of tidied(readingOrder(pieces)).entries()) {
      const last = run.at(-1);
      if (at > 0 || !last) {
        run.push({ piece: at === 0 ? { ...piece, spaced: false } : piece, broken: false });
        continue;
      }
      const joint: Joint = broken ? { spaced: false } : jointOf(last.piece, piece, words);
      if (joint.text !== undefined)
        run[run.length - 1] = { ...last, piece: { ...last.piece, text: joint.text } };
      run.push({ piece: { ...piece, spaced: joint.spaced }, broken });
    }
  }
  return run;
}

/**
 * Joins what only looks like more than one word: the raised letter of the LaTeX logo, and a hyphen
 * that comes from a typewriter font without being code.
 * @param pieces - A line in reading order
 * @returns {Piece[]} The same line
 */
function tidied(pieces: readonly Piece[]): readonly Piece[] {
  const out: Piece[] = [];
  for (const [at, piece] of pieces.entries()) {
    const [last, next] = [out.at(-1), pieces[at + 1]];
    const logo = logoOf(last, piece, next);
    if (logo) out[out.length - 1] = logo;
    else if (last?.text.endsWith(`LA${piece.text}`) !== true || last.x1 !== piece.x1) {
      out.push(restyled(last, piece, next));
    }
  }
  return out;
}

/**
 * Joins the two halves of the LaTeX logo around its raised A.
 * @param last - The piece before
 * @param piece - The piece at hand
 * @param next - The piece behind it
 * @returns {Piece | undefined} Nothing when this is no logo
 */
function logoOf(last: Piece | undefined, piece: Piece, next: Piece | undefined): Piece | undefined {
  if (piece.text !== "A" || piece.raise !== "superscript") return undefined;
  if (last?.text.endsWith("L") !== true || next?.text.startsWith("T") !== true) return undefined;
  return { ...last, text: `${last.text}A${next.text}`, x1: next.x1 };
}

/**
 * Takes the look off signs that don't mean it.
 * @param last - The piece before
 * @param piece - The piece at hand
 * @param next - The piece behind it
 * @returns {Piece} A raised prime or degree sign on the line, a lone sign out of code
 */
function restyled(last: Piece | undefined, piece: Piece, next: Piece | undefined): Piece {
  const sign = raisedSign(last, piece);
  if (sign !== undefined) return { ...piece, text: sign, raise: undefined };
  const alone = piece.mono && last?.mono !== true && next?.mono !== true;
  return alone && !/[\p{L}\p{N}]/u.test(piece.text) ? { ...piece, mono: false } : piece;
}

/**
 * Reads a raised sign that belongs on the line, such as a ring behind a number as a degree sign.
 * @param last - The piece before
 * @param piece - The piece at hand
 * @returns {string | undefined} Nothing for anything else
 */
function raisedSign(last: Piece | undefined, piece: Piece): string | undefined {
  const { raise, text, spaced } = piece;
  if (raise !== "superscript") return undefined;
  if (/^[\u2032-\u2034]+$/u.test(text)) return text;
  const degree = !spaced && /^[\u25E6\u2218]$/u.test(text) && /\d$/u.test(last?.text ?? "");
  return degree ? "\u00B0" : undefined;
}

/** How the end of a line meets the start of the next. */
interface Joint {
  readonly spaced: boolean;
  /** The last word without its hyphen. */
  readonly text?: string;
}

/**
 * Finds the word a line breaks off with a hyphen.
 * @param text - End of the line
 * @returns {string | undefined} The word without the hyphen, or nothing when none ends there
 */
function brokenWord(text: string): string | undefined {
  if (!text.endsWith("-")) return undefined;
  let start = text.length - 1;
  while (/^[\p{L}\p{M}-]/u.test(text.charAt(start - 1))) start--;
  const word = text.slice(start, -1).replace(/^[\p{M}-]+/u, "");
  return word === "" ? undefined : word;
}

function jointOf(last: Piece, next: Piece, words: ReadonlySet<string>): Joint {
  if (isGlued(last, next)) return { spaced: false };
  const [end, start] = [last.text, next.text];
  const head = brokenWord(end);
  if (head === undefined || !/^\p{Ll}/u.test(start)) {
    return { spaced: !/[^\s]\/$|\w-$/u.test(end) || !/^[\p{L}\d]/u.test(start) };
  }
  return keepsHyphen(head, start, words)
    ? { spaced: false }
    : { spaced: false, text: end.slice(0, -1) };
}

/**
 * Tells whether two lines meet without a space: in a script without spaces, or inside an address.
 * @param last - End of the upper line
 * @param next - Start of the lower one
 * @returns {boolean} True when nothing goes between them
 */
function isGlued(last: Piece, next: Piece): boolean {
  const [end, start] = [last.text, next.text];
  if (UNSPACED.test(end.at(-1)!) && UNSPACED.test(start[0]!)) return true;
  return last.href !== undefined && last.href === next.href && /\/|:\/\//u.test(end + start);
}

/**
 * Tells whether a hyphen at the end of a line belongs to the word, going by the words of the page.
 * @param head - The word in front of the hyphen
 * @param start - The line behind it
 * @param words - Words of the page
 * @returns {boolean} False for a word the line break cut in two
 */
function keepsHyphen(head: string, start: string, words: ReadonlySet<string>): boolean {
  const tail = /^[\p{L}\p{M}]+/u.exec(start)![0];
  const [whole, dashed] = [`${head}${tail}`.toLowerCase(), `${head}-${tail}`.toLowerCase()];
  return !words.has(whole) && (words.has(dashed) || head.includes("-"));
}

/**
 * Puts a line with Hebrew or Arabic into the order it is read. The page has it from left to right.
 * @param pieces - From left to right
 * @returns {readonly Piece[]} In reading order, letters too
 */
function readingOrder(pieces: readonly Piece[]): readonly Piece[] {
  if (!pieces.some((piece) => RTL.test(piece.text))) return pieces;
  const letters = (pattern: Readonly<RegExp>): number =>
    pieces.reduce((sum, { text }) => sum + (text.match(pattern)?.length ?? 0), 0);
  const mostly = letters(/[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/gu) >= letters(/[A-Za-z]/gu);
  const runs: { rtl: boolean; pieces: Piece[] }[] = [];
  for (const piece of pieces) {
    const rtl = RTL.test(piece.text) || (mostly && !/[\p{L}\d]/u.test(piece.text));
    const run = runs.at(-1);
    if (run?.rtl === rtl) run.pieces.push(piece);
    else runs.push({ rtl, pieces: [piece] });
  }
  const ordered = (mostly ? runs.toReversed() : runs).flatMap((run) =>
    run.rtl
      ? run.pieces.toReversed().map((piece) => ({ ...piece, text: mirrored(piece.text) }))
      : run.pieces,
  );
  /**
   * A full stop at the left end of a number ends the sentence, which runs to the left.
   * @param piece - A piece in reading order
   * @returns {Piece} The stop moved to its end
   */
  const turned = (piece: Piece): Piece =>
    mostly && !RTL.test(piece.text)
      ? { ...piece, text: piece.text.replace(/^([.,:;!?]+)(.+)$/u, "$2$1") }
      : piece;
  return ordered.map((piece) => ({ ...turned(piece), spaced: true }));
}

/**
 * Turns letters drawn from left to right around, but not the digits inside them.
 * @param text - As drawn
 * @returns {string} As read, brackets mirrored
 */
function mirrored(text: string): string {
  const turned = Array.from(text).toReversed().join("");
  return turned
    .replaceAll(/\d[\d.,:]*\d/gu, (number) => Array.from(number).toReversed().join(""))
    .replaceAll(/[()[\]{}<>]/gu, (bracket) => BRACKETS[bracket]!);
}

const BRACKETS: Readonly<Record<string, string>> = {
  "(": ")",
  ")": "(",
  "[": "]",
  "]": "[",
  "{": "}",
  "}": "{",
  "<": ">",
  ">": "<",
};

/** Writes pieces one after the other, links as one part. */
class Writer {
  readonly #without: readonly Mark[];
  readonly #out = new InlineBuilder();
  #link: { readonly href: string; readonly text: InlineBuilder } | undefined;
  /** Marks of the piece before, to keep a space between two alike words inside their marks. */
  #before = "";

  constructor(without: readonly Mark[]) {
    this.#without = without;
  }

  add(piece: Piece, broken: boolean): void {
    if (piece.href !== this.#link?.href || broken) this.#close();
    if (broken) this.#out.push({ type: "break" });
    const marks = this.#marks(piece);
    const alike = marks.join() === this.#before;
    this.#before = marks.join();
    if (piece.href !== undefined && !this.#link) this.#open(piece, piece.href, marks);
    else this.#extend(piece, marks, alike);
    for (const note of piece.notes ?? []) this.#hang(note);
  }

  #open({ text, spaced }: Piece, href: string, marks: readonly Mark[]): void {
    /** The space in front of a link stays outside it. */
    if (spaced) this.#out.text(" ");
    this.#link = { href, text: new InlineBuilder() };
    this.#link.text.text(text, marks);
  }

  #extend({ text, spaced }: Piece, marks: readonly Mark[], alike: boolean): void {
    const line = this.#link?.text ?? this.#out;
    if (spaced) line.text(" ", alike ? marks : []);
    line.text(text, marks);
  }

  #hang(note: string): void {
    this.#close();
    this.#out.push({ type: "note", note });
  }

  finish(): Inline[] {
    this.#close();
    return this.#out.take();
  }

  #close(): void {
    const link = this.#link;
    this.#link = undefined;
    if (link) this.#out.push({ type: "link", href: link.href, content: link.text.take() });
  }

  #marks({ bold, italic, mono, raise }: Piece): Mark[] {
    const marks: Mark[] = [];
    if (bold) marks.push("bold");
    if (italic) marks.push("italic");
    if (mono) marks.push("code");
    if (raise !== undefined) marks.push(raise);
    return marks.filter((mark) => !this.#without.includes(mark));
  }
}
