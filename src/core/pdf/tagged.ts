/** Turns the tagged content of a page into blocks, as the writer of the file meant it. */
import type { LossLog } from "../losses.ts";
import type { Block, Inline, List, ListItem, TableCell } from "../model.ts";
import { CODE_STYLES, QUOTE_STYLES } from "../style-names.ts";
import { composed, wordsOf } from "./compose.ts";
import type { Char } from "./content.ts";
import type { PdfFile } from "./file.ts";
import { codeOf, levelOf, linesFrom, type Room } from "./flow.ts";
import { romanValue } from "./markers.ts";
import type { PdfDict, PdfValue } from "./objects.ts";
import { isNode, type StructLeaf, type StructNode } from "./structure.ts";
import type { TextStyles } from "./styles.ts";
import { type LinkFinder, type Piece, piecesOf } from "./words.ts";

/** What the tagged reader needs of a page. */
export interface TaggedInput {
  readonly file: PdfFile;
  /** Counted from 1. */
  readonly page: number;
  readonly kids: readonly (StructNode | StructLeaf)[];
  readonly chars: readonly Char[];
  readonly links: LinkFinder;
  readonly losses: LossLog;
  /** Set when the document has no heading tags, so that looks have to do. */
  readonly styles: TextStyles | undefined;
  /** Gives the pictures of a passage. */
  readonly pictures: (mark: number, alt: string | undefined) => Inline[];
  /** Reads text no element says anything about by where it stands. */
  readonly layout: (pieces: readonly Piece[]) => Block[];
  /** Files a footnote and gives its id. */
  readonly footnote: (blocks: readonly Block[]) => string;
}

/** What came out. */
export interface TaggedPage {
  readonly blocks: Block[];
  /** Characters the tree had a place for. */
  readonly used: ReadonlySet<Char>;
  /** Passages it had a place for, pictures too. */
  readonly marks: ReadonlySet<number>;
}

type Kid = StructNode | StructLeaf;

/** What an element is for this reader. Anything else is a paragraph, or holds some. */
const KINDS: Readonly<Record<string, string>> = {
  P: "text",
  Caption: "text",
  H: "heading",
  Title: "heading",
  L: "list",
  Table: "table",
  Figure: "figure",
  Formula: "formula",
  BlockQuote: "quote",
  Code: "code",
  Note: "note",
  FENote: "note",
  Footnote: "note",
  Endnote: "note",
  TOC: "contents",
  Artifact: "nothing",
};

/** Elements inside a line. */
const INLINE: ReadonlySet<string> = new Set([
  "Annot",
  "BibEntry",
  "Em",
  "Form",
  "Lbl",
  "Link",
  "NonStruct",
  "Quote",
  "RB",
  "RP",
  "RT",
  "Reference",
  "Ruby",
  "Span",
  "Strong",
  "Sub",
  "WP",
  "WT",
  "Warichu",
]);

const ORDERED = /^(?:Decimal|(?:Upper|Lower)(?:Roman|Alpha)|Ordered)$/u;
/** A sign in front of an item of an unordered list, which says nothing. Word draws an o. */
const BULLET = /^(?:o|[^\p{L}\p{N}]*)$/u;
/** A letter alone is no number: Word draws the second level of bullets with an o. */
const LABEL = /^\(?(?:(?<digits>\d{1,4})[.):]?|(?<letters>[a-z]|[ivxlcdm]{2,7})[.):])$/iu;

function kindOf({ role, name }: StructNode): string | undefined {
  if (/^H\d+$/u.test(role) || name === "Title") return "heading";
  if (QUOTE_STYLES.has(name.toLowerCase())) return "quote";
  if (CODE_STYLES.has(name.toLowerCase())) return "code";
  return Object.hasOwn(KINDS, role) ? KINDS[role] : undefined;
}

/** A list that may still go on in the next element. */
interface OpenList {
  readonly x: number;
  readonly ordered: boolean;
  readonly items: ListItem[];
}

/** A list with the place it stands at. */
interface PlacedList {
  readonly x: number;
  readonly ordered: boolean;
  readonly items: readonly ListItem[];
  readonly start: number;
}

/** An item before its list knows how it counts. */
interface ItemDraft {
  readonly blocks: Block[];
  /** What was printed in front of it. */
  readonly label: string;
  readonly x: number;
}

/** Turns the characters of an element into blocks, mostly one. */
type Maker = (run: readonly Char[]) => readonly Block[];

/** Collects blocks, and characters until they make one. */
class Sink {
  readonly blocks: Block[] = [];
  readonly #make: Maker;
  #run: Char[] = [];
  #pictures: Inline[] = [];
  #lists: OpenList[] = [];

  constructor(make: Maker) {
    this.#make = make;
  }

  add(chars: readonly Char[]): void {
    for (const char of chars) this.#run.push(char);
  }

  /**
   * Hangs a note on the last character.
   * @param id - The note
   * @returns {boolean} False when there is no character to hang it on
   */
  hang(id: string): boolean {
    const last = this.#run.pop();
    if (!last) return false;
    this.#run.push({ ...last, notes: [...(last.notes ?? []), id] });
    return true;
  }

  /**
   * Keeps pictures until the text around them is a block, to stand behind it.
   * @param pictures - Pictures of a passage
   */
  hold(pictures: readonly Inline[]): void {
    for (const picture of pictures) this.#pictures.push(picture);
  }

  flush(): void {
    const run = this.#run;
    this.#run = [];
    if (run.length > 0) for (const block of this.#make(run)) this.push(block);
    const pictures = this.#pictures;
    this.#pictures = [];
    if (pictures.length > 0) this.push({ type: "paragraph", content: pictures });
  }

  push(block: Block): void {
    this.#lists = [];
    this.blocks.push(block);
  }

  /**
   * Adds a list. Some writers put a nested list next to its parent, only set in further.
   * @param placed - Its items and its place
   */
  list(placed: PlacedList): void {
    if (this.#extended(placed)) return;
    const { x, ordered, start } = placed;
    const open = this.#lists.at(-1);
    const items = [...placed.items];
    const list: List = { type: "list", ordered, ...(start !== 1 && { start }), items };
    const last = open && open.x < x - 5 ? open.items.at(-1) : undefined;
    if (last) open!.items[open!.items.length - 1] = { ...last, blocks: [...last.blocks, list] };
    else this.blocks.push(list);
    this.#lists = [...(last ? this.#lists : []), { x, ordered, items }];
  }

  /**
   * Ends the lists set in further, and adds the items to the one at their place.
   * @param placed - Its items and its place
   * @returns {boolean} False when there is no open list to take them
   */
  #extended(placed: PlacedList): boolean {
    const { x, ordered, items } = placed;
    while (this.#lists.length > 0 && this.#lists.at(-1)!.x > x + 5) this.#lists.pop();
    const open = this.#lists.at(-1);
    if (!open || Math.abs(open.x - x) > 5 || open.ordered !== ordered) return false;
    for (const item of items) open.items.push(item);
    return true;
  }
}

/** Attribute objects or classes of one element that are looked through. */
const MAX_ATTRIBUTES = 64;

/** Reads one page. */
class TaggedReader {
  readonly #input: TaggedInput;
  readonly #byMark = new Map<number, Char[]>();
  readonly #words: ReadonlySet<string>;
  /** From where to where text runs on the page. */
  readonly #room: Room;
  readonly used = new Set<Char>();
  readonly marks = new Set<number>();
  /** Marks whose pictures stand somewhere already. */
  readonly #pictured = new Set<number>();

  constructor(input: TaggedInput) {
    this.#input = input;
    for (const char of input.chars) {
      if (char.mark === undefined) continue;
      const own = this.#byMark.get(char.mark);
      if (own) own.push(char);
      else this.#byMark.set(char.mark, [char]);
    }
    this.#words = wordsOf(piecesOf(input.chars, () => undefined));
    let [start, end] = [Infinity, -Infinity];
    for (const { x, width } of input.chars) {
      start = Math.min(start, x);
      end = Math.max(end, x + width);
    }
    this.#room = { start, end };
  }

  /**
   * Reads some elements.
   * @param kids - The elements
   * @param make - What to do with text that stands directly between them
   * @returns {Block[]} Their blocks
   */
  blocks(kids: readonly Kid[], make: Maker = (run) => this.#paragraph(run)): Block[] {
    const sink = new Sink(make);
    this.#walk(kids, sink);
    sink.flush();
    return sink.blocks;
  }

  #walk(kids: readonly Kid[], sink: Sink): void {
    for (const kid of kids) {
      if (isNode(kid)) this.#element(kid, sink);
      else this.#passage(kid.mark, sink);
    }
  }

  /**
   * Takes the text of a mark, and the pictures drawn in it outside any figure.
   * @param mark - Its number
   * @param sink - Where they go
   */
  #passage(mark: number, sink: Sink): void {
    sink.add(this.#take(mark));
    if (this.#pictured.has(mark)) return;
    this.#pictured.add(mark);
    sink.hold(this.#input.pictures(mark, undefined));
  }

  #element(node: StructNode, sink: Sink): void {
    const kind = kindOf(node);
    const said = this.#text(node, "ActualText");
    if (said !== undefined && kind !== "figure") return this.#replaced(node, said, sink);
    if (kind === "note") return this.#note(node, sink);
    if (kind === "formula") this.#input.losses.add("equation", { page: this.#input.page });
    if (staysInLine(node, kind)) return this.#walk(node.kids, sink);
    sink.flush();
    this.#block(node, kind, sink);
  }

  #block(node: StructNode, kind: string | undefined, sink: Sink): void {
    switch (kind) {
      case "list":
        return sink.list(this.#list(node));
      case "table":
        for (const block of this.#table(node)) sink.push(block);
        return;
      case "figure":
        return this.#figure(node, sink);
      case "quote": {
        const blocks = this.blocks(node.kids);
        if (blocks.length > 0) sink.push({ type: "quote", blocks });
        return;
      }
      case "contents":
        this.#input.losses.add("contents", { page: this.#input.page });
        return void this.#charsOf(node);
      case "nothing":
        return this.#decoration(node);
      default:
        return this.#within(node, sink, this.#maker(node, kind));
    }
  }

  /**
   * Leaves out an element the file calls decoration, and says so when it had words.
   * @param node - The element
   */
  #decoration(node: StructNode): void {
    if (this.#charsOf(node).every((char) => char.text.trim() === "")) return;
    const detail = "text marked as decoration";
    this.#input.losses.add("hidden-text", { page: this.#input.page, detail });
  }

  /**
   * Picks how the text of an element becomes blocks.
   * @param node - The element
   * @param kind - What it is, when known
   * @returns {Maker} Makes them from its characters
   */
  #maker(node: StructNode, kind: string | undefined): Maker {
    if (kind === "heading") return (run) => this.#heading(run, node);
    if (kind === "code") return (run) => this.#code(run);
    return kind === "text" ? (run) => this.#paragraph(run) : (run) => this.loose(run);
  }

  /**
   * Reads text without an element of its own.
   * @param run - Its characters
   * @returns {readonly Block[]} One paragraph for one line, else what the layout shows
   */
  loose(run: readonly Char[]): readonly Block[] {
    const pieces = this.#pieces(run);
    const one = pieces.every((piece) => Math.abs(piece.base - pieces[0]!.base) < piece.size / 2);
    return one ? this.#paragraph(run) : this.#input.layout(pieces);
  }

  /**
   * Reads the inside of an element whose text makes one kind of block.
   * @param node - The element
   * @param sink - Where its blocks go
   * @param make - Makes them from its characters
   */
  #within(node: StructNode, sink: Sink, make: Maker): void {
    const inner = new Sink(make);
    this.#walk(node.kids, inner);
    inner.flush();
    for (const block of inner.blocks) sink.push(block);
  }

  /**
   * Takes the characters of a mark. It belongs to one element, so one named again gives nothing.
   * @param mark - Its number
   * @returns {readonly Char[]} Its characters
   */
  #take(mark: number): readonly Char[] {
    if (this.marks.has(mark)) return [];
    this.marks.add(mark);
    const chars = this.#byMark.get(mark) ?? [];
    for (const char of chars) this.used.add(char);
    return chars;
  }

  #charsOf(node: StructNode): Char[] {
    return node.kids.flatMap((kid) => (isNode(kid) ? this.#charsOf(kid) : this.#take(kid.mark)));
  }

  #text(node: StructNode, key: string): string | undefined {
    return this.#input.file.text(node.dict.get(key));
  }

  #replaced(node: StructNode, text: string, sink: Sink): void {
    const drawn = this.#charsOf(node);
    const [first] = drawn;
    const last = drawn.at(-1);
    /** An element over several pages says its text on the first, whichever pages are read. */
    if (node.first !== this.#input.page) return;
    if (!first || !last) {
      /** Drawn as lines or as a picture, so there is no place on a line for it. */
      sink.flush();
      sink.push({ type: "paragraph", content: [{ type: "text", text }] });
      return;
    }
    const width = last.y === first.y ? last.x + last.width - first.x : first.width;
    if (!INLINE.has(node.role)) sink.flush();
    sink.add([{ ...first, text, width: Math.max(first.width, width) }]);
    if (!INLINE.has(node.role)) sink.flush();
  }

  #pieces(run: readonly Char[]): Piece[] {
    return piecesOf(run, this.#input.links);
  }

  #paragraph(run: readonly Char[]): Block[] {
    const lines = linesFrom(this.#pieces(run), this.#room);
    if (lines.length === 0) return [];
    if (lines.length > 1 && lines.every((line) => line.pieces.every((piece) => piece.mono))) {
      return [codeOf(lines).block];
    }
    const { styles } = this.#input;
    const level = styles && levelOf(lines, styles);
    const content = composed(lines, {
      words: this.#words,
      ...(level !== undefined && { without: ["bold"] }),
    });
    if (content.length === 0) return [];
    return [
      level === undefined ? { type: "paragraph", content } : { type: "heading", level, content },
    ];
  }

  #heading(run: readonly Char[], node: StructNode): Block[] {
    const lines = linesFrom(this.#pieces(run)).map((line) => ({ pieces: line.pieces }));
    const content = composed(lines, { words: this.#words, without: ["bold"] });
    if (content.length === 0) return [];
    const level = Number(/^H(\d+)$/u.exec(node.role)?.[1] ?? 1);
    return [{ type: "heading", level: Math.min(6, Math.max(1, level)), content }];
  }

  #code(run: readonly Char[]): Block[] {
    const lines = linesFrom(this.#pieces(run));
    return lines.length > 0 ? [codeOf(lines).block] : [];
  }

  #note(node: StructNode, sink: Sink): void {
    const label = node.kids.find((kid) => isNode(kid) && kid.role === "Lbl");
    if (label && isNode(label)) this.#charsOf(label);
    const blocks = this.blocks(node.kids.filter((kid) => kid !== label));
    if (blocks.length === 0) return;
    const id = this.#input.footnote(blocks);
    if (!sink.hang(id)) sink.push({ type: "paragraph", content: [{ type: "note", note: id }] });
  }

  #figure(node: StructNode, sink: Sink): void {
    const { page, losses, pictures } = this.#input;
    const alt = this.#text(node, "Alt") ?? this.#text(node, "ActualText");
    const marks = new Set(leavesOf(node).map(({ mark }) => mark));
    const images = [...marks.difference(this.#pictured)].flatMap((mark) => pictures(mark, alt));
    for (const mark of marks) this.#pictured.add(mark);
    if (images.length > 0) sink.push({ type: "paragraph", content: images });
    else losses.add("drawing", { page });
    if (images.length === 0 && alt !== undefined) {
      sink.push({ type: "paragraph", content: [{ type: "image", alt }] });
    }
    if (alt === undefined) this.#walk(node.kids, sink);
    else {
      /** Words drawn as part of a picture are labels its description covers. Elements stay. */
      for (const inner of elementsWithin(node)) this.#element(inner, sink);
      this.#charsOf(node);
    }
    sink.flush();
  }

  #entries(node: StructNode): ItemDraft[] {
    const entries: ItemDraft[] = [];
    for (const item of itemsOf(node)) {
      const last = entries.at(-1);
      /** A list directly inside a list belongs to the item before it. */
      if (item.role === "L" && last) last.blocks.push(...this.blocks([item]));
      else entries.push(this.#item(item));
    }
    return entries;
  }

  #list(node: StructNode): PlacedList {
    const entries = this.#entries(node);
    const numbering = this.#input.file.name(this.#attribute(node, "ListNumbering")) ?? "";
    const numbers = entries.map(({ label }) => numberOf(label));
    const ordered = ORDERED.test(numbering) || (numbers.length > 0 && !numbers.includes(undefined));
    const start = ordered ? (numbers[0] ?? 1) : 1;
    const items = entries.map(({ blocks, label }, at): ListItem => {
      const plain = ordered
        ? label === "" || (/^\d+\.?$/u.test(label) && numbers[at] === start + at)
        : BULLET.test(label);
      return plain ? { blocks } : { blocks, label };
    });
    const x = entries.reduce((least, entry) => Math.min(least, entry.x), Infinity);
    return { x: Number.isFinite(x) ? x : 0, ordered, items, start };
  }

  #item(node: StructNode): ItemDraft {
    const label = node.kids.find((kid) => isNode(kid) && kid.role === "Lbl");
    const mark = label && isNode(label) ? this.#charsOf(label) : [];
    const rest = node.kids.filter((kid) => kid !== label);
    const [first] = mark.length > 0 ? mark : rest.flatMap((kid) => this.#peek(kid));
    const text = mark
      .map((char) => char.text)
      .join("")
      .trim();
    const blocks = this.blocks(rest);
    const clean = text === "" ? unbulleted(blocks[0]) : undefined;
    if (clean) blocks[0] = clean;
    return { blocks, label: text, x: first?.x ?? Infinity };
  }

  /**
   * Looks at the first characters of a part without taking them.
   * @param kid - The part
   * @returns {readonly Char[]} One character, or none
   */
  #peek(kid: Kid): readonly Char[] {
    if (!isNode(kid)) return this.#byMark.get(kid.mark)?.slice(0, 1) ?? [];
    for (const inner of kid.kids) {
      const found = this.#peek(inner);
      if (found.length > 0) return found;
    }
    return [];
  }

  #table(node: StructNode): Block[] {
    const before: Block[] = [];
    const rows: { cells: TableCell[]; head: boolean }[] = [];
    let caption: readonly Inline[] | undefined;
    const visit = (kids: readonly Kid[], head: boolean): void => {
      for (const kid of kids) {
        if (!isNode(kid)) before.push(...this.blocks([kid]));
        else if (kid.role === "TR") rows.push(this.#row(kid, head));
        else if (kid.role === "Caption") caption = this.#caption(kid);
        else visit(kid.kids, kid.role === "THead");
      }
    };
    visit(node.kids, false);
    const filled = rows.filter((row) => row.cells.length > 0);
    if (filled.length === 0) return before;
    const head = Math.max(
      0,
      filled.findIndex((row) => !row.head),
    );
    const table = {
      type: "table",
      rows: filled.map(({ cells }) => ({ cells })),
      ...(head > 0 && { headerRows: head }),
      ...(caption && { caption }),
    } as const;
    return [...before, table];
  }

  #caption(node: StructNode): readonly Inline[] {
    /** A caption set big reads as a heading. Its paragraphs stay on lines of their own. */
    return this.blocks(node.kids)
      .flatMap((block) =>
        block.type === "paragraph" || block.type === "heading" ? [block.content] : [],
      )
      .flatMap((content, at): readonly Inline[] =>
        at === 0 ? content : [{ type: "break" }, ...content],
      );
  }

  #row(node: StructNode, head: boolean): { cells: TableCell[]; head: boolean } {
    const cells = node.kids
      .filter((kid) => isNode(kid))
      .filter(({ role }) => role === "TH" || role === "TD");
    return {
      head: head || (cells.length > 0 && cells.every((cell) => cell.role === "TH")),
      cells: cells.map((cell) => {
        const [colSpan, rowSpan] = [this.#span(cell, "ColSpan"), this.#span(cell, "RowSpan")];
        return {
          blocks: this.blocks(cell.kids),
          ...(colSpan > 1 && { colSpan }),
          ...(rowSpan > 1 && { rowSpan }),
        };
      }),
    };
  }

  #span(cell: StructNode, key: string): number {
    const value = this.#input.file.number(this.#attribute(cell, key)) ?? 1;
    return Math.min(1000, Math.max(1, Math.floor(value)));
  }

  /**
   * Looks an attribute up on the element, then in the classes it names.
   * @param node - The element
   * @param key - Name of the attribute
   * @returns {PdfValue | undefined} The first value given
   */
  #attribute(node: StructNode, key: string): PdfValue | undefined {
    const { dict } = node;
    const { file } = this.#input;
    const classes = file.dict(file.dict(file.catalog.get("StructTreeRoot"))?.get("ClassMap"));
    const all = (value: PdfValue | undefined): PdfDict[] =>
      [value ?? null, ...file.list(value).slice(0, MAX_ATTRIBUTES)].flatMap(
        (one) => file.dict(one) ?? [],
      );
    const names = [dict.get("C") ?? null, ...file.list(dict.get("C")).slice(0, MAX_ATTRIBUTES)];
    const named = names.flatMap((one) => all(classes?.get(file.name(one) ?? "")));
    return [...all(dict.get("A")), ...named].find((one) => one.has(key))?.get(key);
  }
}

/**
 * Tells whether an element only marks a stretch of a line, so that its text goes on in the block
 * around it.
 * @param node - The element
 * @param kind - What it is, when known
 * @returns {boolean} True for a part of a line
 */
function staysInLine(node: StructNode, kind: string | undefined): boolean {
  if (kind === undefined) return isInline(node);
  return (kind === "code" || kind === "formula") && isInline(node, true);
}

/**
 * Tells whether an element and all below it stay inside a line.
 * @param node - The element
 * @param any - Whether its own role may be that of a block
 * @returns {boolean} True when nothing in it starts a block
 */
function isInline(node: StructNode, any = false): boolean {
  if (!any && !INLINE.has(node.role)) return false;
  return node.kids.every((kid) => !isNode(kid) || (kindOf(kid) === undefined && isInline(kid)));
}

/**
 * Lists the passages of the elements the tree calls headings.
 * @param kids - Part of the tree
 * @returns {number[]} Their marks
 */
export function headingMarks(kids: readonly Kid[]): number[] {
  return kids.flatMap((kid) => {
    if (!isNode(kid)) return [];
    return kindOf(kid) === "heading"
      ? leavesOf(kid).map(({ mark }) => mark)
      : headingMarks(kid.kids);
  });
}

/**
 * Lists every passage below an element.
 * @param node - The element
 * @returns {StructLeaf[]} In reading order
 */
export function leavesOf(node: Pick<StructNode, "kids">): StructLeaf[] {
  return node.kids.flatMap((kid) => (isNode(kid) ? leavesOf(kid) : [kid]));
}

/**
 * Finds the captions, paragraphs and other blocks inside a figure, at any depth.
 * @param node - The element
 * @returns {StructNode[]} In reading order
 */
function elementsWithin(node: StructNode): StructNode[] {
  return node.kids.flatMap((kid) => {
    if (!isNode(kid)) return [];
    const kind = kindOf(kid);
    return kind !== undefined && kind !== "figure" ? [kid] : elementsWithin(kid);
  });
}

/**
 * Collects the items of a list, and the lists that stand between them.
 * @param node - The list
 * @returns {StructNode[]} Each as an item or a nested list
 */
function itemsOf(node: StructNode): StructNode[] {
  return node.kids.flatMap((kid) => {
    if (!isNode(kid)) return [{ ...node, role: "LI", kids: [kid] }];
    if (kid.role === "LI" || kid.role === "L") return [kid];
    return kindOf(kid) === undefined ? itemsOf(kid) : [{ ...kid, role: "LI", kids: [kid] }];
  });
}

/**
 * Reads the number in a label such as `3.`, `(b)` or `iv)`.
 * @param label - What stands in front of an item
 * @returns {number | undefined} Nothing for a bullet
 */
function numberOf(label: string): number | undefined {
  const { digits, letters } = LABEL.exec(label)?.groups ?? {};
  if (digits !== undefined) return Number(digits);
  const text = letters?.toLowerCase();
  if (text === undefined) return undefined;
  return text.length > 1 || /^[ivx]$/u.test(text) ? romanValue(text) : text.codePointAt(0)! - 96;
}

/**
 * Drops a bullet a writer left in the text of an item.
 * @param block - First block of the item
 * @returns {Block | undefined} The block without it, nothing when there is none
 */
function unbulleted(block: Block | undefined): Block | undefined {
  if (block?.type !== "paragraph") return undefined;
  const [start, ...rest] = block.content;
  if (start?.type !== "text") return undefined;
  const text = start.text.replace(/^[\u2022\u25E6\u25AA\u25CF\u25CB\u25A0\u2013\u2014-]\s+/u, "");
  return text === start.text ? undefined : { ...block, content: [{ ...start, text }, ...rest] };
}

/**
 * Reads the tagged content of a page.
 * @param input - The part of the tree, and what the page draws
 * @returns {TaggedPage} Blocks, and what they were made of
 */
export function taggedPage(input: TaggedInput): TaggedPage {
  const reader = new TaggedReader(input);
  const blocks = reader.blocks(input.kids, (run) => reader.loose(run));
  return { blocks, used: reader.used, marks: reader.marks };
}
