import type { Loss, LossKind, PageKind } from "./model.ts";

/** Page ranges a message lists before it gives up. */
const MAX_RANGES = 8;
/** Details one kind lists. Further ones add up without. */
const MAX_DETAILS = 30;

/** One and many. A kind with a single wording isn't counted in the message. */
const WORDINGS: Readonly<Record<LossKind, readonly [string, string?]>> = {
  "no-text-layer": ["no text layer, only pictures"],
  "unmapped-text": [
    "character has no Unicode value in the file",
    "characters have no Unicode value in the file",
  ],
  "hidden-text": ["hidden passage left out", "hidden passages left out"],
  "deleted-text": ["tracked deletion left out", "tracked deletions left out"],
  contents: ["generated table of contents left out"],
  "internal-link": [
    "link inside the document kept as plain text",
    "links inside the document kept as plain text",
  ],
  "image-without-alt": ["image without a description", "images without a description"],
  chart: ["chart left out", "charts left out"],
  drawing: ["drawing left out", "drawings left out"],
  object: ["embedded object left out", "embedded objects left out"],
  media: ["video or sound left out", "videos or sounds left out"],
  macro: ["macros left out"],
  formula: ["formula without a saved result", "formulas without a saved result"],
  equation: ["equation flattened to plain text", "equations flattened to plain text"],
  "encrypted-part": ["encrypted part left out", "encrypted parts left out"],
  truncated: ["item past the limit left out", "items past the limit left out"],
  damaged: ["damaged file, read as far as it goes"],
  "guessed-structure": ["paragraphs, headings and tables guessed from positions"],
  "merged-cell": ["merged cell flattened", "merged cells flattened"],
  "nested-table": ["table inside a table flattened", "tables inside a table flattened"],
  "running-header": ["running header and footer left out"],
  underline: ["underlined passage left plain", "underlined passages left plain"],
  strike: ["struck passage left plain", "struck passages left plain"],
  "link-target": ["link target left out", "link targets left out"],
};

/** What a reader knows about one loss. */
export interface LossEntry {
  readonly page?: number;
  /** Default: 1. */
  readonly count?: number;
  /** What exactly. Losses with another detail are listed apart. */
  readonly detail?: string;
}

interface Tally {
  readonly kind: LossKind;
  readonly detail: string | undefined;
  /** How often on each page, 0 for what has no page. */
  readonly pages: Map<number, number>;
}

/**
 * Writes page numbers as ranges, such as `1-3, 7`.
 * @param pages - Numbers in ascending order
 * @returns {string} The ranges, cut after a few
 */
export function pageRanges(pages: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const page of pages) {
    const last = ranges.at(-1);
    if (last && page === last[1] + 1) last[1] = page;
    else ranges.push([page, page]);
  }
  const shown = ranges
    .slice(0, MAX_RANGES)
    .map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`));
  const more = ranges.length - shown.length;
  return shown.join(", ") + (more > 0 ? ` and ${more} more` : "");
}

function sentence({ kind, count, pages, detail }: Omit<Loss, "message">, unit: PageKind): string {
  const [one, many] = WORDINGS[kind];
  const counted = many === undefined ? one : `${count} ${count === 1 ? one : many}`;
  const where = pages ? ` on ${unit}${pages.length === 1 ? "" : "s"} ${pageRanges(pages)}` : "";
  return `${counted}${where}${detail === undefined ? "" : `: ${detail}`}`;
}

function keyOf(kind: LossKind, detail = ""): string {
  return `${kind}\n${detail}`;
}

/** Collects what a conversion drops, so nothing goes missing in silence. */
export class LossLog {
  readonly #kind: PageKind;
  readonly #tallies = new Map<string, Tally>();
  /** How many entries each kind has. */
  readonly #details = new Map<LossKind, number>();

  /** @param kind - What the format calls its pages */
  constructor(kind: PageKind = "page") {
    this.#kind = kind;
  }

  /**
   * Notes one loss. The same kind and detail add up.
   * @param kind - What happened
   * @param entry - Where, how often and what exactly
   */
  add(kind: LossKind, entry: LossEntry = {}): void {
    const { pages } = this.#tally(kind, entry.detail);
    const page = entry.page ?? 0;
    pages.set(page, (pages.get(page) ?? 0) + (entry.count ?? 1));
  }

  #tally(kind: LossKind, detail: string | undefined): Tally {
    const known = this.#tallies.get(keyOf(kind, detail));
    if (known) return known;
    const listed = this.#details.get(kind) ?? 0;
    /** Details come from the file, which can name a new font for every letter. */
    if (detail !== undefined && listed >= MAX_DETAILS) return this.#tally(kind, undefined);
    const tally: Tally = { kind, detail, pages: new Map() };
    this.#tallies.set(keyOf(kind, detail), tally);
    this.#details.set(kind, listed + 1);
    return tally;
  }

  /**
   * Lists the losses in the order they first happened.
   * @param wanted - Pages that count. A loss without a page always does
   * @returns {Loss[]} One per kind and detail
   */
  list(wanted: (page: number) => boolean = () => true): Loss[] {
    return [...this.#tallies.values()].flatMap(({ kind, detail, pages: met }) => {
      const kept = [...met].filter(([page]) => page === 0 || wanted(page));
      if (kept.length === 0) return [];
      const pages = kept.map(([page]) => page).filter((page) => page > 0);
      const loss = {
        kind,
        count: kept.reduce((sum, [, count]) => sum + count, 0),
        ...(pages.length > 0 && { pages: pages.sort((a, b) => a - b) }),
        ...(detail !== undefined && { detail }),
      };
      return [{ ...loss, message: sentence(loss, this.#kind) }];
    });
  }
}
