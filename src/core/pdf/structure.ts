/** Reads the structure tree of a tagged PDF: which passage is a heading, a list or a table. */
import type { Catalog } from "./catalog.ts";
import { FORM_MARKS } from "./content.ts";
import type { PdfFile } from "./file.ts";
import { type PdfDict, PdfRef, type PdfValue } from "./objects.ts";

/** A passage of a page the tree points at. */
export interface StructLeaf {
  readonly page: number;
  /** Key of the marked passage, or minus the object number of an annotation. */
  readonly mark: number;
}

/** An element of the tree. */
export interface StructNode {
  /** Its role after the role map, such as `P` or `Table`. */
  readonly role: string;
  /** The name the writer gave it, often a paragraph style. */
  readonly name: string;
  readonly dict: PdfDict;
  readonly kids: readonly (StructNode | StructLeaf)[];
  /** First and last page with something of it. */
  readonly first: number;
  readonly last: number;
}

/** Elements read before the tree is taken for broken. */
const MAX_NODES = 2_000_000;
const MAX_DEPTH = 256;

/**
 * Tells an element from a passage.
 * @param kid - Part of the tree
 * @returns {boolean} True for an element
 */
export function isNode(kid: StructNode | StructLeaf): kid is StructNode {
  return "role" in kid;
}

/** The structure tree of a document. */
export class StructTree {
  readonly #file: PdfFile;
  readonly #catalog: Catalog;
  readonly #roles: PdfDict | undefined;
  readonly #seen = new Set<PdfDict>();
  /** Lists of kids already read. A broken file may share one between many elements. */
  readonly #walked = new Set<readonly PdfValue[]>();
  readonly #top: readonly (StructNode | StructLeaf)[];
  #headings = false;

  /**
   * @param file - The PDF
   * @param catalog - Its catalog, for page numbers
   */
  constructor(file: PdfFile, catalog: Catalog) {
    this.#file = file;
    this.#catalog = catalog;
    const root = file.dict(file.catalog.get("StructTreeRoot"));
    this.#roles = file.dict(root?.get("RoleMap"));
    this.#top = this.#kids(root?.get("K"), undefined, 0);
  }

  /**
   * Tells whether the document marks any heading.
   * @returns {boolean} False when headings can only be told by their looks
   */
  get hasHeadings(): boolean {
    return this.#headings;
  }

  /**
   * Cuts out the part of the tree that belongs to a page.
   * @param page - Counted from 1
   * @returns {(StructNode | StructLeaf)[]} The same tree with nothing of other pages
   */
  page(page: number): (StructNode | StructLeaf)[] {
    return pruned(this.#top, page);
  }

  #kids(
    value: PdfValue | undefined,
    page: number | undefined,
    depth: number,
  ): (StructNode | StructLeaf)[] {
    const found = this.#file.resolve(value);
    const list = Array.isArray(found) ? (found as readonly PdfValue[]) : undefined;
    if (depth > MAX_DEPTH || (list && this.#walked.has(list))) return [];
    if (list) this.#walked.add(list);
    return (list ?? [value ?? null]).flatMap((item) => this.#kid(item, page, depth) ?? []);
  }

  #kid(
    value: PdfValue,
    page: number | undefined,
    depth: number,
  ): StructNode | StructLeaf | undefined {
    const found = this.#file.resolve(value);
    if (typeof found === "number") return page === undefined ? undefined : { page, mark: found };
    const dict = this.#file.dict(found);
    if (!dict) return undefined;
    const target = dict.get("Pg");
    /** A destination names its page the same way, as the first item of a list. */
    const own = this.#catalog.pageOf(target === undefined ? undefined : [target]) ?? page;
    if (!dict.has("S")) return this.#leaf(dict, own);
    if (this.#seen.has(dict) || this.#seen.size > MAX_NODES) return undefined;
    this.#seen.add(dict);
    return this.#node(dict, own, depth);
  }

  #leaf(dict: PdfDict, page: number | undefined): StructLeaf | undefined {
    if (page === undefined) return undefined;
    const object = dict.get("Obj");
    if (object instanceof PdfRef) return { page, mark: -object.number };
    const mark = this.#file.number(dict.get("MCID"));
    if (mark === undefined) return undefined;
    const stream = dict.get("Stm");
    const shift = stream instanceof PdfRef ? stream.number * FORM_MARKS : 0;
    return { page, mark: shift + mark };
  }

  #node(dict: PdfDict, page: number | undefined, depth: number): StructNode {
    const name = this.#file.name(dict.get("S")) ?? "";
    const role = this.#role(name);
    if (/^(?:H\d?|H\d+|Title)$/u.test(role) || name === "Title") this.#headings = true;
    const kids = this.#kids(dict.get("K"), page, depth + 1);
    let [first, last] = [Infinity, -Infinity];
    for (const kid of kids) {
      first = Math.min(first, isNode(kid) ? kid.first : kid.page);
      last = Math.max(last, isNode(kid) ? kid.last : kid.page);
    }
    return { role, name, dict, kids, first, last };
  }

  /**
   * Follows the role map to a name of the standard.
   * @param name - The name the writer gave an element
   * @returns {string} Its role
   */
  #role(name: string): string {
    let role = name;
    for (let hop = 0; hop < 16; hop++) {
      const next = this.#file.name(this.#roles?.get(role));
      if (next === undefined || next === role) break;
      role = next;
    }
    return role;
  }
}

function pruned(
  kids: readonly (StructNode | StructLeaf)[],
  page: number,
): (StructNode | StructLeaf)[] {
  const own: (StructNode | StructLeaf)[] = [];
  for (const kid of kids) {
    if (!isNode(kid)) {
      if (kid.page === page) own.push(kid);
    } else if (kid.first === page && kid.last === page) own.push(kid);
    else if (kid.first <= page && kid.last >= page) {
      own.push({ ...kid, kids: pruned(kid.kids, page) });
    }
  }
  return own;
}
