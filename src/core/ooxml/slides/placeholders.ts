/** What a placeholder is, and what it takes over from the layout and the master. */
import type { Placed } from "../../slide.ts";
import { child, elements, type XmlElement } from "../../xml.ts";
import { type ListStyle, listStyleOf } from "./bullets.ts";
import { contentOf } from "./compat.ts";

/** What a placeholder is for. `meta` holds slide numbers and dates. */
export type Role = "title" | "subtitle" | "body" | "footer" | "header" | "meta";

export interface Placeholder {
  readonly type: string;
  readonly idx: string;
  readonly role: Role;
}

export type Box = NonNullable<Placed<unknown>["box"]>;

/** A placeholder as a layout or a master draws it. */
export interface SheetShape {
  readonly placeholder: Placeholder;
  readonly box?: Box;
  readonly styles: ListStyle;
}

/** What a layout or a master draws on its slides of its own. */
export interface Sheet {
  readonly part: string;
  /** Shapes and tables with text. */
  readonly texts: readonly { readonly shape: XmlElement; readonly role: "header" | "footer" }[];
  /** Pictures, charts and diagrams that are more than decoration. */
  readonly lost: number;
}

/** What the slides of one layout inherit. */
export interface Inheritance {
  /** The layout, and the master unless the layout hides its shapes. */
  readonly sheets: readonly Sheet[];
  readonly layout: readonly SheetShape[];
  readonly master: readonly SheetShape[];
  readonly titleStyle: ListStyle;
  readonly bodyStyle: ListStyle;
  readonly otherStyle: ListStyle;
  /** `p:defaultTextStyle` of the presentation. */
  readonly defaults: ListStyle;
}

/** PowerPoint layouts hold a few dozen; every shape of a slide is matched against them. */
const MAX_PLACEHOLDERS = 256;

const ROLES: Readonly<Record<string, Role>> = {
  title: "title",
  ctrTitle: "title",
  subTitle: "subtitle",
  ftr: "footer",
  hdr: "header",
  dt: "meta",
  sldNum: "meta",
};

/**
 * Finds the `p:nvSpPr`, `p:nvPicPr` or the like of a shape.
 * @param shape - Any shape
 * @returns {XmlElement | undefined} Where its name and placeholder stand
 */
export function nonVisualOf(shape: XmlElement): XmlElement | undefined {
  return elements(shape).find((node) => node.name.startsWith("p:nv"));
}

/**
 * Reads what placeholder a shape fills.
 * @param shape - A shape of a slide, a layout or a master
 * @returns {Placeholder | undefined} Nothing for a shape of its own
 */
export function placeholderOf(shape: XmlElement): Placeholder | undefined {
  const node = child(nonVisualOf(shape), "p:nvPr", "p:ph");
  if (!node) return undefined;
  const type = node.attributes["type"] ?? "obj";
  const role = Object.hasOwn(ROLES, type) ? ROLES[type]! : "body";
  return { type, idx: node.attributes["idx"] ?? "0", role };
}

function numberAt(node: XmlElement | undefined, name: string): number {
  return Number(node?.attributes[name] ?? Number.NaN);
}

/**
 * Reads where a shape says it is.
 * @param shape - A shape, a picture, a group or a graphic frame
 * @returns {Box | undefined} In the units of its parent, nothing when it inherits the place
 */
export function boxOf(shape: XmlElement): Box | undefined {
  const frame =
    child(shape, "p:spPr", "a:xfrm") ??
    child(shape, "p:xfrm") ??
    child(shape, "p:grpSpPr", "a:xfrm");
  const offset = child(frame, "a:off");
  const size = child(frame, "a:ext");
  const box = {
    left: numberAt(offset, "x"),
    top: numberAt(offset, "y"),
    width: numberAt(size, "cx"),
    height: numberAt(size, "cy"),
  };
  return Object.values(box).every((value) => Number.isFinite(value)) ? box : undefined;
}

/**
 * Reads the placeholders of a layout or a master.
 * @param root - `p:sldLayout` or `p:sldMaster`
 * @returns {SheetShape[]} In file order
 */
export function sheetShapesOf(root: XmlElement | undefined): SheetShape[] {
  const shapes = contentOf(child(root, "p:cSld", "p:spTree")).flatMap((shape) => {
    const placeholder = placeholderOf(shape);
    if (!placeholder) return [];
    const box = boxOf(shape);
    const styles = listStyleOf(child(shape, "p:txBody", "a:lstStyle"));
    return [{ placeholder, styles, ...(box && { box }) }];
  });
  return shapes.slice(0, MAX_PLACEHOLDERS);
}

function onLayout(sheet: readonly SheetShape[], wanted: Placeholder): SheetShape | undefined {
  if (wanted.role === "title") return sheet.find((one) => one.placeholder.role === "title");
  const other = ({ placeholder }: SheetShape): boolean => placeholder.role !== "title";
  return (
    sheet.find((one) => other(one) && one.placeholder.idx === wanted.idx) ??
    sheet.find((one) => other(one) && one.placeholder.type === wanted.type)
  );
}

function onMaster(sheet: readonly SheetShape[], wanted: Placeholder): SheetShape | undefined {
  const role = wanted.role === "subtitle" ? "body" : wanted.role;
  return sheet.find((one) => one.placeholder.role === role);
}

function textStyleOf(role: Role, inheritance: Inheritance): ListStyle {
  if (role === "title") return inheritance.titleStyle;
  return role === "body" || role === "subtitle" ? inheritance.bodyStyle : inheritance.otherStyle;
}

/** What a shape takes over: its place when it has none, and the list styles behind its own. */
export interface Inherited {
  readonly box?: Box;
  readonly chain: readonly ListStyle[];
}

/**
 * Follows a placeholder through the layout and the master. A shape of its own only takes the
 * presentation's default text style.
 * @param placeholder - What the shape fills
 * @param inheritance - Of its slide
 * @returns {Inherited} Closest first
 */
export function inheritedBy(
  placeholder: Placeholder | undefined,
  inheritance: Inheritance,
): Inherited {
  if (!placeholder) return { chain: [inheritance.defaults] };
  const layout = onLayout(inheritance.layout, placeholder);
  const master = onMaster(inheritance.master, layout?.placeholder ?? placeholder);
  const sheets = [layout, master].filter((one) => one !== undefined);
  const box = sheets.find((one) => one.box)?.box;
  const chain = sheets.map((one) => one.styles);
  return {
    ...(box && { box }),
    chain: [...chain, textStyleOf(placeholder.role, inheritance), inheritance.defaults],
  };
}
