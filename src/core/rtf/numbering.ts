/** Word 97 list tables and `\pn` numbering: where a paragraph stands in a list, and its number. */
import type { ListPlace } from "../arrange.ts";
import type { OldNumbering, ParProps } from "./group.ts";

/** Deepest list level Word has. */
const LEVELS = 9;

/** `\levelnfc` of a bullet and of no number at all. */
const BULLET = 23;
const NONE = 255;

export interface LevelFormat {
  /** As `\levelnfc` counts formats. */
  readonly format: number;
  readonly start: number;
  /** `\leveltext`: its length, then characters, with 0 to 8 for the number of a level. */
  readonly template: string;
  /** Goes on counting when a level above moves on. */
  readonly keepCounting: boolean;
}

/** One entry of the list override table, the thing `\ls` points at. */
export interface ListOverride {
  readonly list: number | undefined;
  /** Level to number it restarts at. */
  readonly starts: ReadonlyMap<number, number>;
}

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

function roman(number: number): string {
  if (number < 1 || number > 3999) return `${number}`;
  let rest = number;
  let text = "";
  for (const [value, digits] of ROMAN) {
    for (; rest >= value; rest -= value) text += digits;
  }
  return text;
}

function letter(number: number): string {
  if (number < 1 || number > 26 * 8) return `${number}`;
  const at = (number - 1) % 26;
  return String.fromCodePoint(0x61 + at).repeat(Math.ceil(number / 26));
}

function ordinal(number: number): string {
  const tens = number % 100;
  const ending = tens > 3 && tens < 21 ? "th" : (["th", "st", "nd", "rd"][number % 10] ?? "th");
  return `${number}${ending}`;
}

const FORMATS: Readonly<Record<number, (number: number) => string>> = {
  1: (number) => roman(number).toUpperCase(),
  2: roman,
  3: (number) => letter(number).toUpperCase(),
  4: letter,
  5: ordinal,
  22: (number) => `${number}`.padStart(2, "0"),
};

function formatNumber(number: number, format: number): string {
  return Object.hasOwn(FORMATS, format) ? FORMATS[format]!(number) : `${number}`;
}

export function clampStart(number: number | undefined): number {
  return Math.min(Math.max(number ?? 1, 0), 1e9);
}

interface Marker {
  readonly ordered: boolean;
  /** The number it shows, when it shows a plain one. */
  readonly number: number | undefined;
}

const DECIMAL = /^\(?(?:\d{1,9}\.){0,9}(\d{1,9})[.):\]]?$/u;
const LETTERS = /^\(?(?:[a-z]{1,2}|[A-Z]{1,2}|[ivxlcdm]{1,15}|[IVXLCDM]{1,15})[.):\]]$/u;

function classify(shown: string, format: number | undefined): Marker {
  const decimal = DECIMAL.exec(shown);
  if (decimal) return { ordered: true, number: Number(decimal[1]) };
  const counted = format !== undefined && format !== BULLET && format !== NONE;
  const ordered = /\d/u.test(shown) || LETTERS.test(shown);
  return { ordered: ordered || (counted && /[\p{L}\p{N}]/u.test(shown)), number: undefined };
}

/** A list item and what stands in front of it. */
export interface Placed {
  readonly list: ListPlace;
  readonly shown: string;
}

interface Item {
  readonly key: string;
  readonly level: number;
  readonly format: number | undefined;
  /** What the file shows, `undefined` when it has no `\listtext`. */
  readonly marker: string | undefined;
  readonly start: number;
  readonly levels?: readonly LevelFormat[] | undefined;
}

export class Numbering {
  readonly lists = new Map<number, readonly LevelFormat[]>();
  readonly overrides = new Map<number, ListOverride>();
  readonly #counts = new Map<string, (number | undefined)[]>();
  /** Restarts of overrides already made. */
  readonly #restarted = new Set<string>();

  /**
   * Places a paragraph in its list and counts it.
   * @param paragraph - Its formatting
   * @param marker - Text of its `\listtext` or `\pntext`, if it has one
   * @returns {Placed | undefined} Nothing for a paragraph that is no list item
   */
  place(paragraph: Readonly<ParProps>, marker: string | undefined): Placed | undefined {
    if (marker === "") return undefined;
    const { ls, ilvl, pn } = paragraph;
    if (ls !== undefined && ls > 0) return this.#tabled(ls, ilvl, marker);
    if (pn) return this.#old(pn, marker);
    if (marker === undefined) return undefined;
    return this.#item({ key: "marker", level: 0, format: undefined, marker, start: 1 });
  }

  #tabled(ls: number, ilvl: number, marker: string | undefined): Placed | undefined {
    const override = this.overrides.get(ls);
    const list = override?.list;
    const levels = list === undefined ? undefined : this.lists.get(list);
    const level = Math.min(Math.max(ilvl, 0), LEVELS - 1);
    const key = list === undefined ? `ls${ls}` : `list${list}`;
    this.#restart(key, `${ls}:${level}`, override?.starts.get(level));
    const format = levels?.[level];
    return this.#item({
      key,
      level,
      format: format?.format,
      marker,
      start: format?.start ?? 1,
      levels,
    });
  }

  #restart(key: string, once: string, start: number | undefined): void {
    if (start === undefined || this.#restarted.has(once)) return;
    this.#restarted.add(once);
    this.#countsOf(key)[Number(once.slice(once.indexOf(":") + 1))] = start - 1;
  }

  #old(pn: Readonly<OldNumbering>, marker: string | undefined): Placed | undefined {
    if (pn.continued) return undefined;
    const format = pn.bullet ? BULLET : pn.format;
    const level = Math.min(Math.max(pn.level, 0), LEVELS - 1);
    const shown =
      marker ??
      (pn.bullet
        ? "\u2022"
        : `${pn.before}${formatNumber(this.#next("pn", level, pn.start), format)}${pn.after}`);
    return this.#item({ key: "pn", level, format, marker: shown, start: pn.start });
  }

  #countsOf(key: string): (number | undefined)[] {
    let counts = this.#counts.get(key);
    if (!counts) {
      counts = [];
      this.#counts.set(key, counts);
    }
    return counts;
  }

  #next(key: string, level: number, start: number): number {
    const last = this.#countsOf(key)[level];
    return last === undefined ? start : last + 1;
  }

  #advance(item: Item): number {
    const counts = this.#countsOf(item.key);
    const number = this.#next(item.key, item.level, item.start);
    counts[item.level] = number;
    for (let deeper = item.level + 1; deeper < counts.length; deeper++) {
      if (!item.levels?.[deeper]?.keepCounting) counts[deeper] = undefined;
    }
    return number;
  }

  #synthesize(item: Item): string {
    const format = item.levels?.[item.level];
    if (!format || format.format === BULLET) return "\u2022";
    const template = format.template.replace(/;$/u, "");
    const length = template.codePointAt(0) ?? 0;
    let shown = "";
    for (const part of template.slice(1, 1 + length)) shown += this.#placeholder(item, part);
    return shown.trim();
  }

  #placeholder({ key, levels }: Item, part: string): string {
    const code = part.codePointAt(0)!;
    if (code >= LEVELS) return part;
    const level = levels?.[code];
    if (!level) return "";
    return formatNumber(this.#countsOf(key)[code] ?? level.start, level.format);
  }

  #item(item: Item): Placed | undefined {
    const number = this.#advance(item);
    const shown = item.marker ?? this.#synthesize(item);
    if (shown === "") return undefined;
    const marker = classify(shown, item.format);
    const { level, key } = item;
    if (!marker.ordered) return { shown, list: { level, ordered: false, key } };
    if (marker.number !== undefined) this.#countsOf(key)[level] = marker.number;
    const plain = /^\d+[.)]$/u.test(shown);
    const list = { level, ordered: true, number: marker.number ?? number, key };
    return { shown, list: plain ? list : { ...list, label: shown } };
  }
}
