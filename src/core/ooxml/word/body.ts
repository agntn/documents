/** Walks the paragraphs and runs of a Word story into blocks. */
import { blockText, isBlank, plainText, trimInlines } from "../../inline.ts";
import type { Block, Inline, Mark } from "../../model.ts";
import { child, elements, textOf, type XmlElement } from "../../xml.ts";
import { equationOf } from "../math.ts";
import { drawn, type Drawn } from "./drawing.ts";
import { characterOf, formValue } from "./fields.ts";
import { Line, type LinkTarget } from "./line.ts";
import type { Numbered } from "./numbering.ts";
import { chosen, Collected, type Placed, type Story } from "./story.ts";
import type { ParagraphLook, RunLook } from "./styles.ts";
import { tableOf } from "./table.ts";

/** A paragraph being read. */
interface Scope {
  readonly story: Story;
  readonly line: Line;
  /** What the paragraph gives its runs. */
  readonly run: RunLook;
  readonly link?: LinkTarget;
  /** Text boxes and charts, which follow the paragraph. */
  readonly after: Collected<Placed>;
}

/** A run being read. */
interface Run {
  readonly scope: Scope;
  readonly look: RunLook;
  readonly font: string | undefined;
}

type Handler<T> = (node: XmlElement, target: T) => void;

const MARKS: readonly Mark[] = [
  "bold",
  "italic",
  "underline",
  "strike",
  "superscript",
  "subscript",
  "code",
];

function emit(inline: Inline, run: Run): void {
  const { story, line, link } = run.scope;
  const hidden = run.look.hidden === true;
  /** Marked before the muted check, since a dropped table of contents still fills its page. */
  const shows = !hidden && !isBlank([inline]);
  if (shows) story.pager.mark();
  if (story.muted) return;
  if (hidden) {
    if (line.hide()) story.lose("hidden-text");
    return;
  }
  line.add(inline, link ?? story.fields.link, story.pager.page);
  story.options.running?.push({ text: plainText([inline]), number: story.fields.pageNumber });
}

function emitText(text: string, run: Run): void {
  if (text === "") return;
  const marks = MARKS.filter((mark) => run.look[mark] === true);
  emit({ type: "text", text, ...(marks.length > 0 && { marks }) }, run);
}

function symbol(node: XmlElement, run: Run): void {
  const font = node.attributes["w:font"] ?? "";
  const code = Number.parseInt(node.attributes["w:char"] ?? "", 16);
  const char = characterOf(font, code);
  if (char === undefined && !run.scope.story.muted) run.scope.story.lose("unmapped-text", font);
  emitText(char ?? "\uFFFD", run);
}

function endField(run: Run): void {
  const { story } = run.scope;
  const shown = story.fields.end();
  if (!shown || story.muted) return;
  const { running } = story.options;
  /** A header only counts its page numbers, computed or not. */
  if (shown.pageNumber === true && running) {
    running.push({ text: "", number: true });
    return;
  }
  if (shown.lost) story.lose(shown.lost);
  emitText(story.decode(shown.text ?? ""), run);
}

function lineBreak(node: XmlElement, run: Run): void {
  emit({ type: "break" }, run);
  if (node.attributes["w:type"] === "page" && run.look.hidden !== true) {
    run.scope.story.pager.hard();
  }
}

function fieldCharacter(node: XmlElement, run: Run): void {
  const { story } = run.scope;
  const type = node.attributes["w:fldCharType"];
  if (type === "end") endField(run);
  else if (type === "separate" && story.fields.separate() === "contents") story.lose("contents");
  else if (type === "begin" && story.options.fields.has(node)) {
    const value = formValue(child(node, "w:ffData"));
    if (value !== undefined) emitText(value, run);
    story.fields.begin(value !== undefined);
  }
}

function noteReference(node: XmlElement, run: Run): void {
  const { story } = run.scope;
  if (story.muted) return;
  const kind = node.name.slice(2, -"Reference".length);
  const id = `${kind}-${node.attributes["w:id"] ?? ""}`;
  if (story.word.notes.refer(id, story.pager.page)) emit({ type: "note", note: id }, run);
}

function place(item: Drawn, run: Run): void {
  const { story, after } = run.scope;
  if ("inline" in item) {
    const scope = item.link ? { ...run.scope, link: item.link } : run.scope;
    emit(item.inline, { ...run, scope });
  } else if ("blocks" in item) {
    story.options.running?.push({ text: blockText(item.blocks), number: false });
    for (const block of item.blocks) after.push({ block, page: story.pager.page });
  } else {
    for (const placed of blocksOf(item.box, story.box())) after.push(placed);
  }
}

function drawing(node: XmlElement, run: Run): void {
  const { story, line } = run.scope;
  if (story.muted) return;
  if (run.look.hidden === true) {
    if (line.hide()) story.lose("hidden-text");
    return;
  }
  for (const item of drawn(node, story)) place(item, run);
  story.pager.mark();
}

const RUN = new Map<string, Handler<Run>>(
  Object.entries({
    "w:t": (node, run) => {
      const { story } = run.scope;
      /** Some writers put a button's words in the instruction part as plain text. */
      story.fields.instruct(textOf(node));
      emitText(story.muted ? textOf(node) : story.decode(textOf(node), run.font), run);
    },
    "w:tab": (_, run) => emitText("\t", run),
    "w:ptab": (_, run) => emitText("\t", run),
    "w:br": lineBreak,
    "w:cr": (_, run) => emit({ type: "break" }, run),
    "w:noBreakHyphen": (_, run) => emitText("\u2011", run),
    "w:sym": symbol,
    "w:fldChar": fieldCharacter,
    "w:instrText": (node, run) => run.scope.story.fields.instruct(textOf(node)),
    "w:lastRenderedPageBreak": (_, run) => run.scope.story.pager.rendered(),
    "w:drawing": drawing,
    "w:pict": drawing,
    "w:object": drawing,
    "w:footnoteReference": noteReference,
    "w:endnoteReference": noteReference,
    "w:commentReference": noteReference,
    "w:ruby": ruby,
    "w:subDoc": (_, run) => run.scope.story.lose("object", "subdocument"),
    "w:contentPart": (_, run) => run.scope.story.lose("object", "content part"),
    "mc:AlternateContent": (node, run) => runContent(chosen(node, run.scope.story), run),
  } satisfies Readonly<Record<string, Handler<Run>>>),
);

function ruby(node: XmlElement, run: Run): void {
  const { scope } = run;
  inline(child(node, "w:rubyBase"), scope);
  const reading = child(node, "w:rt");
  if (textOf(reading).trim() === "") return;
  emitText("(", run);
  inline(reading, scope);
  emitText(")", run);
}

function runContent(node: XmlElement | undefined, run: Run): void {
  for (const part of elements(node)) RUN.get(part.name)?.(part, run);
}

function textRun(node: XmlElement, scope: Scope): void {
  const rPr = child(node, "w:rPr");
  const fonts = child(rPr, "w:rFonts")?.attributes;
  runContent(node, {
    scope,
    look: scope.story.word.styles.run(scope.run, rPr),
    font: fonts?.["w:ascii"] ?? fonts?.["w:hAnsi"],
  });
}

function hyperlink(node: XmlElement, scope: Scope): void {
  const { story } = scope;
  const relation = story.word.office.relation(story.part, node.attributes["r:id"]);
  const anchor = node.attributes["w:anchor"];
  if (!relation && anchor === undefined) {
    inline(node, scope);
    return;
  }
  const fragment = anchor === undefined ? "" : `#${anchor}`;
  const target = relation ? `${relation.target}${fragment}` : fragment;
  inline(node, { ...scope, link: { href: story.word.outside(target) } });
}

function simpleField(node: XmlElement, scope: Scope): void {
  const { fields } = scope.story;
  fields.begin();
  fields.instruct(node.attributes["w:instr"] ?? "");
  if (elements(node).length > 0) {
    if (fields.separate() === "contents") scope.story.lose("contents");
    inline(node, scope);
  }
  endField({ scope, look: scope.run, font: undefined });
}

function deletion(node: XmlElement, story: Story): void {
  if (elements(node).length > 0 && !story.muted) story.lose("deleted-text");
}

function isContents(sdt: XmlElement): boolean {
  const gallery = child(sdt, "w:sdtPr", "w:docPartObj", "w:docPartGallery");
  return gallery?.attributes["w:val"] === "Table of Contents";
}

function glyphOnly(sdt: XmlElement): boolean {
  const content = elements(child(sdt, "w:sdtContent"));
  if (content.some((part) => part.name !== "w:r")) return false;
  const text = content.map((run) => textOf(child(run, "w:t"))).join("");
  return text.trim().length <= 2;
}

function hasDeletion(node: XmlElement): boolean {
  const waiting = [node];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    if (next.name === "w:del") return true;
    for (const part of elements(next)) waiting.push(part);
  }
  return false;
}

function checkBox(sdt: XmlElement, box: XmlElement, scope: Scope): void {
  const checked = child(box, "w14:checked")?.attributes["w14:val"];
  const content = child(sdt, "w:sdtContent", "w:r");
  const look = scope.story.word.styles.run(scope.run, child(content, "w:rPr"));
  emitText(checked === "1" || checked === "true" ? "☒" : "☐", { scope, look, font: undefined });
}

function control(node: XmlElement, scope: Scope): void {
  if (isContents(node)) {
    scope.story.lose("contents");
    scope.story.mute(() => inline(child(node, "w:sdtContent"), scope));
    return;
  }
  const box = child(node, "w:sdtPr", "w14:checkbox");
  if (box && glyphOnly(node)) checkBox(node, box, scope);
  else inline(child(node, "w:sdtContent"), scope);
}

function math(node: XmlElement, scope: Scope): void {
  const { story } = scope;
  if (story.muted) return;
  if (hasDeletion(node)) story.lose("deleted-text");
  const equation = equationOf(node);
  if (equation.text === "") return;
  if (equation.notation === "text") story.lose("equation");
  emit({ ...equation, text: story.decode(equation.text) }, { scope, look: {}, font: undefined });
}

const INLINE = new Map<string, Handler<Scope>>(
  Object.entries({
    "w:r": textRun,
    "w:hyperlink": hyperlink,
    "w:fldSimple": simpleField,
    "w:sdt": control,
    "w:ins": inline,
    "w:moveTo": inline,
    "w:smartTag": inline,
    "w:customXml": inline,
    "w:bdo": inline,
    "w:dir": inline,
    "w:del": (node, scope) => deletion(node, scope.story),
    "w:subDoc": (_, scope) => scope.story.lose("object", "subdocument"),
    "w:contentPart": (_, scope) => scope.story.lose("object", "content part"),
    "m:oMath": math,
    "m:oMathPara": math,
    "mc:AlternateContent": (node, scope) => inline(chosen(node, scope.story), scope),
  } satisfies Readonly<Record<string, Handler<Scope>>>),
);

function inline(node: XmlElement | undefined, scope: Scope): void {
  for (const part of elements(node)) INLINE.get(part.name)?.(part, scope);
}

function numberingOf(look: ParagraphLook, story: Story, line: Line): Numbered | undefined {
  const { numId, level, style } = look;
  if (numId === undefined || (story.muted && line.empty)) return undefined;
  const definition = story.word.numbering.definition(numId);
  if (!definition) return undefined;
  const numbered = story.counters.next(definition, level, {
    numId,
    ...(style !== undefined && { style }),
  });
  if (numbered?.marker.includes("\uFFFD")) story.lose("unmapped-text");
  return numbered;
}

function codeOf(content: readonly Inline[]): Block | undefined {
  const textual = content.every((part) => ["text", "break", "link"].includes(part.type));
  return textual ? { type: "code", text: plainText(content) } : undefined;
}

function headingOf(level: number, content: readonly Inline[], marker: string): Block {
  const clamped = Math.min(level, 6);
  if (marker === "") return { type: "heading", level: clamped, content };
  const [first, ...rest] = content;
  const joined: Inline[] =
    first?.type === "text" && first.marks === undefined
      ? [{ type: "text", text: `${marker} ${first.text}` }, ...rest]
      : [{ type: "text", text: `${marker} ` }, ...content];
  return { type: "heading", level: clamped, content: joined };
}

function blockOf(
  content: readonly Inline[],
  look: ParagraphLook,
  marker: string,
): Block | undefined {
  const code = look.code ? codeOf(content) : undefined;
  if (code) return code;
  const trimmed = trimInlines(content);
  if (isBlank(trimmed)) return undefined;
  if (look.heading !== undefined) return headingOf(look.heading, trimmed, marker);
  const paragraph: Block = { type: "paragraph", content: trimmed };
  return look.quote ? { type: "quote", blocks: [paragraph] } : paragraph;
}

const losesTargets = (content: readonly Inline[], story: Story): void => {
  if (content.some((part) => part.type === "link")) story.lose("link-target");
};

function finish(line: Line, look: ParagraphLook, flow: Flow): void {
  const { story } = flow;
  const numbered = numberingOf(look, story, line);
  const marker = numbered?.marker ?? "";
  const content = line.take(() => story.lose("internal-link"));
  const block = blockOf(content, look, marker);
  if (!block) return;
  if (block.type === "code") losesTargets(content, story);
  const list = block.type === "heading" ? undefined : numbered?.place;
  flow.out.push({ block, ...(list && { list }), page: line.page ?? story.pager.page });
}

function markDeleted(pPr: XmlElement | undefined): boolean {
  const rPr = child(pPr, "w:rPr");
  return child(rPr, "w:del") !== undefined || child(rPr, "w:moveFrom") !== undefined;
}

function paragraph(node: XmlElement, flow: Flow): void {
  const { story } = flow;
  const pPr = child(node, "w:pPr");
  const look = story.word.styles.paragraph(pPr);
  if (look.pageBreakBefore) story.pager.before();
  const line = story.takeCarried() ?? new Line();
  const scope: Scope = { story, line, run: look.run, after: new Collected() };
  inline(node, scope);
  if (markDeleted(pPr)) story.carry(line);
  else finish(line, look, flow);
  for (const placed of scope.after.items) flow.out.push(placed);
  const section = child(pPr, "w:sectPr");
  if (section && story.options.breaks?.has(section)) story.pager.hard();
}

/** Where block content goes. */
interface Flow {
  readonly story: Story;
  readonly out: Collected<Placed>;
}

function blockControl(node: XmlElement, flow: Flow): void {
  const content = child(node, "w:sdtContent");
  if (!isContents(node)) {
    collect(content, flow);
    return;
  }
  flow.story.lose("contents");
  flow.story.mute(() => collect(content, { story: flow.story, out: new Collected() }));
}

function looseMath(node: XmlElement, flow: Flow): void {
  paragraph({ name: "w:p", attributes: {}, children: [node] }, flow);
}

function flushCarried(flow: Flow): void {
  const left = flow.story.takeCarried();
  if (left) finish(left, flow.story.word.styles.paragraph(undefined), flow);
}

const BLOCK = new Map<string, Handler<Flow>>(
  Object.entries({
    "w:p": paragraph,
    "w:tbl": (node, flow) => {
      flushCarried(flow);
      const table = tableOf(node, flow.story, (cell) => blocksOf(cell, flow.story));
      if (table) flow.out.push(table);
    },
    "w:sdt": blockControl,
    "w:sdtContent": collect,
    "w:customXml": collect,
    "w:smartTag": collect,
    "w:ins": collect,
    "w:moveTo": collect,
    "w:del": (node, flow) => deletion(node, flow.story),
    "w:altChunk": (_, flow) => flow.story.lose("object", "imported chunk"),
    "w:subDoc": (_, flow) => flow.story.lose("object", "subdocument"),
    "w:contentPart": (_, flow) => flow.story.lose("object", "content part"),
    "m:oMath": looseMath,
    "m:oMathPara": looseMath,
    "mc:AlternateContent": (node, flow) => collect(chosen(node, flow.story), flow),
  } satisfies Readonly<Record<string, Handler<Flow>>>),
);

function collect(node: XmlElement | undefined, flow: Flow): void {
  for (const part of elements(node)) BLOCK.get(part.name)?.(part, flow);
}

/**
 * Reads the block content of a body, cell, note, header or text box.
 * @param node - The element that holds the paragraphs
 * @param story - Its story
 * @returns {Placed[]} Flat blocks in document order
 */
export function blocksOf(node: XmlElement | undefined, story: Story): Placed[] {
  const flow: Flow = { story, out: new Collected() };
  collect(node, flow);
  flushCarried(flow);
  return tidyCode(flow.out.items);
}

function isCode(placed: Placed | undefined): boolean {
  return placed?.block.type === "code" && placed.list === undefined;
}

function tidyCode(flat: readonly Placed[]): Placed[] {
  const out: Placed[] = [];
  let blank: Placed[] = [];
  for (const placed of flat) {
    const code = isCode(placed);
    if (code && placed.block.type === "code" && placed.block.text.trim() === "") {
      if (isCode(out.at(-1))) blank.push(placed);
      continue;
    }
    if (code) for (const line of blank) out.push(line);
    blank = [];
    out.push(placed);
  }
  return out;
}
