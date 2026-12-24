/** Reads pages one by one, looking at their neighbors where one page alone can't tell. */
import type { Reading } from "../format.ts";
import type { Block, Inline, LossKind, Note, Page } from "../model.ts";
import { linkAt } from "./annotations.ts";
import { Catalog } from "./catalog.ts";
import { composed } from "./compose.ts";
import type { Char, DrawContext, DrawnImage } from "./content.ts";
import type { PdfFile, PdfPage } from "./file.ts";
import type { Box } from "./geometry.ts";
import { imageFile } from "./images.ts";
import { layoutOf } from "./layout.ts";
import type { PdfDict, PdfStream } from "./objects.ts";
import { rowPieces } from "./rows.ts";
import { type RunningLine, runningText, type TitleTest } from "./running.ts";
import { coverage, type PageScan, scanPage } from "./scan.ts";
import { StructTree } from "./structure.ts";
import { headingLevel, StyleSampler, type TextStyles } from "./styles.ts";
import { headingMarks, leavesOf, taggedPage } from "./tagged.ts";
import { type Piece, piecesOf } from "./words.ts";

/** Pages kept at hand, for their neighbors and for the sample. */
const MAX_CACHED = 40;
/** Pages the letter sizes are measured on. */
const SAMPLE = 32;
/** Pictures smaller than this, in points, are bullets and ornaments. */
const MIN_PICTURE = 12;
/** Curves and slanted lines that make a drawing worth a mention. */
const MIN_STROKES = 12;
/** Distinct running lines listed for the whole document. */
const MAX_RUNNING = 12;
/** Share of the letters a structure tree has to know to be trusted. */
const TAGGED = 0.7;

/** A picture of a page, stored under its name. */
interface StoredPicture {
  readonly image: DrawnImage;
  readonly attachment: string;
  /** Whether it lies below the whole text, as paper or as the scan the text was read from. */
  readonly backdrop: boolean;
}

/** A PDF open for reading page by page. */
export class PdfBook {
  readonly catalog: Catalog;
  readonly pages: readonly PdfPage[];
  readonly #file: PdfFile;
  readonly #reading: Reading;
  readonly #context: DrawContext;
  readonly #labels: readonly string[];
  readonly #tree: StructTree | undefined;
  readonly #scans = new Map<number, PageScan>();
  readonly #notes: Note[] = [];
  readonly #header = new Map<string, Block>();
  readonly #footer = new Map<string, Block>();
  /** Running lines listed, with the number of their page left open. */
  readonly #shapes = new Set<string>();
  #sample: TextStyles | undefined;

  /**
   * @param file - The PDF
   * @param reading - Losses and attachments of this read
   */
  constructor(file: PdfFile, reading: Reading) {
    this.#file = file;
    this.#reading = reading;
    this.pages = file.pages();
    this.catalog = new Catalog(file, this.pages);
    this.#labels = this.catalog.labels(this.pages.length);
    this.#context = { file, fonts: new WeakMap(), hiddenLayers: this.catalog.hiddenLayers() };
    const tagged = file.catalog.has("StructTreeRoot");
    this.#tree = tagged ? new StructTree(file, this.catalog) : undefined;
  }

  /**
   * Comments and footnotes met so far.
   * @returns {readonly Note[]} In page order
   */
  get notes(): readonly Note[] {
    return this.#notes;
  }

  /**
   * Running lines met so far, each once.
   * @returns {{ header: Block[]; footer: Block[] }} Without page numbers
   */
  get running(): { header: Block[]; footer: Block[] } {
    return { header: [...this.#header.values()], footer: [...this.#footer.values()] };
  }

  /**
   * Reads a page.
   * @param number - Counted from 1
   * @returns {Page} Its blocks
   */
  page(number: number): Page {
    const scan = this.#scan(number);
    const near = [number - 2, number - 1, number + 1, number + 2]
      .filter((one) => one >= 1 && one <= this.pages.length)
      .map((one) => this.#scan(one));
    const running = runningText(scan, near, this.#titles(scan));
    this.#keepRunning(running.header, "header");
    this.#keepRunning(running.footer, "footer");
    this.#report(scan);
    const pictures = this.#stored(scan);
    const blocks =
      this.#tagged(scan, running.pieces, pictures) ?? this.#laidOut(scan, running.pieces, pictures);
    const label = this.#labels[number - 1]!;
    return {
      kind: "page",
      number,
      ...(label !== `${number}` && label !== "" && { label }),
      blocks,
    };
  }

  /**
   * Adds a file inside the PDF to the attachments.
   * @param specification - Its description
   * @param place - Tells files without a name apart
   * @param page - Where it hangs
   */
  attach(specification: PdfDict, place: number, page?: number): void {
    const file = this.#file;
    const stream = this.#embedded(specification);
    if (!stream) return;
    const name = this.#nameOf(specification, place);
    const size = file.number(file.dict(stream.dict.get("Params"))?.get("Size"));
    this.#reading.attachments.add({
      key: `file-${stream.ref?.number ?? place}`,
      name,
      role: "file",
      ...(size !== undefined && { size }),
      ...(page !== undefined && { page }),
      bytes: () => file.extract(stream),
    });
  }

  /**
   * Finds the bytes of an embedded file, those under the Unicode name first.
   * @param specification - Its description
   * @returns {PdfStream | undefined} Nothing for a file that is only named
   */
  #embedded(specification: PdfDict): PdfStream | undefined {
    const embedded = this.#file.dict(specification.get("EF"));
    return this.#file.stream(embedded?.get("UF")) ?? this.#file.stream(embedded?.get("F"));
  }

  /**
   * Names an embedded file.
   * @param specification - Its description
   * @param place - Its place among the files
   * @returns {string} The name the PDF gives, without folders
   */
  #nameOf(specification: PdfDict, place: number): string {
    const file = this.#file;
    const given = file.text(specification.get("UF")) ?? file.text(specification.get("F"));
    /** Many files may share one long name. */
    if (given !== undefined) file.budget.spend(given.length);
    return given?.split(/[\\/]/u).at(-1) ?? `file-${place + 1}`;
  }

  /**
   * Reads a page by where its text stands.
   * @param scan - The page
   * @param running - Headers and footers
   * @param stored - Its pictures
   * @returns {Block[]} What the layout shows
   */
  #laidOut(scan: PageScan, running: ReadonlySet<Piece>, stored: readonly StoredPicture[]): Block[] {
    const { rules, height } = scan;
    const pictures = stored
      .filter(({ image, backdrop }) => !backdrop && !image.artifact)
      .map(({ image, attachment }) => ({
        box: image.box,
        block: this.#picture(attachment, image.alt, scan.number),
      }));
    const own = scan.pieces.filter((piece) => !running.has(piece));
    const pieces = hung(scan, own, (piece) => [piece.x1, piece.base]);
    const styles = this.#styles();
    const footnotes = {
      idOf: (label: string) => `footnote-${scan.number}.${label}`,
      add: (id: string, own: readonly Block[]) => {
        this.#notes.push({ id, kind: "footnote", blocks: own });
      },
    };
    const blocks = layoutOf({ pieces, rules, pictures, styles, height, footnotes });
    for (const aside of scan.asides) {
      const input = { pieces: aside, rules: [], pictures: [], styles, height };
      for (const block of layoutOf(input)) blocks.push(block);
    }
    if (scan.pieces.length > 0) this.#reading.losses.add("guessed-structure");
    return blocks;
  }

  /**
   * Reads a page by its structure tree.
   * @param scan - The page
   * @param running - Headers and footers
   * @param stored - Its pictures
   * @returns {Block[] | undefined} Nothing when the tree leaves out too much of the page
   */
  #tagged(
    scan: PageScan,
    running: ReadonlySet<Piece>,
    stored: readonly StoredPicture[],
  ): Block[] | undefined {
    const tree = this.#tree;
    const kids = tree?.page(scan.number) ?? [];
    const own = scan.chars.filter((char) => !char.artifact && !isWithin(running, char));
    /** No tree has to know the fields of a page: they count only where it claims them. */
    const fields = scan.fields.filter((char) => !isWithin(running, char));
    const chars = hung(scan, [...own, ...fields], (char) => [char.x + char.width, char.y]);
    if (!tree || kids.length === 0 || !knows(leavesOf({ kids }), own)) return undefined;
    this.#noteArtifacts(scan, running);
    const { links } = scan.annotations;
    const { number: page, rules, height } = scan;
    let footnotes = 0;
    const found = taggedPage({
      file: this.#file,
      page,
      kids,
      chars,
      links: (x, y) => linkAt(links, ...scan.frame.back(x, y)),
      losses: this.#reading.losses,
      styles: tree.hasHeadings ? undefined : this.#styles(),
      pictures: (mark, alt) =>
        stored
          .filter(({ image }) => image.mark === mark)
          .map(({ image, attachment }) => this.#inline(attachment, alt ?? image.alt, page)),
      layout: (pieces) =>
        layoutOf({
          pieces,
          rules: rules.filter((rule) => pieces.some((piece) => isNear(piece, rule))),
          pictures: [],
          styles: this.#styles(),
          height,
          headings: !tree.hasHeadings,
        }),
      footnote: (blocks) => {
        const id = `footnote-${page}.${++footnotes}`;
        this.#notes.push({ id, kind: "footnote", blocks });
        return id;
      },
    });
    const left = stored.filter(({ image, backdrop }) => {
      const placed = image.mark !== undefined && found.marks.has(image.mark);
      return !placed && !backdrop && !image.artifact;
    });
    const rest = piecesOf(
      chars.filter((char) => !found.used.has(char)),
      (x, y) => linkAt(links, ...scan.frame.back(x, y)),
    );
    const pictures = left.map(({ image, attachment }) => ({
      box: image.box,
      block: this.#picture(attachment, image.alt, page),
    }));
    if (rest.length === 0 && pictures.length === 0) return found.blocks;
    const styles = this.#styles();
    return [...found.blocks, ...layoutOf({ pieces: rest, rules, pictures, styles, height })];
  }

  /**
   * Notes text the file calls decoration that stands in the body of a tagged page. Running heads
   * and page numbers at the edges are not part of it.
   * @param scan - The page
   * @param running - Headers and footers
   */
  #noteArtifacts(scan: PageScan, running: ReadonlySet<Piece>): void {
    const lost = scan.chars.some(
      (char) => char.artifact && char.text.trim() !== "" && !isWithin(running, char),
    );
    const detail = "text marked as decoration";
    if (lost) this.#reading.losses.add("hidden-text", { page: scan.number, detail });
  }

  #inline(attachment: string, alt: string | undefined, page: number): Inline {
    if (alt === undefined) this.#reading.losses.add("image-without-alt", { page });
    return { type: "image", attachment, ...(alt !== undefined && { alt }) };
  }

  #picture(attachment: string, alt: string | undefined, page: number): Block {
    return { type: "paragraph", content: [this.#inline(attachment, alt, page)] };
  }

  /**
   * Measures the letter sizes on pages spread over the document.
   * @returns {TextStyles} Body size and heading sizes
   */
  #styles(): TextStyles {
    if (this.#sample) return this.#sample;
    const count = this.pages.length;
    const step = Math.max(1, count / SAMPLE);
    const picked = new Set<number>();
    for (let at = 0; at < count; at += step) picked.add(Math.floor(at) + 1);
    const sampler = new StyleSampler();
    for (const number of picked) sampler.add(this.#scan(number).rows);
    this.#sample = sampler.styles();
    return this.#sample;
  }

  #scan(number: number): PageScan {
    const known = this.#scans.get(number);
    this.#scans.delete(number);
    const scan =
      known ??
      scanPage({
        context: this.#context,
        page: this.pages[number - 1]!,
        number,
        label: this.#labels[number - 1]!,
        tagged: this.#tree !== undefined,
      });
    this.#scans.set(number, scan);
    const [oldest] = this.#scans.keys();
    if (this.#scans.size > MAX_CACHED && oldest !== undefined) this.#scans.delete(oldest);
    return scan;
  }

  /**
   * Notes what the page loses. Only for pages that are read, not for their neighbors.
   * @param scan - The page
   */
  #report(scan: PageScan): void {
    const { number: page, content, annotations, pieces, unseen } = scan;
    const { losses, attachments } = this.#reading;
    const count = (kind: LossKind, times: number): void => {
      if (times > 0) losses.add(kind, { page, count: times });
    };
    count("unmapped-text", content.unmapped);
    count("damaged", content.damaged);
    count("hidden-text", content.hidden + annotations.hidden + (unseen ? 1 : 0));
    count("truncated", content.cut + annotations.cut);
    count("internal-link", annotations.inside);
    count("link-target", scan.unlinked);
    count("media", annotations.media);
    count("drawing", content.strokes >= MIN_STROKES ? 1 : 0);
    count("no-text-layer", pieces.length === 0 && coverage(content) > 0.3 ? 1 : 0);
    for (const { note } of annotations.notes) this.#notes.push(note);
    for (const file of annotations.files) this.attach(file, attachments.list().length, page);
  }

  #keepRunning(lines: readonly RunningLine[], edge: "header" | "footer"): void {
    const into = edge === "header" ? this.#header : this.#footer;
    for (const { pieces, shape } of lines) {
      const content = composed([{ pieces }], { words: new Set() });
      const key = JSON.stringify(content);
      const known = `${edge} ${shape}`;
      if (content.length === 0 || into.has(key) || this.#shapes.has(known)) continue;
      if (into.size >= MAX_RUNNING) {
        this.#reading.losses.add("running-header");
        continue;
      }
      into.set(key, { type: "paragraph", content });
      this.#shapes.add(known);
    }
  }

  /**
   * Tells the titles of a page: a line the tree calls a heading, or one set bigger than the text
   * without a page number apart from it.
   * @param scan - The page
   * @returns {TitleTest} Tells them apart
   */
  #titles(scan: PageScan): TitleTest {
    const marks = new Set(headingMarks(this.#tree?.page(scan.number) ?? []));
    const titled = scan.chars.filter((char) => char.mark !== undefined && marks.has(char.mark));
    return (row, numberApart) => {
      if (!numberApart && headingLevel(this.#styles(), row.size) !== undefined) return true;
      const words = new Set(rowPieces(row));
      return titled.some((char) => isWithin(words, char));
    };
  }

  /**
   * Stores the pictures of a page. Their names don't depend on which pages are read.
   * @param scan - The page
   * @returns {StoredPicture[]} Those big enough to matter
   */
  #stored(scan: PageScan): StoredPicture[] {
    const { number: page, images, pieces, width, height } = scan;
    return images.flatMap((image, at) => {
      const { stream, box } = image;
      const [wide, high] = [box.x1 - box.x0, box.y1 - box.y0];
      if (wide < MIN_PICTURE || high < MIN_PICTURE) return [];
      const { extension, mediaType, bytes } = imageFile(this.#file, stream);
      const key = stream.ref ? `image-${stream.ref.number}` : `page-${page}-image-${at + 1}`;
      const name = `${key}.${extension}`;
      const file = { key, name, mediaType, role: "image", page, bytes } as const;
      const attachment = this.#reading.attachments.add(file);
      const backdrop = pieces.length > 0 && wide * high > 0.85 * width * height;
      return [{ image, attachment, backdrop }];
    });
  }
}

/**
 * Tells whether a structure tree has a place for most of the letters.
 * @param leaves - Passages the tree points at
 * @param chars - Characters of the page
 * @returns {boolean} True when the tree can be trusted
 */
function knows(leaves: readonly { readonly mark: number }[], chars: readonly Char[]): boolean {
  const known = new Set(leaves.map((leaf) => leaf.mark));
  const letters = chars.filter((char) => char.text.trim() !== "");
  const placed = letters.filter((char) => char.mark !== undefined && known.has(char.mark));
  return placed.length >= TAGGED * letters.length;
}

/**
 * Tells whether a line runs above or below a word, close enough to belong to its table.
 * @param piece - The word
 * @param rule - The line
 * @returns {boolean} True within three letter sizes
 */
function isNear(piece: Piece, rule: Box): boolean {
  const { x0, x1, base, size } = piece;
  return rule.x0 < x1 && rule.x1 > x0 && rule.y0 > base - 3 * size && rule.y0 < base + 3 * size;
}

/**
 * Tells whether a character is part of one of the pieces, by its place.
 * @param pieces - The words
 * @param char - The character
 * @returns {boolean} True when its middle lies in one
 */
function isWithin(pieces: ReadonlySet<Piece>, char: Char): boolean {
  const { x, y, width } = char;
  for (const { x0, x1, base, size } of pieces) {
    const middle = x + width / 2;
    if (Math.abs(base - y) < 0.4 * size && middle >= x0 && middle <= x1) return true;
  }
  return false;
}

/**
 * Hangs comments on the words or letters they point at.
 * @param scan - The page
 * @param parts - Its words or letters
 * @param endOf - Tells where one ends
 * @returns {readonly T[]} The same parts, some with notes
 */
function hung<T extends { readonly notes?: readonly string[] }>(
  scan: PageScan,
  parts: readonly T[],
  endOf: (part: T) => readonly [number, number],
): readonly T[] {
  const {
    annotations: { notes },
    frame,
  } = scan;
  if (notes.length === 0 || parts.length === 0) return parts;
  const own = new Map<T, string[]>();
  for (const { note, x, y } of notes) {
    const spot = frame.box({ x0: x, y0: y, x1: x, y1: y });
    const distance = (part: T): number => {
      const [end, base] = endOf(part);
      return Math.abs(end - spot.x0) + 4 * Math.abs(base - spot.y0);
    };
    const near = parts.reduce((best, part) => (distance(part) < distance(best) ? part : best));
    own.set(near, [...(own.get(near) ?? []), note.id]);
  }
  return parts.map((part) => {
    const ids = own.get(part);
    return ids ? { ...part, notes: ids } : part;
  });
}
