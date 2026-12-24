/** Writes a document as GitHub Flavored Markdown. */
import { LimitError } from "./errors.ts";
import {
  ALONE,
  autolink,
  codeBlock,
  codeSpan,
  escapeText,
  guardStart,
  linkTarget,
  type TextPlace,
  type Tildes,
  visibleText,
} from "./escape.ts";
import { gridOf } from "./grid.ts";
import { InlineBuilder, plainText } from "./inline.ts";
import { LossLog } from "./losses.ts";
import type {
  Block,
  Document,
  Inline,
  InlineImage,
  Link,
  List,
  ListItem,
  Loss,
  Mark,
  Note,
  Page,
  Table,
  TableCell,
  TextRun,
} from "./model.ts";
import { inlinesOf, insideLinks } from "./walk.ts";

export interface RenderOptions {
  /** Put a comment with its number in front of every page. Default: false. */
  readonly pageMarks?: boolean;
  /** Write the running header and footer once, after the text. Default: false. */
  readonly running?: boolean;
}

export interface Rendering {
  readonly text: string;
  /** Everything lost between the file and this text. */
  readonly losses: readonly Loss[];
}

/** Characters one rendering writes at most. A sheet may use one long text a million times. */
const MAX_TEXT = 128 * 1024 * 1024;
/** The largest number a Markdown list can start with. */
const MAX_NUMBER = 999_999_999;

interface Delimiter {
  readonly open: string;
  readonly close: string;
  /** Tags for where the short form wouldn't parse. */
  readonly tag?: string;
}

const DELIMITERS: Readonly<Partial<Record<Mark, Delimiter>>> = {
  bold: { open: "**", close: "**", tag: "strong" },
  italic: { open: "*", close: "*", tag: "em" },
  strike: { open: "~~", close: "~~", tag: "del" },
  superscript: { open: "<sup>", close: "</sup>" },
  subscript: { open: "<sub>", close: "</sub>" },
};

/** Parsers disagree on symbols such as a euro sign: only newer ones count them as punctuation. */
const SURE_PUNCTUATION = /^[\p{P}$+<=>^`|~]$/u;
const PUNCTUATION = /^[\p{P}\p{S}]$/u;
const SPACE = /^\s?$/u;

/** Where a line stands. */
interface LinePlace extends TextPlace {
  /** What a line break turns into. */
  readonly lineBreak: string;
}

const IN_TEXT: LinePlace = { ...ALONE, lineBreak: "\\\n" };
const IN_HEADING: LinePlace = { ...ALONE, lineBreak: " " };
const IN_TABLE: LinePlace = { ...ALONE, lineBreak: "<br>" };

/** Counts characters, so one text used all over a document can't fill the memory. */
export class Output {
  #length = 0;

  /**
   * Counts a text that goes into the output.
   * @param text - The text
   * @returns {string} The same text
   * @throws {LimitError} When the output gets too long
   */
  write(text: string): string {
    this.count(text.length);
    return text;
  }

  /**
   * Counts what is written around the text, before it is: cells of a table, blanks in front of lines.
   * @param characters - How many
   * @throws {LimitError} When the output gets too long
   */
  count(characters: number): void {
    this.#length += characters;
    if (this.#length <= MAX_TEXT) return;
    throw new LimitError(`the text grows past ${MAX_TEXT} characters, read fewer pages`);
  }

  /**
   * Puts something in front of every line but the first.
   * @param text - The lines
   * @param prefix - What goes there. Empty lines stay empty
   * @returns {string} The lines, moved in
   */
  indent(text: string, prefix: string): string {
    let lines = 0;
    const moved = text.replaceAll(/\n(?!\n|$)/gu, () => {
      if (++lines % 1024 === 0) this.count(1024 * prefix.length);
      return `\n${prefix}`;
    });
    this.count((lines % 1024) * prefix.length);
    return moved;
  }
}

/** A block with the text it became. */
interface Part {
  readonly block: Block;
  readonly text: string;
}

/** One rendering, with the notes and losses it has met so far. */
class MarkdownWriter {
  readonly losses: LossLog;
  readonly #output = new Output();
  readonly #notes: ReadonlyMap<string, Note>;
  readonly #labels = new Map<string, string>();
  #comments = 0;
  #page = 0;

  constructor(document: Document) {
    this.losses = new LossLog(document.pages[0]?.kind);
    this.#notes = new Map(document.notes.map((note) => [note.id, note] as const));
  }

  page(page: Page, marks: boolean): string {
    this.#page = page.number;
    const parts = marks ? [pageMark(page)] : [];
    if (page.kind === "sheet" && page.title !== undefined) {
      parts.push(`## ${escapeText(visibleText(page.title))}`);
    }
    parts.push(this.blocks(page.blocks));
    if (page.speakerNotes && page.speakerNotes.length > 0) {
      parts.push(this.#quote(this.#introduced("**Notes:**", page.speakerNotes)));
    }
    return parts.filter((part) => part !== "").join("\n\n");
  }

  blocks(blocks: readonly Block[]): string {
    return joined(this.#parts(blocks), "\n\n");
  }

  /**
   * Writes the notes met so far. A note may bring up another one.
   * @returns {string} One definition per note
   */
  definitions(): string {
    const written: string[] = [];
    for (const [id, label] of this.#labels) {
      const note = this.#notes.get(id);
      if (!note) continue;
      const by = [note.author, note.date?.slice(0, 10)].filter(Boolean).join(", ");
      const intro = `Comment${by === "" ? "" : ` by ${by}`}:`;
      const text =
        note.kind === "comment"
          ? this.#introduced(escapeText(visibleText(intro)), note.blocks)
          : this.blocks(note.blocks);
      written.push(`[^${label}]: ${this.#output.indent(text, "    ")}`);
    }
    return written.join("\n\n");
  }

  #parts(blocks: readonly Block[]): Part[] {
    return blocks
      .map((block) => ({ block, text: this.#block(block) }))
      .filter(({ text }) => text !== "");
  }

  /**
   * Puts words in front of blocks. Only a paragraph can share their line.
   * @param intro - Markdown
   * @param blocks - What follows
   * @returns {string} Markdown
   */
  #introduced(intro: string, blocks: readonly Block[]): string {
    const parts = this.#parts(blocks);
    const gap = parts[0]?.block.type === "paragraph" ? " " : "\n\n";
    return `${intro}${gap}${joined(parts, "\n\n")}`.trimEnd();
  }

  #block(block: Block): string {
    switch (block.type) {
      case "paragraph":
        return this.#ownLine(block.content, IN_TEXT).split("\n").map(guardStart).join("\n");
      case "heading":
        return this.#heading(block.level, block.content);
      case "list":
        return this.#list(block);
      case "table":
        return this.#table(block);
      case "quote":
        return this.#quote(this.blocks(block.blocks));
      case "code":
        return codeBlock(this.#output.write(block.text), block.language);
      case "rule":
        /** Dashes behind the dash of a list item would make one rule of the line. */
        return "***";
    }
  }

  #quote(text: string): string {
    if (text === "") return "";
    const lines = text.split("\n");
    this.#output.count(2 * lines.length);
    return lines.map((line) => (line === "" ? ">" : `> ${line}`)).join("\n");
  }

  #heading(level: number, content: readonly Inline[]): string {
    const text = this.#ownLine(content, IN_HEADING);
    const marker = "#".repeat(Math.min(Math.max(level, 1), 6));
    return text === "" ? "" : `${marker} ${text.replace(/(^|\s)(#+)$/u, "$1\\$2")}`;
  }

  /**
   * Writes a list, without blank lines when every item is one line.
   * @param list - The list
   * @returns {string} Its items
   */
  #list(list: List): string {
    const items = list.items.map((item) => ({ item, parts: this.#parts(item.blocks) }));
    const gap = items.every(({ parts }) => isTight(parts)) ? "\n" : "\n\n";
    const first = list.start ?? 1;
    const isCountable = first >= 0 && first + items.length <= MAX_NUMBER;
    const lines = items.map(({ item, parts }, at) => {
      const number = list.ordered && item.label === undefined ? `${first + at}.` : "";
      const isLabel = number !== "" && !isCountable;
      const marker = number === "" || isLabel ? "- " : `${number} `;
      const lead = itemLead(isLabel ? { ...item, label: number } : item);
      const text = withLead(lead, parts, gap);
      return (marker + this.#output.indent(text, " ".repeat(marker.length))).trimEnd();
    });
    return lines.join(gap);
  }

  #table(table: Table): string {
    const { columns, rows, places, merged } = gridOf(table);
    if (columns === 0) return "";
    if (merged > 0) this.losses.add("merged-cell", { count: merged, page: this.#page });
    this.#output.count(3 * places + 9 * columns);
    const lines = rows.map((cells) => {
      const texts = cells.map((cell) => {
        if (!cell) return "";
        const tildes = tildesOf(inlinesOf(cell.blocks));
        return this.#cell(cell, { ...IN_TABLE, tildes }).replaceAll("|", "\\|");
      });
      return `| ${texts.join(" | ")} |`;
    });
    const rule = `|${" --- |".repeat(columns)}`;
    const head = (table.headerRows ?? 0) > 0 ? lines.shift()! : `|${"  |".repeat(columns)}`;
    const caption = guardStart(this.#ownLine(table.caption ?? [], IN_HEADING));
    return `${caption === "" ? "" : `${caption}\n\n`}${[head, rule, ...lines].join("\n")}`;
  }

  #cell(cell: TableCell, place: LinePlace): string {
    return cell.blocks
      .map((block) => this.#cellBlock(block, place))
      .filter((text) => text !== "")
      .join("<br>");
  }

  #cellBlock(block: Block, place: LinePlace): string {
    switch (block.type) {
      case "paragraph":
      case "heading":
        return this.#ownLine(block.content, place);
      case "code":
        return this.#output.write(block.text).trimEnd().split("\n").map(codeSpan).join("<br>");
      case "table":
        return this.#flat(block, place);
      case "rule":
        return "";
      case "quote":
        return this.#cell(block, place);
      case "list":
        return block.items
          .map((item, at) => {
            const marker = block.ordered ? `${(block.start ?? 1) + at}.` : "•";
            const lead = item.checked === undefined && item.label === undefined;
            return `${lead ? `${marker} ` : itemLead(item)}${this.#cell(item, place)}`.trimEnd();
          })
          .join("<br>");
    }
  }

  /**
   * Writes a table that stands in a cell of another one, where Markdown has no room for it.
   * @param table - The inner table
   * @param place - Where the cell stands
   * @returns {string} One line per row, cells split by commas
   */
  #flat(table: Table, place: LinePlace): string {
    this.losses.add("nested-table", { page: this.#page });
    const caption = this.#ownLine(table.caption ?? [], place);
    const rows = table.rows.map(({ cells }) =>
      cells
        .map((cell) => this.#cell(cell, place))
        .filter((text) => text !== "")
        .join(", "),
    );
    return [caption, ...rows].filter((text) => text !== "").join("<br>");
  }

  /**
   * Writes a line that nothing else shares.
   * @param content - The parts
   * @param place - Where the line stands
   * @returns {string} Markdown without spaces or breaks at its ends
   */
  #ownLine(content: readonly Inline[], place: LinePlace): string {
    return this.#line(trimBreaks(content), place).trim();
  }

  /**
   * Writes one line. Markdown has no underline, so it goes first and its runs join their neighbors.
   * @param content - The parts
   * @param place - Where the line stands
   * @returns {string} Markdown
   */
  #line(content: readonly Inline[], place: LinePlace): string {
    const line = new InlineBuilder();
    for (const part of content) {
      const marks = part.type === "text" ? (part.marks ?? []) : [];
      if (part.type !== "text" || !marks.includes("underline")) {
        line.push(part);
        continue;
      }
      if (part.text.trim() !== "") this.losses.add("underline", { page: this.#page });
      line.text(
        part.text,
        marks.filter((mark) => mark !== "underline"),
      );
    }
    const parts = line.take();
    const tildes = place.tildes === "single" ? tildesOf(insideLinks(parts)) : place.tildes;
    return this.#output.write(this.#runs(parts, [], { ...place, tildes }));
  }

  /**
   * Writes a line, opening the mark that reaches furthest first.
   * @param content - The parts left
   * @param open - Marks already open around them
   * @param place - Where the line stands
   * @returns {string} Markdown
   */
  #runs(content: readonly Inline[], open: readonly Mark[], place: LinePlace): string {
    const written: string[] = [];
    let { before } = place;
    let at = 0;
    while (at < content.length) {
      const [mark, reach] = widestMark(content, at, open);
      const end = mark === undefined ? at + 1 : reach;
      const after = end < content.length ? firstOf(content[end], open) : place.after;
      const tail = end < content.length ? "" : place.tail;
      const here = { ...place, before, after, tail, inMark: at === 0 && open.length > 0 };
      const text =
        mark === undefined
          ? this.#part(content[at]!, here)
          : this.#marked(content.slice(at, end), [...open, mark], here);
      if (text !== "") written.push(text);
      before = text.at(-1) ?? before;
      at = end;
    }
    return written.join("");
  }

  /**
   * Writes parts under one more mark.
   * @param content - Parts that all carry it
   * @param open - Every open mark, the new one last
   * @param place - What stands around them
   * @returns {string} Markdown
   */
  #marked(content: readonly Inline[], open: readonly Mark[], place: LinePlace): string {
    const mark = open.at(-1)!;
    if (mark === "code") {
      const text = content.map((part) => (part.type === "text" ? visibleText(part.text) : ""));
      const code = text.join("");
      return code.trim() === "" ? code : codeSpan(code);
    }
    const tail = place.after === "" ? place.tail : place.after.trim();
    const inner = this.#runs(content, open, { ...place, before: "", after: "", tail });
    return wrap(mark, inner, place);
  }

  #part(part: Inline, place: LinePlace): string {
    switch (part.type) {
      case "text":
        return escapeText(visibleText(part.text), place);
      case "break":
        return place.lineBreak;
      case "link":
        return this.#link(part, place.tildes);
      case "image":
        return image(part, place.tildes);
      case "math":
        return equation(part.text, part.notation === "latex", part.display === true);
      case "note":
        return this.#reference(part.note);
    }
  }

  #link({ href, content }: Link, tildes: Tildes): string {
    const isPlain = content.every((part) => part.type === "text" && !part.marks?.length);
    const short = isPlain ? autolink(href, plainText(content) || href) : undefined;
    if (short !== undefined) return short;
    const place = { ...IN_HEADING, before: "[", after: "]", inLink: true, tildes };
    const text = this.#line(content, place);
    const target = linkTarget(href);
    if (target === "") return text;
    const shown = text.trim() === "" ? escapeText(visibleText(href).trim(), place) : text;
    return `[${shown}](${target})`;
  }

  #reference(id: string): string {
    const note = this.#notes.get(id);
    if (!note) return "";
    let label = this.#labels.get(id);
    if (label === undefined) {
      if (note.kind === "comment") this.#comments++;
      const isComment = note.kind === "comment";
      label = isComment ? `c${this.#comments}` : `${this.#labels.size - this.#comments + 1}`;
      this.#labels.set(id, label);
    }
    return `[^${label}]`;
  }
}

/**
 * Joins blocks, with a comment between two lists that would run together.
 * @param parts - The blocks and their text
 * @param gap - Line ends between them
 * @returns {string} Markdown
 */
function joined(parts: readonly Part[], gap: string): string {
  const texts = parts.flatMap(({ block, text }, at) => {
    const before = parts[at - 1]?.block;
    const isMore =
      block.type === "list" && before?.type === "list" && before.ordered === block.ordered;
    return isMore ? ["<!-- -->", text] : [text];
  });
  return texts.join(gap);
}

/**
 * Writes what stands between the marker of an item and its text.
 * @param item - Its check box and label
 * @returns {string} A check box, a label Markdown can't number, or nothing
 */
function itemLead(item: Pick<ListItem, "checked" | "label">): string {
  if (item.checked !== undefined) return `[${item.checked ? "x" : " "}] `;
  return item.label === undefined ? "" : `${guardStart(escapeText(visibleText(item.label)))} `;
}

/**
 * Tells what the tildes of a line can do.
 * @param parts - Every part of the line, those in links too
 * @returns {Tildes} Whether any could pair up
 */
function tildesOf(parts: Iterable<Inline>): Tildes {
  let count = 0;
  for (const part of parts) {
    if (part.type === "text" && part.marks?.includes("strike")) return "struck";
    count += shownText(part).split("~").length - 1;
  }
  return count > 1 ? "more" : "single";
}

function shownText(part: Inline): string {
  if (part.type === "image") return part.alt ?? "";
  return part.type === "text" ? part.text : "";
}

/**
 * Drops breaks and spaces at both ends of a line, where they show nothing.
 * @param content - Its parts
 * @returns {readonly Inline[]} The rest
 */
function trimBreaks(content: readonly Inline[]): readonly Inline[] {
  const shows = (part: Inline): boolean =>
    part.type === "text" ? part.text.trim() !== "" : part.type !== "break";
  const from = content.findIndex((part) => shows(part));
  return from === -1 ? [] : content.slice(from, content.findLastIndex((part) => shows(part)) + 1);
}

/**
 * Puts a check box or a label in front of an item. Only a paragraph can share its line.
 * @param lead - Markdown, empty for neither
 * @param parts - The blocks of the item
 * @param gap - Line ends between them
 * @returns {string} Markdown
 */
function withLead(lead: string, parts: readonly Part[], gap: string): string {
  const isShared = lead === "" || parts[0]?.block.type === "paragraph";
  return (isShared ? lead : lead.trimEnd() + gap) + joined(parts, gap);
}

/**
 * Tells whether an item reads right without blank lines: one line, then lists that can interrupt a
 * paragraph. One that starts past 1 can't, nor one whose first item is empty.
 * @param parts - Its blocks
 * @returns {boolean} True for a compact item
 */
function isTight(parts: readonly Part[]): boolean {
  return parts.every(({ block, text }, at) => {
    if (block.type === "list") return /^(?:-|1\.) \S/u.test(text);
    return at === 0 && (block.type === "paragraph" || block.type === "heading");
  });
}

/**
 * Tells whether a delimiter parses where it stands, by the flanking rules of CommonMark.
 * @param before - Character in front of the opening one, empty at a line start
 * @param body - What stands between
 * @param after - Character behind the closing one, empty at a line end
 * @returns {boolean} Whether both sides hold
 */
function flanks(before: string, body: string, after: string): boolean {
  if (/[*~]/u.test(before + after) || /^~|~$/u.test(body)) return false;
  const loose = (side: string): boolean => SPACE.test(side) || SURE_PUNCTUATION.test(side);
  const opens = !PUNCTUATION.test(body[0]!) || loose(before);
  const closes = !PUNCTUATION.test(body.at(-1)!) || loose(after);
  return opens && closes;
}

/**
 * Puts a mark around text, spaces at its ends left outside.
 * @param mark - The mark
 * @param inner - Markdown between
 * @param place - Characters next to it
 * @returns {string} The marked text, by tags where the short form wouldn't parse
 */
function wrap(mark: Mark, inner: string, place: TextPlace): string {
  const body = inner.trim();
  const delimiter = DELIMITERS[mark];
  if (body === "" || !delimiter) return inner;
  const { open, close, tag } = delimiter;
  const [lead, tail] = [inner.slice(0, inner.indexOf(body)), inner.slice(inner.trimEnd().length)];
  const before = lead === "" ? place.before : " ";
  const after = tail === "" ? place.after : " ";
  const holds = tag === undefined || flanks(before, body, after);
  const marked = holds ? `${open}${body}${close}` : `<${tag}>${body}</${tag}>`;
  return `${lead}${marked}${tail}`;
}

/**
 * Tells the first character a part will show, as far as a delimiter cares.
 * @param part - What comes next, if anything
 * @param open - Marks that need no delimiter there
 * @returns {string} One character, empty at a line end
 */
function firstOf(part: Inline | undefined, open: readonly Mark[]): string {
  if (part === undefined || part.type === "break") return "";
  return part.type === "text" ? firstOfRun(part, open) : "[";
}

function firstOfRun({ text, marks = [] }: TextRun, open: readonly Mark[]): string {
  const first = text.charAt(0);
  const next = marks.find((mark) => !open.includes(mark));
  /** Spaces move out of a mark, but not out of code. */
  const isOutside = first.trim() === "" && !marks.includes("code");
  if (next === undefined || isOutside) return first;
  return DELIMITERS[next]?.open[0] ?? "`";
}

/**
 * Finds the mark at a place that covers the most parts from there on. Code comes last, since
 * nothing inside a code span is markup.
 * @param content - The line
 * @param at - Where to look
 * @param open - Marks not to open twice
 * @returns {readonly [Mark | undefined, number]} The mark and the first part without it
 */
function widestMark(
  content: readonly Inline[],
  at: number,
  open: readonly Mark[],
): readonly [Mark | undefined, number] {
  const part = content[at]!;
  const marks = part.type === "text" ? (part.marks ?? []) : [];
  const waiting = marks.filter((mark) => !open.includes(mark));
  let widest: readonly [Mark | undefined, number] = [undefined, at];
  for (const mark of waiting) {
    if (mark === "code" && waiting.length > 1) continue;
    const allowed = mark === "code" ? [...open, mark] : undefined;
    let end = at + 1;
    while (hasMark(content[end], mark, allowed)) end++;
    if (end > widest[1]) widest = [mark, end];
  }
  return widest;
}

function hasMark(part: Inline | undefined, mark: Mark, allowed?: readonly Mark[]): boolean {
  if (part?.type !== "text" || part.marks?.includes(mark) !== true) return false;
  return allowed === undefined || part.marks.every((other) => allowed.includes(other));
}

function image({ alt = "", attachment, href = "" }: InlineImage, tildes: Tildes): string {
  const text = escapeText(visibleText(alt), { ...ALONE, inLink: true, tildes });
  return `![${text}](${linkTarget(attachment ?? href)})`;
}

function equation(text: string, latex: boolean, display: boolean): string {
  const clean = visibleText(text).trim();
  if (!latex) return escapeText(clean);
  return display ? `$$${clean}$$` : `$${clean}$`;
}

/**
 * Names a page in one line, such as `slide 3 (hidden): Results`.
 * @param page - The page
 * @returns {string} Plain text
 */
export function pageName(page: Page): string {
  const label = page.label === undefined ? "" : ` (printed ${page.label})`;
  const hidden = page.hidden === true ? " (hidden)" : "";
  const title = page.title === undefined ? "" : `: ${visibleText(page.title)}`;
  return `${page.kind} ${page.number}${label}${hidden}${title}`;
}

function pageMark(page: Page): string {
  return `<!-- ${pageName(page).replaceAll(/-{2,}/gu, "-")} -->`;
}

/**
 * Writes a document as Markdown.
 * @param document - What `read` gave, or one built by hand
 * @param options - Page marks and running headers
 * @returns {Rendering} The text and everything lost on the way to it
 * @throws {LimitError} When the text gets too long to hold
 */
export function toMarkdown(document: Document, options: RenderOptions = {}): Rendering {
  const writer = new MarkdownWriter(document);
  const parts = document.pages.map((page) => writer.page(page, options.pageMarks === true));
  const running = [document.header, document.footer];
  if (options.running === true) {
    parts.push(...running.map((blocks, at) => runningPart(writer.blocks(blocks ?? []), at)));
  } else if (running.some((blocks) => blocks && blocks.length > 0)) {
    writer.losses.add("running-header");
  }
  parts.push(writer.definitions());
  const text = parts.filter((part) => part !== "").join("\n\n");
  return {
    text: text === "" ? "" : `${text}\n`,
    losses: [...document.losses, ...writer.losses.list()],
  };
}

function runningPart(text: string, at: number): string {
  return text === "" ? "" : `<!-- ${at === 0 ? "header" : "footer"} -->\n\n${text}`;
}
