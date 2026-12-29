/**
 * Builds the tree a browser would build, in the same shape as the XML reader gives. Names are
 * lowercase and lose their prefix, except the Office ones browsers don't know either.
 */
import type { Budget } from "../bytes.ts";
import type { XmlAttributes, XmlElement, XmlNode } from "../xml.ts";
import { HtmlTokenizer, NO_ATTRIBUTES } from "./tokenizer.ts";

/** Elements and texts between two charges against the budget. */
const CHARGE_EVERY = 4096;
/** Deepest nesting the tree keeps. Browsers flatten what goes deeper. */
export const MAX_DEPTH = 500;
/** Most formatting elements opened again after an end tag closed them out of order. */
const MAX_REOPENED = 4;
/** Longest attributes a reopened element carries, since each copy gets read again. */
const MAX_CARRIED = 1000;

/** Elements with no content and no end tag. */
const VOID = new Set(
  "area base basefont bgsound br col embed frame hr img input keygen link meta param source track wbr".split(
    " ",
  ),
);

/** Elements whose content is text, with whether references count in it. */
const RAW: Readonly<Record<string, boolean>> = {
  script: false,
  style: false,
  xmp: false,
  iframe: false,
  noembed: false,
  noframes: false,
  plaintext: false,
  textarea: true,
  title: true,
};

/** Start tags that close an open paragraph. */
const ENDS_PARAGRAPH = new Set(
  (
    "address article aside blockquote center dd details dialog dir div dl dt fieldset " +
    "figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li listing main menu " +
    "nav ol p plaintext pre section summary table ul xmp"
  ).split(" "),
);

/** What a start tag closes, and the elements it can't reach past. */
interface Implied {
  readonly closes: readonly string[];
  readonly within: readonly string[];
}

const ROW_GROUP: Implied = {
  closes: ["tr", "thead", "tbody", "tfoot", "caption", "colgroup"],
  within: ["table", "template"],
};
const TERM: Implied = { closes: ["dt", "dd"], within: ["dl", "table", "template"] };
const CELL: Implied = { closes: ["td", "th"], within: ["tr", "table", "template"] };
const PARAGRAPH: Implied = {
  closes: ["p"],
  within: [
    "applet",
    "button",
    "caption",
    "html",
    "marquee",
    "object",
    "table",
    "td",
    "template",
    "th",
  ],
};

const IMPLIED: Readonly<Record<string, Implied>> = {
  a: { closes: ["a"], within: ["button", "caption", "object", "table", "td", "template", "th"] },
  body: { closes: ["head"], within: ["html"] },
  caption: ROW_GROUP,
  dd: TERM,
  dt: TERM,
  li: { closes: ["li"], within: ["menu", "ol", "table", "template", "ul"] },
  optgroup: { closes: ["option", "optgroup"], within: ["select"] },
  option: { closes: ["option"], within: ["datalist", "optgroup", "select"] },
  tbody: ROW_GROUP,
  td: CELL,
  tfoot: ROW_GROUP,
  th: CELL,
  thead: ROW_GROUP,
  tr: { closes: ["tr"], within: ["table", "template"] },
};

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"];
const TABLE_PARTS = new Set("caption table tbody td tfoot th thead tr".split(" "));
/** Elements an end tag of another one can't close. */
const BARRIERS = ["applet", "caption", "marquee", "object", "table", "td", "template", "th"];
const FORMATTING = new Set("b big code em font i nobr s small strike strong tt u".split(" "));
/** Start tags that leave `svg` and `math`, as browsers have it. */
const BREAKOUT = new Set(
  (
    "b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i " +
    "img li listing menu meta nobr ol p pre ruby s small span strike strong sub sup table tt u ul var"
  ).split(" "),
);
/** Elements of `svg` and `math` that hold HTML again. */
const HTML_INSIDE = [
  "annotation-xml",
  "desc",
  "foreignobject",
  "mi",
  "mn",
  "mo",
  "ms",
  "mtext",
  "title",
];
/** Prefixes Word and Excel put on their own elements in a saved web page. */
const OFFICE_PREFIX = /^(?:o|v|w|x|st1):/u;

interface Frame {
  readonly raw: string;
  readonly name: string;
  readonly attributes: XmlAttributes;
  readonly children: XmlNode[];
}

export interface ParseOptions {
  /** Reads self-closing tags as empty and CDATA as text. */
  readonly xhtml?: boolean;
  /** Charged for the tree, which costs far more than its markup when the tags are tiny. */
  readonly budget?: Budget;
}

export interface HtmlTree {
  /** Holds everything, the `html` element included when the file has one. */
  readonly root: XmlElement;
  /** Whether a tag, comment or quote never closed. */
  readonly damaged: boolean;
}

function nameOf(raw: string, foreign: boolean): string {
  if (OFFICE_PREFIX.test(raw)) return raw;
  const local = raw.slice(raw.indexOf(":") + 1);
  return local === "image" && !foreign ? "img" : local;
}

function carried(frame: Frame): Frame {
  let length = 0;
  for (const name in frame.attributes) {
    length += name.length + frame.attributes[name]!.length;
    if (length > MAX_CARRIED) return { ...frame, attributes: NO_ATTRIBUTES };
  }
  return frame;
}

class TreeBuilder {
  readonly root: Frame = {
    raw: "#root",
    name: "#root",
    attributes: Object.create(null) as Record<string, string>,
    children: [],
  };
  readonly #tokens: HtmlTokenizer;
  readonly #xhtml: boolean;
  readonly #open: Frame[] = [this.root];
  /** Where each name stands in the stack, so an end tag needs no walk down it. */
  readonly #positions = new Map<string, number[]>();
  readonly #budget: Budget | undefined;
  /** Elements and texts so far, and the count at which to charge for them next. */
  #built = 0;
  #due = CHARGE_EVERY;
  #charged = 0;

  constructor(source: string, { xhtml, budget }: ParseOptions) {
    this.#tokens = new HtmlTokenizer(source, xhtml === true);
    this.#xhtml = xhtml === true;
    this.#budget = budget;
  }

  build(): HtmlTree {
    const tokens = this.#tokens;
    while (tokens.next()) {
      if (tokens.kind === "text") this.#text(tokens.text);
      else if (tokens.kind === "open") this.#start(tokens.name);
      else this.#end(tokens.name);
      tokens.foreign = this.#isForeign();
      if (this.#built + tokens.attributeCount >= this.#due) this.#charge();
    }
    this.#charge();
    return { root: this.root, damaged: tokens.damaged };
  }

  #text(text: string): void {
    this.#top().children.push(text);
    this.#built++;
  }

  /** Charges the tree as it grows, so markup made of tiny tags stops before it fills memory. */
  #charge(): void {
    const objects = this.#built + this.#tokens.attributeCount;
    this.#due = objects + CHARGE_EVERY;
    this.#charged = this.#budget?.hold(objects, this.#tokens.read, this.#charged) ?? 0;
  }

  #top(): Frame {
    return this.#open.at(-1)!;
  }

  #last(raw: string): number {
    return this.#positions.get(raw)?.at(-1) ?? -1;
  }

  #isForeign(): boolean {
    return this.#last("svg") > 0 || this.#last("math") > 0;
  }

  #push(tag: Omit<Frame, "children">): void {
    if (this.#open.length > MAX_DEPTH) this.#pop();
    const frame = { ...tag, children: [] };
    this.#top().children.push(frame);
    this.#built++;
    let positions = this.#positions.get(frame.raw);
    if (!positions) this.#positions.set(frame.raw, (positions = []));
    positions.push(this.#open.length);
    this.#open.push(frame);
  }

  #pop(): Frame {
    const frame = this.#open.pop()!;
    this.#positions.get(frame.raw)!.pop();
    return frame;
  }

  #popTo(position: number): void {
    while (this.#open.length > position) this.#pop();
  }

  #start(raw: string): void {
    const { attributes } = this.#tokens;
    const foreign = this.#isForeign();
    if (foreign) this.#breakOut(raw);
    else if (!raw.includes(":")) this.#imply(raw);
    if ((raw === "html" || raw === "body") && this.#last(raw) > 0) return;
    const name = nameOf(raw, foreign);
    this.#push({ raw, name, attributes });
    if (this.#empty(name, foreign)) this.#pop();
    else if (!foreign && Object.hasOwn(RAW, name)) this.#rawContent(name);
  }

  #empty(name: string, foreign: boolean): boolean {
    if (VOID.has(name)) return true;
    return this.#tokens.selfClosing && (this.#xhtml || foreign || name === "svg");
  }

  #rawContent(name: string): void {
    const text = this.#tokens.raw(name, RAW[name]!);
    if (text !== "") this.#text(text);
  }

  #breakOut(raw: string): void {
    if (this.#xhtml || !BREAKOUT.has(raw)) return;
    const from = Math.max(this.#last("svg"), this.#last("math"));
    if (HTML_INSIDE.some((name) => this.#last(name) > from)) return;
    this.#popTo(
      Math.min(...["svg", "math"].map((name) => this.#positions.get(name)?.[0] ?? Infinity)),
    );
    this.#imply(raw);
  }

  #imply(raw: string): void {
    if (ENDS_PARAGRAPH.has(raw)) this.#close(PARAGRAPH);
    if (Object.hasOwn(IMPLIED, raw)) this.#close(IMPLIED[raw]!);
    if (HEADINGS.includes(raw) && HEADINGS.includes(this.#top().raw)) this.#pop();
  }

  #close({ closes, within }: Implied): void {
    let barrier = 0;
    for (const name of within) barrier = Math.max(barrier, this.#last(name));
    let target = Infinity;
    for (const name of closes) {
      const at = this.#last(name);
      if (at > barrier) target = Math.min(target, at);
    }
    if (target !== Infinity) this.#popTo(target);
  }

  #end(raw: string): void {
    if (raw === "body" || raw === "html") return;
    if (raw === "br") {
      if (!this.#xhtml) this.#start("br");
      return;
    }
    const at = HEADINGS.includes(raw) ? this.#heading() : this.#last(raw);
    if (at <= 0 || this.#blocked(raw, at)) return;
    const reopen = this.#formattingAbove(at);
    this.#popTo(at);
    for (const frame of reopen) this.#push(frame);
  }

  #heading(): number {
    return Math.max(...HEADINGS.map((name) => this.#last(name)));
  }

  #blocked(raw: string, at: number): boolean {
    let barriers: readonly string[] = TABLE_PARTS.has(raw) ? ["table", "template"] : BARRIERS;
    if (raw === "li") barriers = [...BARRIERS, "ol", "ul"];
    if (raw === "p") barriers = [...BARRIERS, "button"];
    return barriers.some((name) => name !== raw && this.#last(name) > at);
  }

  #formattingAbove(at: number): Frame[] {
    if (TABLE_PARTS.has(this.#open[at]!.raw)) return [];
    const reopen: Frame[] = [];
    for (let from = at + 1; from < this.#open.length && reopen.length < MAX_REOPENED; from++) {
      if (FORMATTING.has(this.#open[from]!.raw)) reopen.push(carried(this.#open[from]!));
    }
    return reopen;
  }
}

/**
 * Parses a page or an XHTML document. Whatever is broken, every character of text stays.
 * @param source - The markup, already decoded
 * @param options - How to read it and what pays for the tree
 * @returns {HtmlTree} The tree and whether something never closed
 * @throws {LimitError} When the tree takes more than the budget has left
 */
export function parseHtml(source: string, options: ParseOptions = {}): HtmlTree {
  return new TreeBuilder(source, options).build();
}
