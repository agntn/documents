/** What an element says about how its content looks, from its name and its inline style. */
import type { Mark } from "../model.ts";
import type { XmlElement } from "../xml.ts";
import type { LinkRef } from "./line.ts";

/** What the content of an element inherits. */
export interface Style {
  readonly marks: readonly Mark[];
  readonly link?: LinkRef;
  /** How white space counts, set by `white-space`. */
  readonly space?: "preserve" | "lines";
  /** How many quotations surround the text. */
  readonly quoted: number;
}

export const PLAIN: Style = { marks: [], quoted: 0 };

const ELEMENT_MARKS: Readonly<Record<string, Mark>> = {
  address: "italic",
  b: "bold",
  cite: "italic",
  code: "code",
  del: "strike",
  dfn: "italic",
  dt: "bold",
  em: "italic",
  i: "italic",
  ins: "underline",
  kbd: "code",
  s: "strike",
  samp: "code",
  strike: "strike",
  strong: "bold",
  sub: "subscript",
  sup: "superscript",
  tt: "code",
  u: "underline",
  var: "italic",
};

/**
 * Reads the declarations of a `style` attribute that decide what shows.
 * @param element - The element
 * @returns {ReadonlyMap<string, string>} Lowercase property to lowercase value
 */
export function declarations(element: XmlElement): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  const style = element.attributes["style"];
  if (style === undefined) return found;
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon === -1) continue;
    const value = declaration.slice(colon + 1).replace(/!\s*important\s*$/iu, "");
    found.set(declaration.slice(0, colon).trim().toLowerCase(), value.trim().toLowerCase());
  }
  return found;
}

/**
 * `visibility: hidden` keeps a place in the list. `display: none` gives it up.
 * @param element - The element
 * @param css - Its declarations
 * @returns {boolean} Whether the element takes up space
 */
export function inLayout(element: XmlElement, css: ReadonlyMap<string, string>): boolean {
  return !hiddenByMarkup(element) && css.get("display") !== "none";
}

/**
 * Tells whether a browser would leave an element out of the page.
 * @param element - The element
 * @param css - Its declarations
 * @returns {boolean} True when it doesn't show
 */
export function isHidden(element: XmlElement, css: ReadonlyMap<string, string>): boolean {
  const visibility = css.get("visibility");
  return !inLayout(element, css) || visibility === "hidden" || visibility === "collapse";
}

function hiddenByMarkup({ name, attributes }: XmlElement): boolean {
  if (name === "template" || name === "datalist") return true;
  if (name === "dialog" && attributes["open"] === undefined) return true;
  if (attributes["popover"] !== undefined) return true;
  const hidden = attributes["hidden"];
  return hidden !== undefined && hidden.toLowerCase() !== "until-found";
}

/** Each declaration that adds or takes away a mark. */
const CSS_MARKS: readonly (readonly [string, Mark, RegExp, RegExp])[] = [
  ["font-weight", "bold", /^(?:bold|bolder|[6-9]\d\d)$/u, /^(?:normal|lighter|[1-5]\d\d)$/u],
  ["font-style", "italic", /^(?:italic|oblique)/u, /^normal$/u],
  ["vertical-align", "superscript", /^super$/u, /^baseline$/u],
  ["vertical-align", "subscript", /^sub$/u, /^baseline$/u],
  ["text-decoration", "underline", /underline/u, /^none/u],
  ["text-decoration", "strike", /line-through/u, /^none/u],
  ["text-decoration-line", "underline", /underline/u, /^none/u],
  ["text-decoration-line", "strike", /line-through/u, /^none/u],
];

function cssMarks(marks: readonly Mark[], css: ReadonlyMap<string, string>): readonly Mark[] {
  let result = marks;
  for (const [property, mark, on, off] of CSS_MARKS) {
    const value = css.get(property);
    if (value === undefined) continue;
    if (on.test(value)) result = result.includes(mark) ? result : [...result, mark];
    else if (off.test(value)) result = result.filter((other) => other !== mark);
  }
  return result;
}

function spaceOf(css: ReadonlyMap<string, string>, inherited: Style["space"]): Style["space"] {
  const value = css.get("white-space");
  if (value === undefined) return inherited;
  if (value === "pre-line") return "lines";
  return /^(?:pre|pre-wrap|break-spaces)$/u.test(value) ? "preserve" : undefined;
}

/**
 * Works out what an element passes on to its content.
 * @param element - The element
 * @param css - Its declarations
 * @param style - What it inherits
 * @returns {Style} What its content has
 */
export function styled(element: XmlElement, css: ReadonlyMap<string, string>, style: Style): Style {
  const own = addedMark(element.name, style.marks);
  if (!own && css.size === 0) return style;
  let marks = cssMarks(own ? [...style.marks, own] : style.marks, css);
  if (style.link) marks = marks.filter((mark) => mark !== "underline");
  return inherited(style, marks, spaceOf(css, style.space));
}

function addedMark(name: string, marks: readonly Mark[]): Mark | undefined {
  const mark = Object.hasOwn(ELEMENT_MARKS, name) ? ELEMENT_MARKS[name] : undefined;
  return mark && !marks.includes(mark) ? mark : undefined;
}

function inherited(style: Style, marks: readonly Mark[], space: Style["space"]): Style {
  const { quoted, link } = style;
  return { marks, quoted, ...(link && { link }), ...(space && { space }) };
}
