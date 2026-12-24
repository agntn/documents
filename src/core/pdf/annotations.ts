/** Reads what lies on top of a page: links, comments, filled in fields, stamps and files. */
import { definedOnly } from "../metadata.ts";
import type { Block, Note } from "../model.ts";
import { outsideHref } from "../walk.ts";
import { pdfDate } from "./catalog.ts";
import type { Overlay } from "./content.ts";
import type { PdfFile, PdfPage } from "./file.ts";
import { type Box, boxAround, boxOf, type Matrix } from "./geometry.ts";
import { isLayerOff, type Layers } from "./layers.ts";
import { type PdfDict, PdfRef, PdfStream, PdfString, type PdfValue } from "./objects.ts";

/** A comment and the spot it points at, in page space. */
export interface PlacedNote {
  readonly note: Note;
  readonly x: number;
  readonly y: number;
}

/** Text to put into a box that has no appearance, such as a field another program filled in. */
export interface BoxText {
  readonly text: string;
  readonly box: Box;
  /** What the structure tree calls its annotation. */
  readonly mark: number | undefined;
}

/** Everything on top of a page. */
export interface PageAnnotations {
  readonly links: readonly { readonly box: Box; readonly href: string }[];
  readonly appearances: readonly Overlay[];
  readonly texts: readonly BoxText[];
  readonly notes: readonly PlacedNote[];
  /** File specifications of attached files. */
  readonly files: readonly PdfDict[];
  /** Links that stay inside the document. */
  readonly inside: number;
  /** Videos, sounds and 3D models. */
  readonly media: number;
  /** Annotations that say something but don't show. */
  readonly hidden: number;
  /** Annotations and link areas past what one page may hold. */
  readonly cut: number;
}

/** Annotations of one page. */
const MAX_ANNOTATIONS = 20_000;
/** Areas of links on one page. Every letter of the page is looked up in them. */
const MAX_LINK_AREAS = 2000;
/** Choices of one field that are shown. */
const MAX_CHOSEN = 1000;
/** Annotations that stand on the page as they look. */
const DRAWN: ReadonlySet<string> = new Set(["FreeText", "Stamp", "Watermark"]);
/** Hidden, or not for the screen. */
const UNSEEN = 2 | 32;
/** The value of the field is a password. */
const PASSWORD = 1 << 13;
/** A button that does something, not one that is on or off. */
const PUSH_BUTTON = 1 << 16;

const MEDIA: ReadonlySet<string> = new Set(["3D", "Movie", "RichMedia", "Screen", "Sound"]);
const COMMENTS: ReadonlySet<string> = new Set([
  "Caret",
  "Circle",
  "FileAttachment",
  "Highlight",
  "Ink",
  "Line",
  "PolyLine",
  "Polygon",
  "Square",
  "Squiggly",
  "StrikeOut",
  "Text",
  "Underline",
]);

/** Collects the annotations of a page. */
class Collector {
  readonly #layers: Layers;
  readonly #file: PdfFile;
  readonly #matrix: Matrix;
  readonly #page: number;
  /** Whether the file asks a viewer to draw its fields anew. */
  readonly #redraws: boolean;
  readonly links: { box: Box; href: string }[] = [];
  readonly appearances: Overlay[] = [];
  readonly texts: BoxText[] = [];
  readonly notes: PlacedNote[] = [];
  readonly files: PdfDict[] = [];
  inside = 0;
  media = 0;
  hidden = 0;
  cut = 0;
  /** What the structure tree calls the annotation at hand. */
  #mark: number | undefined;
  /** Names of the options of each list a choice field has. */
  readonly #choices = new Map<readonly PdfValue[], ReadonlyMap<string, string>>();

  constructor(layers: Layers, { matrix, number }: AnnotatedPage) {
    const { file } = layers;
    this.#layers = layers;
    this.#file = file;
    this.#matrix = matrix;
    this.#page = number;
    const form = file.dict(file.catalog.get("AcroForm"));
    this.#redraws = file.resolve(form?.get("NeedAppearances")) === true;
  }

  add(dict: PdfDict, mark: number | undefined): void {
    const file = this.#file;
    this.#mark = mark;
    const type = file.name(dict.get("Subtype")) ?? "";
    const unseen = ((file.number(dict.get("F")) ?? 0) & UNSEEN) !== 0;
    if (unseen || isLayerOff(this.#layers, dict.get("OC"))) {
      if (this.#says(dict, type)) this.hidden++;
      return;
    }
    if (type === "Link") return this.#link(dict);
    if (type === "Widget") return this.#field(dict);
    if (DRAWN.has(type)) return this.#drawn(dict, this.#text(dict.get("Contents")));
    this.#aside(dict, type);
  }

  /**
   * Reads the text of an entry and charges it: many annotations may share one long string.
   * @param value - A string or a reference to one
   * @returns {string | undefined} Nothing for any other type
   * @throws {LimitError} When the texts of the file add up to too much
   */
  #text(value: PdfValue | undefined): string | undefined {
    const text = this.#file.text(value);
    if (text !== undefined) this.#file.budget.spend(text.length);
    return text;
  }

  /**
   * Tells whether an annotation has something to show or to say.
   * @param dict - The annotation
   * @param type - Its subtype
   * @returns {boolean} False for links, pop-ups and empty fields
   */
  #says(dict: PdfDict, type: string): boolean {
    if (type === "Link" || type === "Popup") return false;
    if (DRAWN.has(type) && dict.has("AP")) return true;
    const value = type === "Widget" ? this.#inherited(dict, "V") : dict.get("Contents");
    const found = this.#file.resolve(value);
    if (found instanceof PdfString) return found.raw !== "";
    return Array.isArray(found) && found.length > 0;
  }

  /**
   * Takes what an annotation keeps beside the page: a file, a comment, or media to count.
   * @param dict - The annotation
   * @param type - Its subtype
   */
  #aside(dict: PdfDict, type: string): void {
    if (type === "FileAttachment") {
      const attached = this.#file.dict(dict.get("FS"));
      if (attached) this.files.push(attached);
    }
    if (MEDIA.has(type)) this.media++;
    if (COMMENTS.has(type)) this.#comment(dict);
  }

  #rect(dict: PdfDict): readonly number[] | undefined {
    const rect = this.#file.list(dict.get("Rect"));
    return rect.length === 4 ? rect.map((one) => this.#file.number(one) ?? 0) : undefined;
  }

  #box(rect: readonly number[]): Box {
    return boxOf(this.#matrix, boxAround(rect));
  }

  #link(dict: PdfDict): void {
    const file = this.#file;
    const rect = this.#rect(dict);
    const action = file.dict(dict.get("A"));
    const href =
      file.name(action?.get("S")) === "URI"
        ? outsideHref(this.#text(action?.get("URI")))
        : undefined;
    if (!rect) return;
    if (href === undefined) {
      this.inside++;
      return;
    }
    if (this.links.length < MAX_LINK_AREAS) this.#reach(dict, rect, href);
    else this.cut++;
  }

  /**
   * Adds the areas a link covers: its quads, or its box without any.
   * @param dict - The link
   * @param rect - Its box
   * @param href - Where it leads
   */
  #reach(dict: PdfDict, rect: readonly number[], href: string): void {
    const corners = this.#file.numbers(dict.get("QuadPoints"), 8 * MAX_LINK_AREAS);
    const quads = Array.from({ length: Math.floor(corners.length / 8) }, (_, at) =>
      corners.slice(at * 8, at * 8 + 8),
    );
    const areas = quads.length > 0 ? quads : [rect];
    const room = MAX_LINK_AREAS - this.links.length;
    if (areas.length > room) this.cut++;
    for (const area of areas.slice(0, room)) this.links.push({ box: this.#box(area), href });
  }

  /**
   * Looks an entry up in a field or in the fields it is part of.
   * @param dict - The field or its widget
   * @param key - Name of the entry
   * @returns {PdfValue | undefined} The nearest one
   */
  #inherited(dict: PdfDict, key: string): PdfValue | undefined {
    let at: PdfDict | undefined = dict;
    for (let level = 0; at && level < 16; level++) {
      if (at.has(key)) return at.get(key);
      at = this.#file.dict(at.get("Parent"));
    }
    return undefined;
  }

  #field(dict: PdfDict): void {
    const file = this.#file;
    const flags = file.number(this.#inherited(dict, "Ff")) ?? 0;
    const type = file.name(this.#inherited(dict, "FT"));
    if (type === "Tx" && (flags & PASSWORD) !== 0) return;
    if (type === "Btn" && (flags & PUSH_BUTTON) === 0) return this.#checkBox(dict);
    const text = type === "Btn" ? undefined : this.#shown(dict, type);
    /** The appearance of a field to be drawn anew may be stale or empty: the value counts. */
    if (this.#redraws && text !== undefined) return this.#write(dict, text);
    this.#drawn(dict, text);
  }

  /**
   * Reads what a text or choice field shows: its value, several choices in a row, and for a choice
   * the name its list of options gives the value.
   * @param dict - Its widget
   * @param type - Text or choice
   * @returns {string | undefined} Nothing for a value that is no text
   */
  #shown(dict: PdfDict, type: string | undefined): string | undefined {
    const value = this.#inherited(dict, "V");
    const names = type === "Ch" ? this.#options(this.#inherited(dict, "Opt")) : undefined;
    const display = (one: PdfValue | undefined): string | undefined => {
      const text = this.#text(one);
      const name = text === undefined ? undefined : names?.get(text);
      if (name !== undefined) this.#file.budget.spend(name.length);
      return name ?? text;
    };
    const chosen = this.#file.list(value).slice(0, MAX_CHOSEN);
    const shown = chosen.flatMap((one) => display(one) ?? []);
    return display(value) ?? (shown.join(", ") || undefined);
  }

  /**
   * Reads the names a choice field shows for its values.
   * @param options - Its `Opt` entry
   * @returns {ReadonlyMap<string, string>} By value, for the options that have a name
   */
  #options(options: PdfValue | undefined): ReadonlyMap<string, string> {
    const list = this.#file.list(options);
    /** Many fields may share one list. */
    const known = this.#choices.get(list);
    if (known) return known;
    const names = new Map<string, string>();
    for (const one of list) {
      const [value, name] = this.#file.list(one);
      const [key, shown] = [this.#text(value), this.#text(name)];
      if (key !== undefined && shown !== undefined) names.set(key, shown);
    }
    this.#choices.set(list, names);
    return names;
  }

  /**
   * Shows a check box or a radio button as what it is, on or off.
   * @param dict - Its widget
   */
  #checkBox(dict: PdfDict): void {
    const file = this.#file;
    const state = file.name(dict.get("AS")) ?? file.name(this.#inherited(dict, "V")) ?? "Off";
    this.#write(dict, state === "Off" ? "\u2610" : "\u2612");
  }

  /**
   * Puts text into the box of an annotation.
   * @param dict - The annotation
   * @param text - What it says
   */
  #write(dict: PdfDict, text: string): void {
    const rect = this.#rect(dict);
    if (rect && text !== "") this.texts.push({ text, box: this.#box(rect), mark: this.#mark });
  }

  /**
   * Takes the appearance of an annotation, or its text when it has none.
   * @param dict - The annotation
   * @param text - What it says
   */
  #drawn(dict: PdfDict, text: string | undefined): void {
    const file = this.#file;
    const rect = this.#rect(dict);
    if (!rect) return;
    const normal = file.resolve(file.dict(dict.get("AP"))?.get("N"));
    const state = file.name(dict.get("AS"));
    const form =
      normal instanceof PdfStream ? normal : file.stream(file.dict(normal)?.get(state ?? "Off"));
    if (form) this.appearances.push({ form, rect, mark: this.#mark });
    else if (text !== undefined) this.#write(dict, text);
  }

  #comment(dict: PdfDict): void {
    const rect = this.#rect(dict);
    const text = this.#text(dict.get("Contents"));
    /** A change of review status is a comment nobody wrote. */
    if (!rect || text === undefined || dict.has("StateModel")) return;
    const box = this.#box(rect);
    const id = `comment-${this.#page}.${this.notes.length + 1}`;
    const blocks = text
      .split(/\r\n?|\n/u)
      .filter((line) => line.trim() !== "")
      .map((line): Block => ({
        type: "paragraph",
        content: [{ type: "text", text: line.trim() }],
      }));
    const known = definedOnly({
      author: this.#text(dict.get("T")),
      date: pdfDate(this.#text(dict.get("M")) ?? this.#text(dict.get("CreationDate"))),
    });
    this.notes.push({ note: { id, kind: "comment", ...known, blocks }, x: box.x1, y: box.y1 });
  }
}

/** The page annotations are read from, and how its space lies on the screen. */
export interface AnnotatedPage {
  readonly page: PdfPage;
  readonly matrix: Matrix;
  /** Counted from 1. */
  readonly number: number;
}

/**
 * Reads the annotations of a page.
 * @param layers - The PDF and its switched off layers
 * @param source - The page
 * @returns {PageAnnotations} What lies on top of it
 */
export function annotationsOf(layers: Layers, source: AnnotatedPage): PageAnnotations {
  const { file } = layers;
  const found = new Collector(layers, source);
  const all = file.list(source.page.dict.get("Annots"));
  found.cut = Math.max(0, all.length - MAX_ANNOTATIONS);
  /** A page may list one annotation many times. */
  const seen = new Set<PdfDict>();
  for (const item of all.slice(0, MAX_ANNOTATIONS)) {
    const dict = file.dict(item);
    if (!dict || seen.has(dict)) continue;
    seen.add(dict);
    found.add(dict, item instanceof PdfRef ? -item.number : undefined);
  }
  return found;
}

/**
 * Finds what is linked at a point.
 * @param links - Links of the page
 * @param x - Horizontal position
 * @param y - Vertical position
 * @returns {string | undefined} The target
 */
export function linkAt(links: PageAnnotations["links"], x: number, y: number): string | undefined {
  return links.find(
    ({ box }) => x >= box.x0 - 0.5 && x <= box.x1 + 0.5 && y >= box.y0 - 1 && y <= box.y1 + 2,
  )?.href;
}
