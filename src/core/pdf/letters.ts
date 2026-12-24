/** Works on the finished characters of a page: white text, underscores and replaced text. */
import type { Char } from "./content.ts";
import { type Box, contains } from "./geometry.ts";

/** A white character, which only shows on something dark. */
export interface WhiteChar {
  readonly char: Char;
  /** Its position among the characters of the page. */
  readonly at: number;
  /** How many areas were painted before it. */
  readonly areas: number;
}

/** White characters nobody can see. */
export interface Unseen {
  readonly chars: ReadonlySet<Char>;
  /** Passages they make up. */
  readonly passages: number;
}

/**
 * Finds white characters with nothing dark below them.
 * @param white - White characters in the order drawn
 * @param areas - What was painted, in the order painted
 * @returns {Unseen} The ones without a background
 */
export function unseenWhite(white: readonly WhiteChar[], areas: readonly Box[]): Unseen {
  const unseen = new Set<Char>();
  let passages = 0;
  let last = -9;
  for (const { char, at, areas: below } of white) {
    const [x, y] = [char.x + char.width / 2, char.y - char.size * 0.3];
    let index = 0;
    while (index < below && !contains(areas[index]!, x, y)) index++;
    if (index < below) continue;
    unseen.add(char);
    /** A space between two words doesn't start another passage. */
    if (at > last + 3) passages++;
    last = at;
  }
  return { chars: unseen, passages };
}

/**
 * Puts one text where several characters were drawn, such as the parts of an Arabic letter.
 * @param drawn - At least one character
 * @param text - What the file says they are
 * @returns {Char} One character as wide as all of them on its line
 */
export function asOne(drawn: readonly Char[], text: string): Char {
  const main = drawn.reduce((widest, char) => (char.width > widest.width ? char : widest));
  if (main.turn !== 0) return { ...drawn[0]!, text };
  const line = drawn.filter((char) => Math.abs(char.y - main.y) < main.size);
  const x = line.reduce((least, char) => Math.min(least, char.x), Infinity);
  const end = line.reduce((most, char) => Math.max(most, char.x + char.width), -Infinity);
  return { ...main, text, x, width: end - x };
}

/**
 * Reads short lines on the baseline as underscores, which TeX draws instead of setting them.
 * @param chars - Characters of the page
 * @param dashes - Short horizontal lines
 * @returns {readonly Char[]} With an underscore behind every letter such a line continues
 */
export function withUnderscores(chars: readonly Char[], dashes: readonly Box[]): readonly Char[] {
  if (dashes.length === 0) return chars;
  const rows = new Map<number, Char[]>();
  for (const char of chars) {
    if (char.turn !== 0 || char.text.trim() === "") continue;
    const row = rows.get(Math.round(char.y)) ?? [];
    rows.set(Math.round(char.y), row);
    row.push(char);
  }
  const added = new Map<Char, Box>();
  for (const dash of dashes) {
    const y = Math.round(dash.y0);
    const near = [y - 2, y - 1, y, y + 1].flatMap((one) => rows.get(one) ?? []);
    const letter = near.find((char) => isUnderscore(dash, char));
    if (letter) added.set(letter, dash);
  }
  return chars.flatMap((char) => {
    const dash = added.get(char);
    return dash ? [char, { ...char, text: "_", x: dash.x0, width: dash.x1 - dash.x0 }] : [char];
  });
}

/**
 * Tells whether a line starts where a letter ends, on its baseline and as wide as an underscore.
 * @param dash - The line
 * @param letter - The letter
 * @returns {boolean} Whether the line continues it
 */
function isUnderscore(dash: Box, letter: Char): boolean {
  const { x, y, width, size } = letter;
  const wide = dash.x1 - dash.x0;
  if (wide < 0.2 * size || wide > 0.6 * size) return false;
  if (Math.abs(dash.x0 - x - width) > 0.2 * size) return false;
  return dash.y0 > y - 0.05 * size && dash.y0 < y + 0.25 * size;
}
