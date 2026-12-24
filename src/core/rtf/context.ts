/** What the destinations of one file share: tables read from the header and what they collect. */
import type { Reading } from "../format.ts";
import type { Block, Metadata, Note } from "../model.ts";
import type { FontInfo } from "./charsets.ts";
import { Numbering } from "./numbering.ts";
import type { Styles } from "./styles.ts";

/** Counts pages at the hard breaks of the body. */
export class Pager {
  page = 1;
  /** Whether a new section starts on a new page, the `\sbk` in force. */
  sectionBreaks = true;
  #section = false;

  /** Applies a section break that waited for the settings of its section. */
  settle(): void {
    if (this.#section && this.sectionBreaks) this.page++;
    this.#section = false;
  }

  break(): void {
    this.settle();
    this.page++;
  }

  section(): void {
    this.settle();
    this.#section = true;
  }
}

/** Objects built between two charges to the budget. */
const CHARGE_EVERY = 4096;

export class RtfContext {
  readonly reading: Reading;
  readonly fonts = new Map<number, FontInfo>();
  readonly styles: Styles = { paragraph: new Map(), character: new Map() };
  readonly numbering = new Numbering();
  readonly pager = new Pager();
  readonly notes: Note[] = [];
  /** Headers and footers by their text, so each distinct one is kept once, in order. */
  readonly headers = new Map<string, readonly Block[]>();
  readonly footers = new Map<string, readonly Block[]>();
  /** Code page of the document, from `\ansi`, `\mac`, `\pc`, `\pca` and `\ansicpg`. */
  codePage = 1252;
  defaultFont: number | undefined = undefined;
  about: Metadata = {};
  /** Pictures seen, keyed by their data so a repeated one is stored once. */
  readonly pictures = new Map<string, string>();

  readonly #length: number;
  #built = 0;
  #charged = 0;
  #due = CHARGE_EVERY;

  /**
   * @param reading - Budget, losses and attachments of this read
   * @param length - Bytes of the file, which the budget has paid for
   */
  constructor(reading: Reading, length: number) {
    this.reading = reading;
    this.#length = length;
  }

  /**
   * Counts objects that stay in memory, such as paragraphs and runs, and charges them every few
   * thousand.
   * @param objects - How many were just built
   */
  hold(objects = 1): void {
    this.#built += objects;
    if (this.#built < this.#due) return;
    this.#due = this.#built + CHARGE_EVERY;
    this.#charged = this.reading.budget.hold(this.#built, this.#length, this.#charged);
  }
}
