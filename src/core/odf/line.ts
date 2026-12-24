/** The content of one paragraph, with white space collapsed the way ODF reads it. */
import { InlineBuilder, isBlank, plainText } from "../inline.ts";
import { isoDate } from "../metadata.ts";
import type { Block, Inline, NoteReference } from "../model.ts";
import { outsideHref } from "../walk.ts";
import { child, elements, textOf, type XmlElement } from "../xml.ts";
import type { OdfContext } from "./context.ts";
import { drawShape } from "./draw.ts";
import { countOf } from "./package.ts";
import { type Look, marksOf } from "./styles.ts";

/** Spaces one `text:s` stands for at most. */
const MAX_SPACES = 1000;

export interface Line {
  readonly content: readonly Inline[];
  /** Text boxes and shapes anchored in the paragraph, which come after it. */
  readonly after: readonly Block[];
  /** Whether a condition hides the whole paragraph. */
  readonly hidden: boolean;
}

/** Walks the children of a paragraph, keeping track of the white space before. */
class LineReader {
  readonly after: Block[] = [];
  hidden = false;
  readonly context: OdfContext;
  #builder = new InlineBuilder();
  /** Whether the last character was white space, which swallows the next one. */
  #space = true;
  #linking = false;

  constructor(context: OdfContext) {
    this.context = context;
  }

  take(): Inline[] {
    return this.#builder.take();
  }

  children(element: XmlElement, look: Look): void {
    for (const node of element.children) {
      if (typeof node === "string") this.text(node, look);
      else this.element(node, look);
    }
  }

  element(element: XmlElement, look: Look): void {
    const handler = Object.hasOwn(HANDLERS, element.name) ? HANDLERS[element.name] : undefined;
    if (handler) handler(this, element, look);
    else if (element.name.startsWith("draw:")) this.draw(element);
    else this.children(element, look);
  }

  text(raw: string, look: Look): void {
    let text = raw.replaceAll(/[\t\n\r ]+/gu, " ");
    if (this.#space && text.startsWith(" ")) text = text.slice(1);
    if (text === "") return;
    this.#space = text.endsWith(" ");
    this.#emit(text, look);
  }

  /**
   * Adds characters an element stands for, which never collapse.
   * @param text - Spaces or a tab
   * @param look - Formatting in force
   */
  literal(text: string, look: Look): void {
    this.#space = false;
    this.#emit(text, look);
  }

  push(inline: Inline): void {
    this.#space = false;
    this.#builder.push(inline);
    if (inline.type !== "break") this.context.content();
  }

  draw(element: XmlElement): void {
    const drawn = drawShape(this.context, element);
    for (const inline of drawn.inlines) this.push(inline);
    for (const block of drawn.blocks) this.after.push(block);
  }

  /**
   * Reads the content of a link, which leaves the document or stays in it.
   * @param element - `text:a`
   * @param look - Formatting in force
   */
  link(element: XmlElement, look: Look): void {
    /** A link inside a link is no link, and reading it as one would copy the content again. */
    if (this.#linking) {
      this.children(element, look);
      return;
    }
    const outer = this.#builder;
    this.#builder = new InlineBuilder();
    this.#linking = true;
    this.children(element, look);
    this.#linking = false;
    const content = this.#builder.take();
    this.#builder = outer;
    const href = element.attributes["xlink:href"];
    const target = outsideHref(href);
    if (target !== undefined && content.length > 0) {
      this.#builder.push({ type: "link", href: target, content });
      return;
    }
    if (href !== undefined && !isBlank(content)) this.context.lose("internal-link");
    for (const part of content) this.#builder.push(part);
  }

  #emit(text: string, look: Look): void {
    if (text.trim() !== "") this.context.content();
    this.#builder.text(this.context.characters(text, look.font), marksOf(look));
  }
}

type Handler = (reader: LineReader, element: XmlElement, look: Look) => void;

function span(reader: LineReader, element: XmlElement, look: Look): void {
  const style = reader.context.styles.text(element.attributes["text:style-name"]);
  const merged = { ...look, ...style };
  if (merged.hidden !== true) reader.children(element, merged);
  else reader.context.hide(element);
}

function note(reader: LineReader, element: XmlElement): void {
  const context = reader.context;
  const body = elements(child(element, "text:note-body"));
  const blocks = context.aside(() => context.blocks(body));
  if (blocks.length === 0) return;
  const kind = element.attributes["text:note-class"] === "endnote" ? "endnote" : "footnote";
  reader.push(context.addNote({ kind, blocks }));
}

/**
 * Keeps a comment as a note.
 * @param context - The read
 * @param element - `office:annotation`
 * @returns {NoteReference | undefined} Where it hangs, or nothing when it says nothing
 */
export function commentOf(context: OdfContext, element: XmlElement): NoteReference | undefined {
  const body = elements(element).filter(
    (node) => node.name === "text:p" || node.name === "text:list",
  );
  const blocks = context.aside(() => context.blocks(body));
  if (blocks.length === 0) return undefined;
  const author = context.characters(textOf(child(element, "dc:creator")).trim());
  const date = isoDate(textOf(child(element, "dc:date")) || undefined);
  return context.addNote({
    kind: "comment",
    ...(author !== "" && { author }),
    ...(date !== undefined && { date }),
    blocks,
  });
}

/**
 * Keeps a hidden field, or notes that it is left out.
 * @param reader - The line
 * @param element - `text:hidden-text`
 * @param look - Formatting in force
 */
function hiddenText(reader: LineReader, element: XmlElement, look: Look): void {
  if (element.attributes["text:is-hidden"] === "true") reader.context.lose("hidden-text");
  else reader.children(element, look);
}

/** Elements of a paragraph that need more than their text. Others give their text. */
const HANDLERS: Readonly<Record<string, Handler>> = {
  "text:span": span,
  "text:s": (reader, element, look) => {
    const count = countOf(element.attributes["text:c"], MAX_SPACES);
    /** A few bytes ask for many characters, so they count like unpacked ones. */
    reader.context.reading.budget.spend(count - 1);
    reader.literal(" ".repeat(count), look);
  },
  "text:tab": (reader, _, look) => {
    reader.literal("\t", look);
  },
  "text:line-break": (reader) => {
    reader.push({ type: "break" });
  },
  "text:a": (reader, element, look) => {
    reader.link(element, look);
  },
  "text:note": note,
  "office:annotation": (reader, element) => {
    const reference = commentOf(reader.context, element);
    if (reference) reader.push(reference);
  },
  "text:change": (reader) => {
    reader.context.lose("deleted-text");
  },
  "text:hidden-text": hiddenText,
  "text:hidden-paragraph": (reader, element) => {
    if (element.attributes["text:is-hidden"] === "true") reader.hidden = true;
  },
  "text:soft-page-break": (reader) => {
    reader.context.softBreak();
  },
  "text:ruby": (reader, element, look) => {
    const base = child(element, "text:ruby-base");
    if (base) reader.children(base, look);
    const reading = textOf(child(element, "text:ruby-text")).trim();
    if (reading !== "") reader.literal(`(${reading})`, look);
  },
  "text:number": () => undefined,
  "text:script": () => undefined,
  "office:annotation-end": () => undefined,
};

/**
 * Reads one paragraph or heading.
 * @param context - The read
 * @param paragraph - `text:p` or `text:h`
 * @param look - Formatting of the paragraph itself
 * @returns {Line} Its content and what follows it
 */
export function readLine(context: OdfContext, paragraph: XmlElement, look: Look): Line {
  const reader = new LineReader(context);
  reader.children(paragraph, look);
  return { content: reader.take(), after: reader.after, hidden: reader.hidden };
}

/**
 * Reads the plain characters of some paragraphs, for titles.
 * @param context - The read
 * @param paragraphs - `text:p` elements
 * @returns {string} Their text on one line
 */
export function plainLine(context: OdfContext, paragraphs: readonly XmlElement[]): string {
  return context
    .aside(() => paragraphs.map((paragraph) => plainText(readLine(context, paragraph, {}).content)))
    .join(" ")
    .replaceAll(/\s+/gu, " ")
    .trim();
}
