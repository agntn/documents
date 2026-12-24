/** Tells headings from running text by letter size, measured over the whole document. */
import type { Row } from "./rows.ts";
import { mainText, rowPieces } from "./rows.ts";

/** How the document uses its letter sizes. */
export interface TextStyles {
  /** Size of the running text. */
  readonly body: number;
  /** Sizes of headings, the biggest first. */
  readonly headings: readonly number[];
}

/** Text this much bigger than the running text is a heading. */
const BIGGER = 1.12;
/** Sizes this close are one style. */
const ALIKE = 0.05;

/** Collects letter sizes page by page. */
export class StyleSampler {
  readonly #letters = new Map<number, number>();
  /** Sizes of short lines, which may be headings. */
  readonly #short = new Map<number, number>();

  add(rows: readonly Row[]): void {
    for (const row of rows) {
      const letters = mainText(rowPieces(row), row.size).match(/\p{L}/gu)?.length ?? 0;
      const size = Math.round(row.size * 10) / 10;
      this.#letters.set(size, (this.#letters.get(size) ?? 0) + letters);
      if (letters > 2) this.#short.set(size, (this.#short.get(size) ?? 0) + 1);
    }
  }

  /**
   * Draws the conclusions.
   * @returns {TextStyles} Body size and heading sizes
   */
  styles(): TextStyles {
    let [body, most] = [10, 0];
    for (const [size, letters] of this.#letters) {
      if (letters > most) [body, most] = [size, letters];
    }
    const bigger = [...this.#short.keys()].filter((size) => size >= BIGGER * body);
    const headings: number[] = [];
    for (const size of bigger.sort((a, b) => b - a)) {
      const last = headings.at(-1);
      if (last === undefined || size < last * (1 - ALIKE)) headings.push(size);
    }
    return { body, headings };
  }
}

/**
 * Finds the heading level of a size.
 * @param styles - Styles of the document
 * @param size - Letter size of a paragraph
 * @returns {number | undefined} 1 to 6, or nothing for running text
 */
export function headingLevel(styles: TextStyles, size: number): number | undefined {
  const { body, headings } = styles;
  if (size < BIGGER * body) return undefined;
  const above = headings.filter((heading) => heading * (1 - ALIKE) > size).length;
  return Math.min(6, above + 1);
}

/**
 * Finds the level of a heading that is only bold.
 * @param styles - Styles of the document
 * @returns {number} One below all bigger headings
 */
export function boldLevel(styles: TextStyles): number {
  return Math.min(6, styles.headings.length + 1);
}
