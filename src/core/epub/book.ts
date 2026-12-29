/** Opens a book and hands out its parts: chapters in reading order, parsed once each. */
import { EncryptedError } from "../errors.ts";
import type { Reading } from "../format.ts";
import type { LossLog } from "../losses.ts";
import { decodeHtml } from "../html/encoding.ts";
import type { Anchor } from "../html/notes.ts";
import type { PageContext, PictureSource } from "../html/convert.ts";
import { parseHtml } from "../html/parse.ts";
import { mediaTypeOf } from "../attachments.ts";
import { findPart, type PartSource } from "../parts.ts";
import { outsideHref } from "../walk.ts";
import { descendants, type XmlElement, type XmlNode } from "../xml.ts";
import { Zip } from "../zip.ts";
import { encryptedParts } from "./encryption.ts";
import { type Entry, navEntries, ncxEntries } from "./navigation.ts";
import { type Item, type Package, PREFIXES, readPackage } from "./package.ts";

/** A link or picture source that leaves the book. */
const ABSOLUTE = /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/iu;
/** Share of a page's text in links above which a page named as contents is one. */
const LINK_SHARE = 0.7;

/** A chapter of the spine, numbered from 1. */
export interface Chapter {
  readonly number: number;
  readonly path: string;
  readonly item: Item;
  readonly encrypted: boolean;
}

function linkCounts(body: XmlElement): { links: number; linked: number; total: number } {
  const counts = { links: 0, linked: 0, total: 0 };
  const waiting: [XmlNode, boolean][] = [[body, false]];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    const [node, linked] = next;
    if (typeof node === "string") {
      const length = node.replaceAll(/\s+/gu, "").length;
      counts.total += length;
      if (linked) counts.linked += length;
      continue;
    }
    if (node.name === "a") counts.links++;
    for (const child of node.children) waiting.push([child, linked || node.name === "a"]);
  }
  return counts;
}

function isLinkList(root: XmlElement): boolean {
  const [body = root] = descendants(root, "body");
  const { links, linked, total } = linkCounts(body);
  return links >= 3 && linked > total * LINK_SHARE;
}

function imageRoot(path: string): XmlElement {
  const source = path.slice(path.lastIndexOf("/") + 1);
  const image = { name: "img", attributes: { src: source }, children: [] };
  return { name: "#root", attributes: {}, children: [image] };
}

export class Book {
  readonly package: Package;
  readonly chapters: readonly Chapter[];
  readonly #reading: Reading;
  readonly #source: PartSource;
  readonly #encrypted: ReadonlySet<string>;
  /** Path to the media type the manifest gives it. */
  readonly #types: ReadonlyMap<string, string>;
  readonly #numbers: ReadonlyMap<string, number>;
  readonly #texts = new Map<string, string | undefined>();
  readonly #roots = new Map<string, XmlElement | undefined>();

  /**
   * @param bytes - The file
   * @param reading - Budget, losses and attachments
   * @throws {MalformedError} When there is no package document
   * @throws {EncryptedError} When every chapter is encrypted
   */
  constructor(bytes: Uint8Array, reading: Reading) {
    const zip = new Zip(bytes, reading.budget, reading.losses);
    this.#reading = reading;
    this.#source = { zip, prefixes: PREFIXES, losses: reading.losses };
    this.#encrypted = encryptedParts(this.#source);
    this.package = readPackage(this.#source);
    this.#types = new Map(
      this.package.items.flatMap((item) => (item.path ? [[item.path, item.mediaType]] : [])),
    );
    if (this.package.missing.length > 0) {
      const count = this.package.missing.length;
      reading.losses.add("damaged", { count, detail: "chapter missing from the archive" });
    }
    this.chapters = this.#chaptersOf(this.package.spine);
    this.#numbers = new Map(this.chapters.map(({ path, number }) => [path, number]));
    this.#checkEncryption();
  }

  get metadata(): Package["metadata"] {
    const encrypted = this.#encrypted.size > 0 ? { encrypted: true } : {};
    return { ...this.package.metadata, pages: this.chapters.length, ...encrypted };
  }

  numberOf(path: string): number | undefined {
    return this.#numbers.get(path);
  }

  text(path: string): string | undefined {
    if (!this.#texts.has(path)) this.#texts.set(path, this.#decode(path));
    return this.#texts.get(path);
  }

  root(path: string): XmlElement | undefined {
    if (!this.#roots.has(path)) this.#roots.set(path, this.#parse(path));
    return this.#roots.get(path);
  }

  contents(): Entry[] {
    const found = this.#navContents();
    const ncx = this.package.ncx?.path;
    if (found.length > 0 || ncx === undefined || this.#encrypted.has(ncx)) return found;
    return ncxEntries(this.#source, ncx);
  }

  #navContents(): Entry[] {
    const path = this.package.nav?.path;
    const root = path === undefined ? undefined : this.root(path);
    return root && path !== undefined ? navEntries(root, this.#source, path) : [];
  }

  locate(href: string, from: string): Anchor | undefined {
    const hash = href.indexOf("#");
    if (hash === -1 || ABSOLUTE.test(href)) return undefined;
    const file = href.slice(0, hash);
    const path = file === "" ? from : findPart(this.#source.zip, from, file);
    if (path === undefined) return undefined;
    const id = href.slice(hash + 1);
    try {
      return [path, decodeURIComponent(id)];
    } catch {
      return [path, id];
    }
  }

  context(path: string, page: number, losses: LossLog): PageContext {
    return {
      reading: this.#reading,
      losses,
      page,
      link: (href) => (ABSOLUTE.test(href) ? outsideHref(href) : undefined),
      picture: (source) => this.#picture(source, path, { losses, page }),
    };
  }

  #chaptersOf(spine: readonly Item[]): Chapter[] {
    const chapters: Chapter[] = [];
    for (const item of spine) {
      const path = item.path!;
      if (this.#isContentsPage(path)) this.#reading.losses.add("contents");
      else {
        const encrypted = this.#encrypted.has(path);
        chapters.push({ number: chapters.length + 1, path, item, encrypted });
      }
    }
    return chapters;
  }

  #isContentsPage(path: string): boolean {
    if (path === this.package.nav?.path) return true;
    if (path !== this.package.tocPage) return false;
    const root = this.root(path);
    return root !== undefined && isLinkList(root);
  }

  #checkEncryption(): void {
    const locked = this.chapters.filter((chapter) => chapter.encrypted);
    if (locked.length > 0 && locked.length === this.chapters.length) {
      throw new EncryptedError("every chapter of the book is encrypted", { reason: "unsupported" });
    }
    for (const { number } of locked) {
      this.#reading.losses.add("encrypted-part", { page: number });
    }
  }

  #decode(path: string): string | undefined {
    if (this.#encrypted.has(path)) return undefined;
    const bytes = this.#source.zip.read(path);
    if (!bytes) return undefined;
    const type = this.#types.get(path) ?? mediaTypeOf(path);
    const { text, replaced } = decodeHtml(bytes, type !== "text/html");
    if (replaced > 0) this.#note("unmapped-text", path, replaced);
    return text;
  }

  #parse(path: string): XmlElement | undefined {
    const type = this.#types.get(path) ?? mediaTypeOf(path);
    if (type.startsWith("image/") && type !== "image/svg+xml") return imageRoot(path);
    const text = this.text(path);
    if (text === undefined) return undefined;
    const { root, damaged } = parseHtml(text, {
      xhtml: type !== "text/html",
      budget: this.#reading.budget,
    });
    if (damaged) this.#note("damaged", path, 1);
    return root;
  }

  #note(kind: "damaged" | "unmapped-text", path: string, count: number): void {
    const page = this.#numbers?.get(path);
    const detail = page === undefined ? { detail: path } : { page };
    this.#reading.losses.add(kind, { ...detail, count });
  }

  #picture(
    source: string,
    from: string,
    { losses, page }: { readonly losses: LossLog; readonly page: number },
  ): PictureSource {
    if (ABSOLUTE.test(source)) {
      return /^\s*(?:javascript|vbscript):/iu.test(source) ? {} : { href: source };
    }
    const path = findPart(this.#source.zip, from, source);
    if (path === undefined) {
      losses.add("damaged", { page, detail: "missing picture" });
      return { href: source };
    }
    if (this.#encrypted.has(path)) {
      losses.add("encrypted-part", { page });
      return {};
    }
    const attachment = this.#reading.attachments.add({
      key: path,
      name: path,
      mediaType: this.#types.get(path) || mediaTypeOf(path),
      size: this.#source.zip.size(path),
      page,
      bytes: () => this.#source.zip.extract(path),
    });
    return { attachment };
  }
}
