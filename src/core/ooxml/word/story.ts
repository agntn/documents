/**
 * What reading carries through one flow of text: the body, a header, a note or a text box, with
 * the pages it runs over, its open fields and its list counters.
 */
import type { FlatBlock } from "../../arrange.ts";
import type { Budget } from "../../bytes.ts";
import type { LossKind } from "../../model.ts";
import type { LossLog } from "../../losses.ts";
import { symbolCharacter, symbolFont } from "../../symbols.ts";
import { outsideHref } from "../../walk.ts";
import { child, elements, type XmlElement } from "../../xml.ts";
import type { OfficePackage } from "../package.ts";
import { Fields } from "./fields.ts";
import type { Line } from "./line.ts";
import { Counters, type Numbering } from "./numbering.ts";
import type { Styles } from "./styles.ts";

/** A block with its list place and the page it starts on. */
export interface Placed extends FlatBlock {
  readonly page: number;
}

/** Where a footnote, endnote or comment comes from. */
export interface NoteSource {
  readonly kind: "footnote" | "endnote" | "comment";
  readonly element: XmlElement;
  readonly part: string;
}

/** Every note of the document, and which of them the text points at. */
export class NoteBook {
  readonly #sources = new Map<string, NoteSource>();
  readonly #pages = new Map<string, number>();

  /**
   * Adds a note found in its part.
   * @param id - Its id in the document model
   * @param source - Where it is
   */
  add(id: string, source: NoteSource): void {
    this.#sources.set(id, source);
  }

  /**
   * Points at a note.
   * @param id - Its id
   * @param page - Page of the reference
   * @returns {boolean} Whether the note exists
   */
  refer(id: string, page: number): boolean {
    if (!this.#sources.has(id)) return false;
    if (!this.#pages.has(id)) this.#pages.set(id, page);
    return true;
  }

  /**
   * Walks the referenced notes in order, those referenced while walking included.
   * @yields {[string, NoteSource, number]} Id, source and page
   */
  *referenced(): Generator<[string, NoteSource, number], void> {
    for (const [id, page] of this.#pages) yield [id, this.#sources.get(id)!, page];
  }
}

/** What every story of one document shares. */
export class Word {
  readonly office: OfficePackage;
  readonly styles: Styles;
  readonly numbering: Numbering;
  readonly notes: NoteBook = new NoteBook();
  readonly losses: LossLog;
  readonly budget: Budget;
  /** Parts that drawings point at, by their path in one case. */
  readonly #trees = new Map<string, XmlElement | undefined>();

  /**
   * @param office - The package
   * @param reading - Where losses go and what reading may cost
   * @param parts - Styles and numbering
   */
  constructor(
    office: OfficePackage,
    reading: { readonly losses: LossLog; readonly budget: Budget },
    parts: { readonly styles: Styles; readonly numbering: Numbering },
  ) {
    this.office = office;
    this.losses = reading.losses;
    this.budget = reading.budget;
    this.styles = parts.styles;
    this.numbering = parts.numbering;
  }

  /**
   * Reads a part a drawing points at. Each time after the first costs its size again, so one chart
   * named a thousand times runs out of budget, not out of memory.
   * @param path - Path of the part
   * @returns {XmlElement | undefined} Its root
   * @throws {LimitError} When the budget is spent
   */
  shared(path: string): XmlElement | undefined {
    const key = path.toLowerCase();
    if (this.#trees.has(key)) {
      this.budget.spend(this.office.zip.size(path) ?? 0);
      return this.#trees.get(key);
    }
    const tree = this.office.xml(path);
    this.#trees.set(key, tree);
    return tree;
  }

  /**
   * Checks a link target, whose length counts each time, since many links can share one.
   * @param target - Address as the file has it
   * @returns {string | undefined} The address when it leads out of the document
   * @throws {LimitError} When the budget is spent
   */
  outside(target: string): string | undefined {
    this.budget.spend(target.length);
    return outsideHref(target);
  }
}

/** A list that grows while a story is read. */
export class Collected<T> {
  readonly #items: T[] = [];

  /** @param item - What to add */
  push(item: T): void {
    this.#items.push(item);
  }

  /**
   * What was added, in order.
   * @returns {readonly T[]} The list
   */
  get items(): readonly T[] {
    return this.#items;
  }
}

/** Where a page counter stands. */
export interface PageState {
  readonly page: number;
  /** A break was written and Word's own marker for it may follow. */
  readonly explicit: boolean;
  /** Something shows on the page. */
  readonly seen: boolean;
}

/** Past this, breaks add no pages, so a file of nothing but breaks stays cheap. */
const MAX_PAGES = 50_000;

/** Counts pages from the breaks a file records. */
export class Pager {
  #state: PageState;
  #recorded = false;
  readonly #counting: boolean;

  /**
   * @param page - Page it starts on
   * @param counting - Off for stories that don't move the page, such as a text box
   */
  constructor(page = 1, counting = true) {
    this.#state = { page, explicit: false, seen: false };
    this.#counting = counting;
  }

  /**
   * Page the story is on.
   * @returns {number} Counted from 1
   */
  get page(): number {
    return this.#state.page;
  }

  /**
   * Whether any page break was recorded.
   * @returns {boolean} True past the first
   */
  get recorded(): boolean {
    return this.#recorded;
  }

  /**
   * A copy of where it stands, for `restore`.
   * @returns {PageState} The state
   */
  get state(): PageState {
    return this.#state;
  }

  /**
   * Goes back or forward to a saved state.
   * @param state - From `state`
   */
  restore(state: PageState): void {
    this.#state = state;
  }

  /** A break the author put: page break or new page section. */
  hard(): void {
    if (!this.#counting) return;
    this.#recorded = true;
    this.#state = { page: Math.min(this.page + 1, MAX_PAGES), explicit: true, seen: false };
  }

  /** `pageBreakBefore`, which adds nothing to a page that is still empty. */
  before(): void {
    if (this.#state.seen) this.hard();
  }

  /** Word's record of where it last broke a page; the one after a written break is the same. */
  rendered(): void {
    if (!this.#counting) return;
    if (this.#state.explicit) {
      this.#state = { ...this.#state, explicit: false };
    } else if (this.#state.seen) {
      this.#recorded = true;
      this.#state = { page: Math.min(this.page + 1, MAX_PAGES), explicit: false, seen: false };
    }
  }

  /** Notes that something shows on the page. */
  mark(): void {
    if (!this.#state.seen || this.#state.explicit) {
      this.#state = { page: this.page, explicit: false, seen: true };
    }
  }
}

/** Text a header or footer shows, and whether it is the printed page number. */
export interface Written {
  readonly text: string;
  readonly number: boolean;
}

export interface StoryOptions {
  readonly pager: Pager;
  /** Complete field starts of the part. */
  readonly fields: ReadonlySet<XmlElement>;
  /** Section properties after which a new page starts. */
  readonly breaks?: ReadonlySet<XmlElement>;
  /** Counters of the story around a text box. */
  readonly counters?: Counters;
  /** Set for a header or footer, which has no page. Collects what it shows. */
  readonly running?: Collected<Written>;
}

/** One flow of text. */
export class Story {
  readonly word: Word;
  /** Part whose relationships the ids here refer to. */
  readonly part: string;
  readonly options: StoryOptions;
  readonly pager: Pager;
  readonly fields: Fields = new Fields();
  readonly counters: Counters;
  #muted = 0;
  #carried: Line | undefined;

  /**
   * @param word - The document
   * @param part - Part being read
   * @param options - Pages, fields and section breaks
   */
  constructor(word: Word, part: string, options: StoryOptions) {
    this.word = word;
    this.part = part;
    this.options = options;
    this.pager = options.pager;
    this.counters = options.counters ?? new Counters();
  }

  /**
   * Page for losses and attachments.
   * @returns {number | undefined} Nothing in a header or footer
   */
  get page(): number | undefined {
    return this.options.running ? undefined : this.pager.page;
  }

  /**
   * Whether content here is left out.
   * @returns {boolean} True in a dropped table of contents or a field instruction
   */
  get muted(): boolean {
    return this.#muted > 0 || this.fields.hidden;
  }

  /**
   * Reads something whose content is dropped, still counting its page breaks.
   * @param read - The reading
   */
  mute(read: () => void): void {
    this.#muted++;
    read();
    this.#muted--;
  }

  /**
   * Notes a loss on the current page, unless the content around it is dropped anyway.
   * @param kind - What got lost
   * @param detail - What exactly
   */
  lose(kind: LossKind, detail?: string): void {
    if (this.#muted > 0) return;
    const page = this.page;
    this.word.losses.add(kind, {
      ...(page !== undefined && { page }),
      ...(detail !== undefined && { detail }),
    });
  }

  /**
   * Keeps private use characters out: a symbol font's map to Unicode, the rest are lost.
   * @param text - Text as the file has it
   * @param font - Font of the run
   * @returns {string} Text with U+FFFD where nothing fits
   */
  decode(text: string, font?: string): string {
    const symbolic = font !== undefined && symbolFont(font) !== undefined;
    if (!symbolic && !/[\uE000-\uF8FF]/u.test(text)) return text;
    const unmappable = symbolic ? /(?!\s)[\0-\u00FF\uE000-\uF8FF]/gu : /[\uE000-\uF8FF]/gu;
    return text.replaceAll(unmappable, (char) => {
      const mapped = font === undefined ? undefined : symbolCharacter(font, char.codePointAt(0)!);
      if (mapped === undefined) this.lose("unmapped-text");
      return mapped ?? "\uFFFD";
    });
  }

  /**
   * Keeps the content of a paragraph whose mark is deleted, which joins the next one.
   * @param line - What it holds
   */
  carry(line: Line): void {
    this.#carried = line;
  }

  /**
   * Takes what a deleted paragraph mark left.
   * @returns {Line | undefined} Nothing when there is none
   */
  takeCarried(): Line | undefined {
    const line = this.#carried;
    this.#carried = undefined;
    return line;
  }

  /**
   * A story for a text box here, which shares lists and fields but moves no pages.
   * @returns {Story} The new story
   */
  box(): Story {
    return new Story(this.word, this.part, {
      ...this.options,
      pager: new Pager(this.pager.page, false),
      counters: this.counters,
    });
  }
}

/** Prefixes of markup-compatibility choices the reader understands. */
const READABLE = new Set("wps wpg wpc wp14 w14 w15 a14 v".split(" "));

function needs(choice: XmlElement): string[] {
  return (choice.attributes["Requires"] ?? "").split(" ").filter((prefix) => prefix !== "");
}

function readable(choice: XmlElement): boolean {
  return needs(choice).every((prefix) => READABLE.has(prefix));
}

/**
 * Picks one branch of `mc:AlternateContent`, never both.
 * @param node - The alternate content
 * @param story - Where a chart only newer Office reads is noted as lost
 * @returns {XmlElement | undefined} The first choice this reader understands, else the fallback
 */
export function chosen(node: XmlElement, story: Story): XmlElement | undefined {
  const choices = elements(node, "mc:Choice");
  const picked = choices.find(readable);
  if (picked) return picked;
  /** The newer chart kinds ask for `cx`, `cx1` and so on. */
  if (choices.some((choice) => needs(choice).some((prefix) => prefix.startsWith("cx")))) {
    story.lose("chart");
    return undefined;
  }
  return child(node, "mc:Fallback") ?? choices[0];
}
