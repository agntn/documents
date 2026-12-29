/** Turns one `x:c` into what the cell shows. */
import type { Budget } from "../../bytes.ts";
import { InlineBuilder } from "../../inline.ts";
import type { LossLog } from "../../losses.ts";
import type { Inline } from "../../model.ts";
import { outsideHref } from "../../walk.ts";
import { child, textOf, type XmlElement } from "../../xml.ts";
import { addLines, richText, shown, unescaped } from "./strings.ts";
import type { Styles } from "./styles.ts";

/** What the cells of a sheet share. */
export interface CellSource {
  readonly strings: readonly (readonly Inline[])[];
  readonly styles: Styles;
  readonly date1904: boolean;
  readonly losses: LossLog;
  /** Pays for the text the cells copy out of their formats. */
  readonly budget: Budget;
  /** Number of the sheet. */
  readonly page: number;
}

/** `HYPERLINK("url","text")` with the parts written out as strings, `""` for a quote. */
const HYPERLINK =
  /^\s*HYPERLINK\(\s*"([^"]*(?:""[^"]*)*)"\s*(?:,\s*"([^"]*(?:""[^"]*)*)"\s*)?[,)]/iu;
/** Excel's limit on a formula. A longer one is not parsed, or its quotes would fill the stack. */
const MAX_FORMULA = 8192;

const DAY_MILLISECONDS = 86_400_000;
/** Text short enough to copy into every cell without counting. */
const FREE_TEXT = 64;
/** Runs a shared string may have before its reuse counts, and what each counts for. */
const MANY_RUNS = 64;
const RUN_BYTES = 16;

function textContent(text: string): readonly Inline[] {
  const line = new InlineBuilder();
  addLines(line, unescaped(text));
  return shown(line);
}

function parseTimestamp(iso: string, start: string): number {
  const [, date, time] =
    /^(\d{4}-\d{2}-\d{2})?(?:T?(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?Z?$/u.exec(iso) ?? [];
  if (!date) return time ? Date.parse(`${start}T${time}Z`) : Number.NaN;
  // Date.parse quietly moves April 31 into May.
  const day = Number(date.slice(-2));
  if (day > 28 && new Date(date).getUTCDate() !== day) return Number.NaN;
  return Date.parse(`${date}T${time ?? "00:00"}Z`);
}

function serialOf(iso: string, date1904: boolean): number | undefined {
  const start = date1904 ? "1904-01-01" : "1899-12-30";
  const at = parseTimestamp(iso, start);
  if (Number.isNaN(at)) return undefined;
  const serial = (at - Date.parse(`${start}T00:00Z`)) / DAY_MILLISECONDS;
  // Counting from December 30 puts January 1 at 2. Excel's extra day comes after February 28.
  return !date1904 && serial >= 2 && serial < 61 ? serial - 1 : serial;
}

function dateContent(value: string, style: number, source: CellSource): readonly Inline[] {
  if (source.styles.general(style)) {
    return textContent(value.replace("T", " ").replace(/ 00:00(?::00(?:\.0+)?)?Z?$/u, ""));
  }
  const serial = serialOf(value.trim(), source.date1904);
  return serial === undefined ? textContent(value) : numberContent(String(serial), style, source);
}

function numberContent(value: string, style: number, source: CellSource): readonly Inline[] {
  const number = Number(value);
  if (!Number.isFinite(number)) return textContent(value);
  const text = source.styles.formatter(style)(number).trim();
  charge(text.length, source);
  if (text !== "") return [{ type: "text", text }];
  source.losses.add("hidden-text", { page: source.page });
  return [];
}

function charge(length: number, { budget }: CellSource): void {
  if (length > FREE_TEXT) budget.spend(length);
}

function formattedText(
  content: readonly Inline[],
  style: number,
  source: CellSource,
): readonly Inline[] {
  const pieces = content.length === 0 ? undefined : source.styles.text(style);
  if (!pieces) return content;
  const own = content.reduce(
    (sum, part) => sum + 1 + (part.type === "text" ? part.text.length : 0),
    0,
  );
  charge(
    pieces.reduce((sum, piece) => sum + (piece?.length ?? own), 0),
    source,
  );
  const line = new InlineBuilder();
  for (const piece of pieces) {
    if (piece !== undefined) addLines(line, piece);
    else for (const part of content) line.push(part);
  }
  const text = shown(line);
  if (text.length === 0) source.losses.add("hidden-text", { page: source.page });
  return text;
}

function sharedContent(value: string, source: CellSource): readonly Inline[] {
  const content = source.strings[Number(value)];
  if (!content)
    source.losses.add("damaged", { page: source.page, detail: "missing shared string" });
  /** A string of many runs is walked again for every cell that shows it, so each use counts. */
  if (content && content.length > MANY_RUNS) source.budget.spend(content.length * RUN_BYTES);
  return content ?? [];
}

type Reader = (value: string, style: number, source: CellSource) => readonly Inline[];

/** How each `t` of a cell reads its value. A number has none. */
const TYPES: Readonly<Record<string, Reader>> = {
  s: (value, style, source) => formattedText(sharedContent(value, source), style, source),
  str: (value, style, source) => formattedText(textContent(value), style, source),
  e: textContent,
  b: (value) => textContent(/^\s*(?:1|true)\s*$/u.test(value) ? "TRUE" : "FALSE"),
  d: dateContent,
};

function valueContent(cell: XmlElement, value: string, source: CellSource): readonly Inline[] {
  const { t: type = "n", s = "0" } = cell.attributes;
  const read = Object.hasOwn(TYPES, type) ? TYPES[type]! : numberContent;
  return value === "" ? [] : read(value, Number(s), source);
}

function linked(
  content: readonly Inline[],
  target: string,
  { losses, page }: CellSource,
): readonly Inline[] {
  const href = outsideHref(target.replaceAll('""', '"'));
  if (href === undefined) losses.add("internal-link", { page });
  return href === undefined || content.length === 0 ? content : [{ type: "link", href, content }];
}

function hyperlinkOf(formula: string): readonly (string | undefined)[] {
  return formula.length <= MAX_FORMULA ? (HYPERLINK.exec(formula) ?? []) : [];
}

function unsaved(formula: string, source: CellSource): readonly Inline[] {
  const [, target, label] = hyperlinkOf(formula);
  if (target !== undefined) {
    return linked(textContent((label ?? target).replaceAll('""', '"')), target, source);
  }
  source.losses.add("formula", { page: source.page });
  return formula === "" ? [] : textContent(`=${formula}`);
}

function savedValue(cell: XmlElement): string | undefined {
  const value = child(cell, "x:v");
  if (!value) return undefined;
  const text = textOf(value);
  return text === "" && cell.attributes["t"] !== "str" ? undefined : text;
}

function formulaContent(cell: XmlElement, value: string, source: CellSource): readonly Inline[] {
  const content = valueContent(cell, value, source);
  const formula = textOf(child(cell, "x:f"));
  const [, target] = hyperlinkOf(formula);
  if (target !== undefined) return linked(content, target, source);
  if (/^\s*HYPERLINK\(/iu.test(formula)) {
    source.losses.add("link-target", { page: source.page });
  }
  return content;
}

/**
 * Reads what a cell shows.
 * @param cell - `x:c`
 * @param source - Strings, styles and losses of the workbook
 * @returns {readonly Inline[]} Empty for a cell with nothing to show
 */
export function cellContent(cell: XmlElement, source: CellSource): readonly Inline[] {
  if (Object.hasOwn(cell.attributes, "vm")) {
    source.losses.add("object", { page: source.page, detail: "rich value in a cell" });
  }
  if (cell.attributes["t"] === "inlineStr") {
    return formattedText(richText(child(cell, "x:is")), Number(cell.attributes["s"] ?? 0), source);
  }
  const value = savedValue(cell);
  if (value !== undefined) return formulaContent(cell, value, source);
  const formula = child(cell, "x:f");
  return formula ? unsaved(textOf(formula), source) : [];
}
