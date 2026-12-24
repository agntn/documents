/** Reads cell text: shared strings and inline strings, with the marks of their runs. */
import type { Budget } from "../../bytes.ts";
import { InlineBuilder, isBlank, trimInlines } from "../../inline.ts";
import type { Inline, Mark } from "../../model.ts";
import { child, elements, textOf, type XmlElement, type XmlReader } from "../../xml.ts";

/** `vertAlign` values that are marks. */
const ALIGNS: Readonly<Record<string, Mark>> = {
  superscript: "superscript",
  subscript: "subscript",
};

/** Run properties that switch a mark on. */
const TOGGLES: Readonly<Record<string, Mark>> = {
  "x:b": "bold",
  "x:i": "italic",
  "x:u": "underline",
  "x:strike": "strike",
};

/**
 * Turns Excel's `_x000D_` escapes back into characters, then drops control characters.
 * @param text - Characters from the file
 * @returns {string} What the cell holds, lines ended with `\n`
 */
export function unescaped(text: string): string {
  const plain = text.includes("_x")
    ? text.replaceAll(/_x([0-9A-Fa-f]{4})_/gu, (_, hex: string) =>
        String.fromCodePoint(Number.parseInt(hex, 16)),
      )
    : text;
  return plain.replaceAll(/[^\P{Cc}\t\n]/gu, "");
}

function marksOf(properties: XmlElement | undefined): Mark[] {
  return elements(properties).flatMap(({ name, attributes }) => {
    const value = attributes["val"] ?? "";
    if (name === "x:vertAlign") return Object.hasOwn(ALIGNS, value) ? [ALIGNS[value]!] : [];
    const off = value === "0" || value === "false" || value === "none";
    return Object.hasOwn(TOGGLES, name) && !off ? [TOGGLES[name]!] : [];
  });
}

/**
 * Adds text to a line, each line end as a break.
 * @param line - The line being built
 * @param text - Characters, escapes already read
 * @param marks - Marks of the run
 */
export function addLines(line: InlineBuilder, text: string, marks: readonly Mark[] = []): void {
  text.split("\n").forEach((part, at) => {
    if (at > 0) line.push({ type: "break" });
    line.text(part, marks);
  });
}

/**
 * Takes a line trimmed, or nothing when it shows nothing.
 * @param line - The line
 * @returns {readonly Inline[]} Empty for blank text
 */
export function shown(line: InlineBuilder): readonly Inline[] {
  const content = trimInlines(line.take());
  return isBlank(content) ? [] : content;
}

/**
 * Reads a string item: plain text or rich runs. Phonetic readings are left out.
 * @param node - `x:si`, `x:is` or a comment's `x:text`
 * @returns {readonly Inline[]} Empty for blank text
 */
export function richText(node: XmlElement | undefined): readonly Inline[] {
  const line = new InlineBuilder();
  for (const part of elements(node)) addPart(line, part);
  return shown(line);
}

function addPart(line: InlineBuilder, part: XmlElement): void {
  if (part.name === "x:t") addLines(line, unescaped(textOf(part)));
  else if (part.name === "x:r") {
    addLines(line, unescaped(textOf(child(part, "x:t"))), marksOf(child(part, "x:rPr")));
  }
}

function itemAt(reader: XmlReader, budget: Budget): readonly Inline[] {
  const line = new InlineBuilder();
  const { depth } = reader;
  while (reader.next() && reader.depth >= depth) {
    if (reader.kind === "open") addPart(line, reader.element(budget));
  }
  return shown(line);
}

/**
 * Reads the shared strings, one item at a time.
 * @param reader - The part, if the workbook has one
 * @param budget - What the read may still unpack to
 * @returns {(readonly Inline[])[]} By index
 */
export function sharedStrings(
  reader: XmlReader | undefined,
  budget: Budget,
): (readonly Inline[])[] {
  const strings: (readonly Inline[])[] = [];
  while (reader?.seek("x:si")) strings.push(itemAt(reader, budget));
  return strings;
}
