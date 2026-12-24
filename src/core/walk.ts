/** Walks over a finished document, whatever format it came from. */
import { plainText } from "./inline.ts";
import type { Block, Inline, OutlineEntry, Page } from "./model.ts";

/**
 * Lists every part of every line, links and table cells included.
 * @param blocks - The blocks
 * @yields {Inline} In reading order
 */
export function* inlinesOf(blocks: readonly Block[]): Generator<Inline, void> {
  for (const block of blocks) {
    if (block.type === "paragraph" || block.type === "heading") yield* insideLinks(block.content);
    else yield* inlinesOf(childBlocks(block));
    if (block.type === "table" && block.caption) yield* insideLinks(block.caption);
  }
}

/**
 * Lists every part of a line, the text of links included.
 * @param content - The line
 * @yields {Inline} In reading order
 */
export function* insideLinks(content: readonly Inline[]): Generator<Inline, void> {
  for (const part of content) {
    yield part;
    if (part.type === "link") yield* insideLinks(part.content);
  }
}

/**
 * Lists the blocks one block holds.
 * @param block - A list, a table or a quote. Anything else holds none
 * @returns {readonly Block[]} In reading order
 */
export function childBlocks(block: Block): readonly Block[] {
  switch (block.type) {
    case "list":
      return block.items.flatMap((item) => item.blocks);
    case "table":
      return block.rows.flatMap((row) => row.cells.flatMap((cell) => cell.blocks));
    case "quote":
      return block.blocks;
    default:
      return [];
  }
}

/**
 * Builds a table of contents from the headings.
 * @param pages - The pages
 * @returns {OutlineEntry[]} One entry per heading that has text
 */
export function headingOutline(pages: readonly Page[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const visit = (blocks: readonly Block[], page: number): void => {
    for (const block of blocks) {
      if (block.type !== "heading") {
        visit(childBlocks(block), page);
        continue;
      }
      const title = plainText(block.content).replaceAll(/\s+/gu, " ").trim();
      if (title !== "") entries.push({ title, level: block.level, page });
    }
  };
  for (const page of pages) visit(page.blocks, page.number);
  return entries;
}

/**
 * Takes the target of a link that leads out of the document.
 * @param href - Target as the file has it
 * @returns {string | undefined} The target, or nothing for an anchor or a script
 */
export function outsideHref(href: string | undefined): string | undefined {
  const target = href?.trim() ?? "";
  if (target === "" || target.startsWith("#")) return undefined;
  const scheme = target.replaceAll(/[\p{Cc}\p{Cf}\s]/gu, "").toLowerCase();
  return /^(?:javascript|vbscript|data):/u.test(scheme) ? undefined : target;
}
