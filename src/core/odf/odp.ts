/** OpenDocument presentations: slides in order, their shapes in the order people read them. */
import { type Draft, type Inspection, type InspectOptions, Reading } from "../format.ts";
import type { ReadOptions } from "../format.ts";
import type { Block, Document, Inline, OutlineEntry, Page } from "../model.ts";
import { parsePart } from "../parts.ts";
import { inReadingOrder, type Placed } from "../slide.ts";
import { child, descendants, elements, textOf, type XmlElement } from "../xml.ts";
import { rawBlocks, readBlocks } from "./blocks.ts";
import { OdfContext } from "./context.ts";
import { commentOf, plainLine } from "./line.ts";
import { bodyOf, openPackage, readMeta } from "./package.ts";
import { stylesOf } from "./styles.ts";

/** Frames that only repeat what every slide carries. */
const FURNITURE: ReadonlySet<string> = new Set(["header", "footer", "date-time", "page-number"]);

/** Lengths in centimeters. */
const UNITS: Readonly<Record<string, number>> = {
  cm: 1,
  mm: 0.1,
  in: 2.54,
  pt: 2.54 / 72,
  pc: 2.54 / 6,
  px: 2.54 / 96,
  "": 1,
};

function length(value: string | undefined): number | undefined {
  const match = /^\s*(-?(?:\d+(?:\.\d*)?|\.\d+))(cm|mm|in|pt|pc|px)?\s*$/u.exec(value ?? "");
  return match ? Number(match[1]) * UNITS[match[2] ?? ""]! : undefined;
}

function originOf(
  attributes: Readonly<Record<string, string>>,
): readonly [string | undefined, string | undefined] {
  const x = attributes["svg:x"] ?? attributes["svg:x1"];
  if (x !== undefined) return [x, attributes["svg:y"] ?? attributes["svg:y1"]];
  const transform = attributes["draw:transform"] ?? "";
  const moved = /translate\s*\(\s*([^\s()]+)\s+([^\s()]+)\s*\)/u.exec(transform);
  return [moved?.[1], moved?.[2]];
}

/**
 * Finds where a shape sits, by its position, its line start or the move in its transform.
 * @param shape - A `draw:` element
 * @returns {Placed<unknown>["box"]} The box, or nothing without a position
 */
function boxOf(shape: XmlElement): Placed<unknown>["box"] {
  const attributes = shape.attributes;
  const [x, y] = originOf(attributes);
  const left = length(x);
  const top = length(y);
  if (left === undefined || top === undefined) return undefined;
  const width = length(attributes["svg:width"]) ?? 0;
  const height = length(attributes["svg:height"]) ?? 0;
  return { left, top, width, height };
}

function headingOf(blocks: readonly Block[]): Block[] {
  const content: Inline[] = [];
  const rest: Block[] = [];
  for (const block of blocks) {
    if (block.type !== "paragraph" && block.type !== "heading") {
      rest.push(block);
      continue;
    }
    if (content.length > 0) content.push({ type: "break" });
    for (const part of block.content) content.push(part);
  }
  if (content.length === 0) return rest;
  return [{ type: "heading", level: 1, content }, ...rest];
}

/** The shapes and comments of one slide or its notes page. */
class SlideShapes {
  readonly shapes: Placed<readonly Block[]>[] = [];
  readonly comments: Inline[] = [];
}

function isComment(element: XmlElement): boolean {
  return element.name === "office:annotation" || element.name === "officeooo:annotation";
}

function addShape(context: OdfContext, node: XmlElement, slide: SlideShapes): void {
  const shape = inside(node);
  const role = shape.attributes["presentation:class"] ?? "";
  if (FURNITURE.has(role)) {
    if (plainLine(context, [...descendants(shape, "text:p")].filter(plainFooter)) !== "") {
      context.lose("running-header");
    }
    return;
  }
  if (shape.attributes["presentation:placeholder"] === "true") return;
  const read = context.blocks([node]);
  const blocks = role === "title" ? headingOf(read) : read;
  if (blocks.length === 0) return;
  const box = boxOf(shape);
  slide.shapes.push({ item: blocks, ...(box && { box }), title: role === "title" });
}

function inside(node: XmlElement): XmlElement {
  return node.name === "draw:a" ? (elements(node)[0] ?? node) : node;
}

function plainFooter(paragraph: XmlElement): boolean {
  return paragraph.children.every((part) => typeof part === "string");
}

/**
 * Reads the shapes on a page, groups opened.
 * @param context - The read
 * @param container - `draw:page`, `presentation:notes` or `draw:g`
 * @param slide - Collects shapes and comments
 */
function collect(context: OdfContext, container: XmlElement, slide: SlideShapes): void {
  for (const node of elements(container)) {
    if (node.name === "draw:g") collect(context, node, slide);
    else if (isComment(node)) {
      const reference = commentOf(context, node);
      if (reference) slide.comments.push(reference);
    } else if (node.name.startsWith("draw:") && node.name !== "draw:page-thumbnail") {
      addShape(context, node, slide);
    }
  }
}

function ordered(context: OdfContext, container: XmlElement): Block[] {
  const slide = new SlideShapes();
  collect(context, container, slide);
  const blocks = inReadingOrder(slide.shapes).flat();
  if (slide.comments.length === 0) return blocks;
  return [...blocks, { type: "paragraph", content: slide.comments }];
}

/**
 * Notes a footer or header text the slide shows from its declarations.
 * @param context - The read
 * @param page - `draw:page`
 * @param declarations - Texts by `header` or `footer` and name
 */
function noteRunning(
  context: OdfContext,
  page: XmlElement,
  declarations: ReadonlyMap<string, string>,
): void {
  const style = page.attributes["draw:style-name"];
  const shown = ["header", "footer"].some((kind) => {
    const name = page.attributes[`presentation:use-${kind}-name`];
    const visible = context.styles.drawingPage(style, `presentation:display-${kind}`) !== "false";
    return visible && (declarations.get(`${kind} ${name ?? ""}`) ?? "") !== "";
  });
  if (shown) context.lose("running-header");
}

function declarationsOf(body: XmlElement): Map<string, string> {
  const found = new Map<string, string>();
  for (const node of elements(body)) {
    const kind = /^presentation:(header|footer)-decl$/u.exec(node.name)?.[1];
    if (kind)
      found.set(`${kind} ${node.attributes["presentation:name"] ?? ""}`, textOf(node).trim());
  }
  return found;
}

/**
 * Finds the title shapes of a slide, groups and links opened, empty placeholders left out.
 * @param page - `draw:page`
 * @returns {XmlElement[]} In file order
 */
function titleShapes(page: XmlElement): XmlElement[] {
  const found: XmlElement[] = [];
  const waiting = elements(page).toReversed();
  for (let node = waiting.pop(); node; node = waiting.pop()) {
    if (node.name === "draw:g" || node.name === "draw:a") {
      for (const inner of elements(node).toReversed()) waiting.push(inner);
    } else if (
      node.attributes["presentation:class"] === "title" &&
      node.attributes["presentation:placeholder"] !== "true"
    ) {
      found.push(node);
    }
  }
  return found;
}

/**
 * Names a slide by its first title shape with words, the same whether it is read or skipped.
 * @param context - The read
 * @param page - `draw:page`
 * @returns {string} The title, empty without one
 */
function titleOf(context: OdfContext, page: XmlElement): string {
  for (const shape of titleShapes(page)) {
    const title = context.silently(() => {
      const paragraphs = [...descendants(shape, "text:p")].filter(
        (paragraph) => !context.styles.paragraph(paragraph.attributes["text:style-name"]).hidden,
      );
      return plainLine(context, paragraphs);
    });
    if (title !== "") return title;
  }
  return "";
}

/** A slide converted, or only its title when nobody asked for it. */
interface Converted {
  readonly title: string;
  readonly page?: Page;
}

interface Deck {
  readonly context: OdfContext;
  readonly declarations: ReadonlyMap<string, string>;
  readonly wanted: (page: number) => boolean;
}

function slideOf(
  { context, declarations, wanted }: Deck,
  page: XmlElement,
  number: number,
): Converted {
  context.at(number);
  const title = titleOf(context, page);
  if (!wanted(number)) return { title };
  noteRunning(context, page, declarations);
  const blocks = ordered(context, page);
  const notes = child(page, "presentation:notes");
  const speakerNotes = notes ? ordered(context, notes) : [];
  const hidden =
    context.styles.drawingPage(page.attributes["draw:style-name"], "presentation:visibility") ===
    "hidden";
  return {
    title,
    page: {
      kind: "slide",
      number,
      ...(hidden && { hidden }),
      blocks,
      ...(speakerNotes.length > 0 && { speakerNotes }),
    },
  };
}

function parse(bytes: Uint8Array, reading: Reading, wanted: (page: number) => boolean): Draft {
  const source = openPackage(bytes, reading);
  const content = parsePart(source, "content.xml");
  const body = bodyOf(content, "office:presentation");
  const named = parsePart(source, "styles.xml");
  const { metadata } = readMeta(source);
  const context = new OdfContext({
    reading,
    source,
    styles: stylesOf(named, content),
    blocks: readBlocks,
    raw: rawBlocks,
  });
  const deck = { context, declarations: declarationsOf(body), wanted };
  const slides = elements(body, "draw:page").map((page, at) => slideOf(deck, page, at + 1));
  const outline: OutlineEntry[] = slides.flatMap(({ title }, at) =>
    title === "" ? [] : [{ title, level: 1, page: at + 1 }],
  );
  return {
    metadata: { ...metadata, pages: slides.length },
    outline,
    pages: slides.flatMap(({ page }) => (page ? [page] : [])),
    notes: context.notes,
  };
}

/**
 * Reads an OpenDocument presentation.
 * @param bytes - The file
 * @param options - Slides and size limit
 * @returns {Document} Its content and what got lost
 */
export function read(bytes: Uint8Array, options: ReadOptions = {}): Document {
  const reading = new Reading("odp", "slide", options);
  return reading.document(parse(bytes, reading, reading.picker(Number.MAX_SAFE_INTEGER)));
}

/**
 * Reads the metadata and slide titles of an OpenDocument presentation.
 * @param bytes - The file
 * @param options - Size limit
 * @returns {Inspection} Metadata and one entry per titled slide
 */
export function inspect(bytes: Uint8Array, options: InspectOptions = {}): Inspection {
  const reading = new Reading("odp", "slide", options);
  const { metadata, outline } = parse(bytes, reading, () => false);
  return reading.inspection(metadata, outline);
}
