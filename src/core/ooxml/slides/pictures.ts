/** Pictures on a slide: their own shape, a fill, or the poster of a video. */
import type { Block, Inline } from "../../model.ts";
import { outsideHref } from "../../walk.ts";
import { child, elements, type XmlElement } from "../../xml.ts";
import { isOn } from "./compat.ts";
import { relationOf, type SlideContext } from "./context.ts";
import { nonVisualOf } from "./placeholders.ts";
import { decoded, hrefOf } from "./text.ts";

/** Elements of `p:nvPr` that make a picture stand for a video or a sound. */
const MEDIA: Readonly<Record<string, true>> = {
  "a:videoFile": true,
  "a:audioFile": true,
  "a:audioCd": true,
  "a:wavAudioFile": true,
  "a:quickTimeFile": true,
};

/**
 * Tells whether Office marked a picture as needing no description, with `adec:decorative`.
 * @param properties - `p:cNvPr` of its shape
 * @returns {boolean} True for decoration
 */
export function isDecorative(properties: XmlElement | undefined): boolean {
  return elements(child(properties, "a:extLst"))
    .flatMap((extension) => elements(extension))
    .some((node) => node.name.endsWith(":decorative") && isOn(node.attributes["val"]));
}

/**
 * Reads the description of a shape.
 * @param properties - `p:cNvPr`
 * @returns {string} Its description, else its title
 */
export function describedBy(properties: XmlElement | undefined): string {
  const { descr = "", title = "" } = properties?.attributes ?? {};
  return descr.trim() || title.trim();
}

/* The embedded bytes, or the address a linked picture names. */
function sourceOf(
  blip: XmlElement,
  context: SlideContext,
): { readonly attachment: string } | { readonly href: string } | undefined {
  const { "r:embed": embed, "r:link": link } = blip.attributes;
  const relation = relationOf(context.office, context.part, embed || link);
  if (!relation) return undefined;
  if (relation.external) {
    const href = outsideHref(relation.target);
    return href === undefined ? undefined : { href };
  }
  const attachment = context.office.attach(relation.target, context.page);
  return attachment === undefined ? undefined : { attachment };
}

function altOf(properties: XmlElement | undefined, context: SlideContext): string {
  const written = describedBy(properties);
  if (!written && !isDecorative(properties)) {
    context.reading.losses.add("image-without-alt", { page: context.page });
  }
  const alt = decoded(written);
  if (alt !== written) context.reading.losses.add("unmapped-text", { page: context.page });
  return alt;
}

/**
 * Reads the picture of a blip fill.
 * @param fill - `p:blipFill` or `a:blipFill`
 * @param properties - `p:cNvPr` of the shape that shows it
 * @param context - Where it stands
 * @returns {Inline | undefined} The image, wrapped in the link of its shape
 */
export function imageOf(
  fill: XmlElement | undefined,
  properties: XmlElement | undefined,
  context: SlideContext,
): Inline | undefined {
  const blip = child(fill, "a:blip");
  if (!blip?.attributes["r:embed"] && !blip?.attributes["r:link"]) return undefined;
  const source = sourceOf(blip, context);
  if (!source) {
    context.reading.losses.add("damaged", { page: context.page, detail: "picture" });
    return undefined;
  }
  const alt = altOf(properties, context);
  const image: Inline = { type: "image", ...source, ...(alt && { alt }) };
  const click = child(properties, "a:hlinkClick");
  const href = click && hrefOf(click, context);
  return href === undefined ? image : { type: "link", href, content: [image] };
}

/**
 * Reads a picture shape. A video or a sound is lost, its poster stays only when described.
 * @param picture - `p:pic`
 * @param context - Where it stands
 * @returns {Block[]} A paragraph with the image
 */
export function pictureBlocks(picture: XmlElement, context: SlideContext): Block[] {
  const nonVisual = nonVisualOf(picture);
  const properties = child(nonVisual, "p:cNvPr");
  const media = elements(child(nonVisual, "p:nvPr")).some((node) =>
    Object.hasOwn(MEDIA, node.name),
  );
  if (media) context.reading.losses.add("media", { page: context.page });
  if (media && !describedBy(properties)) return [];
  const image = imageOf(child(picture, "p:blipFill"), properties, context);
  return image ? [{ type: "paragraph", content: [image] }] : [];
}
