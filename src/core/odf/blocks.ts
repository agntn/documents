/** Block content of a text body, a note, a cell or a text box. */
import type { Block } from "../model.ts";
import { elements, type XmlElement } from "../xml.ts";
import type { OdfContext } from "./context.ts";
import { drawShape } from "./draw.ts";
import { arrange } from "../arrange.ts";
import { commentOf } from "./line.ts";
import { listRuns, numberedParagraph, type Piece, readLists } from "./list.ts";
import { readHeading, readParagraph } from "./paragraph.ts";
import { readTable } from "./table.ts";

type Handler = (context: OdfContext, element: XmlElement) => Block[];

/**
 * Reads lists that follow each other.
 * @param context - The read
 * @param lists - `text:list` elements
 * @returns {Block[]} Their lists
 */
function listBlocks(context: OdfContext, lists: readonly XmlElement[]): Block[] {
  return listPieces(context, lists).flatMap((piece) => piece.blocks);
}

/**
 * Cuts the blank lines at both ends of a code block, also one inside a list.
 * @param block - Any block
 * @returns {Block[]} Nothing for code that is all blank
 */
function trimmed(block: Block): Block[] {
  if (block.type === "list") {
    const items = block.items.map((item) => ({ ...item, blocks: item.blocks.flatMap(trimmed) }));
    return [{ ...block, items }];
  }
  if (block.type !== "code") return [block];
  /** Only the outer lines tell whether anything needs cutting, and code is joined often. */
  const head = block.text.slice(0, block.text.indexOf("\n") + 1 || undefined);
  const tail = block.text.slice(block.text.lastIndexOf("\n") + 1);
  if (head.trim() !== "" && tail.trim() !== "") return [block];
  const lines = block.text.split("\n");
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first === -1) return [];
  const last = lines.findLastIndex((line) => line.trim() !== "");
  return [{ ...block, text: lines.slice(first, last + 1).join("\n") }];
}

/**
 * Joins quotes and lines of code that follow each other.
 * @param blocks - Blocks in order
 * @returns {Block[]} Joined
 */
export function joined(blocks: readonly Block[]): Block[] {
  return arrange(blocks.map((block) => ({ block }))).flatMap(trimmed);
}

/**
 * Reads lists with the blank lines of their code cut.
 * @param context - The read
 * @param lists - `text:list` elements that follow each other
 * @returns {Piece[]} Their blocks by page
 */
export function listPieces(context: OdfContext, lists: readonly XmlElement[]): Piece[] {
  return readLists(context, lists).map(({ page, blocks }) => ({
    page,
    blocks: blocks.flatMap(trimmed),
  }));
}

/**
 * Tells whether a section is hidden, noting what goes with it.
 * @param context - The read
 * @param section - `text:section`
 * @returns {boolean} True when it doesn't show
 */
function hiddenSection(context: OdfContext, section: XmlElement): boolean {
  const display = section.attributes["text:display"];
  const hidden =
    display === "none" ||
    (display === "condition" && section.attributes["text:is-hidden"] === "true");
  if (hidden) context.hide(section);
  return hidden;
}

function drawn(context: OdfContext, shape: XmlElement): Block[] {
  const { inlines, blocks } = drawShape(context, shape);
  if (inlines.length === 0) return [...blocks];
  context.content();
  return [{ type: "paragraph", content: inlines }, ...blocks];
}

/** Elements that need more than reading what is inside them. */
const HANDLERS: Readonly<Record<string, Handler>> = {
  "text:p": readParagraph,
  "text:h": (context, element) => readHeading(context, element),
  "text:list": (context, element) => listBlocks(context, [element]),
  "text:numbered-paragraph": (context, element) =>
    listBlocks(context, [numberedParagraph(element)]),
  "table:table": readTable,
  "text:table-of-content": (context) => {
    context.lose("contents");
    return [];
  },
  "text:soft-page-break": (context) => {
    context.softBreak();
    return [];
  },
  "text:change": (context) => {
    context.lose("deleted-text");
    return [];
  },
  "office:annotation": (context, element) => {
    const reference = commentOf(context, element);
    return reference ? [{ type: "paragraph", content: [reference] }] : [];
  },
  "text:tracked-changes": () => [],
  "office:forms": () => [],
};

/**
 * Opens sections and other containers without a meaning of their own, without recursion, so
 * their blocks are joined once however deep they nest.
 * @param context - The read
 * @param nodes - Elements of a body, a cell or a note
 * @yields {XmlElement} The elements that give blocks, in order
 */
export function* flatBlocks(
  context: OdfContext,
  nodes: readonly XmlElement[],
): Generator<XmlElement, void> {
  const waiting = nodes.toReversed();
  for (let node = waiting.pop(); node; node = waiting.pop()) {
    if (Object.hasOwn(HANDLERS, node.name) || node.name.startsWith("draw:")) yield node;
    else if (node.name !== "text:section" || !hiddenSection(context, node)) {
      for (const inner of elements(node).toReversed()) waiting.push(inner);
    }
  }
}

/**
 * Reads one element `flatBlocks` gave.
 * @param context - The read
 * @param element - The element
 * @returns {Block[]} Its blocks, code and quotes not yet joined
 */
export function blocksOf(context: OdfContext, element: XmlElement): Block[] {
  const handler = Object.hasOwn(HANDLERS, element.name) ? HANDLERS[element.name] : undefined;
  return handler ? handler(context, element) : drawn(context, element);
}

/**
 * Reads a run of body elements without joining quotes and code, for one who joins them later.
 * @param context - The read
 * @param nodes - The elements
 * @returns {Block[]} Their content
 */
export function rawBlocks(context: OdfContext, nodes: readonly XmlElement[]): Block[] {
  return [...listRuns(flatBlocks(context, nodes))].flatMap((run) =>
    run[0]!.name === "text:list" ? listBlocks(context, run) : blocksOf(context, run[0]!),
  );
}

/**
 * Reads a run of body elements.
 * @param context - The read
 * @param nodes - The elements
 * @returns {Block[]} Their content
 */
export function readBlocks(context: OdfContext, nodes: readonly XmlElement[]): Block[] {
  return joined(rawBlocks(context, nodes));
}
