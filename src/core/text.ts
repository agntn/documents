/** Writes a document as plain text. */
import { visibleText } from "./escape.ts";
import { gridOf } from "./grid.ts";
import { LossLog } from "./losses.ts";
import { Output, pageName, type Rendering, type RenderOptions } from "./markdown.ts";
import type {
  Block,
  Document,
  Inline,
  Link,
  List,
  ListItem,
  Note,
  Page,
  Table,
  TextRun,
} from "./model.ts";

class TextWriter {
  readonly losses: LossLog;
  readonly #output = new Output();
  readonly #notes: ReadonlyMap<string, Note>;
  /** Number of each note met so far. */
  readonly #met = new Map<string, number>();
  #page = 0;

  constructor(document: Document) {
    this.losses = new LossLog(document.pages[0]?.kind);
    this.#notes = new Map(document.notes.map((note) => [note.id, note] as const));
  }

  page(page: Page, marks: boolean): string {
    this.#page = page.number;
    const title = page.kind === "sheet" ? (page.title ?? "") : "";
    const notes = this.blocks(page.speakerNotes ?? []);
    return [
      marks ? `[${pageName(page)}]` : visibleText(title),
      this.blocks(page.blocks),
      notes === "" ? "" : `Notes: ${notes}`,
    ]
      .filter((part) => part !== "")
      .join("\n\n");
  }

  blocks(blocks: readonly Block[]): string {
    return blocks
      .map((block) => this.#block(block))
      .filter((text) => text !== "")
      .join("\n\n");
  }

  /**
   * Writes the notes met so far. A note may bring up another one.
   * @returns {string} One line per note
   */
  definitions(): string {
    const written: string[] = [];
    for (const [id, number] of this.#met) {
      const note = this.#notes.get(id);
      if (!note) continue;
      const by = note.author === undefined ? "" : ` by ${visibleText(note.author)}`;
      const intro = note.kind === "comment" ? `Comment${by}: ` : "";
      written.push(`[${number}] ${intro}${this.blocks(note.blocks)}`);
    }
    return written.join("\n");
  }

  #block(block: Block): string {
    switch (block.type) {
      case "paragraph":
      case "heading":
        return this.#line(block.content).trim();
      case "list":
        return this.#list(block, 0);
      case "table":
        return this.#table(block);
      case "quote":
        return this.blocks(block.blocks);
      case "code":
        return this.#output.write(block.text);
      case "rule":
        return "";
    }
  }

  #list(list: List, depth: number): string {
    const pad = "  ".repeat(depth);
    this.#output.count(pad.length * list.items.length);
    return list.items
      .map((item, at) => {
        const plain = list.ordered ? `${(list.start ?? 1) + at}.` : "-";
        const lines = item.blocks.map((block) =>
          block.type === "list" ? this.#list(block, depth + 1) : `${pad}  ${this.#block(block)}`,
        );
        return `${pad}${markerOf(item, plain)} ${lines.join("\n").trimStart()}`;
      })
      .join("\n");
  }

  #table(table: Table): string {
    const { rows, places, merged } = gridOf(table);
    if (merged > 0) this.losses.add("merged-cell", { count: merged, page: this.#page });
    this.#output.count(places);
    const lines = rows.map((cells) =>
      cells.map((cell) => (cell ? this.#cell(cell.blocks) : "")).join("\t"),
    );
    if (table.caption) lines.unshift(this.#line(table.caption).trim());
    return lines.join("\n");
  }

  #cell(blocks: readonly Block[]): string {
    const nested = blocks.filter((block) => block.type === "table").length;
    if (nested > 0) this.losses.add("nested-table", { count: nested, page: this.#page });
    const lines = blocks.map((block) => this.#block(block));
    return lines.join(" ").replaceAll(/\s+/gu, " ").trim();
  }

  /**
   * Writes one line.
   * @param content - Its parts
   * @param start - Character in front of it, for a link inside a line
   * @returns {string} Plain text
   */
  #line(content: readonly Inline[], start = ""): string {
    const written: string[] = [];
    let before = start;
    for (const [at, part] of content.entries()) {
      const next = content[at + 1];
      const text = this.#part(part, before, next?.type === "text" ? next.text.charAt(0) : "");
      written.push(text);
      before = text.at(-1) ?? before;
    }
    return this.#output.write(written.join(""));
  }

  #part(part: Inline, before: string, after: string): string {
    switch (part.type) {
      case "text":
        return this.#run(part, before, after);
      case "math":
        return visibleText(part.text);
      case "break":
        return "\n";
      case "link":
        return this.#link(part, before);
      case "image":
        return part.alt === undefined ? "" : `[${visibleText(part.alt)}]`;
      case "note":
        return this.#reference(part.note);
    }
  }

  #run({ text, marks = [] }: TextRun, before: string, after: string): string {
    const shown = visibleText(text);
    if (marks.includes("strike") && shown.trim() !== "") {
      this.losses.add("strike", { page: this.#page });
    }
    if (marks.includes("superscript")) return raised(shown, before, after);
    return marks.includes("subscript") ? lowered(shown, before, after) : shown;
  }

  #link({ href, content }: Link, before: string): string {
    const text = this.#line(content, before);
    if (text.trim() === "") return visibleText(href);
    if (!text.includes(href)) this.losses.add("link-target", { page: this.#page });
    return text;
  }

  #reference(id: string): string {
    if (!this.#notes.has(id)) return "";
    const number = this.#met.get(id) ?? this.#met.size + 1;
    this.#met.set(id, number);
    return `[${number}]`;
  }
}

function markerOf({ checked, label }: ListItem, plain: string): string {
  if (checked !== undefined) return `[${checked ? "x" : " "}]`;
  return label === undefined ? plain : visibleText(label);
}

/** Endings of ordinal numbers, such as 1st, 2nd, 1er and 2ème. */
const ORDINAL = /^(?:st|nd|rd|th|er|re|ère|ème|nde)$/iu;

/**
 * Writes raised characters so that 10 to the 6th doesn't read as 106.
 * @param text - The characters
 * @param before - What stands in front
 * @param after - What follows
 * @returns {string} With a caret, except in an ordinal such as 1st and for a sign such as a star
 */
function raised(text: string, before: string, after: string): string {
  const isOrdinal = /\d/u.test(before) && ORDINAL.test(text.trim());
  if (before.trim() === "" || isOrdinal || !/[\p{L}\p{N}]/u.test(text)) return text;
  return shifted("^", text, after);
}

/**
 * Writes lowered characters so that x sub n doesn't read as a product, nor 1010 in base 2 as 10102.
 * @param text - The characters
 * @param before - What stands in front
 * @param after - What follows
 * @returns {string} With an underscore, except for digits behind a letter, as in H2O
 */
function lowered(text: string, before: string, after: string): string {
  const isFormula = /\p{L}|[)\]]/u.test(before) && /^\d+\s*$/u.test(text);
  if (before.trim() === "" || isFormula || !/[\p{L}\p{N}]/u.test(text)) return text;
  return shifted("_", text, after);
}

function shifted(sign: "^" | "_", text: string, after: string): string {
  const isWord = /^[+\-−]?[\p{L}\p{N}]+$/u.test(text.trim());
  const isGlued = /\S$/u.test(text) && /[\p{L}\p{N}]/u.test(after);
  if (isWord && !isGlued) return sign + text;
  return `${sign}(${text.trim()})${text.slice(text.trimEnd().length)}`;
}

/**
 * Writes a document as plain text. Table cells are split by tabs.
 * @param document - What `read` gave, or one built by hand
 * @param options - Page marks and running headers
 * @returns {Rendering} The text and everything lost on the way to it
 * @throws {LimitError} When the text gets too long to hold
 */
export function toText(document: Document, options: RenderOptions = {}): Rendering {
  const writer = new TextWriter(document);
  const parts = document.pages.map((page) => writer.page(page, options.pageMarks === true));
  const running = [
    ["Header", writer.blocks(document.header ?? [])],
    ["Footer", writer.blocks(document.footer ?? [])],
  ].filter(([, text]) => text !== "");
  if (options.running === true) parts.push(...running.map(([name, text]) => `${name}: ${text}`));
  else if (running.length > 0) writer.losses.add("running-header");
  parts.push(writer.definitions());
  const text = parts.filter((part) => part !== "").join("\n\n");
  return {
    text: text === "" ? "" : `${text}\n`,
    losses: [...document.losses, ...writer.losses.list()],
  };
}
