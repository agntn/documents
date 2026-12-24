/** Headers and footers of the master pages in use. */
import type { Block } from "../model.ts";
import { isPageWords } from "../page-words.ts";
import { elements, textOf, type XmlElement, type XmlNode } from "../xml.ts";
import type { OdfContext } from "./context.ts";
import type { Styles } from "./styles.ts";

/** Fields that only repeat where the reader already knows they are. */
const PAGE_FIELDS: ReadonlySet<string> = new Set([
  "text:page-number",
  "text:page-count",
  "text:page-continuation",
  "text:sheet-name",
  "text:date",
  "text:time",
]);

/**
 * Tells whether a paragraph is nothing but page fields and the words around them.
 * @param paragraph - A paragraph of a header or footer
 * @returns {boolean} True for such a paragraph, which is left out
 */
function onlyFields(paragraph: XmlElement): boolean {
  let fields = false;
  const texts: string[] = [];
  const visit = (node: XmlNode): void => {
    if (typeof node === "string") texts.push(node);
    else if (PAGE_FIELDS.has(node.name) || textOf(node) === "???") fields = true;
    else for (const inner of node.children) visit(inner);
  };
  visit(paragraph);
  return fields && isPageWords(texts.join(" "));
}

/**
 * Drops page numbering from a header, wherever it sits.
 * @param element - A header or something inside it
 * @returns {XmlElement} The same without those paragraphs
 */
function cleaned(element: XmlElement): XmlElement {
  const children: XmlNode[] = [];
  for (const node of element.children) {
    if (typeof node === "string") children.push(node);
    else if (node.name !== "text:p") children.push(cleaned(node));
    else if (!onlyFields(node)) children.push(node);
  }
  return { ...element, children };
}

interface Running {
  readonly header: readonly Block[];
  readonly footer: readonly Block[];
}

function partsOf(masters: readonly XmlElement[], prefix: string): XmlElement[] {
  return masters.flatMap((master) =>
    elements(master).filter(
      (node) => node.name.startsWith(prefix) && node.attributes["style:display"] !== "false",
    ),
  );
}

/**
 * Reads headers or footers, each distinct block once.
 * @param context - The read
 * @param parts - The `style:header` or `style:footer` elements
 * @returns {Block[]} Their content
 */
function distinct(context: OdfContext, parts: readonly XmlElement[]): Block[] {
  const seen = new Map<string, Block>();
  for (const part of parts) {
    for (const block of context.blocks(elements(cleaned(part)))) {
      seen.set(JSON.stringify(block), block);
    }
  }
  return [...seen.values()];
}

/**
 * Picks the master pages a document uses.
 * @param styles - The styles of `styles.xml`
 * @param used - Names the body switches to, the first page's included
 * @param several - Whether the document runs over more than one page
 * @returns {XmlElement[]} In the order the file declares them
 */
export function mastersInUse(
  styles: Styles,
  used: Iterable<string>,
  several: boolean,
): XmlElement[] {
  const names = new Set(used);
  if (several) {
    for (const name of names) {
      const next = styles.masters.get(name)?.attributes["style:next-style-name"];
      if (next !== undefined) names.add(next);
    }
  }
  return [...styles.masters].filter(([name]) => names.has(name)).map(([, master]) => master);
}

/**
 * Reads the headers and footers of some master pages.
 * @param context - The read, which is left without a page
 * @param styles - The styles of `styles.xml`
 * @param masters - The master pages
 * @returns {Running} Header and footer
 */
export function readRunning(
  context: OdfContext,
  styles: Styles,
  masters: readonly XmlElement[],
): Running {
  context.at(undefined);
  context.styles = styles;
  return {
    header: distinct(context, partsOf(masters, "style:header")),
    footer: distinct(context, partsOf(masters, "style:footer")),
  };
}
