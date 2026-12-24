/** What `table:formula` tells beyond the value it gave. */

const HYPERLINK = /^(?:[a-z]+:)?=?\s*HYPERLINK\(\s*/iu;
const SEPARATOR = /\s*;\s*/uy;

interface Quoted {
  readonly text: string;
  /** Where the string ends in the formula. */
  readonly end: number;
}

/** A link a formula makes, with the parts it writes out as strings. */
export interface Hyperlink {
  /** Absent when the target is computed, such as from a cell. */
  readonly target?: string;
  readonly label?: string;
}

/**
 * Reads a string literal by hand, since a regex for it runs out of stack on a long one.
 * @param formula - The formula
 * @param at - Where the string may start
 * @returns {Quoted | undefined} Nothing when no string stands there
 */
function quoted(formula: string, at: number): Quoted | undefined {
  if (formula[at] !== '"') return undefined;
  let text = "";
  for (let from = at + 1; ; from = formula.indexOf('"', from) + 2) {
    const end = formula.indexOf('"', from);
    if (end === -1) return undefined;
    text += formula.slice(from, end);
    if (formula[end + 1] !== '"') return { text, end: end + 1 };
    text += '"';
  }
}

/**
 * Reads `HYPERLINK("url";"text")`.
 * @param formula - Such as `of:=HYPERLINK("https://e.com";"go")`
 * @returns {Hyperlink | undefined} Nothing for any other formula
 */
export function hyperlinkOf(formula: string): Hyperlink | undefined {
  const head = HYPERLINK.exec(formula)?.[0];
  if (head === undefined) return undefined;
  const target = quoted(formula, head.length);
  if (!target) return {};
  SEPARATOR.lastIndex = target.end;
  const label = SEPARATOR.test(formula) ? quoted(formula, SEPARATOR.lastIndex) : undefined;
  return { target: target.text, ...(label && { label: label.text }) };
}

/**
 * Writes a formula the way a spreadsheet shows it.
 * @param formula - `table:formula`, such as `of:=SUM([.A1:.A3])`
 * @returns {string} Such as `=SUM(A1:A3)`
 */
export function formulaText(formula: string): string {
  return formula
    .replace(/^[a-z]+:(?==)/u, "")
    .replaceAll(/\[([^\]["]*)\]/gu, (whole, reference: string) =>
      reference.includes(".") ? reference.replaceAll(/(^|:)\./gu, "$1") : whole,
    );
}
