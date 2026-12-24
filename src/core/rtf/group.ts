/** What one RTF group holds: formatting that ends with it and the destination its text goes to. */

/** Character formatting. */
export interface CharProps {
  font: number | undefined;
  /** Character style of `\cs`. */
  style: number | undefined;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  superscript: boolean;
  subscript: boolean;
  /** Font size of `\fs`, in half points. */
  size: number;
  /** Raise of `\up` in half points, negative for `\dn`. */
  shift: number;
  /** Size LibreOffice draws shifted text at, its `\updnprop`: 10000 for all of `size`. */
  proportion: number;
  hidden: boolean;
  deleted: boolean;
}

/** A `\pn` numbering, as Word 95 and WordPad write lists. */
export interface OldNumbering {
  level: number;
  bullet: boolean;
  /** A paragraph that continues the item above without a number of its own. */
  continued: boolean;
  /** Number format, as `\levelnfc` counts them. */
  format: number;
  start: number;
  before: string;
  after: string;
}

/** Paragraph formatting. */
export interface ParProps {
  style: number | undefined;
  outline: number | undefined;
  intbl: boolean;
  itap: number | undefined;
  ls: number | undefined;
  ilvl: number;
  pn: Readonly<OldNumbering> | undefined;
  pagebb: boolean;
}

/** Where the text and words of a group go. */
export interface Destination {
  /**
   * Starts the destination a word opens in the group, if this one knows it.
   * @param word - The control word
   * @param group - The group it stands in
   * @param param - Number of the word
   * @returns {boolean} False when the word opens nothing here
   */
  opens(word: string, group: Group, param: number | undefined): boolean;
  word?(word: string, param: number | undefined, group: Group): boolean;
  text?(text: string, group: Group): void;
  /** Takes bytes as they stand in the file, for picture data. */
  raw?(start: number, end: number, binary: boolean): void;
  /** A group opened inside. */
  enter?(group: Group): void;
  /** The group that started this destination closed. */
  close?(group: Group): void;
}

/** Skips the whole group it is given to. */
export const SKIP: Destination = { opens: () => false };

export const PLAIN_CHARS: Readonly<CharProps> = {
  font: undefined,
  style: undefined,
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  superscript: false,
  subscript: false,
  size: 24,
  shift: 0,
  proportion: 10_000,
  hidden: false,
  deleted: false,
};

export const PLAIN_PARAGRAPH: Readonly<ParProps> = {
  style: undefined,
  outline: undefined,
  intbl: false,
  itap: undefined,
  ls: undefined,
  ilvl: 0,
  pn: undefined,
  pagebb: false,
};

export class Group {
  dest: Destination;
  /** What to run when the group closes, in the order added. */
  owned: ((group: Group) => void)[] | undefined = undefined;
  readonly parent: Group | undefined;
  /** Bytes a `\u` is followed by for readers without Unicode. */
  uc: number;
  /** The destination `\upr` set aside for its `\ud` part. */
  unicode: Destination | undefined;
  #chars: CharProps;
  #paragraph: ParProps;
  #ownsChars = false;
  #ownsParagraph = false;

  /** @param parent - The group around it, or the destination of the root group */
  constructor(parent: Group | Destination) {
    this.parent = parent instanceof Group ? parent : undefined;
    if (parent instanceof Group) {
      this.dest = parent.dest;
      this.uc = parent.uc;
      this.unicode = parent.unicode;
      this.#chars = parent.#chars;
      this.#paragraph = parent.#paragraph;
      return;
    }
    this.dest = parent;
    this.uc = 1;
    this.unicode = undefined;
    this.#chars = PLAIN_CHARS;
    this.#paragraph = PLAIN_PARAGRAPH;
  }

  get chars(): Readonly<CharProps> {
    return this.#chars;
  }

  get paragraph(): Readonly<ParProps> {
    return this.#paragraph;
  }

  editChars(): CharProps {
    if (!this.#ownsChars) {
      this.#chars = { ...this.#chars };
      this.#ownsChars = true;
    }
    return this.#chars;
  }

  editParagraph(): ParProps {
    if (!this.#ownsParagraph) {
      this.#paragraph = { ...this.#paragraph };
      this.#ownsParagraph = true;
    }
    return this.#paragraph;
  }

  resetChars(font: number | undefined): void {
    this.#chars = { ...PLAIN_CHARS, font };
    this.#ownsChars = true;
  }

  resetParagraph(): void {
    this.#paragraph = PLAIN_PARAGRAPH;
    this.#ownsParagraph = false;
  }

  /**
   * Hands the group to a destination that is closed with it.
   * @param dest - Where its content goes from here
   */
  become(dest: Destination): void {
    this.dest = dest;
    if (dest.close) this.atClose((group) => dest.close?.(group));
  }

  atClose(run: (group: Group) => void): void {
    (this.owned ??= []).push(run);
  }
}
