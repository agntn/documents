/** Rows and cells as RTF gives them, turned into tables with spans taken from the cell edges. */
import { arrange, type FlatBlock } from "../arrange.ts";
import type { Block, Table, TableCell, TableRow } from "../model.ts";

/** Deepest a table may nest. */
export const MAX_DEPTH = 32;

/** Most cells a row definition keeps, far past what Word allows. */
const MAX_CELLS = 1024;

/** Twips two cell edges may differ by and still be one edge. */
const SNAP = 20;

interface CellDef {
  readonly right: number;
  /** Merged with the cell to the left. */
  readonly merged: boolean;
  /** Merged with the cell above. */
  readonly continued: boolean;
}

export interface RowDef {
  readonly left: number;
  readonly cells: readonly CellDef[];
  readonly header: boolean;
}

/** Collects `\trowd` settings until the row ends. */
export class RowDefBuilder {
  #cells: CellDef[] = [];
  #left = 0;
  #header = false;
  #merged = false;
  #continued = false;

  get row(): RowDef {
    return { left: this.#left, cells: this.#cells, header: this.#header };
  }

  /**
   * Takes a control word that shapes rows.
   * @param word - The control word
   * @param param - Its number
   * @returns {boolean} False for any other word
   */
  word(word: string, param: number | undefined): boolean {
    switch (word) {
      case "trowd":
        this.#cells = [];
        this.#left = 0;
        this.#header = false;
        break;
      case "cellx":
        this.#cell(param);
        break;
      case "trleft":
        this.#left = param ?? 0;
        break;
      case "trhdr":
        this.#header = true;
        break;
      default:
        return this.#merge(word);
    }
    return true;
  }

  #cell(right: number | undefined): void {
    if (this.#cells.length < MAX_CELLS) {
      this.#cells.push({ right: right ?? 0, merged: this.#merged, continued: this.#continued });
    }
    this.#merged = false;
    this.#continued = false;
  }

  #merge(word: string): boolean {
    if (word === "clmrg") this.#merged = true;
    else if (word === "clvmrg") this.#continued = true;
    else return word === "clmgf" || word === "clvmgf";
    return true;
  }
}

class CellDraft {
  readonly blocks: Block[] = [];
  colSpan: number;
  rowSpan = 1;

  constructor(colSpan: number) {
    this.colSpan = colSpan;
  }

  add(blocks: readonly Block[]): void {
    for (const block of blocks) this.blocks.push(block);
  }
}

interface RowDraft {
  readonly cells: readonly (readonly Block[])[];
  readonly def: RowDef | undefined;
}

function edgesOf(rows: readonly RowDraft[]): number[] {
  const edges: number[] = [];
  for (const right of rightsOf(rows).sort((a, b) => a - b)) {
    if (edges.length === 0 || right - edges.at(-1)! > SNAP) edges.push(right);
  }
  return edges;
}

function rightsOf(rows: readonly RowDraft[]): number[] {
  const rights = new Set<number>();
  /** Rows without `\trowd` between them share one definition, which is read once. */
  const read = new Set<readonly CellDef[]>();
  for (const { def } of rows) {
    if (!def || read.has(def.cells)) continue;
    read.add(def.cells);
    for (const cell of def.cells) rights.add(cell.right);
  }
  return [...rights];
}

function columnAt(edges: readonly number[], position: number): number {
  let low = 0;
  let high = edges.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (edges[middle]! <= position) low = middle + 1;
    else high = middle;
  }
  return low;
}

interface Origin {
  readonly cell: CellDraft;
  row: number;
}

/** Lays rows onto the column grid and folds merged cells into their first one. */
class GridBuilder {
  readonly #edges: readonly number[];
  readonly #left: number;
  readonly #above = new Map<number, Origin>();
  #row = 0;
  #column = 0;
  #out: CellDraft[] = [];
  #previous: { readonly cell: CellDraft; readonly absorbed: boolean } | undefined;

  constructor(rows: readonly RowDraft[]) {
    this.#edges = edgesOf(rows);
    this.#left = rows.reduce((left, row) => Math.min(left, row.def?.left ?? 0), 0);
  }

  row(draft: RowDraft): readonly CellDraft[] {
    this.#out = [];
    this.#previous = undefined;
    this.#column = 0;
    this.#indent(draft.def?.left ?? this.#left);
    draft.cells.forEach((blocks, at) => this.#place(blocks, draft.def?.cells[at]));
    this.#row++;
    return this.#out;
  }

  #indent(left: number): void {
    const gap = columnAt(this.#edges, left + SNAP) - columnAt(this.#edges, this.#left + SNAP);
    if (gap <= 0) return;
    this.#out.push(new CellDraft(gap));
    this.#column = gap;
  }

  #place(blocks: readonly Block[], def: CellDef | undefined): void {
    const column = this.#column;
    const span = def ? Math.max(1, columnAt(this.#edges, def.right) - column) : 1;
    this.#column += span;
    if (def?.merged && this.#previous) {
      this.#previous.cell.add(blocks);
      if (!this.#previous.absorbed) this.#previous.cell.colSpan += span;
    } else if (!def?.continued || !this.#continue(blocks, column)) {
      this.#start(blocks, column, span);
    }
  }

  #continue(blocks: readonly Block[], column: number): boolean {
    const origin = this.#above.get(column);
    if (!origin || origin.row !== this.#row - 1) return false;
    origin.cell.add(blocks);
    origin.cell.rowSpan++;
    origin.row = this.#row;
    this.#previous = { cell: origin.cell, absorbed: true };
    return true;
  }

  #start(blocks: readonly Block[], column: number, span: number): void {
    const cell = new CellDraft(span);
    cell.add(blocks);
    this.#out.push(cell);
    this.#above.set(column, { cell, row: this.#row });
    this.#previous = { cell, absorbed: false };
  }
}

function finishCell(cell: CellDraft): TableCell {
  const { blocks, colSpan, rowSpan } = cell;
  return { blocks, ...(colSpan > 1 && { colSpan }), ...(rowSpan > 1 && { rowSpan }) };
}

function buildTable(drafts: readonly RowDraft[]): Table {
  const grid = new GridBuilder(drafts);
  const laid = drafts.map((draft) => grid.row(draft));
  const rows: TableRow[] = laid.map((cells) => ({ cells: cells.map(finishCell) }));
  const body = drafts.findIndex((draft) => !draft.def?.header);
  const headerRows = body === -1 ? drafts.length : body;
  return { type: "table", rows, ...(headerRows > 0 && { headerRows }) };
}

class TableDraft {
  readonly page: number;
  readonly rows: RowDraft[] = [];
  cells: Block[][] = [];
  blocks: FlatBlock[] = [];

  constructor(page: number) {
    this.page = page;
  }
}

/** The tables open at one point, one per nesting level. */
export class TableStack {
  readonly #drafts: TableDraft[] = [];
  readonly #out: (block: FlatBlock, page: number) => void;

  /** @param out - Takes blocks and finished tables outside every table */
  constructor(out: (block: FlatBlock, page: number) => void) {
    this.#out = out;
  }

  get depth(): number {
    return this.#drafts.length;
  }

  /**
   * Opens or closes tables until the stack is as deep as a paragraph.
   * @param level - 0 outside tables
   * @param page - Page a new table starts on
   */
  reach(level: number, page: number): void {
    while (this.#drafts.length > level) this.#close();
    while (this.#drafts.length < level) {
      this.#drafts.push(new TableDraft(page));
    }
  }

  add(block: FlatBlock, page: number): void {
    const top = this.#drafts.at(-1);
    if (top) top.blocks.push(block);
    else this.#out(block, page);
  }

  endCell(): void {
    const top = this.#drafts.at(-1);
    if (top) this.#cell(top);
  }

  endRow(def: RowDef | undefined): void {
    const top = this.#drafts.at(-1);
    if (top) this.#row(top, def);
  }

  #cell(draft: TableDraft): void {
    draft.cells.push(arrange(draft.blocks));
    draft.blocks = [];
  }

  #row(draft: TableDraft, def: RowDef | undefined): void {
    if (draft.blocks.length > 0) this.#cell(draft);
    if (draft.cells.length > 0) draft.rows.push({ cells: draft.cells, def });
    draft.cells = [];
  }

  #close(): void {
    const draft = this.#drafts.pop()!;
    this.#row(draft, undefined);
    if (draft.rows.length > 0) this.add({ block: buildTable(draft.rows) }, draft.page);
  }
}
