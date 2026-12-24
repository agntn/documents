/** The presentation: its slides in order, and the layouts and masters they take from. */
import { child, descendants, elements, textOf, type XmlElement } from "../../xml.ts";
import type { OfficePackage } from "../package.ts";
import { listStyleOf } from "./bullets.ts";
import { contentOf, isOn } from "./compat.ts";
import { relationOf } from "./context.ts";
import { describedBy, isDecorative } from "./pictures.ts";
import {
  type Box,
  boxOf,
  type Inheritance,
  nonVisualOf,
  placeholderOf,
  type Sheet,
  type SheetShape,
  sheetShapesOf,
} from "./placeholders.ts";

/** Shapes with fixed text one layout or master shows; a real one has a handful. */
const MAX_TEXTS = 256;

/** Share of the slide a picture covers when it is its backdrop. */
const BACKDROP = 0.9;

/** Width and height of a slide, in EMU. */
interface Size {
  readonly width: number;
  readonly height: number;
}

/** What a slide master gives every layout under it. */
interface Master extends Pick<Inheritance, "master" | "titleStyle" | "bodyStyle" | "otherStyle"> {
  readonly sheet?: Sheet;
}

/**
 * Lists the slide parts in the order of `p:sldIdLst`.
 * @param office - The package
 * @param presentation - `p:presentation`
 * @returns {(string | undefined)[]} One per slide, nothing where the part is missing or repeats
 */
export function slidePartsOf(
  office: OfficePackage,
  presentation: XmlElement | undefined,
): (string | undefined)[] {
  const seen = new Set<string>();
  return elements(child(presentation, "p:sldIdLst"), "p:sldId").map((slide) => {
    const relation = relationOf(office, office.main, slide.attributes["r:id"]);
    const part = relation?.external ? undefined : relation?.target;
    if (part === undefined || seen.has(part) || !office.zip.has(part)) return undefined;
    seen.add(part);
    return part;
  });
}

function hasText(node: XmlElement | undefined): boolean {
  return [...descendants(node, "a:t")].some((text) => textOf(text).trim() !== "");
}

function isTable(frame: XmlElement): boolean {
  return contentOf(child(frame, "a:graphic", "a:graphicData")).some(
    (node) => node.name === "a:tbl",
  );
}

/* A marked picture, or one without a description that covers the slide, only decorates. */
function isDecoration(picture: XmlElement, box: Box | undefined, size: Size): boolean {
  const properties = child(nonVisualOf(picture), "p:cNvPr");
  if (isDecorative(properties)) return true;
  if (describedBy(properties) || !box) return false;
  return box.width >= BACKDROP * size.width && box.height >= BACKDROP * size.height;
}

/* A table is text, a chart or a diagram is lost. */
function frameKind(frame: XmlElement): "text" | "lost" | undefined {
  if (!isTable(frame)) return "lost";
  return hasText(frame) ? "text" : undefined;
}

/* What a shape of a layout or a master adds: text, a loss, or nothing. */
function kindOf(shape: XmlElement, box: Box | undefined, size: Size): "text" | "lost" | undefined {
  const hidden = isOn(child(nonVisualOf(shape), "p:cNvPr")?.attributes["hidden"]);
  if (hidden || placeholderOf(shape)) return undefined;
  if (shape.name === "p:sp") return hasText(child(shape, "p:txBody")) ? "text" : undefined;
  if (shape.name === "p:pic") return isDecoration(shape, box, size) ? undefined : "lost";
  return shape.name === "p:graphicFrame" ? frameKind(shape) : undefined;
}

/* Shapes of a group stand where the group does. A shape in the upper half heads the slide. */
function sheetOf(part: string, root: XmlElement | undefined, size: Size): Sheet {
  const texts: Sheet["texts"][number][] = [];
  let lost = 0;
  const waiting = contentOf(child(root, "p:cSld", "p:spTree"))
    .map((shape) => ({ shape, box: boxOf(shape) }))
    .toReversed();
  for (let next = waiting.pop(); next && texts.length < MAX_TEXTS; next = waiting.pop()) {
    const { shape, box } = next;
    if (shape.name === "p:grpSp") {
      for (const inner of contentOf(shape).toReversed()) waiting.push({ shape: inner, box });
      continue;
    }
    const kind = kindOf(shape, box, size);
    if (kind === "lost") lost++;
    if (kind !== "text") continue;
    const upper = box !== undefined && box.top + box.height / 2 < size.height / 2;
    texts.push({ shape, role: upper ? "header" : "footer" });
  }
  return { part, texts, lost };
}

function masterOf(office: OfficePackage, part: string | undefined, size: Size): Master {
  const root = part === undefined ? undefined : office.xml(part);
  const styles = child(root, "p:txStyles");
  return {
    master: sheetShapesOf(root),
    titleStyle: listStyleOf(child(styles, "p:titleStyle")),
    bodyStyle: listStyleOf(child(styles, "p:bodyStyle")),
    otherStyle: listStyleOf(child(styles, "p:otherStyle")),
    ...(part !== undefined && { sheet: sheetOf(part, root, size) }),
  };
}

/* A layout can hide what its master draws. */
function layoutOf(
  office: OfficePackage,
  part: string | undefined,
  { master, size }: { readonly master: Master; readonly size: Size },
): Pick<Inheritance, "layout" | "sheets"> {
  const root = part === undefined ? undefined : office.xml(part);
  const layout: readonly SheetShape[] = sheetShapesOf(root);
  const shown = ["0", "false"].includes(root?.attributes["showMasterSp"] ?? "");
  const above = shown ? [] : [master.sheet].filter((sheet) => sheet !== undefined);
  const own = part === undefined ? [] : [sheetOf(part, root, size)];
  return { layout, sheets: [...own, ...above] };
}

/**
 * Follows each slide to its layout and master, reading every one of them once.
 * @param office - The package
 * @param presentation - `p:presentation`
 * @returns {(slide: string) => Inheritance} What a slide part inherits
 */
export function inheritanceOf(
  office: OfficePackage,
  presentation: XmlElement | undefined,
): (slide: string) => Inheritance {
  const defaults = listStyleOf(child(presentation, "p:defaultTextStyle"));
  const { cx = 9_144_000, cy = 6_858_000 } = child(presentation, "p:sldSz")?.attributes ?? {};
  const size = { width: Number(cx), height: Number(cy) };
  const masters = new Map<string | undefined, Master>();
  const layouts = new Map<string, Inheritance>();
  const load = (part: string | undefined): Inheritance => {
    const masterPart = part && office.related(part, "slideMaster")[0]?.target;
    let master = masters.get(masterPart);
    if (!master) {
      master = masterOf(office, masterPart, size);
      masters.set(masterPart, master);
    }
    return { ...master, ...layoutOf(office, part, { master, size }), defaults };
  };
  return (slide) => {
    const part = office.related(slide, "slideLayout")[0]?.target;
    let layout = layouts.get(part ?? "");
    if (!layout) {
      layout = load(part);
      layouts.set(part ?? "", layout);
    }
    return layout;
  };
}
