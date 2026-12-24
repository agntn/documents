/** Reads DrawingML text bodies: paragraphs, runs with marks, links, breaks, fields and math. */
import { arrange, type FlatBlock } from "../../arrange.ts";
import { InlineBuilder, isBlank, trimInlines } from "../../inline.ts";
import type { Block, Inline, Mark } from "../../model.ts";
import { symbolCharacter, symbolFont } from "../../symbols.ts";
import { outsideHref } from "../../walk.ts";
import { child, elements, textOf, type XmlAttributes, type XmlElement } from "../../xml.ts";
import { equationOf } from "../math.ts";
import {
  type Bullet,
  bulletOf,
  levelOf,
  type ListStyle,
  listStyleOf,
  Numbering,
} from "./bullets.ts";
import { contentOf, isOn } from "./compat.ts";
import { relationOf, type SlideContext } from "./context.ts";

/** What a text body is read with. */
export interface TextSource {
  /** List styles behind the body's own, closest first. */
  readonly chain?: readonly ListStyle[];
  /** `a:hlinkClick` of the whole shape, for runs without their own. */
  readonly link?: XmlElement;
}

/** One paragraph, empty when it shows nothing. */
interface Line {
  readonly content: readonly Inline[];
  readonly level: number;
  readonly own?: Bullet;
}

interface Piece {
  readonly inline: Inline;
  readonly link?: XmlElement;
  /** Alike for runs that share a link. */
  readonly target?: string;
  /** Whether a character of it had no Unicode one. */
  readonly unmapped?: boolean;
}

const MARKS: readonly (readonly [Mark, (attributes: XmlAttributes) => boolean])[] = [
  ["bold", ({ b }) => isOn(b)],
  ["italic", ({ i }) => isOn(i)],
  ["underline", ({ u }) => u !== undefined && u !== "none"],
  ["strike", ({ strike }) => strike !== undefined && strike !== "noStrike"],
  ["superscript", ({ baseline }) => Number(baseline ?? 0) > 0],
  ["subscript", ({ baseline }) => Number(baseline ?? 0) < 0],
];

function marksOf(properties: XmlElement | undefined): Mark[] {
  if (!properties) return [];
  return MARKS.filter(([, shows]) => shows(properties.attributes)).map(([mark]) => mark);
}

function symbolFace(properties: XmlElement | undefined, name: string): string {
  const face = child(properties, name)?.attributes["typeface"] ?? "";
  return symbolFont(face) ? face : "";
}

/* A byte of a symbol font, plain or moved to the private range from U+F000. */
function isByte(code: number): boolean {
  return (code > 0x20 && code < 0x100) || (code >= 0xf000 && code <= 0xf0ff);
}

function decodedCharacter(character: string, latin: string, symbol: string): string {
  const code = character.codePointAt(0)!;
  const own = /\p{Co}/u.test(character);
  const font = own ? symbol : latin;
  if (font && isByte(code)) return symbolCharacter(font, code) ?? "\uFFFD";
  return own ? "\uFFFD" : character;
}

/**
 * Turns the characters of a symbol font into Unicode ones. A private use character no font
 * explains becomes U+FFFD.
 * @param text - As the file has it
 * @param properties - `a:rPr` naming the fonts
 * @returns {string} Without private use characters
 */
export function decoded(text: string, properties?: XmlElement): string {
  const latin = symbolFace(properties, "a:latin");
  if (!latin && !/\p{Co}/u.test(text)) return text;
  const symbol = symbolFace(properties, "a:sym") || latin;
  return Array.from(text, (character) => decodedCharacter(character, latin, symbol)).join("");
}

function runPiece(run: XmlElement, link: XmlElement | undefined): Piece[] {
  const raw = textOf(child(run, "a:t"));
  if (raw === "") return [];
  const properties = child(run, "a:rPr");
  const marks = marksOf(properties);
  const own = child(properties, "a:hlinkClick") ?? link;
  const text = decoded(raw, properties);
  const inline: Inline = { type: "text", text, ...(marks.length > 0 && { marks }) };
  const piece = { inline, unmapped: text !== raw && text.includes("\uFFFD") };
  if (!own) return [piece];
  const { "r:id": id = "", action = "" } = own.attributes;
  return [{ ...piece, link: own, target: `${id} ${action}` }];
}

/**
 * Reads the equations of an `a14:m`.
 * @param node - The wrapper PowerPoint puts Office Math in
 * @returns {Inline[]} One per equation that has text
 */
export function equationsOf(node: XmlElement): Inline[] {
  return contentOf(node)
    .filter((one) => one.name === "m:oMath" || one.name === "m:oMathPara")
    .map((one) => equationOf(one))
    .filter((equation) => equation.text.trim() !== "");
}

function piecesOf(node: XmlElement, link: XmlElement | undefined): Piece[] {
  if (node.name === "a:r" || node.name === "a:fld") return runPiece(node, link);
  if (node.name === "a:br") return [{ inline: { type: "break" } }];
  return node.name === "a14:m" ? equationsOf(node).map((inline) => ({ inline })) : [];
}

/**
 * Follows an `a:hlinkClick`. A slide jump, a macro or a script loses the link.
 * @param link - The element, its `r:id` naming a relationship of the context's part
 * @param context - Where it stands
 * @returns {string | undefined} Where it leads outside the file
 */
export function hrefOf(link: XmlElement, context: SlideContext): string | undefined {
  const { "r:id": id, action = "" } = link.attributes;
  const relation = relationOf(context.office, context.part, id);
  if (action === "ppaction://media" || (!relation && action === "")) return undefined;
  const isOutside = relation?.external === true && action !== "ppaction://hlinksldjump";
  const target = isOutside ? relation.target : "";
  context.reading.budget.spend(target.length);
  const href = outsideHref(target);
  if (href === undefined) context.reading.losses.add("internal-link", { page: context.page });
  return href;
}

/* For a mark that only draws what the element already says, such as a link's underline. */
function without(inline: Inline, mark: Mark): Inline {
  if (inline.type === "link") {
    return { ...inline, content: inline.content.map((part) => without(part, mark)) };
  }
  if (inline.type !== "text" || !inline.marks?.includes(mark)) return inline;
  const marks = inline.marks.filter((one) => one !== mark);
  return { type: "text", text: inline.text, ...(marks.length > 0 && { marks }) };
}

function addLinked(line: InlineBuilder, group: readonly Piece[], context: SlideContext): void {
  const link = group[0]?.link;
  if (!link) {
    for (const piece of group) line.push(piece.inline);
    return;
  }
  const content = new InlineBuilder();
  for (const piece of group) content.push(without(piece.inline, "underline"));
  const href = hrefOf(link, context);
  if (href !== undefined) line.push({ type: "link", href, content: content.take() });
  else for (const part of content.take()) line.push(part);
}

/* Runs that share a link become one link. */
function joined(pieces: readonly Piece[], context: SlideContext): Inline[] {
  const line = new InlineBuilder();
  let from = 0;
  for (let at = 1; at <= pieces.length; at++) {
    if (at < pieces.length && pieces[at]!.target === pieces[from]!.target) continue;
    addLinked(line, pieces.slice(from, at), context);
    from = at;
  }
  return line.take();
}

function lineOf(paragraph: XmlElement, source: TextSource, context: SlideContext): Line {
  const pieces = contentOf(paragraph).flatMap((node) => piecesOf(node, source.link));
  const content = trimInlines(joined(pieces, context));
  if (pieces.some((piece) => piece.unmapped)) {
    context.reading.losses.add("unmapped-text", { page: context.page });
  }
  const properties = child(paragraph, "a:pPr");
  const own = bulletOf(properties);
  return {
    content: isBlank(content) ? [] : content,
    level: levelOf(properties),
    ...(own && { own }),
  };
}

function linesOf(body: XmlElement | undefined, source: TextSource, context: SlideContext): Line[] {
  return elements(body, "a:p").map((paragraph) => lineOf(paragraph, source, context));
}

function shownLines(
  body: XmlElement | undefined,
  source: TextSource,
  context: SlideContext,
): Line[] {
  return linesOf(body, source, context).filter((line) => line.content.length > 0);
}

/*
 * An empty numbered line is not counted, an empty line without a number ends the count, the way
 * LibreOffice numbers what PowerPoint saved.
 */
function placedLines(lines: readonly Line[], styles: readonly ListStyle[]): FlatBlock[] {
  const numbering = new Numbering();
  return lines.flatMap(({ content, level, own }): FlatBlock[] => {
    const bullet = own ?? styles.find((style) => style[level])?.[level];
    if (content.length === 0 && bullet?.kind === "number") return [];
    const list = numbering.place(level, bullet);
    if (content.length === 0) return [];
    return [{ block: { type: "paragraph", content }, ...(list && { list }) }];
  });
}

/**
 * Reads a text body with its bullets, explicit or inherited, as paragraphs and lists.
 * @param body - `p:txBody` or `a:txBody`
 * @param source - What it inherits
 * @param context - Where it stands
 * @returns {Block[]} Without empty paragraphs
 */
export function listBlocks(
  body: XmlElement | undefined,
  source: TextSource,
  context: SlideContext,
): Block[] {
  const styles = [listStyleOf(child(body, "a:lstStyle")), ...(source.chain ?? [])];
  return arrange(placedLines(linesOf(body, source, context), styles));
}

/**
 * Reads a text body as paragraphs, such as a subtitle.
 * @param body - `p:txBody`
 * @param source - Its link
 * @param context - Where it stands
 * @returns {Block[]} Without empty paragraphs
 */
export function proseBlocks(
  body: XmlElement | undefined,
  source: TextSource,
  context: SlideContext,
): Block[] {
  return shownLines(body, source, context).map(({ content }) => ({ type: "paragraph", content }));
}

/**
 * Reads a title as one heading, its paragraphs on lines of their own.
 * @param body - `p:txBody`
 * @param source - Its link
 * @param context - Where it stands
 * @returns {Block[]} Empty when the title is
 */
export function titleBlocks(
  body: XmlElement | undefined,
  source: TextSource,
  context: SlideContext,
): Block[] {
  const content = new InlineBuilder();
  for (const [at, line] of shownLines(body, source, context).entries()) {
    if (at > 0) content.push({ type: "break" });
    for (const part of line.content) content.push(without(part, "bold"));
  }
  return content.empty ? [] : [{ type: "heading", level: 1, content: content.take() }];
}

function titlePart(node: XmlElement): string {
  if (node.name === "a:br") return " ";
  if (node.name !== "a14:m") return decoded(textOf(child(node, "a:t")), child(node, "a:rPr"));
  return equationsOf(node)
    .map((part) => (part.type === "math" ? part.text : ""))
    .join("");
}

/**
 * Reads a title as plain text for the outline, without recording what it loses.
 * @param body - `p:txBody`
 * @returns {string} One line, empty when there is no text
 */
export function titleText(body: XmlElement | undefined): string {
  return elements(body, "a:p")
    .map((paragraph) => contentOf(paragraph).map(titlePart).join(""))
    .join(" ")
    .replaceAll(/\s+/gu, " ")
    .trim();
}
