/** Reads PowerPoint presentations: one page per slide, in the order of the slide list. */
import { type InspectOptions, type Inspection, Reading, type ReadOptions } from "../format.ts";
import type { Block, Document, Metadata, Note, OutlineEntry, Page } from "../model.ts";
import type { XmlElement } from "../xml.ts";
import { OfficePackage } from "./package.ts";
import { authorsOf } from "./slides/comments.ts";
import type { SlideContext } from "./slides/context.ts";
import { inheritanceOf, slidePartsOf } from "./slides/deck.ts";
import type { Inheritance, Sheet } from "./slides/placeholders.ts";
import { fixedText, type Running } from "./slides/running.ts";
import { slideContent, type SlideContent, slideTitle } from "./slides/slide.ts";

/** A presentation open for reading. */
interface Deck {
  readonly office: OfficePackage;
  readonly presentation?: XmlElement;
  /** One per slide, nothing where the part is missing. */
  readonly slides: readonly (string | undefined)[];
  readonly metadata: Metadata;
}

/** What one slide adds to the document. */
interface Slide {
  readonly page: Page;
  readonly comments: readonly Note[];
  readonly running: readonly Running[];
}

function open(bytes: Uint8Array, reading: Reading): Deck {
  const office = new OfficePackage(bytes, reading, "ppt/presentation.xml");
  const presentation = office.xml(office.main);
  const slides = slidePartsOf(office, presentation);
  const metadata = { ...office.metadata(), pages: slides.length };
  return { office, slides, metadata, ...(presentation && { presentation }) };
}

function outlineOf(title: string, page: number): OutlineEntry[] {
  return title === "" ? [] : [{ title, level: 1, page }];
}

/* A slide whose part is gone still holds its place. */
const NOTHING: SlideContent = {
  blocks: [],
  speakerNotes: [],
  comments: [],
  running: [],
};

function slideOf(
  root: XmlElement | undefined,
  context: SlideContext | undefined,
  page: number,
): Slide {
  const content = context ? slideContent(root, context) : NOTHING;
  const { blocks, speakerNotes, comments, running } = content;
  const hidden = ["0", "false"].includes(root?.attributes["show"] ?? "");
  return {
    page: {
      kind: "slide",
      number: page,
      ...(hidden && { hidden }),
      blocks,
      ...(speakerNotes.length > 0 && { speakerNotes }),
    },
    comments,
    running,
  };
}

/** The fixed text of the layouts and masters the slides show, each sheet read once. */
class FixedText {
  readonly running: Running[] = [];
  readonly #read = new Set<Sheet>();

  show(root: XmlElement | undefined, context: SlideContext | undefined): void {
    if (!context || ["0", "false"].includes(root?.attributes["showMasterSp"] ?? "")) return;
    for (const sheet of context.inheritance.sheets) {
      if (this.#read.has(sheet)) continue;
      this.#read.add(sheet);
      const detail = "on a layout or master";
      if (sheet.lost > 0) {
        context.reading.losses.add("drawing", { count: sheet.lost, detail });
      }
      for (const one of fixedText(sheet, { ...context, part: sheet.part })) this.running.push(one);
    }
  }
}

/* What every slide of one deck is read with, apart from its own part and number. */
function sharedBy(
  office: OfficePackage,
  reading: Reading,
): Omit<SlideContext, "part" | "page" | "inheritance"> {
  const taken = new Set<string>();
  const claim = (part: string): boolean => {
    if (taken.has(part)) return false;
    taken.add(part);
    return true;
  };
  return { office, reading, authors: authorsOf(office), claim };
}

interface Slides {
  readonly outline: OutlineEntry[];
  readonly slides: Slide[];
  readonly fixed: readonly Running[];
}

/* Every slide gives the outline its title, only a wanted one is read further. */
function slidesOf(deck: Deck, reading: Reading): Slides {
  const { office } = deck;
  const wanted = reading.picker(deck.slides.length);
  const shared = sharedBy(office, reading);
  const inheritance: (part: string) => Inheritance = inheritanceOf(office, deck.presentation);
  const fixed = new FixedText();
  const outline: OutlineEntry[] = [];
  const slides: Slide[] = [];
  for (const [at, part] of deck.slides.entries()) {
    const page = at + 1;
    const root = part === undefined ? undefined : office.xml(part);
    outline.push(...outlineOf(slideTitle(root), page));
    if (!wanted(page)) continue;
    if (part === undefined) reading.losses.add("damaged", { page, detail: "missing slide" });
    const context =
      part === undefined ? undefined : { ...shared, part, page, inheritance: inheritance(part) };
    slides.push(slideOf(root, context, page));
    fixed.show(root, context);
  }
  return { outline, slides, fixed: fixed.running };
}

/* Each text once, the first slide that shows it wins. */
function once(running: readonly Running[], role: Running["role"]): Block[] {
  const texts = new Map(
    running.filter((one) => one.role === role).map((one) => [one.key, one.blocks]),
  );
  return [...texts.values()].flat();
}

function recordMacro({ office }: Deck, reading: Reading): void {
  const macro =
    office.related(office.main, "vbaProject").length > 0 || office.zip.has("ppt/vbaProject.bin");
  if (macro) reading.losses.add("macro");
}

/**
 * Reads a presentation into the document model.
 * @param bytes - The file
 * @param options - Slides and size limit
 * @returns {Document} One page per slide, with speaker notes, comments and footers
 */
export function read(bytes: Uint8Array, options?: ReadOptions): Document {
  const reading = new Reading("pptx", "slide", options);
  const deck = open(bytes, reading);
  const { outline, slides, fixed } = slidesOf(deck, reading);
  recordMacro(deck, reading);
  const running = [...slides.flatMap((slide) => slide.running), ...fixed];
  return reading.document({
    metadata: deck.metadata,
    outline,
    pages: slides.map((slide) => slide.page),
    header: once(running, "header"),
    footer: once(running, "footer"),
    notes: slides.flatMap((slide) => slide.comments),
  });
}

/**
 * Reads what a presentation says about itself and the titles of its slides.
 * @param bytes - The file
 * @param options - Size limit
 * @returns {Inspection} Metadata and outline
 */
export function inspect(bytes: Uint8Array, options?: InspectOptions): Inspection {
  const reading = new Reading("pptx", "slide", options);
  const { office, slides, metadata } = open(bytes, reading);
  const outline = slides.flatMap((part, at) =>
    outlineOf(slideTitle(part === undefined ? undefined : office.xml(part)), at + 1),
  );
  return reading.inspection(metadata, outline);
}
