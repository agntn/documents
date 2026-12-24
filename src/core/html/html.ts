/** Reads a web page: one page of blocks, its footnotes and what it says about itself. */
import { Reading, type Inspection, type InspectOptions, type ReadOptions } from "../format.ts";
import type { Block, Document, Note, Page } from "../model.ts";
import { headingOutline, outsideHref } from "../walk.ts";
import type { XmlElement } from "../xml.ts";
import { Converter, type PageContext } from "./convert.ts";
import { decodeHtml } from "./encoding.ts";
import { pageMetadata } from "./metadata.ts";
import { type Anchor, Footnotes } from "./notes.ts";
import { parseHtml } from "./parse.ts";

function isXhtml(text: string): boolean {
  const head = text.slice(0, 1024);
  return (
    /^\s*<\?xml\s/u.test(head) ||
    /\sxmlns\s*=\s*["']http:\/\/www\.w3\.org\/1999\/xhtml["']/u.test(head)
  );
}

function parsePage(bytes: Uint8Array, reading: Reading): XmlElement {
  const { text, replaced } = decodeHtml(bytes);
  if (replaced > 0) reading.losses.add("unmapped-text", { page: 1, count: replaced });
  const { root, damaged } = parseHtml(text, { xhtml: isXhtml(text), budget: reading.budget });
  if (damaged) reading.losses.add("damaged", { page: 1 });
  return root;
}

function anchorOf(href: string): Anchor | undefined {
  const target = href.trim();
  if (!target.startsWith("#")) return undefined;
  try {
    return ["", decodeURIComponent(target.slice(1))];
  } catch {
    return ["", target.slice(1)];
  }
}

interface Content {
  readonly blocks: readonly Block[];
  readonly notes: readonly Note[];
}

function contentOf(root: XmlElement, reading: Reading): Content {
  const footnotes = new Footnotes({ load: () => root, locate: anchorOf });
  footnotes.scan("");
  const selection = footnotes.select([""]);
  const context: PageContext = {
    reading,
    losses: reading.losses,
    page: 1,
    link: outsideHref,
    picture: (source) => (/^\s*(?:javascript|vbscript):/iu.test(source) ? {} : { href: source }),
    note: (reference) => selection.reference(reference, 1),
    skip: (element) => selection.moved(element),
  };
  const blocks = new Converter(context).blocks(root.children);
  const notes = selection.notes(({ nodes, backlink }) => {
    const skip = (element: XmlElement) => selection.moved(element) || backlink(element);
    return new Converter({ ...context, skip }).blocks(nodes);
  });
  return { blocks, notes };
}

/**
 * Reads a web page.
 * @param bytes - The file
 * @param options - Pages and size limit
 * @returns {Document} Its content and what got lost
 */
export function read(bytes: Uint8Array, options?: ReadOptions): Document {
  const reading = new Reading("html", "page", options);
  reading.picker(1);
  const root = parsePage(bytes, reading);
  const { blocks, notes } = contentOf(root, reading);
  const pages: Page[] = [{ kind: "page", number: 1, blocks }];
  const metadata = { ...pageMetadata(root), pages: 1 };
  return reading.document({ metadata, outline: headingOutline(pages), pages, notes });
}

/**
 * Reads what a web page says about itself and its headings.
 * @param bytes - The file
 * @param options - Size limit
 * @returns {Inspection} Metadata and table of contents
 */
export function inspect(bytes: Uint8Array, options?: InspectOptions): Inspection {
  const reading = new Reading("html", "page", options);
  const root = parsePage(bytes, reading);
  const { blocks } = contentOf(root, new Reading("html", "page", options));
  const outline = headingOutline([{ kind: "page", number: 1, blocks }]);
  return reading.inspection({ ...pageMetadata(root), pages: 1 }, outline);
}
