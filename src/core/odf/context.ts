/** What one read of an OpenDocument file carries: pages, notes, styles and losses. */
import type { Reading } from "../format.ts";
import type { Block, LossKind, Note, NoteReference } from "../model.ts";
import type { PartSource } from "../parts.ts";
import type { Drawn } from "./draw.ts";
import { descendants, textOf, type XmlElement } from "../xml.ts";
import { fromSymbols, withoutPrivate } from "./glyphs.ts";
import { Counters, Numbering } from "./numbering.ts";
import type { Styles } from "./styles.ts";

/** Reads block content such as paragraphs, lists and tables. */
export type ReadBlocks = (context: OdfContext, nodes: readonly XmlElement[]) => Block[];

/** Extra cells repeat counts may add to text tables. */
const MAX_COPIES = 100_000;

export interface OdfSetup {
  readonly reading: Reading;
  readonly source: PartSource;
  readonly styles: Styles;
  readonly blocks: ReadBlocks;
  /** The same without joining quotes and code, for one who joins them later. */
  readonly raw: ReadBlocks;
}

export class OdfContext {
  readonly reading: Reading;
  readonly source: PartSource;
  readonly numbering: Numbering = new Numbering();
  readonly notes: Note[] = [];
  /** Master pages paragraphs and tables switch to. */
  readonly masters = new Set<string>();
  styles: Styles;
  /** Whether the table of a chart is being read. */
  charting = false;
  /** Numbers of the text box being read on a slide, which Impress counts through. */
  boxed: Counters | undefined;
  readonly #raw: ReadBlocks;
  /** What each embedded object folder gave. */
  readonly objects = new Map<string, Drawn>();
  readonly #blocks: ReadBlocks;
  /** Set while a title is read a second time, which must add no note and no loss. */
  #quiet = false;
  /** Notes so far on each sheet or slide. */
  readonly #noted = new Map<number, number>();
  #page: number | undefined = 1;
  /** Whether breaks move on to the next page, as in a text document. */
  #flowing = true;
  #occupied = false;
  #first: number | undefined;
  /** Master page of the first page, `""` for the default one. */
  #opening: string | undefined;
  /** Whether the producer saved where pages broke in its layout. */
  #layout = false;
  #copies = 0;
  #data = 0;

  constructor({ reading, source, styles, blocks, raw }: OdfSetup) {
    this.#raw = raw;
    this.reading = reading;
    this.source = source;
    this.styles = styles;
    this.#blocks = blocks;
  }

  get page(): number | undefined {
    return this.#page;
  }

  get opening(): string | undefined {
    return this.#opening;
  }

  get layout(): boolean {
    return this.#layout;
  }

  /**
   * How many pages hold something.
   * @returns {number} At least 1
   */
  get pages(): number {
    const page = this.#page ?? 1;
    return this.#occupied ? page : Math.max(1, page - 1);
  }

  blocks(nodes: readonly XmlElement[]): Block[] {
    return this.#blocks(this, nodes);
  }

  raw(nodes: readonly XmlElement[]): Block[] {
    return this.#raw(this, nodes);
  }

  /**
   * Reads the content of a text box, a shape or a cell.
   * @param read - Reads it
   * @returns {T} What it gave
   */
  box<T>(read: () => T): T {
    if (this.reading.kind !== "slide") return read();
    const outer = this.boxed;
    this.boxed = new Counters();
    try {
      return read();
    } finally {
      this.boxed = outer;
    }
  }

  /**
   * Makes characters readable: symbol fonts mapped, private-use ones replaced.
   * @param text - Characters of the file
   * @param font - Font they are set in
   * @returns {string} Unicode text
   */
  characters(text: string, font?: string): string {
    const table = this.styles.symbols(font);
    const lose = (): void => {
      this.lose("unmapped-text");
    };
    return table ? fromSymbols(text, table, lose) : withoutPrivate(text, lose);
  }

  /**
   * Notes a hidden element, unless it holds nothing anyone would miss.
   * @param element - What is left out
   */
  hide(element: XmlElement): void {
    if (textOf(element).trim() !== "" || !descendants(element, "draw:frame").next().done) {
      this.lose("hidden-text");
    }
  }

  lose(kind: LossKind, detail?: string): void {
    if (this.#quiet) return;
    this.reading.losses.add(kind, {
      ...(this.#page !== undefined && { page: this.#page }),
      ...(detail !== undefined && { detail }),
    });
  }

  /**
   * Puts everything that follows on one page, for sheets, slides and running headers.
   * @param page - The page, or nothing for headers
   */
  at(page: number | undefined): void {
    this.#page = page;
    this.#flowing = false;
  }

  softBreak(): void {
    if (this.#flowing) this.#layout = true;
    this.breakPage();
  }

  breakPage(): void {
    if (!this.#flowing || !this.#occupied || this.#page === undefined) return;
    this.#page++;
    this.#occupied = false;
  }

  /** Records that the current page holds something, even an empty paragraph. */
  occupy(): void {
    if (this.#flowing) this.#occupied = true;
  }

  /** Records visible content, which fixes where the block being read starts. */
  content(): void {
    this.occupy();
    this.#first ??= this.#page;
  }

  /**
   * Notes the master page a paragraph or a table names, which is a page break too.
   * @param master - `style:master-page-name`, if it has one
   * @param breaks - Whether it asks for a page break before
   */
  startBlock(master: string | undefined, breaks: boolean): void {
    this.#opening ??= master ?? "";
    if (master !== undefined) this.masters.add(master);
    if (breaks || master !== undefined) this.breakPage();
  }

  /**
   * Reads one block and tells which page it starts on.
   * @param read - Reads it
   * @returns {[T, number]} What it gave and the page of its first visible content
   */
  capture<T>(read: () => T): [T, number] {
    const outer = this.#first;
    this.#first = undefined;
    const result = read();
    const first = this.#first as number | undefined;
    this.#first = outer ?? first;
    return [result, first ?? this.#page ?? 1];
  }

  /**
   * Reads something set apart from the text, such as a note, whose breaks mean nothing.
   * @param read - Reads it
   * @returns {T} What it gave
   */
  aside<T>(read: () => T): T {
    const [flowing, first] = [this.#flowing, this.#first];
    this.#flowing = false;
    try {
      return read();
    } finally {
      this.#flowing = flowing;
      this.#first = first;
    }
  }

  /**
   * Keeps a footnote, an endnote or a comment. Sheets and slides number their own, so an id stays
   * the same whichever pages are asked for.
   * @param note - Everything but its id
   * @returns {NoteReference} What to put where it hangs
   */
  addNote(note: Omit<Note, "id">): NoteReference {
    if (this.#quiet) return { type: "note", note: "" };
    const id = `${note.kind}-${this.#noteNumber()}`;
    this.notes.push({ id, ...note });
    return { type: "note", note: id };
  }

  #noteNumber(): string {
    if (this.reading.kind === "page") return `${this.notes.length + 1}`;
    const page = this.#page ?? 0;
    const count = (this.#noted.get(page) ?? 0) + 1;
    this.#noted.set(page, count);
    return `${page}-${count}`;
  }

  keep(folder: string, drawn: Drawn): void {
    if (!this.#quiet) this.objects.set(folder, drawn);
  }

  /**
   * Reads something for its words alone: no note, no loss and no page break.
   * @param read - Reads it
   * @returns {T} What it gave
   */
  silently<T>(read: () => T): T {
    this.#quiet = true;
    try {
      return this.aside(read);
    } finally {
      this.#quiet = false;
    }
  }

  /**
   * Counts a copy a repeat count asks for.
   * @param cells - Cells it adds
   * @returns {boolean} False once there are too many
   */
  copy(cells: number): boolean {
    if (this.#copies + cells > MAX_COPIES) return false;
    this.#copies += cells;
    return true;
  }

  /**
   * Numbers data stored inside the XML, which has no part name of its own.
   * @returns {number} Counted from 1
   */
  embedded(): number {
    this.#data++;
    return this.#data;
  }
}
