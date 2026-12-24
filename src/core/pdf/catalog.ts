/** Reads what a PDF says about itself: title, bookmarks, page numbers, layers and files inside. */
import { LimitError } from "../errors.ts";
import { definedOnly, isoDate, splitAuthors, splitKeywords } from "../metadata.ts";
import type { Metadata, OutlineEntry } from "../model.ts";
import { child, descendants, parseXml, textOf, type XmlElement } from "../xml.ts";
import type { PdfFile, PdfPage } from "./file.ts";
import { type PdfDict, PdfRef, PdfString, type PdfValue } from "./objects.ts";

/** Nodes of a tree this walks before it stops. */
const MAX_NODES = 50_000;
const MAX_LEVEL = 32;

/** What the rest of the reader needs from the catalog. */
export class Catalog {
  readonly #file: PdfFile;
  /** Page numbers by the object of the page, the first one for a page listed twice. */
  readonly #pages = new Map<number, number>();
  readonly #count: number;
  #destinations: ReadonlyMap<string, PdfValue> | undefined;

  /**
   * @param file - The PDF
   * @param pages - Its pages in order
   */
  constructor(file: PdfFile, pages: readonly PdfPage[]) {
    this.#file = file;
    this.#count = pages.length;
    for (const [at, { ref }] of pages.entries()) {
      if (ref && !this.#pages.has(ref.number)) this.#pages.set(ref.number, at + 1);
    }
  }

  /**
   * Reads title, author and dates from the info dictionary, and from XMP where that is silent.
   * @param pages - How many pages there are
   * @returns {Metadata} What the file says
   */
  metadata(pages: number): Metadata {
    const { catalog, info, encrypted } = this.#file;
    const text: InfoText = (key) => this.#file.text(info.get(key));
    const extra = this.#xmp();
    return definedOnly({
      ...about(text, extra),
      language: this.#file.text(catalog.get("Lang")) ?? extra.language,
      publisher: extra.publisher,
      identifier: extra.identifier,
      ...origin(text, extra),
      pages,
      encrypted: encrypted ? true : undefined,
    });
  }

  /**
   * Reads the bookmarks.
   * @returns {OutlineEntry[]} In order, with the page each leads to
   */
  outline(): OutlineEntry[] {
    const file = this.#file;
    const entries: OutlineEntry[] = [];
    const seen = new Set<PdfDict>();
    const root = file.dict(file.catalog.get("Outlines"));
    const waiting = [{ node: root?.get("First"), level: 1 }];
    for (let next = waiting.pop(); next && seen.size < MAX_NODES; next = waiting.pop()) {
      const node = file.dict(next.node);
      if (!node || seen.has(node)) continue;
      seen.add(node);
      const entry = this.#bookmark(node, next.level);
      if (entry) entries.push(entry);
      waiting.push({ node: node.get("Next"), level: next.level });
      if (next.level < MAX_LEVEL) waiting.push({ node: node.get("First"), level: next.level + 1 });
    }
    return entries;
  }

  /**
   * Reads one bookmark.
   * @param node - Its dictionary
   * @param level - How deep it sits, from 1
   * @returns {OutlineEntry | undefined} Nothing for one without a title
   */
  #bookmark(node: PdfDict, level: number): OutlineEntry | undefined {
    const title = this.#file.text(node.get("Title"))?.replaceAll(/\s+/gu, " ");
    const page = this.pageOf(node.get("Dest") ?? this.#action(node.get("A")));
    if (title === undefined) return undefined;
    return { title, level, ...(page !== undefined && { page }) };
  }

  /**
   * Finds the page a destination is on.
   * @param value - A name, or a page with a place on it
   * @returns {number | undefined} Counted from 1
   */
  pageOf(value: PdfValue | undefined): number | undefined {
    const file = this.#file;
    let target = file.resolve(value);
    /** A dictionary may wrap the destination, once: one inside another could go round forever. */
    const dict = file.dict(target);
    if (dict) target = file.resolve(dict.get("D"));
    if (Array.isArray(target)) return this.#pageNumber((target as readonly PdfValue[])[0]);
    const name = target instanceof PdfString ? target.raw : file.name(target);
    if (name === undefined) return undefined;
    this.#destinations ??= this.#named();
    const found = file.resolve(this.#destinations.get(name));
    const [first] = file.list(file.dict(found)?.get("D") ?? found);
    return this.#pageNumber(first);
  }

  /**
   * Reads the numbers printed on the pages.
   * @param count - How many pages there are
   * @returns {string[]} One per page, the plain number where the file says nothing
   */
  labels(count: number): string[] {
    const file = this.#file;
    const ranges = this.#tree(file.catalog.get("PageLabels"), "Nums")
      .flatMap(([key, value]) => {
        const from = file.number(key);
        const style = file.dict(value);
        return from === undefined || !style ? [] : [{ from, style }];
      })
      .sort((a, b) => a.from - b.from);
    const labels = Array.from({ length: count }, (_, at) => `${at + 1}`);
    for (const [at, { from, style }] of ranges.entries()) {
      const to = Math.min(count, ranges[at + 1]?.from ?? count);
      const prefix = file.text(style.get("P")) ?? "";
      const start = file.number(style.get("St")) ?? 1;
      const kind = file.name(style.get("S"));
      for (let page = Math.max(0, from); page < to; page++) {
        /** Every page of the range carries the prefix again. */
        file.budget.spend(prefix.length);
        labels[page] = prefix + numeral(start + page - from, kind);
      }
    }
    return labels;
  }

  /**
   * Lists the layers that don't show when the file is opened.
   * @returns {ReadonlySet<number>} Their object numbers
   */
  hiddenLayers(): ReadonlySet<number> {
    const file = this.#file;
    const layers = file.dict(file.catalog.get("OCProperties"));
    const usual = file.dict(layers?.get("D"));
    const numbers = (value: PdfValue | undefined): number[] =>
      file.list(value).flatMap((one) => (one instanceof PdfRef ? [one.number] : []));
    if (file.name(usual?.get("BaseState")) !== "OFF") return new Set(numbers(usual?.get("OFF")));
    const shown = new Set(numbers(usual?.get("ON")));
    return new Set(numbers(layers?.get("OCGs")).filter((layer) => !shown.has(layer)));
  }

  /**
   * Lists the files attached to the document as a whole.
   * @returns {PdfDict[]} Their file specifications
   */
  files(): PdfDict[] {
    const file = this.#file;
    const names = file.dict(file.catalog.get("Names"));
    const named = this.#tree(names?.get("EmbeddedFiles"), "Names").map(([, value]) => value);
    const found = [...named, ...file.list(file.catalog.get("AF"))].flatMap(
      (value) => file.dict(value) ?? [],
    );
    return [...new Set(found)];
  }

  /**
   * Tells whether the document runs scripts.
   * @returns {boolean} True for JavaScript on opening or by name
   */
  hasScripts(): boolean {
    const file = this.#file;
    const names = file.dict(file.catalog.get("Names"));
    if (this.#tree(names?.get("JavaScript"), "Names").length > 0) return true;
    return file.name(file.dict(file.catalog.get("OpenAction"))?.get("S")) === "JavaScript";
  }

  #action(value: PdfValue | undefined): PdfValue | undefined {
    const action = this.#file.dict(value);
    return this.#file.name(action?.get("S")) === "GoTo" ? action?.get("D") : undefined;
  }

  #pageNumber(value: PdfValue | undefined): number | undefined {
    if (value instanceof PdfRef) return this.#pages.get(value.number);
    /** Some writers count pages from 0 instead of pointing at them. */
    const place = typeof value === "number" ? value + 1 : undefined;
    return place !== undefined && place >= 1 && place <= this.#count ? place : undefined;
  }

  #named(): ReadonlyMap<string, PdfValue> {
    const file = this.#file;
    const names = file.dict(file.catalog.get("Names"));
    const tree = this.#tree(names?.get("Dests"), "Names").flatMap(([key, value]) => {
      const name = file.resolve(key);
      return name instanceof PdfString ? [[name.raw, value] as const] : [];
    });
    return new Map([...(file.dict(file.catalog.get("Dests")) ?? []), ...tree]);
  }

  /**
   * Reads a name tree or a number tree.
   * @param value - Its root
   * @param key - Entry the leaves keep their pairs in
   * @returns {[PdfValue, PdfValue][]} Keys and values in order
   */
  #tree(value: PdfValue | undefined, key: "Names" | "Nums"): [PdfValue, PdfValue][] {
    const file = this.#file;
    const pairs: [PdfValue, PdfValue][] = [];
    const seen = new Set<PdfDict>();
    /** Arrays already walked: nodes may share one, which must not count again for each. */
    const walked = new Set<readonly PdfValue[]>();
    const waiting: (PdfValue | undefined)[] = [value];
    while (waiting.length > 0 && seen.size < MAX_NODES) {
      const node = file.dict(waiting.pop());
      if (!node || seen.has(node)) continue;
      seen.add(node);
      const items = file.list(node.get(key));
      for (let at = 0; !walked.has(items) && at + 1 < items.length; at += 2) {
        pairs.push([items[at]!, items[at + 1]!]);
      }
      const kids = file.list(node.get("Kids"));
      /** One at a time, as a list may hold more than a call takes arguments. */
      for (let at = kids.length - 1; !walked.has(kids) && at >= 0; at--) waiting.push(kids[at]);
      walked.add(items).add(kids);
    }
    return pairs;
  }

  #xmp(): Xmp {
    const stream = this.#file.stream(this.#file.catalog.get("Metadata"));
    if (!stream) return {};
    try {
      const { bytes } = this.#file.data(stream);
      return xmpOf(parseXml(bytes, XMP_PREFIXES, this.#file.budget));
    } catch (error) {
      /** A broken packet says nothing. One that costs too much is the file's limit, not a fault. */
      if (error instanceof LimitError) throw error;
      return {};
    }
  }
}

/** What XMP adds. */
interface Xmp {
  readonly title?: string | undefined;
  readonly authors?: readonly string[] | undefined;
  readonly description?: string | undefined;
  readonly keywords?: string | undefined;
  readonly language?: string | undefined;
  readonly publisher?: string | undefined;
  readonly identifier?: string | undefined;
  readonly created?: string | undefined;
  readonly modified?: string | undefined;
  readonly tool?: string | undefined;
  readonly producer?: string | undefined;
}

/** Reads one entry of the info dictionary as text. */
type InfoText = (key: string) => string | undefined;

/**
 * Says what the document is about.
 * @param text - The info dictionary, which goes first
 * @param extra - XMP, for what that leaves out
 * @returns {object} Title, authors, subject, description and keywords
 */
function about(text: InfoText, extra: Xmp) {
  const author = text("Author");
  const subject = text("Subject");
  const keywords = splitKeywords(text("Keywords") ?? extra.keywords ?? "");
  return {
    title: text("Title") ?? extra.title,
    authors: author === undefined ? extra.authors : splitAuthors(author),
    subject,
    description: extra.description === subject ? undefined : extra.description,
    keywords: keywords.length > 0 ? keywords : undefined,
  };
}

/**
 * Says when the document was made and by what.
 * @param text - The info dictionary, which goes first
 * @param extra - XMP, for what that leaves out
 * @returns {object} Both dates and the programs
 */
function origin(text: InfoText, extra: Xmp) {
  const programs = [text("Creator") ?? extra.tool, text("Producer") ?? extra.producer];
  return {
    created: pdfDate(text("CreationDate")) ?? isoDate(extra.created),
    modified: pdfDate(text("ModDate")) ?? isoDate(extra.modified),
    generator: [...new Set(programs.filter((one) => one !== undefined))].join(", ") || undefined,
  };
}

const XMP_PREFIXES: Readonly<Record<string, string>> = {
  "http://www.w3.org/1999/02/22-rdf-syntax-ns#": "rdf",
  "http://purl.org/dc/elements/1.1/": "dc",
  "http://ns.adobe.com/xap/1.0/": "xmp",
  "http://ns.adobe.com/pdf/1.3/": "pdf",
  "http://prismstandard.org/namespaces/basic/2.0/": "prism",
  "http://www.w3.org/XML/1998/namespace": "xml",
};

/**
 * Reads properties written as elements or as attributes, both of which XMP allows.
 * @param root - The parsed packet
 * @returns {Xmp} What it says
 */
function xmpOf(root: XmlElement | undefined): Xmp {
  const nodes = [...descendants(root, "rdf:Description")];
  const list = (name: string): string[] =>
    nodes.flatMap((node) => {
      const found = child(node, name);
      if (!found) return node.attributes[name] ?? [];
      const items = Array.from(descendants(found, "rdf:li"), (item) => textOf(item).trim());
      return items.length > 0 ? items : [textOf(found).trim()];
    });
  const one = (name: string): string | undefined => list(name).find((text) => text !== "");
  const authors = list("dc:creator").filter((name) => name !== "");
  return {
    title: one("dc:title"),
    authors: authors.length > 0 ? authors : undefined,
    description: one("dc:description"),
    keywords: one("pdf:Keywords") ?? (list("dc:subject").join("; ") || undefined),
    language: one("dc:language"),
    publisher: one("dc:publisher"),
    identifier: one("prism:doi") ?? one("dc:identifier"),
    created: one("xmp:CreateDate"),
    modified: one("xmp:ModifyDate"),
    tool: one("xmp:CreatorTool"),
    producer: one("pdf:Producer"),
  };
}

/**
 * Reads a date such as `D:20240601120000+02'00'`.
 * @param text - The date as the file has it
 * @returns {string | undefined} ISO 8601, as exact as the file is
 */
export function pdfDate(text: string | undefined): string | undefined {
  const match =
    /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?\s*(?:(Z)|([+-])(\d{2})'?(\d{2})?)?/u.exec(
      text ?? "",
    );
  if (!match) return isoDate(text);
  const [
    ,
    year,
    month,
    day,
    hour,
    minute = "00",
    second = "00",
    zulu,
    sign,
    hours,
    minutes = "00",
  ] = match;
  const date = [year, month, day].filter((part) => part !== undefined).join("-");
  if (hour === undefined) return date;
  const zone = sign === undefined ? (zulu ?? "") : `${sign}${hours}:${minutes}`;
  return `${date}T${hour}:${minute}:${second}${zone.replace("+00:00", "Z")}`;
}

const ROMAN: readonly (readonly [number, string])[] = [
  [1000, "m"],
  [900, "cm"],
  [500, "d"],
  [400, "cd"],
  [100, "c"],
  [90, "xc"],
  [50, "l"],
  [40, "xl"],
  [10, "x"],
  [9, "ix"],
  [5, "v"],
  [4, "iv"],
  [1, "i"],
];

/**
 * Writes a page number in the style of its range.
 * @param value - The number
 * @param style - `d`, `r` or `a`, in the case the text takes
 * @returns {string} Nothing but the prefix remains for a range without a style
 */
function numeral(value: number, style: string | undefined): string {
  const lower = style?.toLowerCase();
  if (style === undefined) return "";
  if (lower === "d" || value < 1 || value > 5000) return `${value}`;
  const text = lower === "r" ? roman(value) : letters(value);
  return style === lower ? text : text.toUpperCase();
}

function roman(value: number): string {
  let rest = value;
  let text = "";
  for (const [size, mark] of ROMAN) {
    for (; rest >= size; rest -= size) text += mark;
  }
  return text;
}

/**
 * Counts a to z, then aa to zz, as page labels do.
 * @param value - From 1
 * @returns {string} The letters
 */
function letters(value: number): string {
  const letter = String.fromCodePoint(97 + ((value - 1) % 26));
  return letter.repeat(Math.floor((value - 1) / 26) + 1);
}
