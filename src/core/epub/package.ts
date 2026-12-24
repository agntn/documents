/** Reads the package document of a book: what it says about itself, its files and their order. */
import { decodeReferences } from "../html/tokenizer.ts";
import { definedOnly, isoDate, splitAuthors } from "../metadata.ts";
import type { Metadata } from "../model.ts";
import { findPart, parsePart, type PartSource, resolvePart } from "../parts.ts";
import { MalformedError } from "../errors.ts";
import { elements, type XmlElement } from "../xml.ts";

export const PREFIXES: Readonly<Record<string, string>> = {
  "http://www.idpf.org/2007/opf": "opf",
  "http://purl.org/dc/elements/1.1/": "dc",
  "http://purl.org/dc/terms/": "dcterms",
  "http://www.daisy.org/z3986/2005/ncx/": "ncx",
  "urn:oasis:names:tc:opendocument:xmlns:container": "ocf",
  "http://www.w3.org/2001/04/xmlenc#": "enc",
};

/** One file the manifest lists. */
export interface Item {
  readonly id: string;
  readonly href: string;
  /** Path inside the archive, nothing when the file isn't there. */
  readonly path: string | undefined;
  readonly mediaType: string;
  readonly properties: readonly string[];
}

export interface Package {
  readonly path: string;
  readonly metadata: Metadata;
  /** Files in reading order, each once, missing ones left out. */
  readonly spine: readonly Item[];
  /** Spine entries with no file. */
  readonly missing: readonly string[];
  readonly items: readonly Item[];
  /** The EPUB 3 navigation document. */
  readonly nav?: Item;
  /** The EPUB 2 table of contents. */
  readonly ncx?: Item;
  /** The page an EPUB 2 guide names as the table of contents. */
  readonly tocPage?: string;
}

/**
 * Gives the name of an element without its prefix.
 * @param element - Any element
 * @returns {string} The local name
 */
export function localName(element: XmlElement): string {
  return element.name.slice(element.name.indexOf(":") + 1);
}

/**
 * Lists the elements directly inside another by local name, whatever namespace the file uses.
 * @param parent - The outer element
 * @param name - Local name
 * @returns {XmlElement[]} In document order
 */
export function named(parent: XmlElement | undefined, name: string): XmlElement[] {
  return elements(parent).filter((element) => localName(element) === name);
}

/**
 * Longest path a book may use. Every link and picture resolves against the path of its file, so a
 * file name of thousands of folders would cost that much each time.
 */
const MAX_PATH = 1024;

function packagePath(source: PartSource): string {
  const container = parsePart(source, "META-INF/container.xml");
  const rootfiles = named(named(container, "rootfiles")[0], "rootfile");
  for (const rootfile of rootfiles) {
    const path = rootfile.attributes["full-path"];
    const found = path === undefined ? undefined : findPart(source.zip, "", path);
    if (found !== undefined && found.length <= MAX_PATH) return found;
  }
  const fallback = source.zip.names().find((name) => name.toLowerCase().endsWith(".opf"));
  if (fallback === undefined || fallback.length > MAX_PATH) {
    throw new MalformedError("the book has no package document");
  }
  return fallback;
}

/** Finds manifest paths that are wrong by the file name alone, when only one file has it. */
class Paths {
  readonly #source: PartSource;
  readonly #from: string;
  #names: Map<string, string | undefined> | undefined;

  constructor(source: PartSource, from: string) {
    this.#source = source;
    this.#from = from;
  }

  find(href: string): string | undefined {
    const found = findPart(this.#source.zip, this.#from, href);
    if (found !== undefined) return found;
    const wanted = resolvePart("", href).split("/").at(-1) ?? "";
    return this.#byName().get(wanted.toLowerCase());
  }

  #byName(): ReadonlyMap<string, string | undefined> {
    if (this.#names) return this.#names;
    this.#names = new Map();
    for (const path of this.#source.zip.names()) {
      const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
      this.#names.set(name, this.#names.has(name) ? undefined : path);
    }
    return this.#names;
  }
}

function withinReach(path: string | undefined): string | undefined {
  return path !== undefined && path.length <= MAX_PATH ? path : undefined;
}

function itemsOf(manifest: XmlElement | undefined, paths: Paths): Item[] {
  return named(manifest, "item").map(({ attributes }) => {
    const href = attributes["href"] ?? "";
    return {
      id: attributes["id"] ?? "",
      href,
      path: href === "" ? undefined : withinReach(paths.find(href)),
      mediaType: (attributes["media-type"] ?? "").toLowerCase(),
      properties: (attributes["properties"] ?? "").split(/\s+/u),
    };
  });
}

interface Order {
  readonly spine: readonly Item[];
  readonly missing: readonly string[];
}

function orderOf(spine: XmlElement | undefined, items: ReadonlyMap<string, Item>): Order {
  const seen = new Set<string>();
  const found: Item[] = [];
  const missing: string[] = [];
  for (const { attributes } of named(spine, "itemref")) {
    const idref = attributes["idref"] ?? "";
    const item = items.get(idref);
    if (item?.path === undefined) missing.push(item?.href || idref);
    else if (!seen.has(item.path)) {
      seen.add(item.path);
      found.push(item);
    }
  }
  return { spine: found, missing };
}

/** One Dublin Core element with what the `meta` elements of EPUB 3 say about it. */
interface Term {
  readonly name: string;
  readonly value: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly refined: ReadonlyMap<string, string>;
}

function metadataElements(metadata: XmlElement | undefined): XmlElement[] {
  const found: XmlElement[] = [];
  const waiting = elements(metadata).toReversed();
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    found.push(next);
    for (const element of elements(next).toReversed()) waiting.push(element);
  }
  return found;
}

function ownText({ children }: XmlElement): string {
  return children.filter((node) => typeof node === "string").join("");
}

/** The Dublin Core values and the `meta` entries of a package. */
class Terms {
  readonly #terms: Term[] = [];
  /** Properties that refine an element, by its id. */
  readonly #refinements = new Map<string, Map<string, string>>();

  constructor(metadata: XmlElement | undefined) {
    const found = metadataElements(metadata);
    for (const element of found) this.#refine(element);
    for (const element of found) this.#add(element);
  }

  all(name: string): readonly Term[] {
    return this.#terms.filter((term) => term.name === name);
  }

  first(name: string): string | undefined {
    return this.all(name)[0]?.value;
  }

  #refine(element: XmlElement): void {
    const { refines, property } = element.attributes;
    if (localName(element) !== "meta" || !refines || !property) return;
    const id = refines.replace(/^#/u, "");
    const known = this.#refinements.get(id) ?? new Map<string, string>();
    this.#refinements.set(id, known.set(property, ownText(element).trim()));
  }

  #add(element: XmlElement): void {
    const { attributes } = element;
    const isMeta = localName(element) === "meta";
    if (isMeta && attributes["refines"]) return;
    const [name, raw] = isMeta ? metaTerm(element) : [localName(element), ownText(element)];
    const value = raw.replaceAll(/\s+/gu, " ").trim();
    if (name === undefined || value === "") return;
    const refined = this.#refinements.get(attributes["id"] ?? "") ?? new Map<string, string>();
    this.#terms.push({ name, value, attributes, refined });
  }
}

function metaTerm(element: XmlElement): readonly [string | undefined, string] {
  const { attributes } = element;
  return [attributes["property"] ?? attributes["name"], attributes["content"] ?? ownText(element)];
}

function roleOf({ refined, attributes }: Term): string | undefined {
  return (refined.get("role") ?? attributes["opf:role"])?.toLowerCase();
}

function authorsOf(terms: Terms): string[] | undefined {
  const creators = terms
    .all("creator")
    .flatMap((term) => splitAuthors(term.value).map((value) => ({ ...term, value })));
  const authors = creators.filter((term) => roleOf(term) === "aut");
  const chosen = authors.length > 0 ? authors : creators.filter((term) => !roleOf(term));
  return chosen.length > 0 ? [...new Set(chosen.map((term) => term.value))] : undefined;
}

function titleOf(terms: Terms): string | undefined {
  const titles = terms.all("title");
  const main = titles.find((term) => term.refined.get("title-type") === "main");
  return (main ?? titles[0])?.value;
}

function isIsbn({ value, attributes }: Term): boolean {
  return /^urn:isbn:/iu.test(value) || attributes["opf:scheme"]?.toLowerCase() === "isbn";
}

function identifierOf(terms: Terms, unique: string | undefined): string | undefined {
  const all = terms.all("identifier");
  const chosen = all.find(isIsbn) ?? all.find((term) => term.attributes["id"] === unique) ?? all[0];
  return chosen?.value;
}

function dateOf(terms: Terms, modification: boolean): string | undefined {
  const dates = terms.all("date").filter(({ attributes }) => {
    return (attributes["opf:event"]?.toLowerCase() === "modification") === modification;
  });
  return isoDate(dates[0]?.value);
}

function descriptionOf(terms: Terms): string | undefined {
  const value = terms.first("description");
  if (value === undefined || !value.includes("<")) return value;
  /** Tags are cut out without a tree, which a long run of them would make huge. */
  const stripped = value
    .replaceAll(/<\/(?:p|div|li|h\d)>|<br\s*\/?>/giu, " ")
    .replaceAll(/<[^<>]*>/gu, "");
  const text = decodeReferences(stripped).replaceAll(/\s+/gu, " ").trim();
  return text === "" ? undefined : text;
}

function generatorOf(terms: Terms): string | undefined {
  const signed = terms.all("contributor").find((term) => roleOf(term) === "bkp");
  return terms.first("generator") ?? signed?.value;
}

function metadataOf(terms: Terms, unique: string | undefined): Metadata {
  const keywords = [...new Set(terms.all("subject").map((term) => term.value))];
  return definedOnly({
    title: titleOf(terms),
    authors: authorsOf(terms),
    description: descriptionOf(terms),
    keywords: keywords.length > 0 ? keywords : undefined,
    language: terms.first("language"),
    publisher: terms.first("publisher"),
    identifier: identifierOf(terms, unique),
    created: dateOf(terms, false),
    modified: isoDate(terms.first("dcterms:modified")) ?? dateOf(terms, true),
    generator: generatorOf(terms),
  });
}

function tocPageOf(guide: XmlElement | undefined, paths: Paths): string | undefined {
  const reference = named(guide, "reference").find(
    ({ attributes }) => attributes["type"]?.toLowerCase() === "toc",
  );
  const href = reference?.attributes["href"];
  return href === undefined ? undefined : paths.find(href);
}

/**
 * Reads the package document of a book.
 * @param source - The archive, the namespaces and the losses
 * @returns {Package} Metadata, files and reading order
 * @throws {MalformedError} When there is no package document to read
 */
export function readPackage(source: PartSource): Package {
  const path = packagePath(source);
  const root = parsePart(source, path);
  if (!root) throw new MalformedError("the package document of the book is empty");
  const paths = new Paths(source, path);
  const items = itemsOf(named(root, "manifest")[0], paths);
  const byId = new Map(items.map((item) => [item.id, item]));
  const spine = named(root, "spine")[0];
  const terms = new Terms(named(root, "metadata")[0]);
  const nav = items.find((item) => item.properties.includes("nav"));
  const ncx =
    byId.get(spine?.attributes["toc"] ?? "") ??
    items.find((item) => item.mediaType === "application/x-dtbncx+xml");
  const tocPage = tocPageOf(named(root, "guide")[0], paths);
  return {
    path,
    metadata: metadataOf(terms, root.attributes["unique-identifier"]),
    ...orderOf(spine, byId),
    items,
    ...(nav && { nav }),
    ...(ncx && { ncx }),
    ...(tocPage !== undefined && { tocPage }),
  };
}
