/** One slide: its content in reading order, its speaker notes, comments and footers. */
import type { Block, Note } from "../../model.ts";
import { inReadingOrder } from "../../slide.ts";
import { child, type XmlElement } from "../../xml.ts";
import { commentsOf } from "./comments.ts";
import { contentOf, isOn } from "./compat.ts";
import type { SlideContext } from "./context.ts";
import { imageOf } from "./pictures.ts";
import { nonVisualOf, placeholderOf } from "./placeholders.ts";
import { type Running, runningText } from "./running.ts";
import { blocksIn, isHidden, shapesOf } from "./shapes.ts";
import { listBlocks, titleText } from "./text.ts";

export interface SlideContent {
  readonly blocks: readonly Block[];
  readonly speakerNotes: readonly Block[];
  readonly comments: readonly Note[];
  readonly running: readonly Running[];
}

function shapesIn(root: XmlElement | undefined): XmlElement[] {
  return contentOf(child(root, "p:cSld", "p:spTree"));
}

/**
 * Reads the text of the title placeholder, for the outline.
 * @param root - `p:sld`
 * @returns {string} Empty when the slide has no title
 */
export function slideTitle(root: XmlElement | undefined): string {
  const title = shapesIn(root).find(
    (shape) =>
      placeholderOf(shape)?.role === "title" &&
      !isOn(child(nonVisualOf(shape), "p:cNvPr")?.attributes["hidden"]),
  );
  return titleText(child(title, "p:txBody"));
}

function footerOf(shape: XmlElement, context: SlideContext): Running[] {
  const role = placeholderOf(shape)?.role;
  if (role !== "footer" && role !== "header") return [];
  if (isHidden(shape, context)) return [];
  return runningText(child(shape, "p:txBody"), role, context);
}

/* A picture set as the background of this slide, not one the layout or master brings. */
function backgroundOf(root: XmlElement | undefined, context: SlideContext): Block[] {
  const background = contentOf(child(root, "p:cSld")).find((node) => node.name === "p:bg");
  const image = imageOf(child(background, "p:bgPr", "a:blipFill"), undefined, context);
  return image ? [{ type: "paragraph", content: [image] }] : [];
}

/*
 * The body placeholder of the notes page. LibreOffice can write the notes as a text box instead,
 * so a page without the placeholder gives its own text boxes.
 */
function speakerNotesOf(context: SlideContext): Block[] {
  const relation = context.office.related(context.part, "notesSlide")[0];
  if (!relation) return [];
  if (!context.claim(relation.target)) {
    context.reading.losses.add("damaged", { page: context.page, detail: "shared notes" });
    return [];
  }
  const own = { ...context, part: relation.target };
  const shapes = shapesIn(context.office.xml(relation.target)).filter(
    (shape) => shape.name === "p:sp",
  );
  const body = shapes.filter((shape) => placeholderOf(shape)?.type === "body");
  const notes = body.length > 0 ? body : shapes.filter((shape) => !placeholderOf(shape));
  return notes
    .filter((shape) => !isHidden(shape, own))
    .flatMap((shape) => listBlocks(child(shape, "p:txBody"), {}, own));
}

/**
 * Reads the content of a slide.
 * @param root - `p:sld`
 * @param context - Of the slide
 * @returns {SlideContent} Comments hang in a paragraph at the end
 */
export function slideContent(root: XmlElement | undefined, context: SlideContext): SlideContent {
  const shapes = shapesIn(root);
  const blocks = blocksIn(inReadingOrder(shapesOf(shapes, context)));
  for (const block of backgroundOf(root, context)) blocks.push(block);
  const comments = commentsOf(context);
  if (comments.length > 0) {
    const content = comments.map(({ id }) => ({ type: "note" as const, note: id }));
    blocks.push({ type: "paragraph", content });
  }
  return {
    blocks,
    speakerNotes: speakerNotesOf(context),
    comments,
    running: shapes.flatMap((shape) => footerOf(shape, context)),
  };
}
