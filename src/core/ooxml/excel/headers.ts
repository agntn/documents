/** Reads the print header and footer of a sheet from their `&` codes. */
import { child, textOf, type XmlElement } from "../../xml.ts";

/** Excel takes 255 characters. Past this a header is noise. */
const MAX_CODE = 2000;
/** Stands for a page number, a date or a file name, which only a printout knows. */
const FIELD = "\uE000";
/** Stands for the sheet name. */
const SHEET = "\uE001";

/** Fonts, colors, sizes, then any single letter. */
const TOKEN = /&(?:"[^"]*"|K[0-9A-Fa-f]{6}|K\d\d[+-]\d{3}|\d+|[\s\S])|[^&]+|&/gu;
const FIELD_PHRASE = /(?:\bpage[^\S\n]*)?\uE000(?:[^\S\n]*(?:of|[/-])[^\S\n]*\uE000)*/giu;
const EDGE = /^[\s\p{Pd}|,/:]+|(?<![\s\p{Pd}|,/:])[\s\p{Pd}|,/:]+$/gu;

const CODES: Readonly<Record<string, string>> = {
  "&&": "&",
  "&P": FIELD,
  "&N": FIELD,
  "&D": FIELD,
  "&T": FIELD,
  "&F": FIELD,
  "&Z": FIELD,
  "&A": SHEET,
};

function areas(code: string): string[] {
  const texts: Record<string, string> = { "&L": "", "&C": "", "&R": "" };
  let area = "&C";
  for (const [token] of code.slice(0, MAX_CODE).matchAll(TOKEN)) {
    const upper = token.toUpperCase();
    if (Object.hasOwn(texts, upper)) area = upper;
    else texts[area] += plain(token);
  }
  return Object.values(texts);
}

function plain(token: string): string {
  if (!token.startsWith("&")) return token;
  return CODES[token.toUpperCase()] ?? "";
}

function cleaned(text: string, sheet: string): string {
  const kept = text.replaceAll(FIELD_PHRASE, "").replaceAll(FIELD, "");
  const words = kept.replaceAll(SHEET, "").replaceAll(/\b(?:page|of)\b/giu, "");
  if (!/[\p{L}\p{N}]/u.test(words)) return "";
  return kept
    .replaceAll(SHEET, sheet)
    .replaceAll(/[^\S\n]+/gu, " ")
    .replaceAll(EDGE, "");
}

/**
 * Reads the texts a sheet prints at the top and bottom of its pages.
 * @param node - `x:headerFooter`
 * @param sheet - Name of the sheet, for `&A`
 * @returns {{ header: string[]; footer: string[] }} Texts that say something
 */
export function headerTexts(
  node: XmlElement | undefined,
  sheet: string,
): { header: string[]; footer: string[] } {
  const { differentOddEven, differentFirst } = node?.attributes ?? {};
  const kinds = ["odd", ...(differentOddEven === "1" ? ["even"] : [])];
  if (differentFirst === "1") kinds.push("first");
  const texts = (part: string): string[] =>
    kinds
      .flatMap((kind) => areas(textOf(child(node, `x:${kind}${part}`))))
      .map((text) => cleaned(text, sheet))
      .filter((text) => text !== "");
  return { header: texts("Header"), footer: texts("Footer") };
}
