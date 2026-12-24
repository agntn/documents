/** Reads Rich Text Format 1.9. */
import { arrange, type FlatBlock } from "../arrange.ts";
import { MalformedError } from "../errors.ts";
import {
  type Draft,
  Reading,
  type Inspection,
  type InspectOptions,
  type ReadOptions,
} from "../format.ts";
import type { Document, Page } from "../model.ts";
import { headingOutline } from "../walk.ts";
import { BodyDestination } from "./body.ts";
import { RtfContext } from "./context.ts";
import { Flow, type PageEntry } from "./flow.ts";
import { RtfParser } from "./parser.ts";
import { RtfTokenizer } from "./tokenizer.ts";

function openingBrace(bytes: Uint8Array): number {
  let at = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (at < bytes.length && [0x09, 0x0a, 0x0d, 0x20].includes(bytes[at]!)) at++;
  const magic = [0x7b, 0x5c, 0x72, 0x74, 0x66];
  if (!magic.every((byte, i) => bytes[at + i] === byte)) {
    throw new MalformedError("not an RTF file: it does not start with {\\rtf", { format: "rtf" });
  }
  return at + 1;
}

function pagesOf(entries: readonly PageEntry[], context: RtfContext): Page[] {
  const flat: FlatBlock[][] = [[]];
  for (const { page, block } of entries) {
    if (page > flat.length) context.hold(page - flat.length);
    while (flat.length < page) flat.push([]);
    flat[page - 1]!.push(block);
  }
  return flat.map((blocks, at) => ({ kind: "page", number: at + 1, blocks: arrange(blocks) }));
}

function parse(bytes: Uint8Array, reading: Reading): Draft {
  const start = openingBrace(bytes);
  reading.budget.spend(bytes.length);
  const context = new RtfContext(reading, bytes.length);
  const body = new BodyDestination(context, new Flow(context, { pager: context.pager }), bytes);
  const tokens = new RtfTokenizer(bytes);
  tokens.pos = start;
  if (new RtfParser(context, tokens, body).run()) reading.losses.add("damaged");
  const pages = pagesOf(body.flow.finish(), context);
  return {
    metadata: { ...context.about, pages: pages.length },
    outline: headingOutline(pages),
    pages,
    header: [...context.headers.values()].flat(),
    footer: [...context.footers.values()].flat(),
    notes: context.notes,
  };
}

/**
 * Reads an RTF file.
 * @param bytes - The file
 * @param options - Pages and size limit
 * @returns {Document} Its content and what got lost
 */
export function read(bytes: Uint8Array, options?: ReadOptions): Document {
  const reading = new Reading("rtf", "page", options);
  return reading.document(parse(bytes, reading));
}

/**
 * Reads what an RTF file says about itself and its headings.
 * @param bytes - The file
 * @param options - Size limit
 * @returns {Inspection} Metadata and table of contents
 */
export function inspect(bytes: Uint8Array, options?: InspectOptions): Inspection {
  const reading = new Reading("rtf", "page", options);
  const draft = parse(bytes, reading);
  return reading.inspection(draft.metadata, draft.outline);
}
