/** Turns the line of a finished paragraph into its block: heading, quote, code or list item. */
import type { FlatBlock } from "../arrange.ts";
import { InlineBuilder, isBlank, plainText, trimInlines } from "../inline.ts";
import type { Inline, Mark, TextRun } from "../model.ts";
import type { RtfContext } from "./context.ts";
import type { ParProps } from "./group.ts";
import { headingLevel, type Style } from "./styles.ts";

/** Marks a heading without a stylesheet entry takes from its own look. */
const HEADING_LOOKS: readonly Mark[] = ["bold", "italic", "underline"];

export interface Line {
  readonly content: readonly Inline[];
  readonly paragraph: Readonly<ParProps>;
  readonly marker: string | undefined;
  readonly page: number | undefined;
}

export class BlockBuilder {
  readonly #context: RtfContext;
  /** Empty lines of code waiting for the next line of code. */
  #gap = 0;
  #inCode = false;
  #inContents = false;

  /** @param context - Styles, numbering and losses */
  constructor(context: RtfContext) {
    this.#context = context;
  }

  /** Ends runs of code and table of contents lines, at a table edge. */
  interrupt(): void {
    this.#gap = 0;
    this.#inCode = false;
    this.#inContents = false;
  }

  /**
   * Makes the block of a paragraph.
   * @param line - What the paragraph holds
   * @returns {FlatBlock | undefined} Nothing for an empty one
   */
  build(line: Line): FlatBlock | undefined {
    const style = this.#styleOf(line.paragraph);
    const kind = style?.kind;
    if (kind === "contents") return this.#contents(line);
    this.#inContents = false;
    if (kind === "code" && isPlainText(line.content)) return this.#code(line.content);
    const content = trimInlines(line.content);
    if (isBlank(content)) return undefined;
    this.interrupt();
    return this.#placed(content, line, kind === "quote");
  }

  #styleOf({ style }: Readonly<ParProps>): Style | undefined {
    return style === undefined ? undefined : this.#context.styles.paragraph.get(style);
  }

  #placed(content: readonly Inline[], line: Line, quote: boolean): FlatBlock {
    const { paragraph, marker } = line;
    const place = this.#context.numbering.place(paragraph, marker);
    const level = headingLevel(paragraph, this.#context);
    if (level > 0) {
      const title = this.#styleOf(paragraph) ? content : withoutLooks(content);
      const number = place?.list.ordered ? place.shown : undefined;
      return { block: { type: "heading", level, content: numbered(title, number) } };
    }
    const block = { type: "paragraph", content } as const;
    return {
      block: quote ? { type: "quote", blocks: [block] } : block,
      ...(place && { list: place.list }),
    };
  }

  #contents({ content, page }: Line): undefined {
    if (this.#inContents || isBlank(content)) return;
    this.#inContents = true;
    this.#context.reading.losses.add("contents", page === undefined ? {} : { page });
  }

  #code(content: readonly Inline[]): FlatBlock | undefined {
    const text = plainText(content).trimEnd();
    if (text === "") {
      if (this.#inCode) this.#gap++;
      return undefined;
    }
    const block = { type: "code", text: "\n".repeat(this.#gap) + text } as const;
    this.#gap = 0;
    this.#inCode = true;
    return { block };
  }
}

function isPlainText(content: readonly Inline[]): boolean {
  return content.every((part) => part.type === "text" || part.type === "break");
}

function runsOf(content: readonly Inline[]): TextRun[] {
  return content.flatMap((part) => {
    if (part.type === "link") return runsOf(part.content);
    return part.type === "text" && part.text.trim() !== "" ? [part] : [];
  });
}

function withoutLooks(content: readonly Inline[]): readonly Inline[] {
  const runs = runsOf(content);
  const looks = HEADING_LOOKS.filter((mark) => runs.every((run) => run.marks?.includes(mark)));
  return looks.length === 0 ? content : remarked(content, looks);
}

function remarked(content: readonly Inline[], dropped: readonly Mark[]): Inline[] {
  const line = new InlineBuilder();
  for (const part of content) {
    if (part.type === "text") {
      line.text(
        part.text,
        (part.marks ?? []).filter((mark) => !dropped.includes(mark)),
      );
    } else if (part.type === "link") {
      line.push({ ...part, content: remarked(part.content, dropped) });
    } else line.push(part);
  }
  return line.take();
}

function numbered(content: readonly Inline[], number: string | undefined): readonly Inline[] {
  if (number === undefined) return content;
  const line = new InlineBuilder();
  line.text(`${number} `);
  for (const part of content) line.push(part);
  return line.take();
}
