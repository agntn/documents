/** One stream of paragraphs: the body, a header, a note or a text box. */
import { arrange, type FlatBlock } from "../arrange.ts";
import { InlineBuilder, isBlank } from "../inline.ts";
import type { Block, Inline, Mark } from "../model.ts";
import { BlockBuilder } from "./blocks.ts";
import type { Pager, RtfContext } from "./context.ts";
import { type Group, type ParProps, PLAIN_CHARS, PLAIN_PARAGRAPH } from "./group.ts";
import { marksOfChars, scriptOfShift } from "./styles.ts";
import { MAX_DEPTH, type RowDef, TableStack } from "./table.ts";

export function depthOf({ intbl, itap }: Readonly<ParProps>): number {
  if (itap !== undefined) return Math.min(Math.max(itap, 0), MAX_DEPTH);
  return intbl ? 1 : 0;
}

export interface FlowOptions {
  /** Counts the pages of the body. */
  readonly pager?: Pager;
  /** Page of a note, header or text box, for its losses and pictures. */
  readonly page?: number | undefined;
  /** Records what the flow says, to tell headers apart. */
  readonly signed?: boolean;
}

interface OpenLink {
  /** Repeated by every paragraph the link covers, so each copy is charged to the budget. */
  readonly href: string;
  readonly content: InlineBuilder;
}

export interface PageEntry {
  readonly page: number;
  readonly block: FlatBlock;
}

export class Flow {
  readonly context: RtfContext;
  /** Text of the `\listtext` of the paragraph being read. */
  marker: string | undefined = undefined;
  /** Whether it holds a page number field. */
  numbered = false;
  readonly #pager: Pager | undefined;
  readonly #page: number | undefined;
  readonly #signed: boolean;
  readonly #line = new InlineBuilder();
  readonly #blocks: BlockBuilder;
  readonly #tables: TableStack;
  readonly #entries: PageEntry[] = [];
  #link: OpenLink | undefined;
  /** Whether the current paragraph holds anything yet. */
  #open = false;
  /** Page the current paragraph started on. */
  #start: number | undefined;
  #last: Readonly<ParProps> = PLAIN_PARAGRAPH;
  #dropped: "hidden-text" | "deleted-text" | undefined;
  /** Text boxes waiting for the end of the paragraph that anchors them. */
  #deferred: FlatBlock[] = [];
  /** Depth of fields whose result is left out. */
  #muted = 0;
  /** Font size of the last text of the paragraph that stood on the line. */
  #size: number | undefined;
  /** Marks of the run being built, to count the next one. */
  #run: string | undefined;
  /** What the flow says, page number fields left out. */
  #words: string[] = [];
  #numberFields = 0;

  constructor(context: RtfContext, options: FlowOptions = {}) {
    this.context = context;
    this.#pager = options.pager;
    this.#page = options.page;
    this.#signed = options.signed ?? false;
    this.#blocks = new BlockBuilder(context);
    this.#tables = new TableStack((block, page) => this.#entries.push({ block, page }));
    /** The flow and its three builders. */
    context.hold(4);
  }

  get page(): number | undefined {
    return this.#pager ? (this.#start ?? this.#pager.page) : this.#page;
  }

  get words(): string {
    return this.#words.join("").replaceAll(/\s+/gu, " ").trim();
  }

  get paged(): boolean {
    return this.#pager !== undefined;
  }

  absorb(box: Flow): void {
    this.numbered ||= box.numbered;
    this.#sign(box.words);
  }

  get muted(): boolean {
    return this.#muted > 0;
  }

  mute(on: boolean): void {
    this.#muted += on ? 1 : -1;
  }

  text(text: string, group: Group): void {
    if (this.muted || this.#drops(group)) return;
    this.#show(group.paragraph);
    const clean = this.#clean(text);
    const marks = this.#marks(group);
    this.#count(marks.join());
    clean.split("\u2028").forEach((line, at) => {
      if (at > 0) {
        this.#target().push({ type: "break" });
        this.context.hold(2);
      }
      this.#target().text(line, marks);
    });
    this.#sign(clean);
    this.#measure(group, clean);
  }

  push(inline: Inline, group: Group): void {
    if (this.muted || this.#drops(group)) return;
    this.#show(group.paragraph);
    this.#target().push(inline);
    this.#run = undefined;
    this.context.hold();
    if (inline.type === "image") this.#sign(`[${inline.attachment ?? ""}]`);
    else if (inline.type === "math") this.#sign(inline.text);
  }

  openLink(href: string): boolean {
    if (this.#link) return false;
    this.#link = { href, content: new InlineBuilder() };
    return true;
  }

  closeLink(): void {
    this.#wrapLink();
    this.#link = undefined;
  }

  numberField(open: boolean): void {
    this.numbered = true;
    this.#numberFields += open ? 1 : -1;
  }

  endParagraph(paragraph: Readonly<ParProps>, level = depthOf(paragraph)): void {
    if (paragraph.pagebb && level === 0) this.#breakBefore();
    this.#pager?.settle();
    const page = this.page ?? 1;
    this.#open = false;
    this.#start = undefined;
    this.#size = undefined;
    this.#dropped = undefined;
    this.#wrapLink();
    const content = this.#line.take();
    this.#run = undefined;
    const marker = this.marker;
    this.marker = undefined;
    this.#reach(level, page);
    const block = this.#blocks.build({ content, paragraph, marker, page: this.#pager && page });
    if (block) {
      this.#tables.add(block, page);
      this.context.hold();
    }
    this.#flush(page);
    this.#sign("\n");
  }

  endCell(paragraph: Readonly<ParProps>, level: number): void {
    this.endParagraph(paragraph, level);
    this.#tables.endCell();
    this.#blocks.interrupt();
    this.context.hold();
  }

  endRow(paragraph: Readonly<ParProps>, level: number, def: RowDef): void {
    if (this.#open) this.endParagraph(paragraph, level);
    this.#reach(level, this.page ?? 1);
    this.#tables.endRow(def);
    this.context.hold();
  }

  pageBreak(): void {
    this.#pager?.break();
  }

  sectionBreak(paragraph: Readonly<ParProps>): void {
    if (this.#open) this.endParagraph(paragraph);
    this.#pager?.section();
  }

  defer(blocks: readonly Block[]): void {
    for (const block of blocks) this.#deferred.push({ block });
  }

  finish(): readonly PageEntry[] {
    if (this.#open) this.endParagraph(this.#last);
    this.closeLink();
    const page = this.page ?? 1;
    this.#reach(0, page);
    this.#flush(page);
    return this.#entries;
  }

  blocks(): Block[] {
    return arrange(this.finish().map((entry) => entry.block));
  }

  #target(): InlineBuilder {
    return this.#link?.content ?? this.#line;
  }

  #sign(text: string): void {
    if (this.#signed && this.#numberFields <= 0) this.#words.push(text);
  }

  #drops(group: Group): boolean {
    const { deleted, hidden } = group.chars;
    if (!deleted && !hidden) return false;
    const kind = deleted ? "deleted-text" : "hidden-text";
    if (this.#dropped !== kind) this.#lose(kind, 1);
    this.#dropped = kind;
    return true;
  }

  #lose(kind: "hidden-text" | "deleted-text" | "unmapped-text", count: number): void {
    const page = this.page;
    this.context.reading.losses.add(kind, page === undefined ? { count } : { count, page });
  }

  #show(paragraph: Readonly<ParProps>): void {
    this.#last = paragraph;
    this.#open = true;
    this.#dropped = undefined;
    if (this.#start !== undefined || !this.#pager) return;
    this.#pager.settle();
    this.#start = this.#pager.page;
  }

  #clean(text: string): string {
    const clean = text.replaceAll(/[^\P{Cc}\t]/gu, "").replaceAll(/\p{Co}/gu, "\uFFFD");
    let lost = 0;
    for (let at = clean.indexOf("\uFFFD"); at !== -1; at = clean.indexOf("\uFFFD", at + 1)) lost++;
    if (lost > 0) this.#lose("unmapped-text", lost);
    return clean;
  }

  #marks(group: Group): Mark[] {
    const { styles } = this.context;
    const { style } = group.paragraph;
    const given = style === undefined ? undefined : styles.paragraph.get(style)?.marks;
    const marks = marksOfChars(group).filter(
      (mark) => !given?.includes(mark) && !(this.#link && mark === "underline"),
    );
    const character = group.chars.style;
    if (character !== undefined && styles.character.get(character)?.code) marks.push("code");
    const shifted = this.#scriptOf(group);
    if (shifted && !marks.includes(shifted)) marks.push(shifted);
    return marks;
  }

  #scriptOf(group: Group): Mark | undefined {
    const around = group.parent?.chars.size ?? PLAIN_CHARS.size;
    return scriptOfShift(group.chars, Math.min(this.#size ?? around, around));
  }

  #measure({ chars }: Group, text: string): void {
    if (chars.shift === 0 && !chars.superscript && !chars.subscript && text.trim() !== "") {
      this.#size = chars.size;
    }
  }

  #wrapLink(): void {
    if (!this.#link) return;
    const { href } = this.#link;
    const content = this.#link.content.take();
    if (isBlank(content)) {
      for (const part of content) this.#line.push(part);
      return;
    }
    this.context.reading.budget.spend(href.length);
    this.context.hold();
    this.#line.push({ type: "link", href, content });
  }

  /** `\pagebb`: the paragraph starts a page, unless it is the first thing there is. */
  #breakBefore(): void {
    if (!this.#pager || (this.#entries.length === 0 && this.#tables.depth === 0)) return;
    this.#pager.break();
    if (this.#start !== undefined) this.#start = this.#pager.page;
  }

  #count(run: string): void {
    if (run === this.#run) return;
    this.#run = run;
    this.context.hold();
  }

  #reach(level: number, page: number): void {
    if (level === this.#tables.depth) return;
    /** Each table that opens brings a row, a cell and itself. */
    if (level > this.#tables.depth) this.context.hold(3 * (level - this.#tables.depth));
    this.#tables.reach(level, page);
    this.#blocks.interrupt();
  }

  #flush(page: number): void {
    for (const block of this.#deferred) this.#tables.add(block, page);
    this.#deferred = [];
  }
}
