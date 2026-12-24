/** The content of one paragraph while it is read, links and hidden passages included. */
import { InlineBuilder, isBlank } from "../../inline.ts";
import type { Inline } from "../../model.ts";

/** A link being read. Parts that share one go into one link. */
export interface LinkTarget {
  /** Nothing when it stays inside the document. */
  readonly href: string | undefined;
}

interface Part {
  readonly inline: Inline;
  readonly link: LinkTarget | undefined;
}

/** Parts that go out together: one link, or none. */
interface Group {
  readonly link: LinkTarget | undefined;
  readonly content: InlineBuilder;
}

function together(before: LinkTarget | undefined, link: LinkTarget | undefined): boolean {
  if (before === link) return true;
  return before?.href !== undefined && before.href === link?.href;
}

function plain(inline: Inline): Inline {
  if (inline.type !== "text" || !inline.marks?.includes("underline")) return inline;
  const marks = inline.marks.filter((mark) => mark !== "underline");
  return { type: "text", text: inline.text, ...(marks.length > 0 && { marks }) };
}

/** One paragraph in the making. */
export class Line {
  readonly #parts: Part[] = [];
  #page: number | undefined;
  #hiding = false;

  /**
   * Page of the first thing that shows.
   * @returns {number | undefined} Nothing when nothing does
   */
  get page(): number | undefined {
    return this.#page;
  }

  /**
   * Whether nothing was added.
   * @returns {boolean} True for an empty line
   */
  get empty(): boolean {
    return this.#parts.length === 0;
  }

  /**
   * Adds one part.
   * @param inline - What shows
   * @param link - The link it belongs to
   * @param page - Page it is on
   */
  add(inline: Inline, link: LinkTarget | undefined, page: number | undefined): void {
    this.#hiding = false;
    if (!isBlank([inline])) this.#page ??= page;
    this.#parts.push({ inline, link });
  }

  /**
   * Notes hidden content.
   * @returns {boolean} Whether a new hidden passage starts here
   */
  hide(): boolean {
    const starts = !this.#hiding;
    this.#hiding = true;
    return starts;
  }

  /**
   * Hands over the content, links wrapped.
   * @param internal - Called once per link that stays inside the document
   * @returns {Inline[]} In reading order
   */
  take(internal: () => void): Inline[] {
    const out = new InlineBuilder();
    let group: Group = { link: undefined, content: new InlineBuilder() };
    for (const { inline, link } of this.#parts) {
      if (!together(group.link, link)) {
        finish(group, out, internal);
        group = { link, content: new InlineBuilder() };
      }
      group.content.push(link ? plain(inline) : inline);
    }
    finish(group, out, internal);
    return out.take();
  }
}

function finish(group: Group, out: InlineBuilder, internal: () => void): void {
  const content = group.content.take();
  const { link } = group;
  if (link && !isBlank(content)) {
    if (link.href !== undefined) {
      out.push({ type: "link", href: link.href, content });
      return;
    }
    internal();
  }
  for (const inline of content) out.push(inline);
}
