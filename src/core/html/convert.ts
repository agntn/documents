/**
 * Turns the tree of a page or a book chapter into blocks, laying block and inline content out the
 * way a browser does.
 */
import { isBlank } from "../inline.ts";
import type { Reading } from "../format.ts";
import type { LossLog } from "../losses.ts";
import type { Block, Inline, LossKind } from "../model.ts";
import { latexOf } from "../mathml.ts";
import { elements, textOf, type XmlElement, type XmlNode } from "../xml.ts";
import { Flow, LinkRef } from "./line.ts";
import { list } from "./lists.ts";
import { embed, field, image, picture, select, svg, textarea } from "./media.ts";
import { declarations, isHidden, PLAIN, type Style, styled } from "./style.ts";
import { table } from "./tables.ts";

/** Where a picture's bytes are. */
export interface PictureSource {
  readonly attachment?: string;
  readonly href?: string;
}

/** What differs between a web page and a chapter of a book. */
export interface PageContext {
  readonly reading: Reading;
  /** Where the losses of this conversion go. */
  readonly losses: LossLog;
  readonly page: number;
  /** Gives the target of a link that leaves the document. */
  readonly link: (href: string) => string | undefined;
  /** Finds a picture that isn't written into the page itself. */
  readonly picture: (source: string) => PictureSource;
  /** Gives the note a footnote reference points at. */
  readonly note?: (reference: XmlElement) => string | undefined;
  /** Tells what is shown elsewhere, such as the body of a footnote. */
  readonly skip?: (element: XmlElement) => boolean;
}

/** Where content goes and what it inherits there. */
export interface Spot {
  readonly flow: Flow;
  readonly style: Style;
}

type Handler = (converter: Converter, element: XmlElement, spot: Spot) => void;

/** Elements that carry nothing a reader sees. */
const SILENT = new Set(
  "area base bgsound link meta noembed param script source style title track".split(" "),
);

/** Elements laid out on lines of their own that need no more than that. */
const CONTAINERS = (
  "address article aside body caption center dd details dialog div dl dt fieldset figcaption " +
  "figure footer form header hgroup html legend li main nav optgroup option p search section " +
  "summary tbody td tfoot th thead tr"
).split(" ");

/** Deepest lists, tables and quotes nest in the output. Deeper ones keep their text alone. */
const MAX_NESTING = 64;
const NESTING = new Set("blockquote dir menu ol table ul".split(" "));

/** Walks a tree and builds blocks. */
export class Converter {
  readonly context: PageContext;
  /** Elements already shown, such as the check box of a task. */
  readonly #taken = new Set<XmlElement>();
  /** Containers around the blocks in the making. */
  #depth = 0;

  constructor(context: PageContext) {
    this.context = context;
  }

  /**
   * Converts some content into blocks of its own.
   * @param nodes - The content
   * @param style - What it inherits
   * @returns {Block[]} The blocks
   */
  blocks(nodes: readonly XmlNode[], style: Style = PLAIN): Block[] {
    const flow = new Flow();
    this.#depth++;
    this.walk(nodes, { flow, style });
    this.#depth--;
    flow.end();
    return flow.blocks;
  }

  /**
   * Converts some content into one line.
   * @param nodes - The content
   * @param style - What it inherits
   * @returns {Inline[]} The line
   */
  inline(nodes: readonly XmlNode[], style: Style = PLAIN): Inline[] {
    const flow = new Flow(true);
    this.walk(nodes, { flow, style });
    return flow.line.take();
  }

  walk(nodes: readonly XmlNode[], spot: Spot): void {
    for (const node of nodes) {
      if (typeof node !== "string") this.element(node, spot);
      else characters(this, node, spot);
    }
  }

  element(element: XmlElement, { flow, style }: Spot): void {
    if (!this.shown(element)) return;
    const spot = { flow, style: styled(element, declarations(element), style) };
    const handler = this.#handlerFor(element.name, flow.inline);
    if (handler) handler(this, element, spot);
    else this.walk(element.children, spot);
  }

  #handlerFor(name: string, inline: boolean): Handler | undefined {
    if (this.#depth <= MAX_NESTING || !NESTING.has(name)) return handlerOf(name, inline);
    if (name === "table") this.lose("nested-table");
    return handlerOf("div", inline);
  }

  /**
   * Tells whether an element shows here, and notes hidden text as lost.
   * @param element - The element
   * @returns {boolean} False for hidden, silent or already shown elements
   */
  shown(element: XmlElement): boolean {
    if (SILENT.has(element.name) || this.#taken.has(element)) return false;
    if (this.context.skip?.(element) === true) return false;
    if (!isHidden(element, declarations(element))) return true;
    if (hasContent(element)) this.lose("hidden-text");
    return false;
  }

  /**
   * Marks an element as shown already, so the walk passes over it.
   * @param element - The element
   */
  take(element: XmlElement): void {
    this.#taken.add(element);
  }

  /**
   * Adds text with its line ends as breaks, spaces collapsed when `white-space` says so. A break
   * and a run for every short line are paid for.
   * @param text - Characters
   * @param spot - Where they go
   */
  lines(text: string, spot: Spot): void {
    const { flow } = spot;
    const { marks, link, space } = spot.style;
    const lines = text.split("\n");
    this.context.reading.budget.hold(lines.length * 2, text.length);
    for (const [at, line] of lines.entries()) {
      if (at > 0) flow.line.break(link);
      if (space === "lines") flow.line.text(line, marks, link);
      else flow.line.preserved(line, marks, link);
    }
  }

  lose(kind: LossKind, detail?: string, count = 1): void {
    const entry = { page: this.context.page, count };
    this.context.losses.add(kind, detail === undefined ? entry : { ...entry, detail });
  }
}

function hasContent(element: XmlElement): boolean {
  const waiting: XmlElement[] = [element];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    for (const node of next.children) {
      if (typeof node === "string") {
        if (node.trim() !== "") return true;
        continue;
      }
      if (node.name === "img") return true;
      if (!SILENT.has(node.name)) waiting.push(node);
    }
  }
  return false;
}

function characters(converter: Converter, text: string, spot: Spot): void {
  const { flow, style } = spot;
  if (style.space === undefined) flow.line.text(text, style.marks, style.link);
  else converter.lines(text, spot);
}

function container(converter: Converter, element: XmlElement, spot: Spot): void {
  spot.flow.end();
  converter.walk(element.children, spot);
  spot.flow.end();
}

function heading(converter: Converter, element: XmlElement, { flow, style }: Spot): void {
  const content = converter.inline(element.children, style);
  const level = Number(element.name.slice(1));
  if (isBlank(content)) flow.end();
  else flow.add({ type: "heading", level, content });
}

function quote(converter: Converter, element: XmlElement, { flow, style }: Spot): void {
  const blocks = converter.blocks(element.children, style);
  if (blocks.length === 0) flow.end();
  else flow.add({ type: "quote", blocks });
}

function rule(_converter: Converter, _element: XmlElement, { flow }: Spot): void {
  flow.add({ type: "rule" });
}

/** Language names as highlighters and pandoc write them into `class`. */
const LANGUAGE_CLASSES = [
  /(?:^|\s)(?:language|lang)-([\w+#.-]+)/u,
  /(?:^|\s)sourceCode\s+([\w+#.-]+)/u,
];

function languageOf(element: XmlElement): string | undefined {
  const inside = elements(element, "code")[0];
  for (const { attributes } of inside ? [element, inside] : [element]) {
    for (const pattern of LANGUAGE_CLASSES) {
      const found = pattern.exec(attributes["class"] ?? "")?.[1];
      if (found !== undefined) return found;
    }
    if (attributes["data-lang"]) return attributes["data-lang"];
  }
  return undefined;
}

/** What a preformatted block holds: its text, and the pictures and notes code can't hold. */
class Listing {
  readonly #text: string[] = [];
  readonly extras: Inline[] = [];

  add(text: string): void {
    this.#text.push(text);
  }

  breakAround(name: string): void {
    const last = this.#text.at(-1);
    if (/^(?:div|li|p|tr)$/u.test(name) && last !== undefined && !last.endsWith("\n")) {
      this.#text.push("\n");
    }
  }

  text(): string {
    return this.#text.join("").replace(/^\n/u, "").trimEnd();
  }
}

function preformatted(converter: Converter, element: XmlElement, listing: Listing): void {
  for (const node of element.children) {
    if (typeof node === "string") listing.add(node);
    else if (converter.shown(node)) preformattedElement(converter, node, listing);
  }
}

function preformattedElement(converter: Converter, element: XmlElement, listing: Listing): void {
  const { name } = element;
  const note = name === "a" ? converter.context.note?.(element) : undefined;
  if (note !== undefined) listing.extras.push({ type: "note", note });
  else if (name === "br") listing.add("\n");
  else if (name === "img") listing.extras.push(...converter.inline([element]));
  else {
    listing.breakAround(name);
    if (name === "a") droppedTarget(converter, element);
    preformatted(converter, element, listing);
    listing.breakAround(name);
  }
}

function droppedTarget(converter: Converter, element: XmlElement): void {
  const href = element.attributes["href"];
  if (href !== undefined && converter.context.link(href) !== undefined) {
    converter.lose("link-target");
  }
}

function code(converter: Converter, element: XmlElement, { flow }: Spot): void {
  const listing = new Listing();
  preformatted(converter, element, listing);
  const text = listing.text();
  const language = languageOf(element);
  if (text.trim() === "") flow.end();
  else flow.add({ type: "code", text, ...(language !== undefined && { language }) });
  for (const extra of listing.extras) flow.line.add(extra, undefined);
  flow.end();
}

function lineBreak(_converter: Converter, _element: XmlElement, { flow, style }: Spot): void {
  flow.line.break(style.link);
}

/** Behind a heading, a sign or an invisible character that only gives readers a link to it. */
const PERMALINK = /^[\s\u200B\u00B6\u{1F517}]+$/u;

function hrefOf({ attributes }: XmlElement): string | undefined {
  return attributes["href"] ?? attributes["xlink:href"];
}

function anchor(converter: Converter, element: XmlElement, spot: Spot): void {
  const { flow, style } = spot;
  const note = converter.context.note?.(element);
  if (note !== undefined) {
    flow.line.add({ type: "note", note }, style.link);
    return;
  }
  const href = hrefOf(element);
  const target = href === undefined ? undefined : converter.context.link(href);
  if (target !== undefined) {
    const marks = style.marks.filter((mark) => mark !== "underline");
    const link = new LinkRef(target, converter.context.reading.budget);
    converter.walk(element.children, { flow, style: { ...style, marks, link } });
  } else if (href === undefined) converter.walk(element.children, spot);
  else lostLink(converter, element, spot);
}

/**
 * Keeps the words of a link that leads nowhere outside this document.
 * @param converter - Takes the loss
 * @param element - The link
 * @param spot - Where its words go
 */
function lostLink(converter: Converter, element: XmlElement, spot: Spot): void {
  const href = hrefOf(element) ?? "";
  if (href.startsWith("#") && PERMALINK.test(textOf(element))) return;
  converter.walk(element.children, spot);
  if (!hasContent(element)) return;
  const script = /^\s*(?:javascript|vbscript|data):/iu.test(href);
  converter.lose(script ? "link-target" : "internal-link");
}

function inlineQuote(converter: Converter, element: XmlElement, { flow, style }: Spot): void {
  const [open, close] = style.quoted % 2 === 0 ? ["“", "”"] : ["‘", "’"];
  flow.line.text(open!, style.marks, style.link);
  converter.walk(element.children, { flow, style: { ...style, quoted: style.quoted + 1 } });
  flow.line.text(close!, style.marks, style.link);
}

function ruby(converter: Converter, element: XmlElement, spot: Spot): void {
  for (const node of element.children) {
    if (typeof node === "string") characters(converter, node, spot);
    else if (node.name === "rt" || node.name === "rtc") {
      if (hasContent(node)) converter.lose("hidden-text", "ruby readings");
    } else if (node.name !== "rp") converter.element(node, spot);
  }
}

function mathText(element: XmlElement): string {
  let text = "";
  for (const node of element.children) {
    if (typeof node === "string") text += node;
    else if (!node.name.startsWith("annotation")) text += mathText(node);
  }
  return text;
}

function plainMath(element: XmlElement): string {
  return (element.attributes["alttext"] ?? mathText(element)).replaceAll(/\s+/gu, " ").trim();
}

function math(converter: Converter, element: XmlElement, spot: Spot): void {
  const latex = latexOf(element);
  const text = latex ?? plainMath(element);
  if (latex === undefined) converter.lose("equation");
  if (text === "") return;
  const display = element.attributes["display"] === "block";
  equationLine({ text, notation: latex === undefined ? "text" : "latex", display }, spot);
}

function span(converter: Converter, element: XmlElement, spot: Spot): void {
  const classes = element.attributes["class"] ?? "";
  const tex = texSpan(element, classes);
  if (tex !== undefined) {
    equationLine(tex, spot);
    return;
  }
  const repeated = /(?:^|\s)(?:katex|mwe-math-element)(?:\s|$)/u.test(classes);
  const equation = repeated ? wrappedMath(element) : undefined;
  if (equation) math(converter, equation, spot);
  else converter.walk(element.children, spot);
}

function wrappedMath(element: XmlElement): XmlElement | undefined {
  return elements(element)
    .flatMap((inner) => elements(inner, "math"))
    .at(0);
}

function texSpan(element: XmlElement, classes: string): Formula | undefined {
  const mode = /(?:^|\s)math\s+(inline|display)(?:\s|$)/u.exec(classes)?.[1];
  if (mode === undefined || element.children.some((node) => typeof node !== "string")) {
    return undefined;
  }
  const delimited = textOf(element).trim();
  const text = delimited.replaceAll(/^(?:\\[([]|\$\$?)|(?:\\[)\]]|\$\$?)$/gu, "").trim();
  return text === "" ? undefined : { text, notation: "latex", display: mode === "display" };
}

/** An equation on its way into a line. */
interface Formula {
  readonly text: string;
  readonly notation: "latex" | "text";
  readonly display: boolean;
}

function equationLine({ text, notation, display }: Formula, { flow, style }: Spot): void {
  if (display) flow.end();
  flow.line.add({ type: "math", text, notation, ...(display && { display }) }, style.link);
  if (display) flow.end();
}

const INLINE: Readonly<Record<string, Handler>> = {
  a: anchor,
  applet: embed,
  audio: embed,
  br: lineBreak,
  canvas: embed,
  embed,
  frame: embed,
  iframe: embed,
  img: image,
  input: field,
  math,
  object: embed,
  picture,
  q: inlineQuote,
  ruby,
  select,
  span,
  svg,
  textarea,
  video: embed,
};

const BLOCK: Readonly<Record<string, Handler>> = {
  ...Object.fromEntries(CONTAINERS.map((name) => [name, container])),
  blockquote: quote,
  dir: list,
  h1: heading,
  h2: heading,
  h3: heading,
  h4: heading,
  h5: heading,
  h6: heading,
  hr: rule,
  listing: code,
  menu: list,
  ol: list,
  plaintext: code,
  pre: code,
  table,
  ul: list,
  xmp: code,
};

function flattened(converter: Converter, element: XmlElement, spot: Spot): void {
  spot.flow.line.space();
  converter.walk(element.children, spot);
  spot.flow.line.space();
}

function handlerOf(name: string, inline: boolean): Handler | undefined {
  if (Object.hasOwn(INLINE, name)) return INLINE[name];
  if (!Object.hasOwn(BLOCK, name)) return undefined;
  return inline ? flattened : BLOCK[name];
}
