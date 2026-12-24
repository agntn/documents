import { AttachmentStore } from "./attachments.ts";
import { Budget } from "./bytes.ts";
import { LossLog } from "./losses.ts";
import type {
  Block,
  Document,
  Loss,
  Metadata,
  Note,
  OutlineEntry,
  Page,
  PageKind,
} from "./model.ts";
import { pagePicker } from "./pages.ts";
import { inlinesOf } from "./walk.ts";

export interface InspectOptions {
  /** Password of an encrypted PDF. */
  readonly password?: string;
  /** Most bytes the file may unpack to. Default: 256 MiB. */
  readonly maxBytes?: number;
}

export interface ReadOptions extends InspectOptions {
  /** Pages, slides, sheets or chapters to read, such as `3`, `1-3,7` or `5-`. Default: all. */
  readonly pages?: string;
}

/** What `inspect` tells without reading the text. */
export interface Inspection {
  readonly format: string;
  readonly metadata: Metadata;
  readonly outline: readonly OutlineEntry[];
  readonly losses: readonly Loss[];
}

/** What a format is called and what comes out of it. */
export interface FormatInfo {
  /** Registry key, such as `docx`. */
  readonly name: string;
  /** Such as `Word document`. */
  readonly label: string;
  /** The first one is the format's own, the rest are variants read the same way. */
  readonly mediaTypes: readonly string[];
  /** With the dot. */
  readonly extensions: readonly string[];
  readonly pageKind: PageKind;
  /** What `read` keeps. */
  readonly reads: readonly string[];
  /** What it never gives, whatever the file. */
  readonly limits: readonly string[];
}

/** One format behind one interface. */
export abstract class DocumentFormat {
  /**
   * Reads a file into the document model.
   * @param bytes - The file
   * @param options - Pages, password and size limit
   * @returns {Document} Its content and what got lost
   */
  abstract read(bytes: Uint8Array, options?: ReadOptions): Document;

  /**
   * Reads what the file says about itself, not its text.
   * @param bytes - The file
   * @param options - Password and size limit
   * @returns {Inspection} Metadata and table of contents
   */
  abstract inspect(bytes: Uint8Array, options?: InspectOptions): Inspection;
}

/** A class `register` takes. */
export interface FormatConstructor {
  new (): DocumentFormat;
  /** Registry key, such as `docx`. */
  readonly key: string;
}

/** What a parser found, before the pages nobody asked for are dropped. */
export interface Draft {
  readonly metadata: Metadata;
  /** Over the whole document, whatever pages were asked for. */
  readonly outline: readonly OutlineEntry[];
  /** All pages, or only the wanted ones when the parser could skip the rest. */
  readonly pages: readonly Page[];
  readonly header?: readonly Block[];
  readonly footer?: readonly Block[];
  readonly notes?: readonly Note[];
}

/** What one `read` or `inspect` carries through a parser. */
export class Reading {
  /** Registry key of the format. */
  readonly format: string;
  readonly kind: PageKind;
  readonly options: ReadOptions;
  readonly budget: Budget;
  readonly losses: LossLog;
  readonly attachments: AttachmentStore = new AttachmentStore();

  /**
   * @param format - Registry key of the format
   * @param kind - What it calls its pages
   * @param options - What the caller asked for
   */
  constructor(format: string, kind: PageKind, options: ReadOptions = {}) {
    this.format = format;
    this.kind = kind;
    this.options = options;
    this.budget = new Budget(options.maxBytes);
    this.losses = new LossLog(kind);
  }

  /**
   * Reads the `pages` option against the document.
   * @param total - How many pages it has
   * @returns {(page: number) => boolean} Whether a page is wanted
   * @throws {InvalidOptionError} When it asks for a page that isn't there
   */
  picker(total: number): (page: number) => boolean {
    return pagePicker(this.options.pages, total, this.kind);
  }

  /**
   * Finishes a `read`: keeps the wanted pages with the notes, images and losses that belong to them.
   * @param draft - What the parser found
   * @returns {Document} The document
   */
  document(draft: Draft): Document {
    const { metadata, outline, header = [], footer = [], notes = [] } = draft;
    const last = draft.pages.reduce(
      (most, page) => Math.max(most, page.number),
      metadata.pages ?? 0,
    );
    const wanted = this.picker(last);
    const pages = draft.pages.filter((page) => wanted(page.number));
    const shown = pages.flatMap((page) => [...page.blocks, ...(page.speakerNotes ?? [])]);
    const [images, met] = references([...shown, ...header, ...footer], notes);
    return {
      format: this.format,
      metadata,
      outline,
      pages,
      ...(header.length > 0 && { header }),
      ...(footer.length > 0 && { footer }),
      notes: notes.filter((note) => met.has(note.id)),
      attachments: this.attachments.list(this.options.pages === undefined ? undefined : images),
      losses: this.losses.list(wanted),
    };
  }

  /**
   * Finishes an `inspect`.
   * @param about - What the file says about itself
   * @param outline - Its table of contents
   * @returns {Inspection} The answer
   */
  inspection(about: Metadata, outline: readonly OutlineEntry[]): Inspection {
    return { format: this.format, metadata: about, outline, losses: this.losses.list() };
  }
}

/**
 * Collects the images and notes some blocks point at, notes inside notes included.
 * @param blocks - What is shown
 * @param notes - Every note of the document
 * @returns {readonly [Set<string>, Set<string>]} Attachment names and note ids
 */
function references(
  blocks: readonly Block[],
  notes: readonly Note[],
): readonly [Set<string>, Set<string>] {
  const byId = new Map(notes.map((note) => [note.id, note] as const));
  const images = new Set<string>();
  const met = new Set<string>();
  const waiting = [blocks];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    for (const part of inlinesOf(next)) {
      if (part.type === "image" && part.attachment !== undefined) images.add(part.attachment);
      if (part.type !== "note" || met.has(part.note)) continue;
      met.add(part.note);
      waiting.push(byId.get(part.note)?.blocks ?? []);
    }
  }
  return [images, met];
}
