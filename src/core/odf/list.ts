/**
 * Lists as ODF writes them, read into flat paragraphs with their level, which `arrange` nests. So a
 * deeper list goes under the deepest open item, however many `text:list` elements split them.
 */
import { arrange, type FlatBlock, type ListPlace } from "../arrange.ts";
import type { Block } from "../model.ts";
import { child, elements, type XmlElement } from "../xml.ts";
import type { OdfContext } from "./context.ts";
import { type Counters, isNumbered, levelOf, markerOf, startOf } from "./numbering.ts";
import { readHeading } from "./paragraph.ts";

/** Bullets that are check boxes, and whether they are ticked. The Word reader goes by the same. */
const BOXES: Readonly<Record<string, boolean>> = { "☐": false, "☑": true, "☒": true };

/** A run of blocks from a list, on the page where it starts. */
export interface Piece {
  readonly blocks: readonly Block[];
  readonly page: number;
}

interface Paragraphed extends FlatBlock {
  readonly page: number;
}

interface Place {
  readonly level: number;
  readonly style: string;
  readonly counters: Counters;
}

/** What walking one list needs, and where its paragraphs go. */
interface Walk {
  readonly place: Place;
  readonly flat: FlatSink;
}

/** Collects the paragraphs of some lists in document order. */
class FlatSink {
  readonly blocks: Paragraphed[] = [];

  /**
   * Adds the paragraphs of one place: the first as the item, the rest as further blocks of it.
   * @param blocks - What they hold
   * @param page - Where they start
   * @param list - Where the first stands, `continued` for further blocks of an item above
   */
  add(blocks: readonly Block[], page: number, list?: ListPlace): void {
    for (const [at, block] of blocks.entries()) {
      const place =
        at === 0 || !list ? list : { level: list.level, ordered: false, continued: true as const };
      this.blocks.push({ block, page, ...(place && { list: place }) });
    }
  }
}

/**
 * Finds the list style a list without one of its own takes from its first paragraph.
 * @param context - The read
 * @param list - `text:list`
 * @returns {string} Style name, empty when there is none
 */
function paragraphListStyle(context: OdfContext, list: XmlElement): string {
  let at: XmlElement | undefined = list;
  for (let depth = 0; at && depth < 10; depth++) {
    const item = child(at, "text:list-item") ?? child(at, "text:list-header");
    const paragraph = child(item, "text:p") ?? child(item, "text:h");
    if (paragraph) {
      return context.styles.paragraph(paragraph.attributes["text:style-name"]).list ?? "";
    }
    at = child(item, "text:list");
  }
  return "";
}

/**
 * Writes where a bulleted item stands.
 * @param context - The read
 * @param list - Its list style
 * @param place - Level and counters
 * @returns {ListPlace} Unordered, with a label for text around no number and a check box
 */
function bulletPlace(context: OdfContext, list: XmlElement | undefined, place: Place): ListPlace {
  const { level, counters } = place;
  /** In a text box of a slide, a bullet ends the count of the numbers before it. */
  if (context.boxed) counters.reset(level);
  else counters.advance(level, { first: 1 });
  const bullet = levelOf(list, level)?.attributes["text:bullet-char"] ?? "";
  const label = context.boxed ? "" : context.characters(markerOf(list, counters.values));
  return {
    level,
    ordered: false,
    ...(label !== "" && { label }),
    ...(Object.hasOwn(BOXES, bullet) && { checked: BOXES[bullet]! }),
  };
}

/**
 * Tells a bullet of spaces, which shows nothing: LibreOffice writes further paragraphs of an item
 * so.
 * @param definition - The level of the list style
 * @returns {boolean} True for such a bullet
 */
function isBlankBullet(definition: XmlElement | undefined): boolean {
  if (definition?.name !== "text:list-level-style-bullet") return false;
  return definition.attributes["text:bullet-char"]?.trim() === "";
}

/**
 * Numbers one item and writes what stands in front of it.
 * @param context - The read
 * @param item - `text:list-item`
 * @param place - Level, style and counters
 * @returns {ListPlace} Where the item stands
 */
function markerFor(context: OdfContext, item: XmlElement, place: Place): ListPlace {
  const { level, counters } = place;
  const list = context.styles.list(item.attributes["text:style-override"] ?? place.style);
  const definition = levelOf(list, level);
  if (isBlankBullet(definition)) return { level, ordered: false, continued: true };
  if (!isNumbered(definition)) return bulletPlace(context, list, place);
  const restart = item.attributes["text:start-value"];
  const number = counters.advance(level, {
    ...(restart !== undefined && { restart }),
    first: startOf(definition),
  });
  const text = context.characters(markerOf(list, counters.values));
  const plain = [`${number}`, `${number}.`, `${number})`].includes(text);
  return { level, ordered: true, number, ...(!plain && { label: text }) };
}

function placeOf(context: OdfContext, list: XmlElement, outer: Place | undefined): Place {
  const style =
    list.attributes["text:style-name"] ?? outer?.style ?? paragraphListStyle(context, list);
  if (outer) return { level: outer.level + 1, style, counters: outer.counters };
  return { level: 0, style, counters: context.boxed ?? context.numbering.open(list, style) };
}

/** Walks what one item holds: its paragraphs, headings and deeper lists, in order. */
class ItemWalk {
  readonly #context: OdfContext;
  readonly #walk: Walk;
  #marker: ListPlace | undefined;
  #run: XmlElement[] = [];

  constructor(context: OdfContext, item: XmlElement, walk: Walk) {
    this.#context = context;
    this.#walk = walk;
    const counted = child(item, "text:p") ?? child(item, "text:h");
    this.#marker = counted ? markerFor(context, item, walk.place) : undefined;
  }

  read(node: XmlElement): void {
    if (node.name === "text:h") this.#heading(node);
    else if (node.name === "text:list") {
      this.flush();
      collect(this.#context, node, {
        place: placeOf(this.#context, node, this.#walk.place),
        flat: this.#walk.flat,
      });
    } else this.#run.push(node);
  }

  flush(): void {
    const run = this.#run;
    if (run.length === 0) return;
    this.#run = [];
    const [blocks, page] = this.#context.capture(() => this.#context.raw(run));
    if (blocks.length === 0) return;
    const { level } = this.#walk.place;
    this.#walk.flat.add(blocks, page, this.#marker ?? { level, ordered: false, continued: true });
    this.#marker = undefined;
  }

  #heading(node: XmlElement): void {
    this.flush();
    const { place, flat } = this.#walk;
    const list = this.#context.styles.list(place.style);
    const text = this.#marker ? markerOf(list, place.counters.values) : "";
    const number = this.#context.characters(text);
    this.#marker = undefined;
    const [blocks, page] = this.#context.capture(() => readHeading(this.#context, node, number));
    flat.add(blocks, page);
  }
}

/**
 * Reads one list into flat paragraphs. Header paragraphs stand apart at the top, else belong to
 * the item above.
 * @param context - The read
 * @param list - `text:list`
 * @param walk - Where the list stands, and where its paragraphs go
 */
function collect(context: OdfContext, list: XmlElement, walk: Walk): void {
  for (const item of elements(list)) {
    if (item.name !== "text:list-item") {
      const [blocks, page] = context.capture(() => context.raw(elements(item)));
      const above = walk.place.level - 1;
      walk.flat.add(
        blocks,
        page,
        above < 0 ? undefined : { level: above, ordered: false, continued: true },
      );
      continue;
    }
    const reader = new ItemWalk(context, item, walk);
    for (const node of elements(item)) reader.read(node);
    reader.flush();
  }
}

function atTop({ list }: Paragraphed): boolean {
  return !list || (list.level === 0 && list.continued !== true);
}

/**
 * Reads lists that follow each other, joined where the numbering goes on and split by page.
 * @param context - The read
 * @param lists - `text:list` elements
 * @returns {Piece[]} Lists, and headings the lists number
 */
export function readLists(context: OdfContext, lists: readonly XmlElement[]): Piece[] {
  const flat = new FlatSink();
  for (const list of lists) {
    collect(context, list, { place: placeOf(context, list, undefined), flat });
  }
  const runs: { page: number; blocks: Paragraphed[] }[] = [];
  for (const paragraph of flat.blocks) {
    const run = runs.at(-1);
    if (run && (run.page === paragraph.page || !atTop(paragraph))) run.blocks.push(paragraph);
    else runs.push({ page: paragraph.page, blocks: [paragraph] });
  }
  return runs.map(({ page, blocks }) => ({ page, blocks: arrange(blocks) }));
}

/**
 * Puts lists that follow each other together, so they are read as one.
 * @param nodes - Elements in order
 * @yields {readonly XmlElement[]} A run of lists, or one other element
 */
export function* listRuns(nodes: Iterable<XmlElement>): Generator<readonly XmlElement[], void> {
  let lists: XmlElement[] = [];
  for (const node of nodes) {
    if (node.name === "text:list") {
      lists.push(node);
      continue;
    }
    if (lists.length > 0) yield lists;
    lists = [];
    yield [node];
  }
  if (lists.length > 0) yield lists;
}

/**
 * Turns a numbered paragraph into the one item list it stands for.
 * @param paragraph - `text:numbered-paragraph`
 * @returns {XmlElement} `text:list`
 */
export function numberedParagraph(paragraph: XmlElement): XmlElement {
  const attributes = paragraph.attributes;
  const level = Math.min(Math.max(Number(attributes["text:level"] ?? 1) || 1, 1), 10);
  const start = attributes["text:start-value"];
  let item: XmlElement = {
    name: "text:list-item",
    attributes: start === undefined ? {} : { "text:start-value": start },
    children: paragraph.children,
  };
  for (let depth = 1; depth < level; depth++) {
    const list = { name: "text:list", attributes: {}, children: [item] };
    item = { name: "text:list-item", attributes: {}, children: [list] };
  }
  const id = attributes["text:list-id"];
  const style = attributes["text:style-name"];
  return {
    name: "text:list",
    attributes: {
      ...(style !== undefined && { "text:style-name": style }),
      ...(id !== undefined && { "text:continue-list": id, "xml:id": id }),
    },
    children: [item],
  };
}
