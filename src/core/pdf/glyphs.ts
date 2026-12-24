/** Turns glyph names into text, by the rules of the Adobe Glyph List. */
import { GLYPH_NAMES } from "./glyph-names.ts";
import { TEX_NAMES } from "./tex-names.ts";

let names: ReadonlyMap<string, string> | undefined;

function glyphNames(): ReadonlyMap<string, string> {
  const words = `${TEX_NAMES} ${GLYPH_NAMES}`.split(" ");
  const table = new Map<string, string>();
  for (let at = 0; at + 1 < words.length; at += 2) {
    const codes = words[at + 1]!.split("+").map((code) => Number.parseInt(code, 16));
    table.set(words[at]!, String.fromCodePoint(...codes));
  }
  return table;
}

/** What TeX adds to the name of a sign that comes in several sizes, as in `parenleftBig`. */
const SIZE = /(?:text|display|[bB]igg?\d*)$/u;

/**
 * Finds the text of a glyph name: `eacute`, `uni00E9`, `u1F600`, `f_f_i`, `a.sc`.
 * @param name - Without the slash
 * @returns {string | undefined} Nothing for a name that says nothing, such as `g42`
 */
export function glyphText(name: string): string | undefined {
  const [base = ""] = name.split(".", 1);
  if (base === "") return undefined;
  names ??= glyphNames();
  const whole = names.get(base) ?? names.get(base.replace(SIZE, ""));
  if (whole !== undefined) return whole;
  const parts = base.split("_").map((part) => partText(part, names!));
  return parts.includes(undefined) ? undefined : parts.join("");
}

function partText(part: string, table: ReadonlyMap<string, string>): string | undefined {
  const known = table.get(part);
  if (known !== undefined) return known;
  const units = /^uni((?:[0-9A-F]{4})+)$/u.exec(part)?.[1];
  if (units !== undefined) {
    return units.replaceAll(/.{4}/gu, (unit) => String.fromCodePoint(Number.parseInt(unit, 16)));
  }
  const point = Number.parseInt(/^u([0-9A-F]{4,6})$/u.exec(part)?.[1] ?? "", 16);
  if (point <= 0x10ffff) return String.fromCodePoint(point);
  return part.length > 1 ? table.get(part.toLowerCase()) : undefined;
}
