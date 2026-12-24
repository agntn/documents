/** OpenDocument text: `.odt` and its templates. */
import { type Draft, type Inspection, type InspectOptions, Reading } from "../format.ts";
import type { ReadOptions } from "../format.ts";
import type { Block, Document, Page } from "../model.ts";
import { parsePart } from "../parts.ts";
import { headingOutline } from "../walk.ts";
import { elements, type XmlElement } from "../xml.ts";
import { blocksOf, flatBlocks, joined, listPieces, rawBlocks, readBlocks } from "./blocks.ts";
import { OdfContext } from "./context.ts";
import { listRuns } from "./list.ts";
import { bodyOf, openPackage, readMeta } from "./package.ts";
import { mastersInUse, readRunning } from "./running.ts";
import { stylesOf, type Styles } from "./styles.ts";

function placed(
  context: OdfContext,
  run: readonly XmlElement[],
): readonly { readonly blocks: readonly Block[]; readonly page: number }[] {
  const node = run[0]!;
  if (node.name === "text:list") return listPieces(context, run);
  const [blocks, page] = context.capture(() => blocksOf(context, node));
  return [{ blocks, page }];
}

/**
 * Lays the body out page by page.
 * @param context - The read
 * @param nodes - Elements of the body
 * @returns {Page[]} Every page from the first
 */
function flow(context: OdfContext, nodes: readonly XmlElement[]): Page[] {
  const byPage = new Map<number, Block[]>();
  /** Sections and indexes are opened first, so their blocks land each on its own page. */
  for (const run of listRuns(flatBlocks(context, nodes))) {
    for (const { blocks, page } of placed(context, run)) {
      const on = byPage.get(page) ?? [];
      for (const block of blocks) on.push(block);
      byPage.set(page, on);
    }
  }
  const count = [...byPage.keys()].reduce((most, page) => Math.max(most, page), context.pages);
  return Array.from({ length: count }, (_, at) => ({
    kind: "page" as const,
    number: at + 1,
    blocks: joined(byPage.get(at + 1) ?? []),
  }));
}

function defaultMaster(styles: Styles): string {
  return styles.masters.has("Standard") ? "Standard" : (styles.masters.keys().next().value ?? "");
}

function parse(bytes: Uint8Array, reading: Reading): Draft {
  const source = openPackage(bytes, reading);
  const content = parsePart(source, "content.xml");
  const body = bodyOf(content, "office:text");
  const named = parsePart(source, "styles.xml");
  const { metadata, pageCount = 0 } = readMeta(source);
  const context = new OdfContext({
    reading,
    source,
    styles: stylesOf(named, content),
    blocks: readBlocks,
    raw: rawBlocks,
  });
  const pages = flow(context, elements(body));
  const total = context.layout ? Math.max(pages.length, pageCount) : pages.length;
  const pageStyles = stylesOf(named, named);
  const opening = context.opening || defaultMaster(pageStyles);
  const masters = mastersInUse(pageStyles, [opening, ...context.masters], total > 1);
  const running = readRunning(context, pageStyles, masters);
  return {
    metadata: { ...metadata, pages: total },
    outline: headingOutline(pages),
    pages,
    ...running,
    notes: context.notes,
  };
}

/**
 * Reads an OpenDocument text file.
 * @param bytes - The file
 * @param options - Pages and size limit
 * @returns {Document} Its content and what got lost
 */
export function read(bytes: Uint8Array, options: ReadOptions = {}): Document {
  const reading = new Reading("odt", "page", options);
  return reading.document(parse(bytes, reading));
}

/**
 * Reads the metadata and headings of an OpenDocument text file.
 * @param bytes - The file
 * @param options - Size limit
 * @returns {Inspection} Metadata and table of contents
 */
export function inspect(bytes: Uint8Array, options: InspectOptions = {}): Inspection {
  const reading = new Reading("odt", "page", options);
  const { metadata, outline } = parse(bytes, reading);
  return reading.inspection(metadata, outline);
}
