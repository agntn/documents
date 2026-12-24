import type { Block, List } from "./model.ts";

/** Where a flat paragraph stands in a list. */
export interface ListPlace {
  /** 0 for the outermost. */
  readonly level: number;
  readonly ordered: boolean;
  /** Its number in an ordered list. A jump starts a new list there. */
  readonly number?: number;
  /** What the page shows in front of it when that isn't a plain number, such as `(a)`. */
  readonly label?: string;
  /** Tells two lists apart that follow each other. */
  readonly key?: string;
  /** Set on a task list, whether the box in front of the item is ticked. */
  readonly checked?: boolean;
  /** A further block of the item before, at this level or above it, not an item of its own. */
  readonly continued?: true;
}

/** A block as Word, PowerPoint, RTF and PDF give it, with its list next to it. */
export interface FlatBlock {
  readonly block: Block;
  readonly list?: ListPlace;
}

interface OpenList {
  readonly place: ListPlace;
  readonly items: {
    readonly blocks: Block[];
    readonly label?: string;
    readonly checked?: boolean;
  }[];
  /** Number of the last item. */
  last: number;
}

/** The quote or the code at the end of the output, which the next block may go on with. */
type OpenBlock =
  | { readonly type: "quote"; readonly blocks: Block[] }
  | { readonly type: "code"; text: string; readonly language?: string };

class ListNester {
  readonly out: Block[] = [];
  #open: OpenList[] = [];
  #last: OpenBlock | undefined;

  outside(block: Block): void {
    if (this.#open.length > 0) this.#last = undefined;
    this.#open = [];
    if (this.#joined(block)) return;
    this.#last = opened(block);
    this.out.push(this.#last ?? block);
  }

  /**
   * Adds a line of code or a quoted paragraph to the one before it.
   * @param block - The block that follows
   * @returns {boolean} Whether it went in there
   */
  #joined(block: Block): boolean {
    const last = this.#last;
    if (last?.type === "quote" && block.type === "quote") {
      for (const inside of block.blocks) last.blocks.push(inside);
    } else if (last?.type === "code" && block.type === "code" && last.language === block.language) {
      last.text += `\n${block.text}`;
    } else return false;
    return true;
  }

  item(block: Block, place: ListPlace): void {
    this.#open = this.#open.filter((list) => list.place.level <= place.level);
    if (place.continued) {
      this.#continue(block);
      return;
    }
    this.#last = undefined;
    const list = this.#fitting(place) ?? this.#start(place);
    const { label, checked } = place;
    list.items.push({
      blocks: [block],
      ...(label !== undefined && { label }),
      ...(checked !== undefined && { checked }),
    });
    list.last++;
  }

  /**
   * Adds a further block to the last open item, joining code and quotes as outside lists.
   * @param block - The block that follows
   */
  #continue(block: Block): void {
    const blocks = this.#open.at(-1)?.items.at(-1)?.blocks;
    if (!blocks) {
      this.outside(block);
      return;
    }
    const end = blocks.at(-1)!;
    if (end !== this.#last) {
      this.#last = opened(end);
      if (this.#last) blocks[blocks.length - 1] = this.#last;
    }
    if (this.#joined(block)) return;
    this.#last = opened(block);
    blocks.push(this.#last ?? block);
  }

  /**
   * Finds the open list an item goes on with, and closes one it doesn't.
   * @param place - Where the item stands
   * @returns {OpenList | undefined} Nothing when a new list has to start
   */
  #fitting(place: ListPlace): OpenList | undefined {
    const top = this.#open.at(-1);
    if (top?.place.level !== place.level) return undefined;
    const { ordered, key } = top.place;
    const next = place.number ?? top.last + 1;
    if (ordered === place.ordered && key === place.key && next === top.last + 1) return top;
    this.#open.pop();
    return undefined;
  }

  #start(place: ListPlace): OpenList {
    const start = place.ordered ? (place.number ?? 1) : 1;
    const items: OpenList["items"] = [];
    const list: List = {
      type: "list",
      ordered: place.ordered,
      ...(start !== 1 && { start }),
      items,
    };
    const holder = this.#open.at(-1)?.items.at(-1)?.blocks ?? this.out;
    holder.push(list);
    const open = { place, items, last: start - 1 };
    this.#open.push(open);
    return open;
  }
}

/**
 * Copies a quote or a block of code, so that joining more to it leaves the original alone.
 * @param block - Any block
 * @returns {OpenBlock | undefined} Nothing for a block that takes no more
 */
function opened(block: Block): OpenBlock | undefined {
  if (block.type === "quote") return { type: "quote", blocks: [...block.blocks] };
  return block.type === "code" ? { ...block } : undefined;
}

/**
 * Turns flat paragraphs into structure: list items into nested lists, quoted paragraphs in a row
 * into one quote, lines of code into one block. A block without a list ends every open one.
 * @param flat - Blocks in document order
 * @returns {Block[]} The same content, nested
 */
export function arrange(flat: readonly FlatBlock[]): Block[] {
  const nester = new ListNester();
  for (const { block, list } of flat) {
    if (list) nester.item(block, list);
    else nester.outside(block);
  }
  return nester.out;
}
