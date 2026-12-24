/** Styles of an OpenDocument file: what they mean for text, paragraphs, tables and lists. */
import { definedOnly } from "../metadata.ts";
import type { Mark } from "../model.ts";
import { CODE_CHARACTERS, CODE_STYLES, QUOTE_STYLES } from "../style-names.ts";
import { symbolFont } from "../symbols.ts";
import { child, elements, type XmlElement } from "../xml.ts";

/** Parents a style chain follows before it is taken for a loop. */
const MAX_PARENTS = 32;

/** What text properties say. A missing field leaves the parent's choice. */
export interface Look {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly strike?: boolean;
  readonly position?: "superscript" | "subscript" | "normal";
  readonly code?: boolean;
  readonly hidden?: boolean;
  /** Font family or face name, which matters for symbol fonts. */
  readonly font?: string;
}

export interface ParagraphStyle {
  readonly quote: boolean;
  readonly code: boolean;
  readonly title: boolean;
  /** An empty paragraph in it draws a line across the page. */
  readonly rule: boolean;
  readonly hidden: boolean;
  readonly breakBefore: boolean;
  readonly breakAfter: boolean;
  /** Master page it starts, which is a page break too. */
  readonly master?: string;
  readonly list?: string;
  /** Whether it switches numbering off, as LibreOffice does for one heading. */
  readonly unnumbered: boolean;
  /** Formatting applied by hand, which an automatic style holds. */
  readonly direct: Look;
}

export interface TableStyle {
  readonly breakBefore: boolean;
  readonly hidden: boolean;
  readonly master?: string;
}

/**
 * Marks in the order the model wants them.
 * @param look - Resolved formatting
 * @returns {Mark[]} The marks
 */
export function marksOf(look: Look): Mark[] {
  const marks: Mark[] = [];
  if (look.bold === true) marks.push("bold");
  if (look.italic === true) marks.push("italic");
  if (look.underline === true) marks.push("underline");
  if (look.strike === true) marks.push("strike");
  if (look.position !== undefined && look.position !== "normal") marks.push(look.position);
  if (look.code === true) marks.push("code");
  return marks;
}

function positionOf(value: string): NonNullable<Look["position"]> {
  const first = value.trim().split(/\s+/u)[0] ?? "";
  const share = Number.parseFloat(first);
  if (first === "super" || share > 0) return "superscript";
  return first === "sub" || share < 0 ? "subscript" : "normal";
}

function lineOf(style: string | undefined, type: string | undefined): boolean | undefined {
  const value = style ?? type;
  return value === undefined ? undefined : value !== "none";
}

function maybe<T>(value: string | undefined, read: (text: string) => T): T | undefined {
  return value === undefined ? undefined : read(value);
}

/**
 * Reads the text properties of one style element.
 * @param element - `style:style`
 * @returns {Look} Only what the element sets
 */
function ownLook(element: XmlElement): Look {
  const properties = child(element, "style:text-properties")?.attributes;
  if (!properties) return {};
  const underline = lineOf(
    properties["style:text-underline-style"],
    properties["style:text-underline-type"],
  );
  const strike = lineOf(
    properties["style:text-line-through-style"],
    properties["style:text-line-through-type"],
  );
  return definedOnly({
    bold: maybe(
      properties["fo:font-weight"],
      (weight) => weight === "bold" || Number(weight) >= 600,
    ),
    italic: maybe(
      properties["fo:font-style"],
      (slant) => slant === "italic" || slant === "oblique",
    ),
    underline,
    strike,
    position: maybe(properties["style:text-position"], positionOf),
    hidden: maybe(properties["text:display"], (value) => value === "none"),
    font: properties["fo:font-family"] ?? properties["style:font-name"],
  });
}

/**
 * Merges the looks of a style chain, the style's own choice over its parent's.
 * @param chain - Style first, then its parents
 * @returns {Look} The result
 */
function chainLook(chain: readonly XmlElement[]): Look {
  let look: Look = {};
  for (const element of chain.toReversed()) look = { ...look, ...ownLook(element) };
  return look;
}

function shownName(element: XmlElement): string {
  const name = element.attributes["style:name"] ?? "";
  const shown = element.attributes["style:display-name"] ?? name.replaceAll("_20_", " ");
  return shown.toLowerCase();
}

function named(chain: readonly XmlElement[], names: ReadonlySet<string>): boolean {
  return chain.some((element) => names.has(shownName(element)));
}

function property(
  chain: readonly XmlElement[],
  group: string,
  attribute: string,
): string | undefined {
  for (const element of chain) {
    const value = child(element, group)?.attributes[attribute];
    if (value !== undefined) return value;
  }
  return undefined;
}

function inherited(chain: readonly XmlElement[], attribute: string): string | undefined {
  return chain.find((element) => element.attributes[attribute] !== undefined)?.attributes[
    attribute
  ];
}

/** Named and automatic styles of one part, plus the list and master page definitions. */
export class Styles {
  readonly #common = new Map<string, XmlElement>();
  readonly #automatic = new Map<string, XmlElement>();
  readonly #lists = new Map<string, XmlElement>();
  readonly #masters = new Map<string, XmlElement>();
  readonly #paragraphs = new Map<string, ParagraphStyle>();
  readonly #texts = new Map<string, Look>();
  /** Font face name to family. */
  readonly #faces = new Map<string, string>();
  readonly #symbols = new Map<string, readonly string[] | undefined>();
  #outline: XmlElement | undefined;

  /**
   * Adds the named styles of `office:styles` or the automatic ones of `office:automatic-styles`.
   * @param container - The element holding them
   * @param automatic - Whether they are automatic styles
   */
  add(container: XmlElement | undefined, automatic = false): void {
    for (const node of elements(container)) {
      const name = node.attributes["style:name"] ?? "";
      if (node.name === "style:style") {
        const key = `${node.attributes["style:family"] ?? ""}\n${name}`;
        (automatic ? this.#automatic : this.#common).set(key, node);
      } else if (node.name === "text:list-style") this.#lists.set(name, node);
      else if (node.name === "text:outline-style") this.#outline = node;
    }
  }

  /**
   * Adds the fonts of `office:font-face-decls`.
   * @param container - The element holding them
   */
  addFonts(container: XmlElement | undefined): void {
    for (const node of elements(container, "style:font-face")) {
      const family = node.attributes["svg:font-family"];
      if (family !== undefined) this.#faces.set(node.attributes["style:name"] ?? "", family);
    }
  }

  /**
   * Finds the characters of a symbol font.
   * @param font - Face or family name
   * @returns {readonly string[] | undefined} Nothing for any other font
   */
  symbols(font: string | undefined): readonly string[] | undefined {
    if (font === undefined) return undefined;
    if (!this.#symbols.has(font)) {
      const family = (this.#faces.get(font) ?? font).replaceAll(/["']/gu, "");
      this.#symbols.set(font, symbolFont(family));
    }
    return this.#symbols.get(font);
  }

  /**
   * Adds the master pages.
   * @param container - `office:master-styles`
   */
  addMasters(container: XmlElement | undefined): void {
    for (const node of elements(container, "style:master-page")) {
      this.#masters.set(node.attributes["style:name"] ?? "", node);
    }
  }

  /**
   * Master pages by name, in the order the file declares them.
   * @returns {ReadonlyMap<string, XmlElement>} The pages
   */
  get masters(): ReadonlyMap<string, XmlElement> {
    return this.#masters;
  }

  /**
   * How headings are numbered.
   * @returns {XmlElement | undefined} `text:outline-style`
   */
  get outline(): XmlElement | undefined {
    return this.#outline;
  }

  list(name: string | undefined): XmlElement | undefined {
    return name === undefined ? undefined : this.#lists.get(name);
  }

  paragraph(name: string | undefined): ParagraphStyle {
    const key = name ?? "";
    let style = this.#paragraphs.get(key);
    if (!style) {
      style = this.#resolveParagraph(key);
      this.#paragraphs.set(key, style);
    }
    return style;
  }

  /**
   * Formatting of a character style, code included.
   * @param name - `text:style-name` of a span
   * @returns {Look} What the style and its parents set
   */
  text(name: string | undefined): Look {
    const key = name ?? "";
    let look = this.#texts.get(key);
    if (!look) {
      const chain = this.#chain("text", key);
      const source = named(chain, CODE_CHARACTERS);
      look = source ? { ...chainLook(chain), code: true } : chainLook(chain);
      this.#texts.set(key, look);
    }
    return look;
  }

  table(name: string | undefined): TableStyle {
    const chain = this.#chain("table", name ?? "");
    const group = "style:table-properties";
    const master = inherited(chain, "style:master-page-name");
    return {
      breakBefore: property(chain, group, "fo:break-before") === "page",
      hidden: property(chain, group, "table:display") === "false",
      ...(master !== undefined && master !== "" && { master }),
    };
  }

  /**
   * Reads a property of a slide's style.
   * @param name - `draw:style-name` of a page
   * @param attribute - Such as `presentation:visibility`
   * @returns {string | undefined} Its value
   */
  drawingPage(name: string | undefined, attribute: string): string | undefined {
    const chain = this.#chain("drawing-page", name ?? "");
    return property(chain, "style:drawing-page-properties", attribute);
  }

  #chain(family: string, name: string): XmlElement[] {
    const chain: XmlElement[] = [];
    const seen = new Set<XmlElement>();
    let next = this.#automatic.get(`${family}\n${name}`) ?? this.#common.get(`${family}\n${name}`);
    while (next && !seen.has(next) && chain.length < MAX_PARENTS) {
      chain.push(next);
      seen.add(next);
      next = this.#common.get(`${family}\n${next.attributes["style:parent-style-name"] ?? ""}`);
    }
    return chain;
  }

  #resolveParagraph(name: string): ParagraphStyle {
    const chain = this.#chain("paragraph", name);
    const automatic = this.#automatic.get(`paragraph\n${name}`);
    const group = "style:paragraph-properties";
    const master = inherited(chain, "style:master-page-name");
    const list = inherited(chain, "style:list-style-name");
    /** The style applied, past the automatic one that only adds formatting by hand. */
    const applied = chain.find((element) => element !== automatic);
    const own = applied ? shownName(applied) : "";
    return {
      quote: named(chain, QUOTE_STYLES),
      code: named(chain, CODE_STYLES),
      title: own === "title",
      rule: own === "horizontal line",
      hidden: chainLook(chain).hidden === true,
      breakBefore: property(chain, group, "fo:break-before") === "page",
      breakAfter: property(chain, group, "fo:break-after") === "page",
      ...(master !== undefined && master !== "" && { master }),
      ...(list !== undefined && list !== "" && { list }),
      unnumbered: list === "",
      direct: {
        ...(automatic && ownLook(automatic)),
        ...definedOnly({ font: chainLook(chain).font }),
      },
    };
  }
}

/**
 * Collects the styles one part of the document sees.
 * @param named - `styles.xml`, whose `office:styles` every part sees
 * @param part - The part with its own automatic styles and fonts, `content.xml` or `styles.xml`
 * @returns {Styles} Named and automatic styles
 */
export function stylesOf(named: XmlElement | undefined, part: XmlElement | undefined): Styles {
  const styles = new Styles();
  styles.addFonts(child(named, "office:font-face-decls"));
  styles.addFonts(child(part, "office:font-face-decls"));
  styles.add(child(named, "office:styles"));
  styles.add(child(part, "office:automatic-styles"), true);
  styles.addMasters(child(named, "office:master-styles"));
  return styles;
}
