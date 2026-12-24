/**
 * Word documents: the body with its pages, lists and tables, then notes, headers and footers.
 */
import { arrange } from "../arrange.ts";
import { MalformedError } from "../errors.ts";
import {
  type Draft,
  type Inspection,
  type InspectOptions,
  Reading,
  type ReadOptions,
} from "../format.ts";
import { definedOnly, isoDate } from "../metadata.ts";
import type { Block, Document, Metadata, Note, Page } from "../model.ts";
import { isPageWords } from "../page-words.ts";
import { headingOutline, inlinesOf } from "../walk.ts";
import { child, elements, type XmlElement } from "../xml.ts";
import { OfficePackage } from "./package.ts";
import { blocksOf } from "./word/body.ts";
import { completeFields } from "./word/fields.ts";
import { Numbering } from "./word/numbering.ts";
import {
  Collected,
  type NoteSource,
  Pager,
  type Placed,
  Story,
  Word,
  type Written,
} from "./word/story.ts";
import { Styles } from "./word/styles.ts";

const MAIN = "word/document.xml";

/** Notes Word draws itself, not written by anyone. */
const SEPARATORS = new Set(["separator", "continuationSeparator", "continuationNotice"]);

function partOf(office: OfficePackage, type: string): XmlElement | undefined {
  const target = office.related(office.main, type)[0]?.target;
  return target === undefined ? undefined : office.xml(target);
}

function addNotes(word: Word): void {
  const { office, notes } = word;
  for (const kind of ["footnote", "endnote", "comment"] as const) {
    const part = office.related(office.main, `${kind}s`)[0]?.target;
    if (part === undefined) continue;
    for (const element of elements(office.xml(part), `w:${kind}`)) {
      if (SEPARATORS.has(element.attributes["w:type"] ?? "")) continue;
      notes.add(`${kind}-${element.attributes["w:id"] ?? ""}`, { kind, element, part });
    }
  }
}

/** What wraps body paragraphs; a table cell never holds a section. */
const WRAPPERS = ["w:sdt", "w:sdtContent", "w:customXml", "w:ins", "w:moveTo", "w:smartTag"];

function* bodyParagraphs(node: XmlElement): Generator<XmlElement, void> {
  for (const part of elements(node)) {
    if (part.name === "w:p") yield part;
    else if (WRAPPERS.includes(part.name)) yield* bodyParagraphs(part);
  }
}

function sectionsOf(body: XmlElement): XmlElement[] {
  const ends = Array.from(bodyParagraphs(body), (one) => child(one, "w:pPr", "w:sectPr"));
  return [...ends, child(body, "w:sectPr")].filter((section) => section !== undefined);
}

function pageBreaks(sections: readonly XmlElement[]): Set<XmlElement> {
  const together = new Set(["continuous", "nextColumn"]);
  return new Set(
    sections.filter((_, at) => {
      const next = sections[at + 1];
      const type = child(next, "w:type")?.attributes["w:val"] ?? "nextPage";
      return next !== undefined && !together.has(type);
    }),
  );
}

function runningPart(word: Word, part: string): Block[] | undefined {
  const root = word.office.xml(part);
  if (!root) return undefined;
  const written = new Collected<Written>();
  const story = new Story(word, part, {
    pager: new Pager(1, false),
    fields: completeFields(root),
    running: written,
  });
  const blocks = arrange(blocksOf(root, story));
  if (blocks.length === 0 || onlyNumbers(blocks, written.items)) return undefined;
  return blocks;
}

function onlyNumbers(blocks: readonly Block[], written: readonly Written[]): boolean {
  if (!written.some((one) => one.number)) return false;
  for (const part of inlinesOf(blocks)) if (part.type === "image") return false;
  const rest = written.map((one) => (one.number ? " " : one.text)).join("");
  return isPageWords(rest);
}

function running(word: Word, sections: readonly XmlElement[], name: string): Block[] {
  const { office } = word;
  const relations = sections
    .flatMap((section) => elements(section, name))
    .map((reference) => office.relation(office.main, reference.attributes["r:id"]));
  /** One part under one spelling, however often and in whatever case it is named. */
  const parts = new Map<string, string>();
  for (const relation of relations) {
    if (relation && !relation.external) parts.set(relation.target.toLowerCase(), relation.target);
  }
  const distinct = new Map<string, Block[]>();
  for (const part of parts.values()) {
    const blocks = runningPart(word, part);
    if (blocks) distinct.set(JSON.stringify(blocks), blocks);
  }
  return [...distinct.values()].flat();
}

function noteOf(word: Word, [id, source, page]: readonly [string, NoteSource, number]): Note {
  const { element, part, kind } = source;
  const story = new Story(word, part, {
    pager: new Pager(page, false),
    fields: completeFields(element),
  });
  const author = element.attributes["w:author"];
  const date = isoDate(element.attributes["w:date"]);
  return {
    id,
    kind,
    ...(author && { author }),
    ...(date !== undefined && { date }),
    blocks: arrange(blocksOf(element, story)),
  };
}

function pagesOf(flat: readonly Placed[], total: number): Page[] {
  const byPage = new Map<number, Placed[]>();
  for (const placed of flat) {
    const list = byPage.get(placed.page);
    if (list) list.push(placed);
    else byPage.set(placed.page, [placed]);
  }
  return Array.from({ length: total }, (_, at) => ({
    kind: "page" as const,
    number: at + 1,
    blocks: arrange(byPage.get(at + 1) ?? []),
  }));
}

function about(word: Word, pager: Pager): Metadata {
  const { office, styles } = word;
  const found = office.metadata();
  const known = pager.recorded || office.count("Pages") === 1;
  return definedOnly({
    ...found,
    language: found.language ?? styles.language,
    pages: known ? pager.page : undefined,
  });
}

function parse(bytes: Uint8Array, reading: Reading): Draft {
  const office = new OfficePackage(bytes, reading, MAIN);
  const root = office.xml(office.main);
  const body = child(root, "w:body");
  if (!root || !body) {
    throw new MalformedError(`${office.main} has no body`, { format: reading.format });
  }
  const styles = new Styles(partOf(office, "styles"));
  const numbering = new Numbering(partOf(office, "numbering"), styles);
  const word = new Word(office, reading, { styles, numbering });
  addNotes(word);
  const macros = office.related(office.main, "vbaProject").length > 0;
  if (macros || office.zip.has("word/vbaProject.bin")) reading.losses.add("macro");
  const sections = sectionsOf(body);
  const pager = new Pager();
  const story = new Story(word, office.main, {
    pager,
    fields: completeFields(body),
    breaks: pageBreaks(sections),
  });
  const pages = pagesOf(blocksOf(body, story), pager.page);
  const header = running(word, sections, "w:headerReference");
  const footer = running(word, sections, "w:footerReference");
  const notes: Note[] = [];
  for (const referenced of word.notes.referenced()) notes.push(noteOf(word, referenced));
  const metadata = about(word, pager);
  return { metadata, outline: headingOutline(pages), pages, header, footer, notes };
}

/**
 * Reads a Word document.
 * @param bytes - The file
 * @param options - Pages and size limit
 * @returns {Document} Its content and what got lost
 */
export function read(bytes: Uint8Array, options?: ReadOptions): Document {
  const reading = new Reading("docx", "page", options);
  return reading.document(parse(bytes, reading));
}

/**
 * Reads what a Word document says about itself and its headings.
 * @param bytes - The file
 * @param options - Size limit
 * @returns {Inspection} Metadata and outline
 */
export function inspect(bytes: Uint8Array, options?: InspectOptions): Inspection {
  const reading = new Reading("docx", "page", options);
  const { metadata, outline } = parse(bytes, reading);
  return reading.inspection(metadata, outline);
}
