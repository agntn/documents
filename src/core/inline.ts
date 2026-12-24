import type { Block, Inline, Mark, TextRun } from "./model.ts";

/** The order marks are kept in, so two runs compare by position. */
const MARK_ORDER: readonly Mark[] = [
  "bold",
  "italic",
  "underline",
  "strike",
  "superscript",
  "subscript",
  "code",
];

/**
 * Puts marks in their one order and drops repeats.
 * @param marks - In any order
 * @returns {Mark[]} Sorted
 */
export function sortMarks(marks: readonly Mark[]): Mark[] {
  return MARK_ORDER.filter((mark) => marks.includes(mark));
}

/** Collects one line of content and joins runs that look alike. */
export class InlineBuilder {
  #content: Inline[] = [];

  /**
   * Whether anything was added since the last `take`.
   * @returns {boolean} True when there is nothing
   */
  get empty(): boolean {
    return this.#content.length === 0;
  }

  /**
   * Adds text. It joins the run before when the marks agree.
   * @param text - Characters, empty for nothing
   * @param marks - In any order
   */
  text(text: string, marks: readonly Mark[] = []): void {
    if (text === "") return;
    const sorted = sortMarks(marks);
    const last = this.#content.at(-1);
    if (last?.type === "text" && (last.marks ?? []).join() === sorted.join()) {
      this.#content[this.#content.length - 1] = { ...last, text: last.text + text };
      return;
    }
    const run: TextRun = { type: "text", text };
    this.#content.push(sorted.length === 0 ? run : { ...run, marks: sorted });
  }

  /**
   * Adds anything else, such as an image or a link.
   * @param inline - The part
   */
  push(inline: Inline): void {
    if (inline.type === "text") this.text(inline.text, inline.marks);
    else this.#content.push(inline);
  }

  /**
   * Hands over the line and starts a new one.
   * @returns {Inline[]} The content so far
   */
  take(): Inline[] {
    const content = this.#content;
    this.#content = [];
    return content;
  }
}

/**
 * Reads a line as plain characters.
 * @param content - Its parts
 * @returns {string} Text, links by their text and breaks as line ends
 */
export function plainText(content: readonly Inline[]): string {
  return content
    .map((part) => {
      if (part.type === "text" || part.type === "math") return part.text;
      if (part.type === "link") return plainText(part.content);
      return part.type === "break" ? "\n" : "";
    })
    .join("");
}

/**
 * Tells whether a line shows nothing.
 * @param content - Its parts
 * @returns {boolean} True for spaces and breaks alone
 */
export function isBlank(content: readonly Inline[]): boolean {
  return content.every((part) => {
    if (part.type === "text") return part.text.trim() === "";
    if (part.type === "link") return isBlank(part.content);
    return part.type === "break";
  });
}

/**
 * Drops spaces and breaks at both ends of a line.
 * @param content - Its parts
 * @returns {Inline[]} What shows
 */
export function trimInlines(content: readonly Inline[]): Inline[] {
  const from = content.findIndex((part) => !isBlank([part]));
  if (from === -1) return [];
  const to = content.findLastIndex((part) => !isBlank([part]));
  return content.slice(from, to + 1).map((part, at) => {
    if (part.type !== "text") return part;
    const head = at === 0 ? part.text.trimStart() : part.text;
    return { ...part, text: at === to - from ? head.trimEnd() : head };
  });
}

/**
 * Reads blocks as plain characters, one line per paragraph.
 * @param blocks - The blocks
 * @returns {string} Their text
 */
export function blockText(blocks: readonly Block[]): string {
  return blocks.map(textOfBlock).join("\n");
}

function textOfBlock(block: Block): string {
  switch (block.type) {
    case "paragraph":
    case "heading":
      return plainText(block.content);
    case "list":
      return block.items.map((item) => blockText(item.blocks)).join("\n");
    case "table":
      return block.rows
        .map((row) => row.cells.map((cell) => blockText(cell.blocks)).join("\t"))
        .join("\n");
    case "quote":
      return blockText(block.blocks);
    case "code":
      return block.text;
    case "rule":
      return "";
  }
}
