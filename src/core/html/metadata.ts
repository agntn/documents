/** What a page says about itself in its `title`, its `meta` elements and its `lang`. */
import { definedOnly, isoDate, splitAuthors, splitKeywords } from "../metadata.ts";
import type { Metadata } from "../model.ts";
import { textOf, type XmlElement } from "../xml.ts";

/** The `meta` names that fill each field, best first. */
const NAMES: Readonly<Record<string, readonly string[]>> = {
  title: ["og:title", "dc.title", "dcterms.title", "citation_title"],
  author: ["author", "dc.creator", "dcterms.creator", "citation_author"],
  description: ["description", "dc.description", "dcterms.description", "og:description"],
  keywords: ["keywords"],
  subject: ["subject", "dc.subject", "dcterms.subject"],
  publisher: ["publisher", "dc.publisher", "dcterms.publisher", "citation_publisher"],
  identifier: ["dc.identifier", "dcterms.identifier", "citation_doi"],
  created: [
    "dcterms.created",
    "dcterms.date",
    "dc.date",
    "date",
    "article:published_time",
    "created",
  ],
  modified: ["dcterms.modified", "article:modified_time", "last-modified", "changed", "modified"],
  generator: ["generator"],
  language: ["content-language", "dc.language"],
};

interface Found {
  /** Lowercase `name`, `property` or `http-equiv` to every entry under it. */
  readonly meta: ReadonlyMap<string, readonly (readonly [string, string])[]>;
  readonly title: string;
  readonly language: string;
}

function metaEntry(element: XmlElement): readonly [string, string] | undefined {
  const { attributes } = element;
  const name = attributes["name"] ?? attributes["property"] ?? attributes["http-equiv"];
  const content = attributes["content"]?.trim() ?? "";
  return name === undefined || content === "" ? undefined : [name.trim().toLowerCase(), content];
}

function* described(root: XmlElement): Generator<XmlElement, void> {
  const waiting: XmlElement[] = [root];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    yield next;
    for (let at = next.children.length - 1; at >= 0; at--) {
      const node = next.children[at]!;
      if (typeof node === "string" || node.name === "template") continue;
      if (node.name !== "svg" && node.name !== "math") waiting.push(node);
    }
  }
}

function languageOf({ attributes }: XmlElement): string {
  return attributes["lang"] ?? attributes["xml:lang"] ?? "";
}

function collect(root: XmlElement): Found {
  const entries: (readonly [string, string])[] = [];
  let title = "";
  let language = "";
  for (const element of described(root)) {
    if (element.name === "html") language ||= languageOf(element);
    else if (element.name === "title") title ||= textOf(element);
    else if (element.name === "meta") {
      const entry = metaEntry(element);
      if (entry) entries.push(entry);
    }
  }
  return { meta: Map.groupBy(entries, ([name]) => name), title, language };
}

function collapsed(text: string): string | undefined {
  const value = text.replaceAll(/\s+/gu, " ").trim();
  return value === "" ? undefined : value;
}

function valuesOf({ meta }: Found, field: string): readonly string[] {
  for (const name of NAMES[field]!) {
    const entries = meta.get(name);
    if (entries) return entries.map(([, content]) => content);
  }
  return [];
}

function first(found: Found, field: string): string | undefined {
  return collapsed(valuesOf(found, field)[0] ?? "");
}

function authorsOf(found: Found): string[] | undefined {
  const authors = valuesOf(found, "author").flatMap(splitAuthors);
  return authors.length > 0 ? [...new Set(authors)] : undefined;
}

/**
 * Reads what a page says about itself.
 * @param root - The parsed page
 * @returns {Metadata} Title, authors, dates and the rest, without the page count
 */
export function pageMetadata(root: XmlElement): Metadata {
  const found = collect(root);
  const keywords = splitKeywords(valuesOf(found, "keywords").join(","));
  return definedOnly({
    title: collapsed(found.title) ?? first(found, "title"),
    authors: authorsOf(found),
    subject: first(found, "subject"),
    description: first(found, "description"),
    keywords: keywords.length > 0 ? keywords : undefined,
    language: collapsed(found.language) ?? first(found, "language"),
    publisher: first(found, "publisher"),
    identifier: first(found, "identifier"),
    created: isoDate(first(found, "created")),
    modified: isoDate(first(found, "modified")),
    generator: first(found, "generator"),
  });
}
