/** Paragraphs and headings as blocks, by what their style means. */
import { InlineBuilder, isBlank, plainText, trimInlines } from "../inline.ts";
import type { Block, Inline } from "../model.ts";
import type { XmlElement } from "../xml.ts";
import type { OdfContext } from "./context.ts";
import { type Line, readLine } from "./line.ts";
import { countOf } from "./package.ts";
import type { ParagraphStyle } from "./styles.ts";

/**
 * Starts a paragraph: page breaks, and the whole of it gone when its style hides it.
 * @param context - The read
 * @param element - `text:p` or `text:h`
 * @returns {ParagraphStyle | undefined} Its style, or nothing when it is hidden
 */
function start(context: OdfContext, element: XmlElement): ParagraphStyle | undefined {
  const style = context.styles.paragraph(element.attributes["text:style-name"]);
  context.startBlock(style.master, style.breakBefore);
  context.occupy();
  if (!style.hidden) return style;
  context.hide(element);
  return undefined;
}

/**
 * Ends a paragraph, unless a condition hid it.
 * @param context - The read
 * @param line - What it holds
 * @param style - Its style
 * @returns {boolean} Whether to keep it
 */
function end(context: OdfContext, line: Line, style: ParagraphStyle): boolean {
  if (style.breakAfter) context.breakPage();
  if (line.hidden) context.lose("hidden-text");
  return !line.hidden;
}

function isText(part: Inline): boolean {
  return part.type === "text" || part.type === "break" || part.type === "link";
}

function codeOf(context: OdfContext, content: readonly Inline[]): Block[] {
  if (content.some((part) => part.type === "link")) context.lose("link-target");
  return [{ type: "code", text: plainText(content) }];
}

/**
 * Turns a line into the block its style asks for.
 * @param context - The read
 * @param content - The line
 * @param style - Paragraph style
 * @returns {Block[]} Empty for a blank line that is no code
 */
function blockOf(context: OdfContext, content: readonly Inline[], style: ParagraphStyle): Block[] {
  if (style.code && content.every(isText)) return codeOf(context, content);
  const trimmed = trimInlines(content);
  if (isBlank(trimmed)) return style.rule ? [{ type: "rule" }] : [];
  if (style.title) return [{ type: "heading", level: 1, content: trimmed }];
  const shown = paragraphOf(trimmed);
  return style.quote ? [{ type: "quote", blocks: [shown] }] : [shown];
}

function paragraphOf(content: readonly Inline[]): Block {
  const [only] = content;
  const alone = content.length === 1 && only?.type === "math";
  return { type: "paragraph", content: alone ? [{ ...only, display: true }] : content };
}

/**
 * Reads one paragraph, followed by the text boxes and shapes anchored in it.
 * @param context - The read
 * @param element - `text:p`
 * @returns {Block[]} Its blocks
 */
export function readParagraph(context: OdfContext, element: XmlElement): Block[] {
  const style = start(context, element);
  if (!style) return [];
  const look = style.title ? { ...style.direct, bold: false } : style.direct;
  const line = readLine(context, element, look);
  if (!end(context, line, style)) return [];
  return [...blockOf(context, line.content, style), ...line.after];
}

function outlineNumber(
  context: OdfContext,
  element: XmlElement,
  { level, style }: { readonly level: number; readonly style: ParagraphStyle },
): string {
  if (style.unnumbered) return "";
  return context.characters(context.numbering.heading(element, level, context.styles.outline));
}

function prefixed(number: string, content: readonly Inline[]): Inline[] {
  const builder = new InlineBuilder();
  builder.text(`${number} `);
  for (const part of content) builder.push(part);
  return builder.take();
}

/**
 * Reads one heading with its number in front.
 * @param context - The read
 * @param element - `text:h`
 * @param marker - Number a list gives it, instead of the outline's
 * @returns {Block[]} The heading and what is anchored in it
 */
export function readHeading(context: OdfContext, element: XmlElement, marker?: string): Block[] {
  const style = start(context, element);
  if (!style) return [];
  const level = countOf(element.attributes["text:outline-level"], 10);
  const number = marker ?? outlineNumber(context, element, { level: level - 1, style });
  const line = readLine(context, element, { ...style.direct, bold: false });
  if (!end(context, line, style)) return [];
  const content = trimInlines(line.content);
  if (isBlank(content)) return [...line.after];
  const heading: Block = {
    type: "heading",
    level: Math.min(level, 6),
    content: number === "" ? content : prefixed(number, content),
  };
  return [heading, ...line.after];
}
