/** The numbers in front of list items and headings, counted the way LibreOffice counts them. */
import { elements, type XmlElement } from "../xml.ts";
import { countOf } from "./package.ts";

/** Levels a list can have. ODF allows ten. */
const MAX_LEVELS = 10;
/** Largest start value taken from a file. */
const MAX_START = 1_000_000_000;
/** Characters around a number, taken at most, since every item repeats them. */
const MAX_AFFIX = 200;

/** Levels of each list style by number, so a long style isn't searched for every item. */
const LEVELS = new WeakMap<XmlElement, ReadonlyMap<number, XmlElement>>();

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

function roman(value: number): string {
  if (value > 3999) return String(value);
  let rest = value;
  let text = "";
  for (const [step, letters] of ROMAN) {
    for (; rest >= step; rest -= step) text += letters;
  }
  return text;
}

function letters(value: number, level: XmlElement | undefined): string {
  if (level?.attributes["style:num-letter-sync"] === "true") {
    const times = Math.min(Math.floor((value - 1) / 26) + 1, 20);
    return String.fromCodePoint(97 + ((value - 1) % 26)).repeat(times);
  }
  let text = "";
  for (let rest = value; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    text = String.fromCodePoint(97 + ((rest - 1) % 26)) + text;
  }
  return text;
}

function numeral(value: number, level: XmlElement | undefined): string {
  const format = level?.attributes["style:num-format"] ?? "";
  if (format === "" || value < 0) return "";
  const kind = format.toLowerCase();
  if (kind !== "a" && kind !== "i") return String(value);
  /** Letters and romans have no zero, which leaves both of these empty. */
  const text = kind === "a" ? letters(value, level) : roman(value);
  return format === kind ? text : text.toUpperCase();
}

function affix(level: XmlElement, name: string): string | undefined {
  return level.attributes[name]?.slice(0, MAX_AFFIX);
}

/**
 * Finds how one level of a list or of the outline looks.
 * @param list - `text:list-style` or `text:outline-style`
 * @param level - 0 for the outermost
 * @returns {XmlElement | undefined} The level definition
 */
export function levelOf(list: XmlElement | undefined, level: number): XmlElement | undefined {
  if (!list) return undefined;
  let levels = LEVELS.get(list);
  if (!levels) {
    levels = new Map(elements(list).map((node) => [Number(node.attributes["text:level"]), node]));
    LEVELS.set(list, levels);
  }
  return levels.get(level + 1);
}

export function startOf(level: XmlElement | undefined): number {
  const value = Number(level?.attributes["text:start-value"] ?? 1);
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_START ? value : 1;
}

/**
 * Tells whether a level counts, as opposed to a bullet.
 * @param level - The level definition
 * @returns {boolean} True for numbers, letters and romans
 */
export function isNumbered(level: XmlElement | undefined): boolean {
  const numbered =
    level?.name === "text:list-level-style-number" || level?.name === "text:outline-level-style";
  return numbered && (level.attributes["style:num-format"] ?? "") !== "";
}

/**
 * Writes what stands in front of an item or a heading.
 * @param list - `text:list-style` or `text:outline-style`
 * @param counters - Numbers of this level and the ones above
 * @returns {string} Such as `2.`, `(c)` or `1.3`, empty for a level without a number
 */
export function markerOf(list: XmlElement | undefined, counters: readonly number[]): string {
  const at = counters.length - 1;
  const level = levelOf(list, at);
  if (!level || level.name.endsWith("-bullet") || level.name.endsWith("-image")) return "";
  const shownAt = (k: number): string => {
    const own = levelOf(list, k);
    return numeral(counters[k] ?? startOf(own), own);
  };
  const pattern = affix(level, "loext:num-list-format");
  if (pattern !== undefined) {
    return pattern.replaceAll(/%(\d{1,2})%/gu, (_, digit: string) => shownAt(Number(digit) - 1));
  }
  const shown = countOf(level.attributes["text:display-levels"], MAX_LEVELS);
  const numbers: string[] = [];
  for (let k = Math.max(0, at - shown + 1); k <= at; k++) numbers.push(shownAt(k));
  const [prefix, suffix] = [affix(level, "style:num-prefix"), affix(level, "style:num-suffix")];
  return [prefix, numbers.filter((text) => text !== "").join("."), suffix].join("");
}

/** How a level gets its next number. */
interface Step {
  /** Number to start from, when the file sets one. */
  readonly restart?: string;
  /** Number the level starts at. */
  readonly first: number;
}

/** The numbers of the levels of one list. */
export class Counters {
  readonly #values: number[];

  constructor(values: readonly number[] = []) {
    this.#values = [...values];
  }

  get values(): readonly number[] {
    return this.#values;
  }

  /**
   * Takes the next number of a level and resets the deeper ones.
   * @param level - 0 for the outermost
   * @param step - Restart and first number
   * @returns {number} The number of this item
   */
  advance(level: number, step: Step): number {
    const { restart, first } = step;
    const before = this.#values[level];
    const next = before === undefined ? first : before + 1;
    const given = Number(restart);
    const valid =
      restart !== undefined && Number.isSafeInteger(given) && given >= 0 && given <= MAX_START;
    const value = valid ? given : next;
    this.#values.length = level;
    this.#values[level] = value;
    return value;
  }

  /**
   * Starts a level and the deeper ones over.
   * @param level - 0 for the outermost
   */
  reset(level: number): void {
    if (this.#values.length > level) this.#values.length = level;
  }

  /**
   * Gives the levels above one that never counted their start number.
   * @param level - 0 for the outermost
   * @param list - List or outline style
   */
  fill(level: number, list: XmlElement | undefined): void {
    for (let k = 0; k < level; k++) this.#values[k] ??= startOf(levelOf(list, k));
  }
}

/** Counts list items and headings over a whole document. */
export class Numbering {
  readonly #byId = new Map<string, Counters>();
  readonly #byStyle = new Map<string, Counters>();
  readonly #outline = new Counters();

  /**
   * Starts the counters of a top-level list, going on with an earlier list when the file says so.
   * @param list - `text:list`
   * @param style - Name of its list style
   * @returns {Counters} Counters the list advances
   */
  open(list: XmlElement, style: string): Counters {
    const from = list.attributes["text:continue-list"];
    const continued =
      list.attributes["text:continue-numbering"] === "true" ? this.#byStyle.get(style) : undefined;
    const earlier = (from === undefined ? undefined : this.#byId.get(from)) ?? continued;
    const counters = new Counters(earlier?.values);
    this.#byStyle.set(style, counters);
    const id = list.attributes["xml:id"];
    if (id !== undefined) this.#byId.set(id, counters);
    return counters;
  }

  /**
   * Numbers one heading by the outline style.
   * @param heading - `text:h`
   * @param level - 0 for level 1
   * @param outline - `text:outline-style`
   * @returns {string} What goes in front of it, empty when headings carry no number
   */
  heading(heading: XmlElement, level: number, outline: XmlElement | undefined): string {
    const at = Math.min(level, MAX_LEVELS - 1);
    if (heading.attributes["text:is-list-header"] === "true") return "";
    this.#outline.fill(at, outline);
    const restart = heading.attributes["text:start-value"];
    this.#outline.advance(at, {
      ...(restart !== undefined && { restart }),
      first: startOf(levelOf(outline, at)),
    });
    return markerOf(outline, this.#outline.values);
  }
}
