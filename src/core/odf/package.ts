/** The package an OpenDocument file is: its XML parts and what it says about itself. */
import { EncryptedError, MalformedError } from "../errors.ts";
import type { Reading } from "../format.ts";
import { definedOnly, isoDate, splitAuthors, splitKeywords } from "../metadata.ts";
import type { Metadata } from "../model.ts";
import { parsePart, type PartSource } from "../parts.ts";
import { child, descendants, elements, textOf, type XmlElement, type XmlPrefixes } from "../xml.ts";
import { Zip } from "../zip.ts";
import { withoutPrivate } from "./glyphs.ts";

const URN = "urn:oasis:names:tc:opendocument:xmlns:";

/** MathML keeps no prefix, so a formula reads the same here as in a web page. */
export const PREFIXES: XmlPrefixes = {
  [`${URN}office:1.0`]: "office",
  [`${URN}style:1.0`]: "style",
  [`${URN}text:1.0`]: "text",
  [`${URN}table:1.0`]: "table",
  [`${URN}drawing:1.0`]: "draw",
  /** 3D scenes are drawn shapes too. */
  [`${URN}dr3d:1.0`]: "draw",
  [`${URN}xsl-fo-compatible:1.0`]: "fo",
  [`${URN}meta:1.0`]: "meta",
  [`${URN}datastyle:1.0`]: "number",
  [`${URN}svg-compatible:1.0`]: "svg",
  [`${URN}presentation:1.0`]: "presentation",
  [`${URN}chart:1.0`]: "chart",
  [`${URN}manifest:1.0`]: "manifest",
  "http://www.w3.org/1999/xlink": "xlink",
  "http://purl.org/dc/elements/1.1/": "dc",
  "http://www.w3.org/1998/Math/MathML": "",
};

/** A Basic module or a script, not the empty library lists LibreOffice always writes. */
const MACRO = /^(?:Basic\/[^/]+\/(?!script-lb\.xml$)[^/]+\.xml|Scripts\/.*[^/])$/u;

/**
 * Opens the archive, refusing an encrypted one and noting macros.
 * @param bytes - The file
 * @param reading - The read this belongs to
 * @returns {PartSource} Where parts come from
 * @throws {EncryptedError} When the manifest says the parts are encrypted
 */
export function openPackage(bytes: Uint8Array, reading: Reading): PartSource {
  const zip = new Zip(bytes, reading.budget, reading.losses);
  const source = { zip, prefixes: PREFIXES, losses: reading.losses };
  const manifest = parsePart(source, "META-INF/manifest.xml");
  if (descendants(manifest, "manifest:encryption-data").next().done !== true) {
    throw new EncryptedError("the OpenDocument file is encrypted", {
      format: reading.format,
      reason: "unsupported",
    });
  }
  if (zip.names().some((name) => MACRO.test(name))) reading.losses.add("macro");
  return source;
}

/**
 * Reads the body of `content.xml` for one kind of document.
 * @param root - The parsed part
 * @param name - `office:text`, `office:presentation` or `office:spreadsheet`
 * @returns {XmlElement} The body
 * @throws {MalformedError} When the file has no such body
 */
export function bodyOf(root: XmlElement | undefined, name: string): XmlElement {
  const body = child(root, "office:body", name);
  if (!body) throw new MalformedError(`content.xml has no ${name} body`);
  return body;
}

/** What `meta.xml` says. */
export interface Meta {
  readonly metadata: Metadata;
  /** Pages the producing program counted, when it did. */
  readonly pageCount?: number;
}

/**
 * Reads `meta.xml`.
 * @param source - The archive
 * @returns {Meta} Metadata and the page statistic
 */
export function readMeta(source: PartSource): Meta {
  const meta = child(parsePart(source, "meta.xml"), "office:meta");
  const clean = (text: string): string =>
    withoutPrivate(text, () => {
      source.losses.add("unmapped-text");
    }).trim();
  const one = (name: string): string | undefined => clean(textOf(child(meta, name))) || undefined;
  const authors = splitAuthors(one("meta:initial-creator") ?? one("dc:creator") ?? "");
  const keywords = elements(meta, "meta:keyword").flatMap((node) =>
    splitKeywords(clean(textOf(node))),
  );
  const statistic = child(meta, "meta:document-statistic")?.attributes["meta:page-count"];
  const pages = Number(statistic);
  const metadata = definedOnly({
    title: one("dc:title"),
    authors: authors.length > 0 ? authors : undefined,
    subject: one("dc:subject"),
    description: one("dc:description"),
    keywords: keywords.length > 0 ? [...new Set(keywords)] : undefined,
    language: one("dc:language"),
    created: isoDate(one("meta:creation-date")),
    modified: isoDate(one("dc:date")),
    generator: one("meta:generator"),
  });
  return Number.isSafeInteger(pages) && pages > 0 ? { metadata, pageCount: pages } : { metadata };
}

/**
 * Reads a repeat or span count, capped since the file may claim anything.
 * @param value - The attribute, if there is one
 * @param most - The cap
 * @returns {number} At least 1
 */
export function countOf(value: string | undefined, most: number): number {
  const count = Math.trunc(Number(value ?? 1)) || 1;
  return Math.min(Math.max(count, 1), most);
}
