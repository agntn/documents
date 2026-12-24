/** Bullets and numbers: what a list style gives each level, and how PowerPoint counts. */
import type { ListPlace } from "../../arrange.ts";
import { child, type XmlElement } from "../../xml.ts";

/** What stands in front of a paragraph. */
export type Bullet =
  | { readonly kind: "none" }
  | { readonly kind: "symbol" }
  | { readonly kind: "number"; readonly type: string; readonly startAt: number };

/** The bullet of each of the nine levels, where the style names one. */
export type ListStyle = readonly (Bullet | undefined)[];

/** Deepest paragraph level PowerPoint has, counted from 0. */
const MAX_LEVEL = 8;

/** Highest `startAt` the schema allows. */
const MAX_START = 32_767;

/** Highest number a roman numeral writes. */
const MAX_ROMAN = 3999;

/** Highest number letters write, `zzzzzzzzzz` and beyond falls back to digits. */
const MAX_LETTERS = 260;

const ROMAN: readonly (readonly [number, string])[] = [
  [1000, "m"],
  [900, "cm"],
  [500, "d"],
  [400, "cd"],
  [100, "c"],
  [90, "xc"],
  [50, "l"],
  [40, "xl"],
  [10, "x"],
  [9, "ix"],
  [5, "v"],
  [4, "iv"],
  [1, "i"],
];

const SUFFIXES: Readonly<Record<string, readonly [string, string]>> = {
  Period: ["", "."],
  ParenR: ["", ")"],
  ParenBoth: ["(", ")"],
  Plain: ["", ""],
};

/**
 * Reads the level of a paragraph.
 * @param properties - `a:pPr`
 * @returns {number} 0 to 8
 */
export function levelOf(properties: XmlElement | undefined): number {
  const level = Math.trunc(Number(properties?.attributes["lvl"] ?? 0));
  return level > 0 ? Math.min(level, MAX_LEVEL) : 0;
}

function numberOf(node: XmlElement): Bullet {
  const startAt = Math.trunc(Number(node.attributes["startAt"] ?? 1));
  return {
    kind: "number",
    type: node.attributes["type"] ?? "arabicPeriod",
    startAt: startAt >= 1 ? Math.min(startAt, MAX_START) : 1,
  };
}

/**
 * Reads what paragraph properties say about the bullet.
 * @param properties - `a:pPr` or a level of a list style
 * @returns {Bullet | undefined} Nothing when it is inherited
 */
export function bulletOf(properties: XmlElement | undefined): Bullet | undefined {
  if (child(properties, "a:buNone")) return { kind: "none" };
  const auto = child(properties, "a:buAutoNum");
  if (auto) return numberOf(auto);
  const symbol = child(properties, "a:buChar") ?? child(properties, "a:buBlip");
  return symbol && { kind: "symbol" };
}

/**
 * Reads the bullets of a list style.
 * @param style - `a:lstStyle`, a master text style or `p:defaultTextStyle`
 * @returns {ListStyle} One entry per level
 */
export function listStyleOf(style: XmlElement | undefined): ListStyle {
  const all = bulletOf(child(style, "a:defPPr"));
  return Array.from(
    { length: MAX_LEVEL + 1 },
    (_, level) => bulletOf(child(style, `a:lvl${level + 1}pPr`)) ?? all,
  );
}

function letters(number: number): string {
  const letter = String.fromCodePoint(97 + ((number - 1) % 26));
  return letter.repeat(Math.floor((number - 1) / 26) + 1);
}

function roman(number: number): string {
  let rest = number;
  let written = "";
  for (const [value, sign] of ROMAN) {
    while (rest >= value) {
      written += sign;
      rest -= value;
    }
  }
  return written;
}

function digitsOf(style: string, number: number): string {
  if (style.startsWith("alpha") && number <= MAX_LETTERS) return letters(number);
  if (style.startsWith("roman") && number <= MAX_ROMAN) return roman(number);
  return String(number);
}

/* The circled digits of Unicode stop at twenty. */
function circled(number: number): string | undefined {
  return number <= 20 ? String.fromCodePoint(0x245f + number) : undefined;
}

/**
 * Writes what a numbering type shows when that isn't a plain number.
 * @param type - `ST_TextAutonumberScheme`, such as `alphaLcParenR`
 * @param number - The count
 * @returns {string | undefined} Such as `b)`, nothing for `2.` and `2)`
 */
export function labelOf(type: string, number: number): string | undefined {
  if (type.startsWith("circleNum")) return circled(number);
  const match = /^(alphaLc|alphaUc|romanLc|romanUc|arabic)(Period|ParenR|ParenBoth|Plain)$/u.exec(
    type,
  );
  if (!match) return undefined;
  const [, style = "", suffix = ""] = match;
  if (style === "arabic" && suffix !== "ParenBoth") return undefined;
  const digits = digitsOf(style, number);
  const [before, after] = SUFFIXES[suffix] ?? ["", ""];
  return `${before}${style.endsWith("Uc") ? digits.toUpperCase() : digits}${after}`;
}

/** Counts numbered paragraphs level by level through one text body. */
export class Numbering {
  readonly #counts = new Map<number, { readonly key: string; value: number }>();

  /**
   * Places the next paragraph that shows text.
   * @param level - Its level
   * @param bullet - What stands in front of it
   * @returns {ListPlace | undefined} Where it stands in a list, nothing without a bullet
   */
  place(level: number, bullet: Bullet | undefined): ListPlace | undefined {
    for (const known of this.#counts.keys()) if (known > level) this.#counts.delete(known);
    if (bullet?.kind !== "number") {
      this.#counts.delete(level);
      return bullet?.kind === "symbol" ? { level, ordered: false } : undefined;
    }
    const number = this.#count(level, bullet);
    const label = labelOf(bullet.type, number);
    return {
      level,
      ordered: true,
      number,
      key: bullet.type,
      ...(label !== undefined && { label }),
    };
  }

  #count(level: number, { type, startAt }: Extract<Bullet, { kind: "number" }>): number {
    const key = `${type} ${startAt}`;
    const count = this.#counts.get(level);
    if (count?.key === key) return ++count.value;
    this.#counts.set(level, { key, value: startAt });
    return startAt;
  }
}
