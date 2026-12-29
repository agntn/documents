/** Pictures, drawings, embedded things and form fields, as far as a reader can keep them. */
import { endingOf } from "../attachments.ts";
import { binaryBytes } from "../bytes.ts";
import type { LossKind } from "../model.ts";
import { descendants, elements, textOf, type XmlElement } from "../xml.ts";
import type { Converter, PictureSource, Spot } from "./convert.ts";

/** What leaving out an embedded thing is called. */
const EMBEDS: Readonly<Record<string, LossKind>> = {
  applet: "object",
  audio: "media",
  canvas: "object",
  embed: "object",
  frame: "object",
  iframe: "object",
  object: "object",
  video: "media",
};

function collapsed(text: string | undefined): string {
  return (text ?? "").replaceAll(/\s+/gu, " ").trim();
}

function percentBytes(payload: string): Uint8Array {
  const source = new TextEncoder().encode(payload);
  const bytes = new Uint8Array(source.length);
  let length = 0;
  for (let at = 0; at < source.length; at++) {
    const isEscape = source[at] === 0x25 && at + 2 < source.length;
    const hex = isEscape ? String.fromCodePoint(source[at + 1]!, source[at + 2]!) : "";
    if (/^[\dA-Fa-f]{2}$/u.test(hex)) {
      bytes[length++] = Number.parseInt(hex, 16);
      at += 2;
    } else bytes[length++] = source[at]!;
  }
  return bytes.slice(0, length);
}

interface DataUri {
  readonly mediaType: string;
  readonly size?: number;
  readonly bytes: () => Uint8Array;
}

function dataUri(source: string): DataUri | undefined {
  const comma = source.indexOf(",");
  if (comma === -1) return undefined;
  const meta = source.slice(5, comma);
  const mediaType = meta.split(";")[0]!.trim().toLowerCase() || "text/plain";
  const payload = source.slice(comma + 1);
  if (!/;\s*base64\s*$/iu.test(meta)) return { mediaType, bytes: () => percentBytes(payload) };
  const packed = payload.replaceAll(/\s+/gu, "");
  if (packed.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(packed)) return undefined;
  const size =
    Math.floor((packed.length * 3) / 4) - (packed.length - packed.replaceAll("=", "").length);
  return { mediaType, size, bytes: () => binaryBytes(atob(packed)) };
}

function embedded(converter: Converter, source: string): PictureSource {
  const data = dataUri(source);
  if (!data) {
    converter.lose("damaged", "data: URI of a picture");
    return {};
  }
  const { reading, page } = converter.context;
  const name = reading.attachments.add({
    key: source,
    name: `image.${endingOf(data.mediaType)}`,
    role: "image",
    page,
    ...data,
  });
  return { attachment: name };
}

/** A picture source with what stands for it. */
interface Picture {
  readonly source: string;
  readonly alt: string;
}

function show(converter: Converter, { source, alt }: Picture, { flow, style }: Spot): void {
  if (source === "" && alt === "") return;
  let found: PictureSource = {};
  if (source.startsWith("data:")) found = embedded(converter, source);
  else if (source !== "") found = converter.context.picture(source);
  if (alt === "") converter.lose("image-without-alt");
  flow.line.add({ type: "image", ...found, ...(alt !== "" && { alt }) }, style.link);
}

function sourceOf(element: XmlElement): string {
  const source = element.attributes["src"]?.trim() ?? "";
  const late = element.attributes["data-src"]?.trim() ?? "";
  return late !== "" && (source === "" || source.startsWith("data:")) ? late : source;
}

export function image(converter: Converter, element: XmlElement, spot: Spot): void {
  show(converter, { source: sourceOf(element), alt: collapsed(element.attributes["alt"]) }, spot);
}

export function picture(converter: Converter, element: XmlElement, spot: Spot): void {
  const [inside] = descendants(element, "img");
  if (inside) converter.element(inside, spot);
}

function titleOf(element: XmlElement): string {
  const title = elements(element, "title")[0];
  return collapsed(title ? textOf(title) : element.attributes["aria-label"]);
}

function words(element: XmlElement, { flow, style }: Spot): number {
  let count = 0;
  for (const node of descendants(element, "text")) {
    const word = collapsed(textOf(node));
    if (word === "") continue;
    if (count++ > 0) flow.line.break(style.link);
    flow.line.text(word, style.marks, style.link);
  }
  return count;
}

/**
 * Keeps the pictures, the words and the title of a drawing, or notes the drawing as lost.
 * @param converter - The walk it is part of
 * @param element - The element
 * @param spot - Where it goes
 */
export function svg(converter: Converter, element: XmlElement, spot: Spot): void {
  const title = titleOf(element);
  let pictures = 0;
  for (const node of descendants(element, "image")) {
    const source = node.attributes["xlink:href"] ?? node.attributes["href"] ?? "";
    /** The title of the drawing stands for its first picture only. */
    show(converter, { source, alt: titleOf(node) || (pictures === 0 ? title : "") }, spot);
    pictures++;
  }
  if (words(element, spot) > 0 || pictures > 0) return;
  if (title === "") converter.lose("drawing");
  else spot.flow.line.add({ type: "image", alt: title }, spot.style.link);
}

export function embed(converter: Converter, element: XmlElement): void {
  converter.lose(EMBEDS[element.name]!);
}

function firstEnabled(element: XmlElement): XmlElement | undefined {
  for (const child of element.children) {
    if (typeof child === "string") continue;
    if (child.name === "option" || child.name === "optgroup") {
      if (child.attributes["disabled"] !== undefined) continue;
      if (child.name === "option") return child;
    }
    const option = firstEnabled(child);
    if (option) return option;
  }
  return undefined;
}

function selection(element: XmlElement, options: readonly XmlElement[]): readonly XmlElement[] {
  if (element.attributes["multiple"] !== undefined || Number(element.attributes["size"]) > 1) {
    return options;
  }
  const chosen =
    options.findLast((option) => option.attributes["selected"] !== undefined) ??
    firstEnabled(element);
  return chosen ? [chosen] : [];
}

/**
 * Text a `select` shows: its chosen option, or all of them in an open list.
 * @param converter - The walk it is part of
 * @param element - The element
 * @param spot - Where it goes
 */
export function select(converter: Converter, element: XmlElement, spot: Spot): void {
  const { flow, style } = spot;
  const options = [...descendants(element, "option")];
  const shown = selection(element, options);
  flow.line.space();
  for (const [at, option] of shown.entries()) {
    if (at > 0) flow.line.break(style.link);
    flow.line.text(option.attributes["label"] || textOf(option), style.marks, style.link);
  }
  const rest = options.length - shown.length;
  if (rest > 0) converter.lose("hidden-text", "options of a drop-down list", rest);
}

export function textarea(converter: Converter, element: XmlElement, { flow, style }: Spot): void {
  const value = textOf(element).replace(/^\n/u, "").trimEnd();
  if (value === "") return;
  flow.line.space();
  converter.lines(value, { flow, style });
}

const TOGGLES: Readonly<Record<string, readonly [string, string]>> = {
  checkbox: ["☐ ", "☒ "],
  radio: ["○ ", "◉ "],
};

/**
 * What a form field shows: its value, or whether it is ticked.
 * @param converter - The walk it is part of
 * @param element - The element
 * @param spot - Where it goes
 */
export function field(converter: Converter, element: XmlElement, spot: Spot): void {
  const { flow, style } = spot;
  const type = element.attributes["type"]?.trim().toLowerCase() ?? "text";
  if (type === "image") {
    image(converter, element, spot);
  } else if (Object.hasOwn(TOGGLES, type)) {
    const [off, on] = TOGGLES[type]!;
    flow.line.space();
    flow.line.text(element.attributes["checked"] === undefined ? off : on, style.marks, style.link);
  } else if (!/^(?:hidden|password|file|range|color)$/u.test(type)) {
    const value = element.attributes["value"] ?? "";
    if (value !== "") flow.line.space();
    flow.line.text(value, style.marks, style.link);
  }
}
