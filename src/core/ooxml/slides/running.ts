/** Text that repeats: footer placeholders, and what a layout or a master draws itself. */
import type { Block } from "../../model.ts";
import { isPageWords } from "../../page-words.ts";
import { child, elements, textOf, type XmlElement } from "../../xml.ts";
import type { SlideContext } from "./context.ts";
import { frameBlocks } from "./frames.ts";
import type { Sheet } from "./placeholders.ts";
import { proseBlocks } from "./text.ts";

/** A footer or header text, keyed by what it says apart from its fields. */
export interface Running {
  readonly key: string;
  readonly role: "header" | "footer";
  readonly blocks: readonly Block[];
}

function typedText(body: XmlElement | undefined): string {
  return elements(body, "a:p")
    .flatMap((paragraph) => elements(paragraph, "a:r"))
    .map((run) => textOf(child(run, "a:t")))
    .join("");
}

/* Such as `Slide <number>` or `Page <number> of 12`. */
function isNumbering(body: XmlElement | undefined): boolean {
  const numbered = elements(body, "a:p").some((paragraph) =>
    elements(paragraph, "a:fld").some((field) => field.attributes["type"] === "slidenum"),
  );
  return numbered && isPageWords(typedText(body));
}

/**
 * Reads the text of a shape that runs through the pages.
 * @param body - `p:txBody`
 * @param role - Where it belongs
 * @param context - Where it stands
 * @returns {Running[]} Nothing for page numbering, or punctuation around fields alone
 */
export function runningText(
  body: XmlElement | undefined,
  role: Running["role"],
  context: SlideContext,
): Running[] {
  const key = typedText(body);
  if (/^[\s\p{P}]*$/u.test(key) || isNumbering(body)) return [];
  return [{ key, role, blocks: proseBlocks(body, {}, context) }];
}

/* A field on a layout or a master only holds a stand-in such as `‹#›`. */
function withoutFields(body: XmlElement | undefined): XmlElement | undefined {
  if (!body) return undefined;
  const children = elements(body).map((paragraph) => ({
    ...paragraph,
    children: elements(paragraph).filter((node) => node.name !== "a:fld"),
  }));
  return { ...body, children };
}

function tableText(frame: XmlElement, role: Running["role"], context: SlideContext): Running[] {
  const blocks = frameBlocks(frame, context);
  const key = JSON.stringify(blocks);
  return blocks.length === 0 ? [] : [{ key, role, blocks }];
}

/**
 * Reads the text a layout or a master shows on its slides, in shapes and in tables.
 * @param sheet - Its shapes with text
 * @param context - Of a slide that shows it, with the sheet as its part
 * @returns {Running[]} Upper shapes as headers, lower ones as footers
 */
export function fixedText(sheet: Sheet, context: SlideContext): Running[] {
  return sheet.texts.flatMap(({ shape, role }) => {
    if (shape.name === "p:graphicFrame") return tableText(shape, role, context);
    const body = child(shape, "p:txBody");
    return isNumbering(body) ? [] : runningText(withoutFields(body), role, context);
  });
}
