/** Frames and drawn shapes: pictures, text boxes, formulas, charts and what can't be read. */
import { endingOf } from "../attachments.ts";
import { latexOf } from "../mathml.ts";
import type { Block, Heading, Inline, InlineImage, Paragraph } from "../model.ts";
import { parsePart } from "../parts.ts";
import { outsideHref } from "../walk.ts";
import { child, descendants, elements, textOf, type XmlElement, type XmlNode } from "../xml.ts";
import type { OdfContext } from "./context.ts";
import { plainLine } from "./line.ts";

export interface Drawn {
  readonly inlines: readonly Inline[];
  readonly blocks: readonly Block[];
}

const NOTHING: Drawn = { inlines: [], blocks: [] };

/** Shapes that show the text typed into them. */
const SHAPES: ReadonlySet<string> = new Set([
  "draw:custom-shape",
  "draw:rect",
  "draw:ellipse",
  "draw:circle",
  "draw:line",
  "draw:polyline",
  "draw:polygon",
  "draw:path",
  "draw:connector",
  "draw:caption",
  "draw:measure",
  "draw:regular-polygon",
  /** A 3D scene, whose namespace shares the prefix. */
  "draw:scene",
]);

/** How base64 starts for the picture types, where the file names none. */
const SIGNATURES: readonly (readonly [string, string])[] = [
  ["iVBOR", "image/png"],
  ["/9j/", "image/jpeg"],
  ["R0lGOD", "image/gif"],
  ["PHN2Zy", "image/svg+xml"],
  ["PD94", "image/svg+xml"],
  ["Qk", "image/bmp"],
];

function lost(context: OdfContext, kind: "object" | "media"): Drawn {
  context.lose(kind);
  return NOTHING;
}

function visibleMath(node: XmlNode): string {
  if (typeof node === "string") return node.trim();
  if (node.name === "annotation" || node.name === "annotation-xml") return "";
  return node.children.map(visibleMath).join("");
}

function formula(context: OdfContext, math: XmlElement): Drawn {
  const tex = latexOf(math);
  if (tex !== undefined) {
    const text = context.characters(tex);
    return { inlines: [{ type: "math", text, notation: "latex" }], blocks: [] };
  }
  context.lose("equation");
  const text = context.characters(visibleMath(math));
  return text === ""
    ? NOTHING
    : { inlines: [{ type: "math", text, notation: "text" }], blocks: [] };
}

/**
 * Reads a chart from the copy of its data it carries.
 * @param context - The read
 * @param chart - `chart:chart`
 * @returns {Drawn} The table, titled like the chart
 */
function chartTable(context: OdfContext, chart: XmlElement): Drawn {
  const title = plainLine(context, elements(child(chart, "chart:title"), "text:p"));
  const table = descendants(chart, "table:table").next().value;
  const blocks = table ? context.aside(() => context.blocks([table])) : [];
  if (blocks.length === 0) {
    context.lose("chart");
    return NOTHING;
  }
  context.content();
  if (title === "") return { inlines: [], blocks };
  const caption = [{ type: "text" as const, text: title }];
  return {
    inlines: [],
    blocks: blocks.map((block) => (block.type === "table" ? { ...block, caption } : block)),
  };
}

function chartOf(context: OdfContext, root: XmlElement | undefined): Drawn {
  const chart = child(root, "office:body", "office:chart", "chart:chart");
  if (!chart) return lost(context, "object");
  context.charting = true;
  try {
    return chartTable(context, chart);
  } finally {
    context.charting = false;
  }
}

/**
 * Reads the object in a folder of the package, only once.
 * @param context - The read
 * @param folder - Such as `Object 1`
 * @returns {Drawn} A formula again wherever it is named; a chart only the first time
 */
function stored(context: OdfContext, folder: string): Drawn {
  const known = context.objects.get(folder);
  if (known) return known.blocks.length === 0 ? known : lost(context, "object");
  const root = parsePart(context.source, `${folder}/content.xml`);
  const drawn = root?.name === "math" ? formula(context, root) : chartOf(context, root);
  context.keep(folder, drawn);
  return drawn;
}

/**
 * Reads an embedded object, written inline or in a folder of its own.
 * @param context - The read
 * @param object - `draw:object`
 * @returns {Drawn} A formula, the table of a chart, or nothing
 */
function embedded(context: OdfContext, object: XmlElement): Drawn {
  /** A chart's table holds no objects of its own; one that embeds itself would never end. */
  if (context.charting) return lost(context, "object");
  const inline = child(object, "math") ?? child(object, "office:document");
  const href = object.attributes["xlink:href"];
  if (inline?.name === "math") return formula(context, inline);
  if (inline || href === undefined) return chartOf(context, inline);
  return stored(context, href.replace(/^\.\//u, "").replace(/\/$/u, ""));
}

function decoded(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (character) => character.codePointAt(0)!);
}

function typeOfData(image: XmlElement, base64: string): string {
  const named = image.attributes["draw:mime-type"];
  const found = SIGNATURES.find(([start]) => base64.startsWith(start))?.[1];
  return named ?? found ?? "application/octet-stream";
}

/**
 * Keeps a picture written into the XML.
 * @param context - The read
 * @param image - `draw:image`
 * @param data - Its base64 text
 * @returns {{ attachment: string } | undefined} The name it goes by
 */
function inlineData(
  context: OdfContext,
  image: XmlElement,
  data: XmlElement,
): { attachment: string } | undefined {
  const base64 = textOf(data).replaceAll(/\s+/gu, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(base64) || base64.length % 4 !== 0) {
    context.lose("damaged", "picture data");
    return undefined;
  }
  const mediaType = typeOfData(image, base64);
  const number = context.embedded();
  const ending = endingOf(mediaType);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const attachment = context.reading.attachments.add({
    key: `data:${number}`,
    name: `image${number}.${ending}`,
    mediaType,
    size: (base64.length / 4) * 3 - padding,
    ...(context.page !== undefined && { page: context.page }),
    bytes: () => decoded(base64),
  });
  return { attachment };
}

function partSource(context: OdfContext, image: XmlElement, part: string): { attachment: string } {
  const zip = context.source.zip;
  const mediaType = image.attributes["draw:mime-type"] ?? image.attributes["loext:mime-type"];
  const size = zip.size(part);
  const attachment = context.reading.attachments.add({
    key: part,
    name: part,
    ...(mediaType !== undefined && { mediaType }),
    ...(size !== undefined && { size }),
    ...(context.page !== undefined && { page: context.page }),
    bytes: () => zip.extract(part),
  });
  return { attachment };
}

/**
 * Finds where the bytes of a picture are.
 * @param context - The read
 * @param image - `draw:image`
 * @returns {Pick<InlineImage, "attachment" | "href"> | undefined} An attachment or a link
 */
function sourceOf(
  context: OdfContext,
  image: XmlElement,
): Pick<InlineImage, "attachment" | "href"> | undefined {
  const data = child(image, "office:binary-data");
  if (data) return inlineData(context, image, data);
  const href = image.attributes["xlink:href"] ?? "";
  const part = href.replace(/^\.\//u, "");
  if (part !== "" && context.source.zip.has(part)) return partSource(context, image, part);
  if (/^(?:[a-z][a-z0-9+.-]*:|\.\.\/|\/)/iu.test(part)) {
    const target = outsideHref(href);
    return target === undefined ? undefined : { href: target };
  }
  context.lose("damaged", part || "picture without data");
  return undefined;
}

function picture(context: OdfContext, image: XmlElement, frame: XmlElement): Drawn {
  const source = sourceOf(context, image);
  if (!source) return NOTHING;
  const alt = context.characters(
    textOf(child(frame, "svg:desc")).trim() || textOf(child(frame, "svg:title")).trim(),
  );
  if (alt === "") context.lose("image-without-alt");
  const inline: InlineImage = { type: "image", ...source, ...(alt !== "" && { alt }) };
  return { inlines: [inline], blocks: [] };
}

/** Reads one kind of frame content. The richest wins: a picture beside an object only previews it. */
type FrameReader = (context: OdfContext, content: XmlElement, frame: XmlElement) => Drawn;

const FRAME_CONTENT: readonly (readonly [string, FrameReader])[] = [
  ["draw:object", embedded],
  ["draw:object-ole", (context) => lost(context, "object")],
  ["draw:applet", (context) => lost(context, "object")],
  ["draw:floating-frame", (context) => lost(context, "object")],
  ["draw:plugin", (context) => lost(context, "media")],
  [
    "draw:text-box",
    (context, box) => ({ inlines: [], blocks: context.box(() => context.blocks(elements(box))) }),
  ],
  ["table:table", (context, table) => ({ inlines: [], blocks: context.blocks([table]) })],
  ["draw:image", picture],
];

function frameContent(context: OdfContext, frame: XmlElement): Drawn {
  for (const [name, read] of FRAME_CONTENT) {
    const content = child(frame, name);
    if (content) return read(context, content, frame);
  }
  return NOTHING;
}

/** What the shapes of a group or a link gave, collected without copying level by level. */
class Gathered {
  readonly inlines: Inline[] = [];
  readonly blocks: Block[] = [];

  add({ inlines, blocks }: Drawn): void {
    for (const inline of inlines) this.inlines.push(inline);
    for (const block of blocks) this.blocks.push(block);
  }
}

/**
 * Reads the shapes of a group, groups inside it opened.
 * @param context - The read
 * @param group - `draw:g` or `draw:a`
 * @param linking - Whether a link around it is already in force
 * @returns {Drawn} What they give
 */
function together(context: OdfContext, group: XmlElement, linking: boolean): Drawn {
  const out = new Gathered();
  const waiting = elements(group).toReversed();
  for (let node = waiting.pop(); node; node = waiting.pop()) {
    if (node.name === "draw:g" || (node.name === "draw:a" && linking)) {
      for (const inner of elements(node).toReversed()) waiting.push(inner);
    } else out.add(drawShape(context, node));
  }
  return out;
}

function isLine(block: Block): block is Paragraph | Heading {
  return block.type === "paragraph" || block.type === "heading";
}

function linkedLine(block: Block, href: string): Block {
  if (!isLine(block) || block.content.some((part) => part.type === "link")) return block;
  return { ...block, content: [{ type: "link", href, content: block.content }] };
}

/**
 * Puts a link around what a shape shows.
 * @param context - The read
 * @param drawn - What the shape gave
 * @param href - Where a click on it leads
 * @returns {Drawn} The same, linked where the model can hold a link
 */
function linked(context: OdfContext, drawn: Drawn, href: string): Drawn {
  if (drawn.inlines.length === 0 && drawn.blocks.length === 0) return drawn;
  const target = outsideHref(href);
  if (target === undefined) {
    context.lose("internal-link");
    return drawn;
  }
  const blocks = drawn.blocks.map((block) => linkedLine(block, target));
  if (blocks.some((block, at) => block === drawn.blocks[at])) context.lose("link-target");
  const inlines: Inline[] =
    drawn.inlines.length === 0 ? [] : [{ type: "link", href: target, content: drawn.inlines }];
  return { inlines, blocks };
}

function shapeContent(context: OdfContext, shape: XmlElement): Drawn {
  if (shape.name === "draw:frame") return frameContent(context, shape);
  if (shape.name === "draw:g") return together(context, shape, false);
  if (shape.name === "draw:control") {
    context.lose("object", "form control");
    return NOTHING;
  }
  if (!SHAPES.has(shape.name)) return NOTHING;
  const text = elements(shape).filter(
    (node) => node.name === "text:p" || node.name === "text:list",
  );
  const blocks = context.box(() => context.blocks(text));
  if (blocks.length === 0) context.lose("drawing");
  return { inlines: [], blocks };
}

function clickTarget(shape: XmlElement): string | undefined {
  const listener = child(shape, "office:event-listeners", "presentation:event-listener");
  if (listener?.attributes["presentation:action"] !== "show") return undefined;
  return listener.attributes["xlink:href"];
}

/**
 * Reads a frame or a shape, linked when a click on it opens something.
 * @param context - The read
 * @param shape - A `draw:` element
 * @returns {Drawn} What stands in the line and what follows it
 */
export function drawShape(context: OdfContext, shape: XmlElement): Drawn {
  const isLink = shape.name === "draw:a";
  const drawn = isLink ? together(context, shape, true) : shapeContent(context, shape);
  const href = isLink ? shape.attributes["xlink:href"] : clickTarget(shape);
  return href === undefined ? drawn : linked(context, drawn, href);
}
