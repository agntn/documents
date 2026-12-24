/** Reads the table of contents of a book: the EPUB 3 navigation document or the EPUB 2 NCX. */
import { findPart, parsePart, type PartSource } from "../parts.ts";
import { descendants, elements, textOf, type XmlElement } from "../xml.ts";
import { named } from "./package.ts";

/** One line of the contents, with the file it leads to. */
export interface Entry {
  readonly title: string;
  readonly level: number;
  readonly path?: string;
}

function labelText(element: XmlElement): string {
  let text = "";
  for (const node of element.children) {
    if (typeof node === "string") text += node;
    else if (node.name === "img") text += node.attributes["alt"] ?? "";
    else text += labelText(node);
  }
  return text;
}

function collapsed(text: string): string {
  return text.replaceAll(/\s+/gu, " ").trim();
}

/** The entries of the contents so far, links resolved from the file that lists them. */
class Contents {
  readonly entries: Entry[] = [];
  readonly #source: PartSource;
  readonly #path: string;

  constructor(source: PartSource, path: string) {
    this.#source = source;
    this.#path = path;
  }

  add(label: string, href: string | undefined, level: number): void {
    const title = collapsed(label);
    if (title === "") return;
    const target = href === undefined ? undefined : findPart(this.#source.zip, this.#path, href);
    this.entries.push({ title, level, ...(target !== undefined && { path: target }) });
  }
}

function listEntries(list: XmlElement, level: number, contents: Contents): void {
  for (const item of named(list, "li")) {
    const label = elements(item).find((node) => node.name === "a" || node.name === "span");
    if (label) contents.add(labelText(label), label.attributes["href"], level);
    for (const nested of named(item, "ol")) listEntries(nested, level + 1, contents);
  }
}

function tocList(root: XmlElement): XmlElement | undefined {
  const navs = [...descendants(root, "nav")];
  const toc =
    navs.find((nav) => (nav.attributes["epub:type"] ?? "").split(/\s+/u).includes("toc")) ??
    navs.find((nav) => nav.attributes["role"] === "doc-toc") ??
    navs[0];
  return toc && [...descendants(toc, "ol")][0];
}

/**
 * Reads the contents of an EPUB 3 navigation document.
 * @param root - The parsed document
 * @param source - The book
 * @param path - Where the document is, to resolve its links
 * @returns {Entry[]} In order, empty when it has no list
 */
export function navEntries(root: XmlElement, source: PartSource, path: string): Entry[] {
  const contents = new Contents(source, path);
  const list = tocList(root);
  if (list) listEntries(list, 1, contents);
  return contents.entries;
}

function pointEntries(parent: XmlElement, level: number, contents: Contents): void {
  for (const point of named(parent, "navPoint")) {
    const label = named(named(point, "navLabel")[0], "text")[0];
    const href = named(point, "content")[0]?.attributes["src"];
    contents.add(textOf(label), href, level);
    pointEntries(point, level + 1, contents);
  }
}

/**
 * Reads the contents of an EPUB 2 NCX.
 * @param source - The book
 * @param path - The NCX
 * @returns {Entry[]} In order, empty when it has no map
 */
export function ncxEntries(source: PartSource, path: string): Entry[] {
  const contents = new Contents(source, path);
  const map = named(parsePart(source, path), "navMap")[0];
  if (map) pointEntries(map, 1, contents);
  return contents.entries;
}
