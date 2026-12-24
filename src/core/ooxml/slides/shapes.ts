/** The shapes of a slide, each with the place it is read in. A drawing without text is lost. */
import type { Block } from "../../model.ts";
import { inReadingOrder, type Placed } from "../../slide.ts";
import { child, descendants, textOf, type XmlElement } from "../../xml.ts";
import { contentOf, isOn } from "./compat.ts";
import type { SlideContext } from "./context.ts";
import { frameBlocks } from "./frames.ts";
import { imageOf, pictureBlocks } from "./pictures.ts";
import {
  type Box,
  boxOf,
  inheritedBy,
  type Inherited,
  nonVisualOf,
  type Placeholder,
  placeholderOf,
  type Role,
} from "./placeholders.ts";
import { listBlocks, proseBlocks, type TextSource, titleBlocks } from "./text.ts";

/** A block, or the content of a shape or of a group. */
export type Shown = Block | Item;

/** What one shape holds. */
type Item = readonly Shown[];

/** Placeholders whose text is no slide content. Footers are collected apart. */
const OUTSIDE: Readonly<Partial<Record<Role, true>>> = { meta: true, footer: true, header: true };

/**
 * Tells whether the author hid a shape, and records what hides with it.
 * @param shape - Any shape
 * @param context - Where it stands
 * @returns {boolean} True when it stays out
 */
export function isHidden(shape: XmlElement, context: SlideContext): boolean {
  if (!isOn(child(nonVisualOf(shape), "p:cNvPr")?.attributes["hidden"])) return false;
  const empty = shape.name === "p:sp" || shape.name === "p:cxnSp";
  if (!empty || [...descendants(shape, "a:t")].some((node) => textOf(node).trim() !== "")) {
    context.reading.losses.add("hidden-text", { page: context.page });
  }
  return true;
}

function textReader(role: Role | undefined): typeof listBlocks {
  if (role === "title") return titleBlocks;
  return role === "subtitle" ? proseBlocks : listBlocks;
}

function shapeBlocks(
  shape: XmlElement,
  placeholder: Placeholder | undefined,
  inherited: Inherited & { readonly context: SlideContext },
): Block[] {
  const { chain, context } = inherited;
  const properties = child(nonVisualOf(shape), "p:cNvPr");
  const fill = imageOf(child(shape, "p:spPr", "a:blipFill"), properties, context);
  const link = child(properties, "a:hlinkClick");
  const source: TextSource = { chain, ...(link && { link }) };
  const text = textReader(placeholder?.role)(child(shape, "p:txBody"), source, context);
  return fill ? [{ type: "paragraph", content: [fill] }, ...text] : text;
}

/* Whether a fill or a line is painted: said outright, else taken from the shape's style. */
function painted(properties: XmlElement | undefined, reference: XmlElement | undefined): boolean {
  if (child(properties, "a:noFill")) return false;
  const fills = ["a:solidFill", "a:gradFill", "a:pattFill", "a:blipFill"];
  if (fills.some((name) => child(properties, name))) return true;
  return Number(reference?.attributes["idx"] ?? 0) > 0;
}

/* Lines, ink, freeforms, painted or described shapes. An empty placeholder or text box isn't. */
function isDrawing(shape: XmlElement): boolean {
  if (shape.name === "p:cxnSp" || shape.name === "p:contentPart") return true;
  if (shape.name !== "p:sp" || placeholderOf(shape)) return false;
  const properties = child(shape, "p:spPr");
  if (child(properties, "a:custGeom")) return true;
  if (child(nonVisualOf(shape), "p:cNvPr")?.attributes["descr"]) return true;
  const style = child(shape, "p:style");
  return (
    painted(properties, child(style, "a:fillRef")) ||
    painted(child(properties, "a:ln"), child(style, "a:lnRef"))
  );
}

function blocksOf(
  shape: XmlElement,
  placeholder: Placeholder | undefined,
  inherited: Inherited & { readonly context: SlideContext },
): Block[] {
  if (shape.name === "p:sp") return shapeBlocks(shape, placeholder, inherited);
  if (shape.name === "p:pic") return pictureBlocks(shape, inherited.context);
  return shape.name === "p:graphicFrame" ? frameBlocks(shape, inherited.context) : [];
}

/* A shape that shows nothing takes no place, so it never splits a row. */
function placed(shown: Item, box: Box | undefined, title: boolean): Placed<Item>[] {
  return shown.length === 0 ? [] : [{ item: shown, title, ...(box && { box }) }];
}

function placedGroup(group: XmlElement, context: SlideContext): Placed<Item>[] {
  if (isHidden(group, context)) return [];
  const shown = inReadingOrder(shapesOf(contentOf(group), context));
  return placed(shown, boxOf(group), false);
}

function placedShape(shape: XmlElement, context: SlideContext): Placed<Item>[] {
  if (shape.name === "p:grpSp") return placedGroup(shape, context);
  const placeholder = placeholderOf(shape);
  if (placeholder && OUTSIDE[placeholder.role]) return [];
  if (isHidden(shape, context)) return [];
  const inherited = inheritedBy(placeholder, context.inheritance);
  const blocks = blocksOf(shape, placeholder, { ...inherited, context });
  if (blocks.length === 0 && isDrawing(shape)) {
    context.reading.losses.add("drawing", { page: context.page });
  }
  const box = boxOf(shape) ?? inherited.box;
  return placed(blocks, box, placeholder?.role === "title");
}

/**
 * Reads the shapes of a slide or of a group.
 * @param shapes - What the tree or the group holds, past alternate content
 * @param context - Of the slide
 * @returns {Placed<Item>[]} In file order, ready for `inReadingOrder`
 */
export function shapesOf(shapes: readonly XmlElement[], context: SlideContext): Placed<Item>[] {
  return shapes.flatMap((shape) => placedShape(shape, context));
}

/**
 * Unfolds what the shapes and their groups hold, once, however deep the groups go.
 * @param shown - Blocks and lists of them, in reading order
 * @returns {Block[]} The blocks alone
 */
export function blocksIn(shown: readonly Shown[]): Block[] {
  const blocks: Block[] = [];
  const waiting = shown.toReversed();
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    if ("type" in next) blocks.push(next);
    else for (const inner of next.toReversed()) waiting.push(inner);
  }
  return blocks;
}
