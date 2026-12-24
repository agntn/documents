/** The font table and the stylesheet. */
import type { Mark } from "../model.ts";
import { CODE_CHARACTERS, CODE_STYLES, QUOTE_STYLES } from "../style-names.ts";
import { glyphsOf } from "./charsets.ts";
import type { RtfContext } from "./context.ts";
import type { CharProps, Destination, Group, ParProps } from "./group.ts";

/** What a paragraph or character style means for the output, worked out from its name once. */
export interface Style {
  readonly kind: StyleKind;
  /** Heading level its name gives, 0 for none. */
  readonly level: number;
  /** A character style that sets text as code, such as `HTML Code` or `Verbatim Char`. */
  readonly code: boolean;
  readonly outline: number | undefined;
  readonly basedOn: number | undefined;
  /** Formatting the style gives, so a run that only has it carries no marks. */
  readonly marks: readonly Mark[];
  readonly hidden: boolean;
  readonly deleted: boolean;
}

export interface Styles {
  readonly paragraph: Map<number, Style>;
  readonly character: Map<number, Style>;
}

export function headingLevel(paragraph: Readonly<ParProps>, context: RtfContext): number {
  const styles = context.styles.paragraph;
  const style = paragraph.style === undefined ? undefined : styles.get(paragraph.style);
  const outline = paragraph.outline ?? styledOutline(style, context);
  if (outline !== undefined) return outline >= 0 && outline < 9 ? Math.min(outline + 1, 6) : 0;
  return style?.level ?? 0;
}

/**
 * Tells whether text moved by `\up` or `\dn` is a superscript or a subscript. Writers shrink those,
 * by `\fs` or `\updnprop`, or move them a third of their size; less at full size is kerning.
 * @param chars - Formatting of the run
 * @param around - Font size of the text around it
 * @returns {Mark | undefined} The mark, if the move makes one
 */
export function scriptOfShift(chars: Readonly<CharProps>, around: number): Mark | undefined {
  const { shift, size, proportion } = chars;
  const drawn = (size * proportion) / 10_000;
  if (shift === 0 || (drawn >= around && Math.abs(shift) * 3 < size)) return undefined;
  return shift > 0 ? "superscript" : "subscript";
}

function namedLevel(name: string): number {
  if (name === "title") return 1;
  const named = /^heading ?([1-9])$/u.exec(name);
  return named ? Math.min(Number(named[1]), 6) : 0;
}

function styledOutline(style: Style | undefined, context: RtfContext): number | undefined {
  let at = style;
  for (let depth = 0; at && depth < 10; depth++) {
    if (at.outline !== undefined) return at.outline;
    at = at.basedOn === undefined ? undefined : context.styles.paragraph.get(at.basedOn);
  }
  return undefined;
}

export type StyleKind = "code" | "quote" | "contents" | undefined;

function kindOfStyle(lower: string): StyleKind {
  if (CODE_STYLES.has(lower)) return "code";
  if (/^(?:toc|contents) ?[1-9]$/u.test(lower)) return "contents";
  return QUOTE_STYLES.has(lower) ? "quote" : undefined;
}

/** One entry of the font table, or the whole table of a writer that skips the braces. */
class FontEntry implements Destination {
  readonly #context: RtfContext;
  #id: number | undefined;
  #charset: number | undefined;
  #cpg: number | undefined;
  #name = "";

  constructor(context: RtfContext) {
    this.#context = context;
  }

  opens(): boolean {
    return false;
  }

  word(word: string, param: number | undefined): boolean {
    if (word === "f") {
      this.close();
      this.#id = param;
    } else if (word === "fcharset") this.#charset = param;
    else if (word === "cpg") this.#cpg = param;
    else return false;
    return true;
  }

  text(text: string): void {
    const end = text.indexOf(";");
    this.#name += end === -1 ? text : text.slice(0, end);
    if (end !== -1) this.close();
  }

  close(): void {
    if (this.#id === undefined) return;
    const glyphs = glyphsOf(this.#name.trim(), this.#charset);
    this.#context.fonts.set(this.#id, { charset: this.#charset, cpg: this.#cpg, glyphs });
    this.#context.hold();
    this.#id = undefined;
    this.#charset = undefined;
    this.#cpg = undefined;
    this.#name = "";
  }
}

export class FontTable extends FontEntry {
  readonly #file: RtfContext;

  constructor(context: RtfContext) {
    super(context);
    this.#file = context;
  }

  enter(group: Group): void {
    group.become(new FontEntry(this.#file));
  }
}

class StyleEntry implements Destination {
  readonly #context: RtfContext;
  #kind: "paragraph" | "character" | "other" = "paragraph";
  #id = 0;
  #outline: number | undefined;
  #basedOn: number | undefined;
  #name = "";

  constructor(context: RtfContext) {
    this.#context = context;
  }

  opens(word: string, _group: Group, param: number | undefined): boolean {
    if (word === "cs") this.#kind = "character";
    else if (word === "ds" || word === "ts") this.#kind = "other";
    else return false;
    this.#id = param ?? 0;
    return true;
  }

  word(word: string, param: number | undefined): boolean {
    if (word === "s") this.#id = param ?? 0;
    else if (word === "outlinelevel") this.#outline = param;
    else if (word === "sbasedon") this.#basedOn = param;
    else return false;
    return true;
  }

  text(text: string): void {
    this.#name += text;
  }

  close(group: Group): void {
    if (this.#kind === "other") return;
    const name = this.#name.replace(/;\s*$/u, "").trim().toLowerCase();
    this.#context.hold();
    this.#context.styles[this.#kind].set(this.#id, {
      kind: kindOfStyle(name),
      level: namedLevel(name),
      code: CODE_CHARACTERS.has(name),
      outline: this.#outline,
      basedOn: this.#basedOn,
      marks: marksOfChars(group),
      hidden: group.chars.hidden,
      deleted: group.chars.deleted,
    });
  }
}

export function marksOfChars(group: Group): Mark[] {
  const chars = group.chars;
  const marks: Mark[] = [];
  if (chars.bold) marks.push("bold");
  if (chars.italic) marks.push("italic");
  if (chars.underline) marks.push("underline");
  if (chars.strike) marks.push("strike");
  if (chars.superscript) marks.push("superscript");
  if (chars.subscript) marks.push("subscript");
  return marks;
}

export class Stylesheet implements Destination {
  readonly #context: RtfContext;

  constructor(context: RtfContext) {
    this.#context = context;
  }

  opens(): boolean {
    return false;
  }

  enter(group: Group): void {
    group.become(new StyleEntry(this.#context));
  }
}
