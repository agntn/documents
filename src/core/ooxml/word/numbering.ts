/** Word list numbering: the definitions, the counters and the marker each paragraph shows. */
import type { ListPlace } from "../../arrange.ts";
import { symbolCharacter } from "../../symbols.ts";
import { child, elements, type XmlElement } from "../../xml.ts";
import { onOff, type Styles } from "./styles.ts";

/** One level of a list definition. */
interface Level {
  readonly start: number;
  readonly format: string;
  readonly text: string;
  /** After which level it restarts, 0 for never, nothing for any level above. */
  readonly restart?: number;
  readonly legal: boolean;
  readonly style?: string;
  /** Whether the bullet is a picture, which leaves the text blank. */
  readonly picture: boolean;
}

/** A list as a `numId` names it. */
export interface Definition {
  /** Lists with the same one count together. */
  readonly key: string;
  readonly levels: ReadonlyMap<number, Level>;
  readonly starts: ReadonlyMap<number, number>;
}

/** What a numbered paragraph shows. */
export interface Numbered {
  readonly place: ListPlace;
  /** The visible marker, empty for bullets. */
  readonly marker: string;
}

/** Numbers past this are written in digits, whatever the format asks for. */
const MAX_ROMAN = 32_767;
const MAX_LETTERS = 780;
/** Longest marker pattern read, far past anything a numbering dialog makes. */
const MAX_PATTERN = 100;
/** Longest marker written, since every paragraph of a list repeats it. */
const MAX_MARKER = 100;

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
  let rest = value;
  let out = "";
  for (const [size, letters] of ROMAN) {
    for (; rest >= size; rest -= size) out += letters;
  }
  return out;
}

function letters(value: number): string {
  const at = (value - 1) % 26;
  return String.fromCodePoint(97 + at).repeat(Math.floor((value - 1) / 26) + 1);
}

function ordinal(value: number): string {
  const tens = value % 100;
  if (tens > 10 && tens < 14) return `${value}th`;
  return `${value}${["th", "st", "nd", "rd"][value % 10] ?? "th"}`;
}

/** Writers by format name, with the largest number each takes. */
const WRITERS: Readonly<Record<string, readonly [(value: number) => string, number]>> = {
  lowerLetter: [letters, MAX_LETTERS],
  upperLetter: [(value) => letters(value).toUpperCase(), MAX_LETTERS],
  lowerRoman: [roman, MAX_ROMAN],
  upperRoman: [(value) => roman(value).toUpperCase(), MAX_ROMAN],
  ordinal: [ordinal, Number.MAX_SAFE_INTEGER],
  decimalZero: [(value) => String(value).padStart(2, "0"), Number.MAX_SAFE_INTEGER],
  none: [() => "", Number.MAX_SAFE_INTEGER],
};

function formatted(value: number, format: string): string {
  const writer = Object.hasOwn(WRITERS, format) ? WRITERS[format] : undefined;
  if (!writer || value < 1 || value > writer[1]) return format === "none" ? "" : String(value);
  return writer[0](value);
}

function integer(node: XmlElement | undefined, fallback: number): number {
  const value = Number(node?.attributes["w:val"] ?? Number.NaN);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function formatOf(level: XmlElement): string {
  const own =
    child(level, "w:numFmt") ?? child(level, "mc:AlternateContent", "mc:Fallback", "w:numFmt");
  return own?.attributes["w:val"] ?? "decimal";
}

function textOfLevel(node: XmlElement): string {
  const text = (child(node, "w:lvlText")?.attributes["w:val"] ?? "").slice(0, MAX_PATTERN);
  const font = child(node, "w:rPr", "w:rFonts")?.attributes["w:ascii"] ?? "";
  return text.replaceAll(/[\uE000-\uF8FF]/gu, (char) => {
    return symbolCharacter(font, char.codePointAt(0)!) ?? "\uFFFD";
  });
}

function levelOf(node: XmlElement): Level {
  const restart = child(node, "w:lvlRestart");
  const style = child(node, "w:pStyle")?.attributes["w:val"];
  return {
    start: integer(child(node, "w:start"), 0),
    format: formatOf(node),
    text: textOfLevel(node),
    ...(restart && { restart: integer(restart, 0) }),
    legal: onOff(child(node, "w:isLgl")) ?? false,
    picture: child(node, "w:lvlPicBulletId") !== undefined,
    ...(style !== undefined && { style }),
  };
}

function levelsOf(holder: XmlElement | undefined): Map<number, Level> {
  const levels = new Map<number, Level>();
  for (const node of elements(holder, "w:lvl")) {
    const at = Number(node.attributes["w:ilvl"]);
    if (Number.isInteger(at) && at >= 0 && at < 9) levels.set(at, levelOf(node));
  }
  return levels;
}

function overridden(num: XmlElement, levels: ReadonlyMap<number, Level>, key: string): Definition {
  const own = new Map(levels);
  const starts = new Map<number, number>();
  for (const override of elements(num, "w:lvlOverride")) {
    const at = Number(override.attributes["w:ilvl"]);
    if (!(Number.isInteger(at) && at >= 0 && at < 9)) continue;
    const level = child(override, "w:lvl");
    if (level) own.set(at, levelOf(level));
    const start = child(override, "w:startOverride");
    if (start) starts.set(at, integer(start, 1));
  }
  return { key, levels: own, starts };
}

/** What an abstract list says, read once however many lists and paragraphs ask. */
interface Abstract {
  /** The numbering style it stands for. */
  readonly link: string | undefined;
  readonly levels: ReadonlyMap<number, Level>;
}

/** The numbering part. */
export class Numbering {
  readonly #abstracts = new Map<string, XmlElement>();
  readonly #nums = new Map<string, XmlElement>();
  /** Abstract lists a numbering style stands for, by style id. */
  readonly #linked = new Map<string, string>();
  readonly #read = new Map<string, Abstract>();
  readonly #definitions = new Map<string, Definition | undefined>();
  readonly #styles: Styles;

  /**
   * @param root - `w:numbering`, if the document has one
   * @param styles - Styles that lists link to
   */
  constructor(root: XmlElement | undefined, styles: Styles) {
    this.#styles = styles;
    for (const abstract of elements(root, "w:abstractNum")) {
      const id = abstract.attributes["w:abstractNumId"] ?? "";
      this.#abstracts.set(id, abstract);
      const link = child(abstract, "w:styleLink")?.attributes["w:val"];
      if (link !== undefined) this.#linked.set(link, id);
    }
    for (const num of elements(root, "w:num")) {
      this.#nums.set(num.attributes["w:numId"] ?? "", num);
    }
  }

  /**
   * Looks a list up.
   * @param numId - As a paragraph names it
   * @returns {Definition | undefined} Nothing for `0`, which switches numbering off
   */
  definition(numId: string): Definition | undefined {
    if (numId === "0") return undefined;
    if (!this.#definitions.has(numId)) this.#definitions.set(numId, this.#define(numId));
    return this.#definitions.get(numId);
  }

  #define(numId: string): Definition | undefined {
    const num = this.#nums.get(numId);
    const id = child(num, "w:abstractNumId")?.attributes["w:val"];
    if (!num || id === undefined) return undefined;
    const key = this.#followed(id);
    return overridden(num, this.#abstract(key).levels, key);
  }

  #abstract(id: string): Abstract {
    const known = this.#read.get(id);
    if (known) return known;
    const node = this.#abstracts.get(id);
    const link = child(node, "w:numStyleLink")?.attributes["w:val"];
    const found = { link, levels: levelsOf(node) };
    this.#read.set(id, found);
    return found;
  }

  #followed(id: string): string {
    const { link } = this.#abstract(id);
    if (link === undefined) return id;
    const linked = this.#linked.get(link);
    if (linked !== undefined) return linked;
    const numId = this.#styles.numberingOf(link);
    const num = numId === undefined ? undefined : this.#nums.get(numId);
    return child(num, "w:abstractNumId")?.attributes["w:val"] ?? id;
  }
}

function levelByStyle(definition: Definition, style: string | undefined): number {
  for (const [at, level] of definition.levels) {
    if (style !== undefined && level.style === style) return at;
  }
  return 0;
}

function startOf(definition: Definition, level: number): number {
  return definition.levels.get(level)?.start ?? 1;
}

function restarts(level: Level | undefined, above: number): boolean {
  const restart = level?.restart;
  if (restart === undefined) return true;
  return restart !== 0 && above < restart;
}

function markerOf(
  definition: Definition,
  at: number,
  values: readonly (number | undefined)[],
): string {
  const own = definition.levels.get(at);
  if (!own || own.format === "bullet") return "";
  return own.text
    .replaceAll(/%([1-9])/gu, (_, digit: string) => {
      const referred = Number(digit) - 1;
      const level = definition.levels.get(referred);
      const value = values[referred] ?? level?.start ?? 1;
      return formatted(value, own.legal ? "decimal" : (level?.format ?? "decimal"));
    })
    .slice(0, MAX_MARKER)
    .trim();
}

function numbered(
  definition: Definition,
  at: number,
  values: readonly (number | undefined)[],
): Numbered | undefined {
  const level = definition.levels.get(at);
  const format = level?.format ?? "decimal";
  const marker = markerOf(definition, at, values);
  if (format === "bullet") return { place: bulletPlace(definition.key, at, level!), marker };
  if (marker === "") return undefined;
  return {
    place: placeOf(definition.key, at, { format, marker, number: values[at] ?? 1 }),
    marker,
  };
}

/** A blank bullet goes on with the item before it, a box makes a task list. */
const BOXES: Readonly<Record<string, boolean>> = { "☐": false, "☑": true, "☒": true };

function bulletPlace(key: string, level: number, own: Level): ListPlace {
  const bullet = own.text.trim();
  if (bullet === "" && !own.picture) return { level, ordered: false, key, continued: true };
  if (!Object.hasOwn(BOXES, bullet)) return { level, ordered: false, key };
  /** Pandoc gives each state its own list, and they are one task list. */
  return { level, ordered: false, key: "☐", checked: BOXES[bullet]! };
}

function placeOf(
  key: string,
  level: number,
  shown: { readonly format: string; readonly marker: string; readonly number: number },
): ListPlace {
  const { format, marker, number } = shown;
  if (format === "none") return { level, ordered: false, key, label: marker };
  const plain = marker === `${number}.` || marker === `${number})`;
  return { level, ordered: true, key, number, ...(!plain && { label: marker }) };
}

/** Where the lists of one story stand. */
export class Counters {
  readonly #values = new Map<string, (number | undefined)[]>();
  /** Start overrides already applied, as `numId` and level. */
  readonly #restarted = new Set<string>();

  /**
   * Counts one numbered paragraph.
   * @param definition - Its list
   * @param at - Its level, or nothing to find it by style
   * @param paragraph - The list and style it names
   * @returns {Numbered | undefined} Its place and marker
   */
  next(
    definition: Definition,
    at: number | undefined,
    paragraph: { readonly numId: string; readonly style?: string },
  ): Numbered | undefined {
    const level = at ?? levelByStyle(definition, paragraph.style);
    const values = this.#values.get(definition.key) ?? [];
    this.#values.set(definition.key, values);
    for (let above = 0; above < level; above++) values[above] ??= startOf(definition, above);
    const restart = this.#override(definition, level, paragraph.numId);
    const current = values[level];
    values[level] = restart ?? (current === undefined ? startOf(definition, level) : current + 1);
    for (let below = level + 1; below < values.length; below++) {
      if (restarts(definition.levels.get(below), level + 1)) values[below] = undefined;
    }
    return numbered(definition, level, values);
  }

  #override(definition: Definition, level: number, numId: string): number | undefined {
    const start = definition.starts.get(level);
    const key = `${numId}\n${level}`;
    if (start === undefined || this.#restarted.has(key)) return undefined;
    this.#restarted.add(key);
    return start;
  }
}
