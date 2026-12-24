/** Finds the reading order of a page and turns it into blocks. */
import { arrange, type FlatBlock, type ListPlace } from "../arrange.ts";
import type { Block, Inline } from "../model.ts";
import { type Band, bandKind, bandOf } from "./bands.ts";
import { composed, wordsOf } from "./compose.ts";
import { type Draft, flowOf } from "./flow.ts";
import { withoutFootnotes } from "./footnotes.ts";
import type { Box } from "./geometry.ts";
import { cellsOf, guttersOf, refinedCuts, stripMiddles } from "./gutters.ts";
import { gridsOf, type RuledBand, ruledBands } from "./lattice.ts";
import type { Marker } from "./markers.ts";
import { type Row, rowPieces, rowsOf, SIDE_BY_SIDE } from "./rows.ts";
import type { TextStyles } from "./styles.ts";
import { bandTable, gridTable } from "./tables.ts";
import type { Piece } from "./words.ts";

/** A block with its place on the page. */
export interface PlacedBlock {
  readonly box: Box;
  readonly block: Block;
}

/** What a page has to lay out. */
export interface LayoutInput {
  readonly pieces: readonly Piece[];
  /** Horizontal and vertical lines. */
  readonly rules: readonly Box[];
  /** Pictures. */
  readonly pictures: readonly PlacedBlock[];
  readonly styles: TextStyles;
  readonly height: number;
  /** Whether big or bold text is a heading. Default: true. */
  readonly headings?: boolean;
  /** Takes the footnotes. Without it they stay paragraphs. */
  readonly footnotes?: FootnoteSink;
}

/** Where footnotes go. */
export interface FootnoteSink {
  /** Names a footnote by the mark in front of it. */
  readonly idOf: (label: string) => string;
  readonly add: (id: string, blocks: readonly Block[]) => void;
}

/** Bands of columns above, below and inside each other. */
const MAX_DEPTH = 24;

/** A draft, and the column it came from. */
interface Item extends Draft {
  readonly column: number;
}

/** Lays out one page. */
class PageLayout {
  readonly #styles: TextStyles;
  readonly #words: ReadonlySet<string>;
  readonly #rtl: boolean;
  readonly #headings: boolean;
  #columns = 0;

  constructor({ pieces, styles, headings = true }: LayoutInput) {
    this.#headings = headings;
    this.#styles = styles;
    this.#words = wordsOf(pieces);
    const letters = pieces.reduce(
      (sum, { text }) => sum + (/[\u0590-\u08FF]/u.test(text) ? 1 : -1),
      0,
    );
    this.#rtl = letters > 0;
  }

  run({ pieces, rules, pictures, height, footnotes }: LayoutInput): Block[] {
    const blocks = [...pictures];
    let left = pieces;
    for (const grid of gridsOf(rules)) {
      const filled = gridTable(grid, left, (cell) => this.#cell(cell));
      if (!filled) continue;
      blocks.push({ box: grid.box, block: filled.table });
      left = left.filter((piece) => !filled.used.has(piece));
    }
    for (const band of ruledBands(rules)) {
      const found = this.#ruled(band, left, height);
      if (!found) continue;
      blocks.push(found.placed);
      left = left.filter((piece) => !found.used.has(piece));
    }
    const right = left.reduce((most, piece) => Math.max(most, piece.x1), -Infinity);
    const items = this.#region({ pieces: left, blocks, right }, 0);
    if (!footnotes) return this.#write(items);
    const split = withoutFootnotes(items, { body: this.#styles.body, rules }, footnotes.idOf);
    for (const note of split.notes) {
      footnotes.add(note.id, this.#write(note.items));
    }
    return this.#write(split.items);
  }

  /**
   * Reads a table that only has horizontal lines.
   * @param band - The lines
   * @param pieces - Words not used yet
   * @param height - Height of the page
   * @returns {{ placed: PlacedBlock; used: Set<Piece> } | undefined} Nothing when it is no table
   */
  #ruled(
    band: RuledBand,
    pieces: readonly Piece[],
    height: number,
  ): { placed: PlacedBlock; used: Set<Piece> } | undefined {
    const { box, lines } = band;
    if (lines.length < 3 && box.y1 - box.y0 > 0.5 * height) return undefined;
    const inside = pieces.filter(
      ({ x0, x1, base }) => base > box.y0 && base < box.y1 + 1 && x1 > box.x0 && x0 < box.x1,
    );
    const rows = rowsOf(inside);
    const cuts = ruledCuts(rows);
    if (!cuts) return undefined;
    const head = headAbove(box, pieces, cuts);
    const table = bandTable([...head, ...rows], {
      cuts,
      write: (cell) => this.#cell(cell),
      headerLine: headerLineOf(band, head),
    });
    const used = new Set(inside);
    for (const row of head) {
      for (const piece of pieces) if (isIn(piece, row)) used.add(piece);
    }
    return { placed: { box, block: table }, used };
  }

  /**
   * Lays out a part of the page: the biggest group of columns, and what is above and below it.
   * @param region - Its words, its tables and pictures, and how far it reaches
   * @param depth - Columns around it
   * @returns {Item[]} In reading order
   */
  #region(region: Region, depth: number): Item[] {
    const { pieces, blocks, right } = region;
    const rows = rowsOf(pieces, SIDE_BY_SIDE);
    const boxes = blocks.map((one) => one.box);
    const band = depth < MAX_DEPTH ? bandOf(rows, boxes) : undefined;
    if (!band) return this.#column({ rows: rowsOf(pieces), blocks }, right);
    const parts = split(rows, blocks, band);
    const outside = (part: Part): Item[] =>
      this.#region({ pieces: piecesIn(part.rows), blocks: part.blocks, right }, depth + 1);
    const middle =
      band.kind === "table"
        ? this.#table(parts.inside, band.cuts)
        : this.#columnsOf(parts.inside, { cut: band.cuts[0]!, start: band.right!, right }, depth);
    return [...outside(parts.above), ...middle, ...outside(parts.below)];
  }

  #columnsOf({ rows, blocks }: Part, { cut, start, right }: Sides, depth: number): Item[] {
    const pieces = piecesIn(rows);
    const isLeft = ({ x0, x1 }: { readonly x0: number; readonly x1: number }): boolean =>
      (x0 + x1) / 2 < cut;
    const sides = [true, false].map((left) =>
      this.#region(
        {
          pieces: pieces.filter((piece) => isLeft(piece) === left),
          blocks: blocks.filter(({ box }) => isLeft(box) === left),
          right: left ? start - 12 : right,
        },
        depth + 1,
      ),
    );
    return (this.#rtl ? sides.toReversed() : sides).flat();
  }

  #table({ rows, blocks }: Part, cuts: readonly number[]): Item[] {
    const block = bandTable(rows, { cuts, write: (cell) => this.#cell(cell) });
    const [first, last] = [rows[0]!, rows.at(-1)!];
    const box = { x0: 0, x1: 0, y0: first.top, y1: last.bottom };
    return this.#place([{ box, block }, ...blocks]);
  }

  /**
   * Lays out a single column.
   * @param part - Its rows, and the tables and pictures that go in between paragraphs
   * @param right - How far its lines could reach
   * @returns {Item[]} In reading order
   */
  #column(part: Part, right: number): Item[] {
    const { rows, blocks } = part;
    const column = this.#columns++;
    const waiting = this.#place(blocks);
    const items: Item[] = [];
    for (const draft of flowOf(rows, this.#styles, right)) {
      while (waiting.length > 0 && middleOf(waiting[0]!.box) < middleOf(draft.box)) {
        items.push(waiting.shift()!);
      }
      items.push({ ...draft, column });
    }
    return [...items, ...waiting];
  }

  #place(blocks: readonly PlacedBlock[]): Item[] {
    return blocks
      .toSorted((a, b) => middleOf(a.box) - middleOf(b.box))
      .map(({ box, block }) => ({ kind: "block", lines: [], box, block, column: this.#columns }));
  }

  #cell(pieces: readonly Piece[]): Block[] {
    const drafts = flowOf(rowsOf(pieces), this.#styles);
    return this.#write(
      drafts.map((draft) => ({
        ...draft,
        kind: draft.kind === "heading" ? "text" : draft.kind,
        column: 0,
      })),
    );
  }

  #write(items: readonly Item[]): Block[] {
    const levels = new ListDepth();
    const flat: FlatBlock[] = [];
    for (const item of this.#captioned(continued(items))) {
      if (item.kind !== "item") levels.reset();
      const block = this.#block(item);
      if (!block) continue;
      flat.push(
        item.marker && item.kind === "item"
          ? { block, list: levels.place(item.marker) }
          : { block },
      );
    }
    return arrange(flat);
  }

  /**
   * Moves the line that names a table into the table.
   * @param items - Blocks in reading order
   * @returns {Item[]} Without the captions
   */
  #captioned(items: readonly Item[]): Item[] {
    const out: Item[] = [];
    let table: number | undefined;
    for (const item of items) {
      const before = out.at(-1);
      const named = before && this.#merged(before, item, table === out.length - 1);
      if (named) {
        out[out.length - 1] = named;
        table = undefined;
        continue;
      }
      table = item.block?.type === "table" ? out.length : undefined;
      out.push(item);
    }
    return out;
  }

  /**
   * Makes one of a table and its caption, whichever of the two comes first.
   * @param before - The block above
   * @param item - The block at hand
   * @param below - Whether the block above is a table without a caption
   * @returns {Item | undefined} Nothing when they are no such pair
   */
  #merged(before: Item, item: Item, below: boolean): Item | undefined {
    if (item.block?.type === "table" && isCaption(before, item)) return this.#named(item, before);
    return below && isCaption(item, before) ? this.#named(before, item) : undefined;
  }

  #named(item: Item, { lines }: Item): Item {
    if (item.block?.type !== "table") return item;
    return { ...item, block: { ...item.block, caption: composed(lines, { words: this.#words }) } };
  }

  #block({ kind: looks, lines, level = 1, block }: Item): Block | undefined {
    const kind = looks === "heading" && !this.#headings ? "text" : looks;
    if (block) return block;
    const content: Inline[] = composed(lines, {
      words: this.#words,
      ...(kind === "heading" && { without: ["bold"] }),
    });
    if (content.length === 0) return undefined;
    return kind === "heading"
      ? { type: "heading", level, content }
      : { type: "paragraph", content };
  }
}

const CAPTION = /^(?:table|tab|tabela|tabelle|tableau|tabla|tabella|tabel)\b\.?\s*\(?[\dIVX]+/iu;

/**
 * Tells whether a paragraph right above or below a table names it.
 * @param text - The paragraph
 * @param table - The table
 * @returns {boolean} True when it starts as a caption and stands close
 */
function isCaption(text: Item, table: Item): boolean {
  if (text.kind === "block" || !CAPTION.test(text.lines[0]?.text ?? "")) return false;
  const gap = Math.max(table.box.y0 - text.box.y1, text.box.y0 - table.box.y1);
  return gap < 3 * text.lines[0]!.size;
}

/** Where two columns part. */
interface Sides {
  readonly cut: number;
  /** Where the right one starts. */
  readonly start: number;
  /** How far it reaches. */
  readonly right: number;
}

/** A part of the page before its rows are known. */
interface Region {
  readonly pieces: readonly Piece[];
  readonly blocks: readonly PlacedBlock[];
  /** How far its text could reach. */
  readonly right: number;
}

/**
 * Finds where the columns of a table with only horizontal lines part, by its words.
 * @param rows - Rows between the lines
 * @returns {number[] | undefined} Nothing when it is no table
 */
function ruledCuts(rows: readonly Row[]): number[] | undefined {
  if (rows.length < 2) return undefined;
  const strips = guttersOf(rows).filter((one) => one.both >= Math.max(2, 0.4 * rows.length));
  const cuts = refinedCuts(rows, stripMiddles(strips));
  return cuts.length === 0 || bandKind(rows, cuts) === "columns" ? undefined : cuts;
}

/**
 * Finds the line under the header: the top one when the header stands above it, else the middle one
 * of three.
 * @param band - The lines of the table
 * @param head - Rows of the header above them
 * @returns {number | undefined} Its height, when the lines tell
 */
function headerLineOf(band: RuledBand, head: readonly Row[]): number | undefined {
  if (head.length > 0) return band.box.y0;
  return band.lines.length === 3 ? band.lines[1] : undefined;
}

/** Lines a header above the first line of a table has at most. */
const MAX_HEAD = 4;

/**
 * Finds the header of a table that has its first line below it.
 * @param box - The lines of the table
 * @param pieces - Words not used yet
 * @param cuts - Where its columns part
 * @returns {Row[]} Nothing when the text above belongs to no column
 */
function headAbove(box: Box, pieces: readonly Piece[], cuts: readonly number[]): Row[] {
  const near = pieces.filter(
    ({ x0, x1, base, size }) =>
      base <= box.y0 && base > box.y0 - MAX_HEAD * 1.6 * size && x0 > box.x0 - 3 && x1 < box.x1 + 3,
  );
  const head: Row[] = [];
  let edge = box.y0;
  for (const row of rowsOf(near).toReversed()) {
    const parts = cellsOf(row, cuts).flat();
    const crossed = parts.some(({ x0, x1 }) => cuts.some((cut) => x0 < cut - 2 && x1 > cut + 2));
    if (crossed || edge - row.base > 1.6 * row.size) break;
    head.unshift(row);
    edge = row.base;
  }
  const columns = new Set(
    head.flatMap((row) => cellsOf(row, cuts).flatMap((cell, at) => (cell.length > 0 ? [at] : []))),
  );
  return columns.size > 1 && columns.size > cuts.length / 2 ? head : [];
}

/**
 * Tells whether a word stands in a row, which holds copies of its words.
 * @param piece - The word
 * @param row - The row
 * @returns {boolean} True when the row has a word at the same place
 */
function isIn(piece: Piece, row: Row): boolean {
  const { x0, base, size } = piece;
  return Math.abs(base - row.base) < 0.5 * size && rowPieces(row).some((one) => one.x0 === x0);
}

/** Words and blocks of a part of the page. */
interface Part {
  readonly rows: readonly Row[];
  readonly blocks: readonly PlacedBlock[];
}

function piecesIn(rows: readonly Row[]): Piece[] {
  return rows.flatMap((row) => row.segments.flatMap((segment) => [...segment.pieces]));
}

function middleOf(box: Box): number {
  return (box.y0 + box.y1) / 2;
}

/**
 * Cuts a region at the edges of a band.
 * @param rows - Rows of the region
 * @param blocks - Its tables and pictures
 * @param band - The band
 * @returns {{ above: Part; inside: Part; below: Part }} The three parts
 */
function split(
  rows: readonly Row[],
  blocks: readonly PlacedBlock[],
  band: Band,
): { above: Part; inside: Part; below: Part } {
  const { from, to, cuts } = band;
  const top = rows[from - 1]?.bottom ?? -Infinity;
  const bottom = rows[to + 1]?.top ?? Infinity;
  const middle = ((rows[from]?.top ?? 0) + (rows[to]?.bottom ?? 0)) / 2;
  const where = ({ box }: PlacedBlock): "above" | "inside" | "below" => {
    const center = middleOf(box);
    if (center < top) return "above";
    if (center > bottom) return "below";
    if (!cuts.some((cut) => box.x0 < cut - 2 && box.x1 > cut + 2)) return "inside";
    return center < middle ? "above" : "below";
  };
  const own = (part: string): PlacedBlock[] => blocks.filter((block) => where(block) === part);
  return {
    above: { rows: rows.slice(0, from), blocks: own("above") },
    inside: { rows: rows.slice(from, to + 1), blocks: own("inside") },
    below: { rows: rows.slice(to + 1), blocks: own("below") },
  };
}

/**
 * Joins a paragraph that goes on in the next column, or behind a picture.
 * @param items - Blocks in reading order
 * @returns {Item[]} Fewer blocks
 */
function continued(items: readonly Item[]): Item[] {
  const out: Item[] = [];
  for (const item of items) {
    const at = out.findLastIndex((one) => one.kind !== "block");
    const last = out[at];
    const apart = last !== undefined && (last.column !== item.column || at < out.length - 1);
    if (
      item.kind === "text" &&
      last?.open === true &&
      apart &&
      /^\p{Ll}/u.test(item.lines[0]!.text)
    ) {
      out[at] = { ...last, lines: [...last.lines, ...item.lines], open: item.open === true };
    } else out.push(item);
  }
  return out;
}

/** How deep list items are, told by how far they are set in. */
class ListDepth {
  /** Left edges of the open levels. */
  readonly #indents: number[] = [];

  /** Ends every level, as anything but an item does. */
  reset(): void {
    this.#indents.length = 0;
  }

  /**
   * Places an item.
   * @param marker - The marker in front of it
   * @returns {ListPlace} Its place in the list
   */
  place(marker: Marker): ListPlace {
    const { kind, x, number, label } = marker;
    const indents = this.#indents;
    while (indents.length > 0 && x < indents.at(-1)! - 5) indents.pop();
    if (indents.length === 0 || x > indents.at(-1)! + 5) indents.push(x);
    const level = indents.length - 1;
    if (number === undefined) return { level, ordered: false };
    return { level, ordered: true, number, key: kind, ...(label !== undefined && { label }) };
  }
}

/**
 * Turns the words, lines and pictures of a page into blocks.
 * @param input - What is on the page
 * @returns {Block[]} In reading order
 */
export function layoutOf(input: LayoutInput): Block[] {
  return new PageLayout(input).run(input);
}
