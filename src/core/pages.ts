import { InvalidOptionError } from "./errors.ts";
import type { PageKind } from "./model.ts";

/**
 * Picks the pages a caller asked for.
 * @param option - Such as `3`, `1-3,7` or `5-`. All pages when left out
 * @param total - How many the document has
 * @param kind - What the format calls them, for the message
 * @returns {(page: number) => boolean} Whether a page, counted from 1, is wanted
 * @throws {InvalidOptionError} When the option doesn't read, or starts past the last page
 */
export function pagePicker(
  option: string | undefined,
  total: number,
  kind: PageKind = "page",
): (page: number) => boolean {
  if (option === undefined || option.trim() === "") return () => true;
  const ranges = option.split(",").map((part) => {
    const [from, to] = readRange(part);
    if (from > total) {
      const has = `the document has ${total} ${kind}${total === 1 ? "" : "s"}`;
      throw new InvalidOptionError("pages", `there is no ${kind} ${from}, ${has}`);
    }
    return { from, to };
  });
  return (page) => ranges.some(({ from, to }) => page >= from && page <= to);
}

/**
 * Reads one part of the option.
 * @param part - `3`, `1-3` or `5-`
 * @returns {readonly [number, number]} First and last page, `Infinity` for an open end
 */
function readRange(part: string): readonly [number, number] {
  if (!/^\s*0*[1-9]\d{0,8}\s*(?:-\s*(?:\d{1,9}\s*)?)?$/u.test(part)) {
    const quoted = JSON.stringify(part.trim());
    throw new InvalidOptionError("pages", `${quoted} is no page or range, write 3, 1-3,7 or 5-`);
  }
  const sides = part.split("-").map((side) => (side.trim() === "" ? Infinity : Number(side)));
  const [from = 1, to = from] = sides;
  if (to < from) throw new InvalidOptionError("pages", `${part.trim()} runs backwards`);
  return [from, to];
}
