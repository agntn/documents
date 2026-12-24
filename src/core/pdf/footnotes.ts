/** Ties the small print at the foot of a column to the marks in the text above it. */
import type { Draft, Line } from "./flow.ts";
import type { Box } from "./geometry.ts";
import type { Piece } from "./words.ts";

/** A footnote cut out of the page. */
export interface FootnoteDraft<T extends Draft> {
  /** What its references point at. */
  readonly id: string;
  /** Its paragraphs, the first without the label. */
  readonly items: readonly T[];
}

/** A page without its footnotes. */
export interface FootnoteSplit<T extends Draft> {
  /** The rest, with every mark turned into a reference. */
  readonly items: readonly T[];
  readonly notes: readonly FootnoteDraft<T>[];
}

/** Footnotes are at most this big, against the running text. */
const SMALL = 0.95;
const LABEL = /^(?:\d{1,3}|[a-z]|[*\u2217\u2020\u2021\u00A7\u00B6\u2016]{1,3})$/u;
/** Marks that need not be raised to be one. */
const SYMBOL = /^[*\u2217\u2020\u2021\u00A7\u00B6]{1,3}$/u;

/**
 * Finds the label a paragraph starts with, when it looks like a footnote.
 * @param draft - The paragraph
 * @returns {string | undefined} Nothing for any other block
 */
function labelOf(draft: Draft): string | undefined {
  const [first, second] = draft.lines[0]?.pieces ?? [];
  if (!first || !second || draft.kind === "code" || draft.kind === "block") return undefined;
  return canRefer(first) && LABEL.test(first.text) ? first.text : undefined;
}

/**
 * Tells whether a piece can be the mark of a footnote.
 * @param piece - A word or a sign
 * @returns {boolean} True for a raised one, or a sign that needn't be raised
 */
function canRefer(piece: Piece): boolean {
  return piece.raise === "superscript" || SYMBOL.test(piece.text);
}

/** What sets footnotes apart from the text. */
export interface FootnoteSigns {
  /** Size of the running text. */
  readonly body: number;
  /** Lines on the page. A short one often stands above the footnotes. */
  readonly rules: readonly Box[];
}

/**
 * Finds where the footnotes of a column start: the last paragraphs that are small or stand below a
 * short line, from the first with a label.
 * @param items - Blocks of one column in order
 * @param signs - How footnotes look
 * @returns {number} Their place, or the length when there are none
 */
function footOf(items: readonly Draft[], signs: FootnoteSigns): number {
  let start = items.length;
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at]!;
    const [line] = item.lines;
    if (!line) break;
    const labelled = labelOf(item) !== undefined;
    if (labelled && isBelowLine(item, items[at - 1], signs.rules)) return at;
    if (line.size > SMALL * signs.body) {
      /** Notes as big as the text need the line above them. */
      if (start < items.length || !labelled) break;
      continue;
    }
    if (labelled) start = at;
  }
  return start;
}

/**
 * Tells whether a line starts with a paragraph and ends well before the edge, right above it.
 * @param draft - The paragraph
 * @param above - The block before it
 * @param rules - Lines on the page
 * @returns {boolean} True when such a line sets it apart
 */
function isBelowLine(draft: Draft, above: Draft | undefined, rules: readonly Box[]): boolean {
  const { box } = draft;
  return rules.some(
    (rule) =>
      rule.y0 === rule.y1 &&
      rule.y0 <= box.y0 + 2 &&
      rule.y0 > (above?.box.y1 ?? box.y0 - 40) - 2 &&
      Math.abs(rule.x0 - box.x0) < 20 &&
      rule.x1 - rule.x0 > 30,
  );
}

/**
 * Cuts a block where a line starts with the label of the next note. Notes of one line each look like
 * a paragraph.
 * @param item - A block at the foot of a column
 * @returns {T[]} One block per note
 */
function perNote<T extends Draft>(item: T): T[] {
  const starts = item.lines.flatMap((line, at) =>
    at > 0 && labelOf({ ...item, lines: [line] }) !== undefined ? [at] : [],
  );
  return [0, ...starts].map((start, index) => ({
    ...item,
    lines: item.lines.slice(start, starts[index]),
  }));
}

/** A footnote while the marks above it are looked for. */
interface FoundNote<T extends Draft> {
  readonly id: string;
  /** What stands in front of it, such as `1` or `*`. */
  readonly label: string;
  readonly column: number;
  readonly items: T[];
}

/**
 * Collects the footnotes at the foot of every column.
 * @param items - Blocks in reading order, each with its column
 * @param signs - How footnotes look
 * @param idOf - Names a footnote by its label
 * @returns {{ found: FoundNote<T>[]; feet: Set<T> }} The notes and the blocks they are made of
 */
function footnotesIn<T extends Draft & { readonly column: number }>(
  items: readonly T[],
  signs: FootnoteSigns,
  idOf: (label: string) => string,
): { found: FoundNote<T>[]; feet: Set<T> } {
  const found: FoundNote<T>[] = [];
  const feet = new Set<T>();
  for (const column of new Set(items.map((item) => item.column))) {
    const own = items.filter((item) => item.column === column);
    const foot = own.slice(footOf(own, signs));
    for (const item of foot) feet.add(item);
    for (const item of foot.flatMap((block) => perNote(block))) {
      const label = labelOf(item);
      if (label === undefined) {
        found.at(-1)?.items.push(item);
        continue;
      }
      /** Every column may start at `*` again. */
      const same = found.filter((note) => note.label === label).length;
      const id = same === 0 ? idOf(label) : `${idOf(label)}-${same + 1}`;
      found.push({ id, label, column, items: [withoutLabel(item)] });
    }
  }
  return { found, feet };
}

/**
 * Takes the footnotes out of a page.
 * @param items - Blocks in reading order, each with its column
 * @param signs - How footnotes look
 * @param idOf - Names a footnote by its label
 * @returns {FootnoteSplit<T>} The page and its notes. A note nothing refers to stays where it is
 */
export function withoutFootnotes<T extends Draft & { readonly column: number }>(
  items: readonly T[],
  signs: FootnoteSigns,
  idOf: (label: string) => string,
): FootnoteSplit<T> {
  const { found, feet } = footnotesIn(items, signs, idOf);
  if (found.length === 0) return { items, notes: [] };
  const met = new Set<string>();
  const marked = items
    .filter((item) => !feet.has(item))
    .map((item) => {
      const refer = (piece: Piece): string | undefined => {
        if (!canRefer(piece)) return undefined;
        const notes = found.filter((note) => note.label === piece.text);
        const id = (notes.find((note) => note.column === item.column) ?? notes[0])?.id;
        if (id !== undefined) met.add(id);
        return id;
      };
      return { ...item, lines: item.lines.map((line) => marksOf(line, refer)) };
    });
  /** With one note left alone the marks may mean something else, so all stay text. */
  return met.size < found.length ? { items, notes: [] } : { items: marked, notes: found };
}

function withoutLabel<T extends Draft>(item: T): T {
  const [first, ...others] = item.lines;
  const [, ...pieces] = first!.pieces;
  return { ...item, lines: [{ ...first!, pieces }, ...others] };
}

/**
 * Turns the marks of a line into references.
 * @param line - A line of the text
 * @param refer - Finds the note a piece points at
 * @returns {Line} The same line when it has no mark
 */
function marksOf(line: Line, refer: (piece: Piece) => string | undefined): Line {
  let changed = false;
  const pieces = line.pieces.map((piece) => {
    const id = refer(piece);
    if (id === undefined) return piece;
    changed = true;
    return { ...piece, text: "", spaced: false, notes: [id] };
  });
  return changed ? { ...line, pieces } : line;
}
