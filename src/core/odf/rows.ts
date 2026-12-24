/** The rows of one sheet, expanded only where they carry something. */
import type { Block, Inline, TableCell } from "../model.ts";
import {
  type CellBudget,
  type HeaderRow,
  type PlacedCell,
  type PlacedRow,
  sheetTables,
} from "../sheet.ts";
import { outsideHref } from "../walk.ts";
import { child, elements, textOf, type XmlElement } from "../xml.ts";
import type { OdfContext } from "./context.ts";
import { formulaText, hyperlinkOf } from "./formula.ts";
import { commentOf } from "./line.ts";
import { countOf } from "./package.ts";

/** The largest sheet LibreOffice makes. */
const MAX_ROWS = 1_048_576;
const MAX_COLUMNS = 16_384;
/** Columns a merged cell covers at most. */
const MAX_COL_SPAN = 1024;
const MAX_ROW_SPAN = 10_000;

/** Where the saved value of a cell sits, by its type. */
const VALUES: readonly string[] = [
  "office:string-value",
  "office:value",
  "office:date-value",
  "office:time-value",
  "office:boolean-value",
];

interface CellAt {
  readonly column: number;
  readonly repeat: number;
  readonly used: number;
}

function paragraphOf(text: string): Block[] {
  return text.trim() === ""
    ? []
    : [{ type: "paragraph", content: [{ type: "text", text: text.trim() }] }];
}

function withReference(blocks: readonly Block[], reference: Inline): Block[] {
  const last = blocks.at(-1);
  if (last?.type !== "paragraph") return [...blocks, { type: "paragraph", content: [reference] }];
  return [...blocks.slice(0, -1), { type: "paragraph", content: [...last.content, reference] }];
}

function linkedLine(block: Block, href: string): Block {
  if (block.type !== "paragraph" || block.content.some((part) => part.type === "link"))
    return block;
  return { type: "paragraph", content: [{ type: "link", href, content: block.content }] };
}

function plainParagraph(node: XmlElement): node is XmlElement & { children: readonly string[] } {
  return (
    node.name === "text:p" &&
    Object.keys(node.attributes).length === 0 &&
    node.children.every((part) => typeof part === "string")
  );
}

export class SheetRows {
  readonly #rows: PlacedRow[] = [];
  readonly #headers: HeaderRow[] = [];
  /** Pictures, charts and shapes, which follow the tables. */
  readonly drawings: Block[] = [];
  readonly #context: OdfContext;
  readonly #budget: CellBudget;
  readonly #sheet: number | undefined;
  #row = 1;

  constructor(context: OdfContext, budget: CellBudget) {
    this.#context = context;
    this.#budget = budget;
    this.#sheet = context.page;
  }

  /**
   * Reads the next row.
   * @param row - `table:table-row`
   * @param header - Whether it repeats as a header
   */
  add(row: XmlElement, header: boolean): void {
    const repeat = countOf(row.attributes["table:number-rows-repeated"], MAX_ROWS);
    const cells = this.#cells(row);
    if (cells.length > 0) {
      if (header) this.#headers.push({ row: this.#row, from: 1, to: MAX_COLUMNS });
      this.#place(cells, repeat);
    }
    this.#row += repeat;
  }

  draw(shapes: readonly XmlElement[]): void {
    if (shapes.length === 0) return;
    for (const block of this.#context.blocks(shapes)) this.drawings.push(block);
  }

  /**
   * Lays the rows out as tables.
   * @param ranges - Header rows the file names outside the sheet
   * @returns {readonly Block[]} One table per block of cells
   */
  tables(ranges: readonly HeaderRow[]): readonly Block[] {
    const headers = [...this.#headers, ...ranges];
    const { blocks, omitted } = sheetTables(this.#rows, headers, this.#budget);
    if (omitted > 0) this.#cut(omitted);
    return blocks;
  }

  #place(cells: readonly PlacedCell[], repeat: number): void {
    const last = Math.min(this.#row + repeat - 1, MAX_ROWS);
    for (let row = this.#row; row <= last; row++) {
      if (!this.#budget.take(cells.length)) {
        this.#cut(last - row + 1);
        return;
      }
      this.#rows.push({ row, cells });
    }
  }

  #cut(rows: number): void {
    this.#context.reading.losses.add("truncated", {
      ...(this.#sheet !== undefined && { page: this.#sheet }),
      count: rows,
      detail: "rows",
    });
  }

  #cells(row: XmlElement): PlacedCell[] {
    const cells: PlacedCell[] = [];
    let column = 1;
    for (const node of elements(row)) {
      const covered = node.name === "table:covered-table-cell";
      if (!covered && node.name !== "table:table-cell") continue;
      const repeat = countOf(node.attributes["table:number-columns-repeated"], MAX_COLUMNS);
      if (covered) this.#covered(node);
      else if (column <= MAX_COLUMNS) {
        cells.push(...this.#cell(node, { column, repeat, used: cells.length }));
      }
      column += repeat;
    }
    return cells;
  }

  #covered(node: XmlElement): void {
    if (textOf(child(node, "text:p")).trim() !== "") this.#context.lose("hidden-text");
  }

  /**
   * Reads one cell and copies it where it repeats.
   * @param node - `table:table-cell`
   * @param at - Its column, repeat count and the cells the row holds already
   * @returns {PlacedCell[]} Nothing for an empty cell
   */
  #cell(node: XmlElement, at: CellAt): PlacedCell[] {
    const { column, repeat, used } = at;
    this.draw(elements(node).filter((part) => part.name.startsWith("draw:")));
    const cell = this.#content(node);
    if (!cell) return [];
    /** One more than the budget holds is enough for the whole row to be turned down. */
    const room = Math.max(1, this.#budget.left - used + 1);
    const copies = Math.min(repeat, MAX_COLUMNS - column + 1, room);
    return Array.from({ length: copies }, (_, copy) => ({ column: column + copy, cell }));
  }

  #content(node: XmlElement): TableCell | undefined {
    const paragraphs = elements(node).filter(
      (part) => part.name === "text:p" || part.name === "text:list",
    );
    const shown = paragraphs.length === 0 ? this.#value(node) : this.#shown(paragraphs);
    let blocks = this.#linked(node, shown);
    const annotation = child(node, "office:annotation");
    const reference = annotation && commentOf(this.#context, annotation);
    if (reference) blocks = withReference(blocks, reference);
    if (blocks.length === 0) return undefined;
    const colSpan = countOf(node.attributes["table:number-columns-spanned"], MAX_COL_SPAN);
    const rowSpan = countOf(node.attributes["table:number-rows-spanned"], MAX_ROW_SPAN);
    return { blocks, ...(colSpan > 1 && { colSpan }), ...(rowSpan > 1 && { rowSpan }) };
  }

  /**
   * Puts the link of a `HYPERLINK` formula around what its cell shows.
   * @param node - The cell
   * @param blocks - What it shows
   * @returns {readonly Block[]} Linked when the target leaves the document
   */
  #linked(node: XmlElement, blocks: readonly Block[]): readonly Block[] {
    const link = hyperlinkOf(node.attributes["table:formula"] ?? "");
    if (!link || blocks.length === 0) return blocks;
    const target = outsideHref(link.target);
    if (target === undefined) {
      this.#context.lose(link.target === undefined ? "link-target" : "internal-link");
      return blocks;
    }
    return blocks.map((block) => linkedLine(block, target));
  }

  #shown(paragraphs: readonly XmlElement[]): Block[] {
    const [only] = paragraphs;
    if (paragraphs.length !== 1 || !only || !plainParagraph(only)) {
      return this.#context.blocks(paragraphs);
    }
    const text = only.children.join("").replaceAll(/[\t\n\r ]+/gu, " ");
    return paragraphOf(this.#context.characters(text));
  }

  #value(node: XmlElement): Block[] {
    const attributes = node.attributes;
    const saved = VALUES.find((name) => attributes[name] !== undefined);
    if (saved !== undefined) {
      return paragraphOf(this.#context.characters(attributes[saved]!));
    }
    const formula = attributes["table:formula"];
    if (formula === undefined) return [];
    const link = hyperlinkOf(formula);
    const words = link?.label ?? link?.target;
    if (words !== undefined) return paragraphOf(this.#context.characters(words));
    this.#context.lose("formula");
    return paragraphOf(this.#context.characters(formulaText(formula)));
  }
}
