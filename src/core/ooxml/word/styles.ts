/** What the styles of a Word document mean: headings, lists, quotes, code and character marks. */
import { definedOnly } from "../../metadata.ts";
import { CODE_CHARACTERS, CODE_STYLES, QUOTE_STYLES } from "../../style-names.ts";
import { child, elements, type XmlElement } from "../../xml.ts";

/** Character formatting, `undefined` where a level says nothing. */
export interface RunLook {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly strike?: boolean;
  readonly superscript?: boolean;
  readonly subscript?: boolean;
  readonly code?: boolean;
  readonly hidden?: boolean;
}

/** What a paragraph is, from its own properties and its style chain. */
export interface ParagraphLook {
  /** 1 to 9, nothing for body text. */
  readonly heading?: number;
  readonly code: boolean;
  readonly quote: boolean;
  readonly numId?: string;
  readonly level?: number;
  /** Style of the paragraph, which a list level may name. */
  readonly style?: string;
  readonly pageBreakBefore: boolean;
  /** What the paragraph style gives its runs. */
  readonly run: RunLook;
}

/** What one style and the styles under it say about a paragraph. */
interface StyleTraits {
  readonly outline?: number;
  readonly code: boolean;
  readonly quote: boolean;
  readonly numId?: string;
  readonly level?: number;
  readonly pageBreakBefore?: boolean;
  readonly hidden?: boolean;
}

/** Longest `basedOn` chain followed, far above what a style gallery makes. */
const MAX_CHAIN = 50;

const OFF = new Set(["0", "false", "off", "none"]);

/**
 * Reads an on/off property.
 * @param node - Such as `w:b`
 * @returns {boolean | undefined} Nothing when it isn't there
 */
export function onOff(node: XmlElement | undefined): boolean | undefined {
  if (!node) return undefined;
  return !OFF.has(node.attributes["w:val"] ?? "");
}

function valueOf(node: XmlElement | undefined, name: string): string | undefined {
  return child(node, name)?.attributes["w:val"];
}

function outlineOf(pPr: XmlElement | undefined): number | undefined {
  const level = Number(valueOf(pPr, "w:outlineLvl") ?? Number.NaN);
  return Number.isInteger(level) && level >= 0 ? level : undefined;
}

function listLevel(numPr: XmlElement | undefined): number | undefined {
  const level = Number(valueOf(numPr, "w:ilvl") ?? Number.NaN);
  return Number.isInteger(level) && level >= 0 && level < 9 ? level : undefined;
}

function alignment(rPr: XmlElement): RunLook {
  const where = valueOf(rPr, "w:vertAlign");
  if (where === undefined) return {};
  return { superscript: where === "superscript", subscript: where === "subscript" };
}

/**
 * Reads the run properties one level sets.
 * @param rPr - `w:rPr`
 * @returns {RunLook} Only what it says
 */
export function runLook(rPr: XmlElement | undefined): RunLook {
  if (!rPr) return {};
  const toggles: [keyof RunLook, boolean | undefined][] = [
    ["bold", onOff(child(rPr, "w:b"))],
    ["italic", onOff(child(rPr, "w:i"))],
    ["underline", onOff(child(rPr, "w:u"))],
    ["strike", onOff(child(rPr, "w:strike")) ?? onOff(child(rPr, "w:dstrike"))],
    ["hidden", onOff(child(rPr, "w:vanish"))],
  ];
  const said = Object.fromEntries(toggles.filter(([, value]) => value !== undefined));
  return { ...said, ...alignment(rPr) };
}

function nameOf(style: XmlElement): string {
  return (valueOf(style, "w:name") ?? "").toLowerCase();
}

/** One style as it is written, read once however many chains pass through it. */
interface Style {
  readonly basedOn: string | undefined;
  readonly name: string;
  readonly own: StyleTraits;
  readonly run: RunLook;
  readonly numId: string | undefined;
}

function headingBy(pPr: XmlElement | undefined, name: string): number | undefined {
  const level = outlineOf(pPr);
  if (level !== undefined) return level;
  const numbered = /^heading ([1-9])$/u.exec(name)?.[1];
  return numbered === undefined ? undefined : Number(numbered) - 1;
}

function styleOf(node: XmlElement): Style {
  const pPr = child(node, "w:pPr");
  const numPr = child(pPr, "w:numPr");
  const name = nameOf(node);
  const numId = valueOf(numPr, "w:numId");
  const own = {
    ...definedOnly({
      outline: headingBy(pPr, name),
      numId,
      level: listLevel(numPr),
      pageBreakBefore: onOff(child(pPr, "w:pageBreakBefore")),
      hidden: onOff(child(node, "w:rPr", "w:vanish")),
    }),
    code: CODE_STYLES.has(name),
    quote: QUOTE_STYLES.has(name),
  };
  const said = runLook(child(node, "w:rPr"));
  const run = CODE_CHARACTERS.has(name) ? { ...said, code: true } : said;
  return { basedOn: valueOf(node, "w:basedOn"), name, own, run, numId };
}

function titleOutline({ name, own }: Style): number | undefined {
  if (own.outline !== undefined) return own.outline;
  if (name === "title") return 0;
  return name === "subtitle" ? 9 : undefined;
}

function merged(chain: readonly Style[]): { -readonly [K in keyof StyleTraits]: StyleTraits[K] } {
  const traits = { code: false, quote: false };
  for (let at = chain.length - 1; at >= 0; at--) {
    const { code, quote } = traits;
    Object.assign(traits, chain[at]!.own);
    traits.code ||= code;
    traits.quote ||= quote;
  }
  return traits;
}

function listPlace(
  numPr: XmlElement | undefined,
  traits: StyleTraits,
): { numId?: string; level?: number } {
  const numId = valueOf(numPr, "w:numId") ?? traits.numId;
  const level = listLevel(numPr) ?? traits.level;
  return { ...(numId !== undefined && { numId }), ...(level !== undefined && { level }) };
}

/** The styles part, read once and asked by id. */
export class Styles {
  readonly #styles = new Map<string, Style>();
  readonly #paragraphs = new Map<string, StyleTraits>();
  readonly #characters = new Map<string, RunLook>();
  #standard: string | undefined;
  /** Language of the default run properties. */
  readonly language: string | undefined;

  /** @param root - `w:styles`, if the document has one */
  constructor(root: XmlElement | undefined) {
    for (const style of elements(root, "w:style")) {
      const { "w:styleId": id, "w:type": type, "w:default": standard } = style.attributes;
      if (id === undefined) continue;
      this.#styles.set(id, styleOf(style));
      if (type === "paragraph" && onOffValue(standard)) this.#standard = id;
    }
    const defaults = child(root, "w:docDefaults", "w:rPrDefault", "w:rPr", "w:lang");
    this.language = defaults?.attributes["w:val"];
  }

  /**
   * Tells what a paragraph is.
   * @param pPr - `w:pPr`
   * @returns {ParagraphLook} Its own properties over its style's
   */
  paragraph(pPr: XmlElement | undefined): ParagraphLook {
    const style = valueOf(pPr, "w:pStyle") ?? this.#standard;
    const traits = this.#traits(style);
    const outline = outlineOf(pPr) ?? traits.outline;
    const before = onOff(child(pPr, "w:pageBreakBefore")) ?? traits.pageBreakBefore;
    return {
      ...(outline !== undefined && outline < 9 && { heading: outline + 1 }),
      code: traits.code,
      quote: traits.quote,
      ...listPlace(child(pPr, "w:numPr"), traits),
      ...(style !== undefined && { style }),
      pageBreakBefore: before === true,
      run: traits.hidden === true ? { hidden: true } : {},
    };
  }

  /**
   * Tells how a run looks.
   * @param inherited - What its paragraph gives
   * @param rPr - Its own `w:rPr`
   * @returns {RunLook} Paragraph, character style and direct formatting, the later ones winning
   */
  run(inherited: RunLook, rPr: XmlElement | undefined): RunLook {
    if (!rPr) return inherited;
    const style = this.#character(valueOf(rPr, "w:rStyle"));
    return { ...inherited, ...style, ...runLook(rPr) };
  }

  /**
   * Finds the list a numbering style stands for.
   * @param id - Style id
   * @returns {string | undefined} Its `numId`
   */
  numberingOf(id: string): string | undefined {
    return this.#styles.get(id)?.numId;
  }

  #chain(id: string | undefined): Style[] {
    const chain: Style[] = [];
    const seen = new Set<string>();
    let at = id;
    while (at !== undefined && !seen.has(at) && chain.length < MAX_CHAIN) {
      seen.add(at);
      const style = this.#styles.get(at);
      if (!style) break;
      chain.push(style);
      at = style.basedOn;
    }
    return chain;
  }

  #traits(id: string | undefined): StyleTraits {
    const key = id ?? "";
    const known = this.#paragraphs.get(key);
    if (known) return known;
    const chain = this.#chain(id);
    const traits = merged(chain);
    const outline = chain[0] && titleOutline(chain[0]);
    if (outline !== undefined) traits.outline = outline;
    this.#paragraphs.set(key, traits);
    return traits;
  }

  #character(id: string | undefined): RunLook {
    if (id === undefined) return {};
    const known = this.#characters.get(id);
    if (known) return known;
    const chain = this.#chain(id);
    const look: RunLook = {};
    for (let at = chain.length - 1; at >= 0; at--) Object.assign(look, chain[at]!.run);
    this.#characters.set(id, look);
    return look;
  }
}

function onOffValue(value: string | undefined): boolean {
  return value !== undefined && !OFF.has(value);
}
