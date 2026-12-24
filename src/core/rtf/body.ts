/** The text of the document and of the parts that read like it: headers, notes and text boxes. */
import type { Block } from "../model.ts";
import type { RtfContext } from "./context.ts";
import { FieldDestination } from "./fields.ts";
import { depthOf, Flow } from "./flow.ts";
import { type Destination, type Group, SKIP } from "./group.ts";
import { Capture, InfoDestination, isoTime } from "./info.ts";
import { ListTable, OverrideTable, PnDestination } from "./lists.ts";
import {
  DrawingDestination,
  MathDestination,
  ObjectDestination,
  PictureDestination,
  placePicture,
  ShapeDestination,
  type ShapeHost,
} from "./objects.ts";
import { FontTable, Stylesheet } from "./styles.ts";
import { RowDefBuilder } from "./table.ts";

/** Deepest headers, notes and text boxes get a flow of their own; past it their text joins. */
const MAX_PARTS = 8;

type Opener = (body: BodyDestination, group: Group, param: number | undefined) => void;

type Word = (body: BodyDestination, group: Group) => void;

/** Destinations whose text never belongs to the document. */
const SKIPPED: Readonly<Record<string, true>> = {
  colortbl: true,
  filetbl: true,
  revtbl: true,
  xe: true,
  tc: true,
  tcn: true,
  rxe: true,
  txe: true,
  private: true,
  template: true,
  datafield: true,
  objdata: true,
  nonesttables: true,
  mmathPict: true,
  ftnsep: true,
  ftnsepc: true,
  ftncn: true,
  aftnsep: true,
  aftnsepc: true,
  aftncn: true,
};

export class BodyDestination implements Destination, ShapeHost {
  readonly context: RtfContext;
  readonly flow: Flow;
  readonly data: Uint8Array;
  readonly rows = new RowDefBuilder();
  readonly nestedRows = new RowDefBuilder();
  /** Author of the comment that comes next, from `\atnauthor`. */
  author: string | undefined = undefined;
  /** Set by `\shppict`, so the `\nonshppict` copy after it is left out. */
  shownPicture = false;
  /** Set by `\NeXTGraphic`, whose picture is followed by a placeholder character. */
  linkedPicture = false;
  /** How many headers, notes and text boxes this one stands in. */
  readonly depth: number = 0;

  /**
   * @param context - What the file shares
   * @param flow - Where the text goes
   * @param data - The whole file, for picture data
   */
  constructor(context: RtfContext, flow: Flow, data: Uint8Array) {
    this.context = context;
    this.flow = flow;
    this.data = data;
  }

  opens(word: string, group: Group, param: number | undefined): boolean {
    if (Object.hasOwn(SKIPPED, word)) group.dest = SKIP;
    else if (Object.hasOwn(OPENERS, word)) OPENERS[word]!(this, group, param);
    else return false;
    return true;
  }

  word(word: string, param: number | undefined, group: Group): boolean {
    if (!Object.hasOwn(WORDS, word)) return this.rows.word(word, param);
    WORDS[word]!(this, group);
    return true;
  }

  text(text: string, group: Group): void {
    const placeholder = this.linkedPicture && text.startsWith("\u00AC");
    this.linkedPicture = false;
    this.flow.text(placeholder ? text.slice(1) : text, group);
  }

  textbox(group: Group, done: (blocks: readonly Block[]) => void): boolean {
    if (this.#tooDeep(group)) return false;
    startPart(group, this.context);
    const flow = new Flow(this.context, { page: this.flow.page, signed: true });
    group.become(
      new Part(this, flow, () => {
        done(flow.blocks());
        this.flow.absorb(flow);
      }),
    );
    return true;
  }

  note(group: Group, kind: "footnote" | "comment"): void {
    if (group.chars.hidden || group.chars.deleted || this.flow.muted) {
      this.flow.push({ type: "note", note: "" }, group);
      group.dest = SKIP;
      return;
    }
    const author = this.author;
    this.author = undefined;
    if (this.#tooDeep(group)) return;
    startPart(group, this.context);
    const flow = new Flow(this.context, { page: this.flow.page });
    group.become(new NotePart(this, flow, { kind, author }));
  }

  margin(group: Group, list: "headers" | "footers"): void {
    if (this.#tooDeep(group)) return;
    startPart(group, this.context);
    const flow = new Flow(this.context, { signed: true });
    group.become(new Part(this, flow, () => addMargin(this.context, list, flow)));
  }

  /**
   * Ends a cell or a row. Nested ones end at their own depth.
   * @param group - Where the word stands
   * @param end - Which one and whether it is nested
   */
  endTable(group: Group, end: { readonly row: boolean; readonly nested: boolean }): void {
    const { paragraph } = group;
    const level = end.nested ? Math.max(depthOf(paragraph), 2) : 1;
    if (!end.row) this.flow.endCell(paragraph, level);
    else this.flow.endRow(paragraph, level, (end.nested ? this.nestedRows : this.rows).row);
  }

  #tooDeep(group: Group): boolean {
    if (this.depth < MAX_PARTS) return false;
    group.dest = this;
    return true;
  }
}

/** A header, footer or text box: its own flow, closed with its group. */
class Part extends BodyDestination {
  override readonly depth: number;
  readonly #done: () => void;

  constructor(outer: BodyDestination, flow: Flow, done: () => void) {
    super(outer.context, flow, outer.data);
    this.depth = outer.depth + 1;
    this.#done = done;
  }

  close(): void {
    this.#done();
  }
}

interface NoteHead {
  readonly kind: "footnote" | "comment";
  readonly author: string | undefined;
}

/** `{\footnote ...}` and `{\*\annotation ...}`. */
class NotePart extends BodyDestination {
  override readonly depth: number;
  readonly #parent: BodyDestination;
  readonly #author: string | undefined;
  #kind: "footnote" | "endnote" | "comment";
  #date: string | undefined;

  constructor(parent: BodyDestination, flow: Flow, head: NoteHead) {
    super(parent.context, flow, parent.data);
    this.depth = parent.depth + 1;
    this.#parent = parent;
    this.#kind = head.kind;
    this.#author = head.author;
  }

  override opens(word: string, group: Group, param: number | undefined): boolean {
    if (word === "atndate") {
      group.become(new Capture((text) => (this.#date = packedDate(text))));
    } else if (word === "atnref") group.dest = SKIP;
    else return super.opens(word, group, param);
    return true;
  }

  override word(word: string, param: number | undefined, group: Group): boolean {
    if (word !== "ftnalt") return super.word(word, param, group);
    this.#kind = "endnote";
    return true;
  }

  close(group: Group): void {
    const blocks = this.flow.blocks();
    const id = `${this.#kind}-${this.context.notes.length + 1}`;
    this.context.notes.push({
      id,
      kind: this.#kind,
      ...(this.#author && { author: this.#author }),
      ...(this.#date && { date: this.#date }),
      blocks,
    });
    this.#parent.flow.push({ type: "note", note: id }, group.parent ?? group);
  }
}

function startPart(group: Group, context: RtfContext): void {
  group.resetChars(context.defaultFont);
  group.resetParagraph();
}

function addMargin(context: RtfContext, where: "headers" | "footers", flow: Flow): void {
  const list = context[where];
  const blocks = flow.blocks();
  if (blocks.length === 0) return;
  const key = flow.words;
  if (flow.numbered && !/[\p{L}\p{N}]/u.test(key)) return;
  if (!list.has(key)) list.set(key, blocks);
}

function packedDate(text: string): string | undefined {
  const value = Number(text.trim()) >>> 0;
  const date = [1900 + ((value >>> 20) & 511), (value >>> 16) & 15, (value >>> 11) & 31] as const;
  return isoTime(date, [(value >>> 6) & 31, value & 63, 0]);
}

function picture(body: BodyDestination, group: Group): void {
  group.become(new PictureDestination(body, (made, at) => placePicture(body.flow, made, at)));
}

function linkedImage(body: BodyDestination, group: Group): void {
  group.become(
    new Capture((name) => {
      body.flow.push({ type: "image", href: name.trim() }, group);
      body.linkedPicture = true;
      lost(body, "image-without-alt");
    }),
  );
}

function lost(body: BodyDestination, kind: "object" | "image-without-alt"): void {
  const page = body.flow.page;
  body.context.reading.losses.add(kind, page === undefined ? {} : { page });
}

const margins =
  (list: "headers" | "footers"): Opener =>
  (body, group) =>
    body.margin(group, list);

const OPENERS: Readonly<Record<string, Opener>> = {
  info: (body, group) => {
    group.resetChars(undefined);
    group.become(new InfoDestination(body.context));
  },
  generator: (body, group) => {
    group.become(
      new Capture((text) => {
        const generator = text.replace(/;\s*$/u, "").trim();
        if (generator !== "") body.context.about = { ...body.context.about, generator };
      }),
    );
  },
  fonttbl: (body, group) => group.become(new FontTable(body.context)),
  stylesheet: (body, group) => group.become(new Stylesheet(body.context)),
  listtable: (body, group) => group.become(new ListTable(body.context)),
  listoverridetable: (body, group) => group.become(new OverrideTable(body.context)),
  header: margins("headers"),
  headerl: margins("headers"),
  headerr: margins("headers"),
  headerf: margins("headers"),
  footer: margins("footers"),
  footerl: margins("footers"),
  footerr: margins("footers"),
  footerf: margins("footers"),
  footnote: (body, group) => body.note(group, "footnote"),
  annotation: (body, group) => body.note(group, "comment"),
  atnauthor: (body, group) => group.become(new Capture((text) => (body.author = text.trim()))),
  atnid: (_body, group) => (group.dest = SKIP),
  updnprop: (_body, group, param) => {
    if (group.parent && param !== undefined) group.parent.editChars().proportion = param;
    group.dest = SKIP;
  },
  pict: picture,
  NeXTGraphic: linkedImage,
  shppict: (body) => (body.shownPicture = true),
  nonshppict: (body, group) => {
    if (body.shownPicture) group.dest = SKIP;
    body.shownPicture = false;
  },
  shp: (body, group) => group.become(new ShapeDestination(body)),
  shpgrp: (body, group) => group.become(new ShapeDestination(body)),
  do: (body, group) => group.become(new DrawingDestination(body)),
  object: (body, group) => {
    lost(body, "object");
    group.become(new ObjectDestination(body));
  },
  field: (body, group) => group.become(new FieldDestination(body, body.flow)),
  mmath: (body, group) => group.become(new MathDestination(body.flow)),
  moMath: (body, group) => group.become(new MathDestination(body.flow)),
  listtext: (body, group) => group.become(new Capture((text) => (body.flow.marker = text.trim()))),
  pntext: (body, group) => group.become(new Capture((text) => (body.flow.marker = text.trim()))),
  pn: (_body, group) => group.become(new PnDestination()),
  nesttableprops: (body, group) => group.become(new NestedRow(body)),
};

/** `{\*\nesttableprops ...}`: the row definition and end of a nested row. */
class NestedRow implements Destination {
  readonly #body: BodyDestination;

  constructor(body: BodyDestination) {
    this.#body = body;
  }

  opens(): boolean {
    return false;
  }

  word(word: string, param: number | undefined, group: Group): boolean {
    if (word !== "nestrow") return this.#body.nestedRows.word(word, param);
    this.#body.endTable(group, { row: true, nested: true });
    return true;
  }
}

function sectionBreaks(body: BodyDestination, breaks: boolean): void {
  if (body.flow.paged) body.context.pager.sectionBreaks = breaks;
}

const WORDS: Readonly<Record<string, Word>> = {
  par: (body, group) => body.flow.endParagraph(group.paragraph),
  line: (body, group) => body.flow.push({ type: "break" }, group),
  column: (body, group) => body.flow.push({ type: "break" }, group),
  page: (body) => body.flow.pageBreak(),
  sect: (body, group) => body.flow.sectionBreak(group.paragraph),
  sectd: (body) => sectionBreaks(body, true),
  sbknone: (body) => sectionBreaks(body, false),
  sbkcol: (body) => sectionBreaks(body, false),
  sbkpage: (body) => sectionBreaks(body, true),
  sbkeven: (body) => sectionBreaks(body, true),
  sbkodd: (body) => sectionBreaks(body, true),
  cell: (body, group) => body.endTable(group, { row: false, nested: false }),
  nestcell: (body, group) => body.endTable(group, { row: false, nested: true }),
  row: (body, group) => body.endTable(group, { row: true, nested: false }),
  nestrow: (body, group) => body.endTable(group, { row: true, nested: true }),
  chpgn: (body, group) => {
    body.flow.numberField(true);
    body.flow.text(`${body.context.pager.page}`, group);
    body.flow.numberField(false);
  },
};
