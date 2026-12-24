/**
 * The document every reader returns. Plain data all the way down, so a document can be built by
 * hand too, and a writer can take what a reader gave.
 */

/** Formatting a run of text carries. */
export type Mark =
  | "bold"
  | "italic"
  | "underline"
  | "strike"
  | "superscript"
  | "subscript"
  | "code";

/** Text with one set of marks. */
export interface TextRun {
  readonly type: "text";
  readonly text: string;
  readonly marks?: readonly Mark[];
}

/** A link that leaves the document. */
export interface Link {
  readonly type: "link";
  readonly href: string;
  readonly content: readonly Inline[];
}

/** A picture where it stands in the text. */
export interface InlineImage {
  readonly type: "image";
  /** Name of the attachment that holds the bytes. */
  readonly attachment?: string;
  /** Where it is when the document only links to it. */
  readonly href?: string;
  /** What the author says is on it. */
  readonly alt?: string;
}

/** A line break inside a paragraph. */
export interface LineBreak {
  readonly type: "break";
}

/** Where a footnote, an endnote or a comment hangs. */
export interface NoteReference {
  readonly type: "note";
  /** Id of the note. */
  readonly note: string;
}

/** An equation. */
export interface Equation {
  readonly type: "math";
  readonly text: string;
  /** LaTeX, or `text` when only its characters are left. */
  readonly notation: "latex" | "text";
  /** Whether it stands on a line of its own. */
  readonly display?: boolean;
}

export type Inline = TextRun | Link | InlineImage | LineBreak | NoteReference | Equation;

export interface Paragraph {
  readonly type: "paragraph";
  readonly content: readonly Inline[];
}

export interface Heading {
  readonly type: "heading";
  /** 1 to 6. */
  readonly level: number;
  readonly content: readonly Inline[];
}

export interface ListItem {
  readonly blocks: readonly Block[];
  /** Set on a task list. */
  readonly checked?: boolean;
  /** What stands in front of it when that isn't a plain number, such as `(a)` or `1.2.3`. */
  readonly label?: string;
}

export interface List {
  readonly type: "list";
  readonly ordered: boolean;
  /** First number of an ordered list. Default: 1. */
  readonly start?: number;
  readonly items: readonly ListItem[];
}

export interface TableCell {
  readonly blocks: readonly Block[];
  /** Columns it covers. Default: 1. */
  readonly colSpan?: number;
  /** Rows it covers. Default: 1. */
  readonly rowSpan?: number;
}

export interface TableRow {
  /** Only the cells that start in this row. One covered by a span above or before isn't here. */
  readonly cells: readonly TableCell[];
}

export interface Table {
  readonly type: "table";
  readonly rows: readonly TableRow[];
  /** Rows at the top that name the columns. Default: 0. */
  readonly headerRows?: number;
  readonly caption?: readonly Inline[];
}

export interface CodeBlock {
  readonly type: "code";
  readonly text: string;
  readonly language?: string;
}

export interface Quote {
  readonly type: "quote";
  readonly blocks: readonly Block[];
}

/** A line across the text. */
export interface Rule {
  readonly type: "rule";
}

export type Block = Paragraph | Heading | List | Table | CodeBlock | Quote | Rule;

/** What a format calls its pages. */
export type PageKind = "page" | "slide" | "sheet" | "chapter";

/** One page, slide, sheet or chapter. */
export interface Page {
  readonly kind: PageKind;
  /** Counted from 1, as the `pages` option counts. */
  readonly number: number;
  /** Name of a sheet, or the title of a chapter. */
  readonly title?: string;
  /** Number printed on the page when it isn't `number`, such as `iv`. */
  readonly label?: string;
  /** Whether the author hid the sheet or the slide. */
  readonly hidden?: boolean;
  readonly blocks: readonly Block[];
  /** What the speaker sees next to a slide. */
  readonly speakerNotes?: readonly Block[];
}

export interface Note {
  /** What a `NoteReference` points at. */
  readonly id: string;
  readonly kind: "footnote" | "endnote" | "comment";
  readonly author?: string;
  /** ISO 8601. */
  readonly date?: string;
  readonly blocks: readonly Block[];
}

/** What the file says about itself. */
export interface Metadata {
  readonly title?: string;
  readonly authors?: readonly string[];
  readonly subject?: string;
  readonly description?: string;
  readonly keywords?: readonly string[];
  /** BCP 47 tag. */
  readonly language?: string;
  readonly publisher?: string;
  /** ISBN, DOI or UUID. */
  readonly identifier?: string;
  /** ISO 8601. */
  readonly created?: string;
  /** ISO 8601. */
  readonly modified?: string;
  /** Program that made the file. */
  readonly generator?: string;
  /** Pages, slides, sheets or chapters. Absent when the file doesn't say. */
  readonly pages?: number;
  readonly encrypted?: boolean;
}

/** One line of the table of contents. */
export interface OutlineEntry {
  readonly title: string;
  /** Counted from 1. */
  readonly level: number;
  /** Page it leads to. */
  readonly page?: number;
}

/** A file inside the document. */
export interface Attachment {
  /** Unique in the document and safe as a file name. */
  readonly name: string;
  readonly mediaType: string;
  readonly role: "image" | "media" | "file";
  /** Bytes, when known without unpacking. */
  readonly size?: number;
  /** First page that shows it. */
  readonly page?: number;
  /** Unpacks it. */
  readonly bytes: () => Uint8Array;
}

/** Something a conversion step dropped or changed. */
export interface Loss {
  /** Stable name to test for. */
  readonly kind: LossKind;
  /** How many times. */
  readonly count: number;
  /** Pages it happened on, in order. */
  readonly pages?: readonly number[];
  /** What exactly, such as a font or a part name. */
  readonly detail?: string;
  /** The same in a sentence, such as `2 merged cells flattened on page 4`. */
  readonly message: string;
}

export type LossKind =
  | "no-text-layer"
  | "unmapped-text"
  | "hidden-text"
  | "deleted-text"
  | "contents"
  | "internal-link"
  | "image-without-alt"
  | "chart"
  | "drawing"
  | "object"
  | "media"
  | "macro"
  | "formula"
  | "equation"
  | "encrypted-part"
  | "truncated"
  | "damaged"
  | "guessed-structure"
  | "merged-cell"
  | "nested-table"
  | "running-header"
  | "underline"
  | "strike"
  | "link-target";

export interface Document {
  /** Registry key of the format it came from. */
  readonly format: string;
  readonly metadata: Metadata;
  readonly outline: readonly OutlineEntry[];
  readonly pages: readonly Page[];
  /** What repeats at the top of the pages, once. */
  readonly header?: readonly Block[];
  /** What repeats at the bottom of the pages, once. */
  readonly footer?: readonly Block[];
  readonly notes: readonly Note[];
  readonly attachments: readonly Attachment[];
  /** What reading the file cost. */
  readonly losses: readonly Loss[];
}
