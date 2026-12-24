/** Collects what a browser puts on one line, and the blocks the lines end up in. */
import type { Budget } from "../bytes.ts";
import { InlineBuilder, isBlank, trimInlines } from "../inline.ts";
import type { Block, Inline, Mark } from "../model.ts";

/**
 * A link the text stands in. Parts of one link share the object. One around many blocks is
 * written once in each, so every copy of its target after the first counts against the budget.
 */
export class LinkRef {
  readonly #href: string;
  readonly #budget: Budget;
  #written = false;

  constructor(href: string, budget: Budget) {
    this.#href = href;
    this.#budget = budget;
  }

  /**
   * Gives the target for one more piece of the link.
   * @returns {string} The target
   * @throws {LimitError} When the copies pass the budget
   */
  write(): string {
    if (this.#written) this.#budget.spend(this.#href.length);
    this.#written = true;
    return this.#href;
  }
}

interface Part {
  readonly inline: Inline;
  readonly link: LinkRef | undefined;
}

/** One line in the making, with white space collapsed as a browser does. */
export class Line {
  #parts: Part[] = [];
  /** Set where a space would collapse away: at the start and after a space or a break. */
  #gap = true;

  /**
   * Adds characters of the page, runs of white space collapsed into one space.
   * @param raw - Characters
   * @param marks - Formatting
   * @param link - The link around them
   */
  text(raw: string, marks: readonly Mark[], link: LinkRef | undefined): void {
    let text = raw.replaceAll(/[\t\n\f\r ]+/gu, " ");
    if (this.#gap && text.startsWith(" ")) text = text.slice(1);
    this.#characters(text, marks, link);
  }

  /**
   * Adds characters as they are, none of them a line end.
   * @param raw - Characters
   * @param marks - Formatting
   * @param link - The link around them
   */
  preserved(raw: string, marks: readonly Mark[], link: LinkRef | undefined): void {
    this.#characters(raw, marks, link);
  }

  /** A space between two blocks that have to share a line. */
  space(): void {
    if (!this.#gap) this.#characters(" ", [], undefined);
  }

  add(inline: Inline, link: LinkRef | undefined): void {
    this.#parts.push({ inline, link });
    this.#gap = false;
  }

  break(link: LinkRef | undefined): void {
    this.#trimEnd();
    this.#parts.push({ inline: { type: "break" }, link });
    this.#gap = true;
  }

  /**
   * Hands over the line and starts a new one.
   * @returns {Inline[]} The line, links gathered and spaces at both ends gone
   */
  take(): Inline[] {
    this.#trimEnd();
    const content = gathered(this.#parts);
    this.#parts = [];
    this.#gap = true;
    return trimInlines(content);
  }

  #characters(text: string, marks: readonly Mark[], link: LinkRef | undefined): void {
    if (text === "") return;
    const run = { type: "text", text } as const;
    this.#parts.push({ inline: marks.length === 0 ? run : { ...run, marks }, link });
    this.#gap = text.endsWith(" ");
  }

  #trimEnd(): void {
    for (let last = this.#parts.at(-1); last?.inline.type === "text"; last = this.#parts.at(-1)) {
      const { text } = last.inline;
      if (!text.endsWith(" ")) return;
      this.#parts.pop();
      if (text.length > 1) {
        this.#parts.push({ inline: { ...last.inline, text: text.slice(0, -1) }, link: last.link });
        return;
      }
    }
  }
}

function gathered(parts: readonly Part[]): Inline[] {
  const line = new InlineBuilder();
  const inside = new InlineBuilder();
  for (const [at, { inline, link }] of parts.entries()) {
    if (!link) {
      line.push(inline);
      continue;
    }
    inside.push(inline);
    if (parts[at + 1]?.link !== link) addLink(line, link, inside.take());
  }
  return line.take();
}

function addLink(line: InlineBuilder, link: LinkRef, content: readonly Inline[]): void {
  if (isBlank(content)) {
    for (const part of content) line.push(part);
    return;
  }
  const [first] = content;
  const last = content.at(-1);
  if (first?.type === "text" && first.text.startsWith(" ")) line.text(" ", first.marks);
  line.push({ type: "link", href: link.write(), content: trimInlines(content) });
  if (last?.type === "text" && last.text.endsWith(" ")) line.text(" ", last.marks);
}

/** Blocks of one container: a page, a cell, a list item. */
export class Flow {
  readonly blocks: Block[] = [];
  readonly line: Line = new Line();
  /** Whether only one line can come out, as in a heading or a caption. */
  readonly inline: boolean;

  constructor(inline = false) {
    this.inline = inline;
  }

  /** Ends the paragraph in the making, or puts a space where there can't be a new one. */
  end(): void {
    if (this.inline) {
      this.line.space();
      return;
    }
    const content = this.line.take();
    if (!isBlank(content)) this.blocks.push({ type: "paragraph", content });
  }

  add(block: Block): void {
    this.end();
    this.blocks.push(block);
  }
}
