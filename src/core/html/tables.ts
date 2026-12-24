/** Turns a `table` into rows and cells, laid out as a browser lays them out. */
import type { TableCell, TableRow } from "../model.ts";
import type { XmlElement, XmlNode } from "../xml.ts";
import type { Converter, Spot } from "./convert.ts";
import { declarations, type Style, styled } from "./style.ts";

/** Widest span a browser honors. */
const MAX_COLUMN_SPAN = 1000;
const SKIPPED = new Set(["col", "colgroup"]);
/** Where each row group shows: the head first and the foot last. */
const GROUP_ORDER = { thead: 0, tbody: 1, tfoot: 2 };

/** The rows of one `thead`, `tbody` or `tfoot`, or of rows right inside the table. */
interface Group {
  readonly name: "thead" | "tbody" | "tfoot";
  readonly element?: XmlElement;
  readonly rows: readonly XmlElement[];
}

function isGroupName(name: string): name is Group["name"] {
  return name === "thead" || name === "tbody" || name === "tfoot";
}

function isBlankText(node: XmlNode): boolean {
  return typeof node === "string" && node.trim() === "";
}

/** The parts of a table, with `thead` first and `tfoot` last as browsers show them. */
class Parts {
  caption: XmlElement | undefined;
  readonly groups: Group[] = [];
  /** Content between the rows, which a browser moves in front of the table. */
  readonly stray: XmlNode[] = [];
  /** Rows right inside the table, which make a body of their own. */
  #loose: XmlElement[] = [];

  constructor(table: XmlElement) {
    for (const node of table.children) this.#add(node);
    this.#close();
    this.groups.sort((a, b) => GROUP_ORDER[a.name] - GROUP_ORDER[b.name]);
  }

  #add(node: XmlNode): void {
    if (typeof node === "string") {
      if (node.trim() !== "") this.stray.push(node);
      return;
    }
    const { name } = node;
    if (name === "tr") this.#loose.push(node);
    else if (isGroupName(name)) this.#group(node, name);
    else if (name === "caption" && !this.caption) this.caption = node;
    else if (!SKIPPED.has(name)) this.stray.push(node);
  }

  #group(element: XmlElement, name: Group["name"]): void {
    this.#close();
    const rows: XmlElement[] = [];
    for (const node of element.children) {
      if (typeof node !== "string" && node.name === "tr") rows.push(node);
      else if (!isBlankText(node)) this.stray.push(node);
    }
    this.groups.push({ name, element, rows });
  }

  #close(): void {
    if (this.#loose.length === 0) return;
    this.groups.push({ name: "tbody", rows: this.#loose });
    this.#loose = [];
  }
}

function span(value: string | undefined, most: number): number {
  const number = Number.parseInt(value ?? "", 10);
  if (Number.isNaN(number) || number < 1) return 1;
  return Math.min(number, most);
}

/** How a cell is read: what it inherits and how many rows its group has left. */
interface CellContext {
  readonly style: Style;
  readonly left: number;
}

function cellOf(converter: Converter, cell: XmlElement, { style, left }: CellContext): TableCell {
  const inner = styled(cell, declarations(cell), style);
  const blocks = converter.blocks(cell.children, inner);
  const colSpan = span(cell.attributes["colspan"], MAX_COLUMN_SPAN);
  const rows = cell.attributes["rowspan"]?.trim();
  const rowSpan = rows === "0" ? left : span(rows, left);
  return { blocks, ...(colSpan > 1 && { colSpan }), ...(rowSpan > 1 && { rowSpan }) };
}

function isCell(node: XmlNode): node is XmlElement {
  return typeof node !== "string" && (node.name === "td" || node.name === "th");
}

function allHeadings(cells: readonly XmlElement[]): boolean {
  return cells.every((cell) => cell.name === "th");
}

/** The rows of a table as they come out. */
class Rows {
  readonly rows: TableRow[] = [];
  readonly stray: XmlNode[] = [];
  /** Whether some cell holds anything. */
  filled = false;
  /** Rows a `thead` gives. */
  #head = 0;
  #firstIsHeading = false;
  /** Row a span of an earlier cell reaches to. */
  #covered = 0;
  readonly #converter: Converter;

  constructor(converter: Converter, stray: readonly XmlNode[]) {
    this.#converter = converter;
    for (const node of stray) this.stray.push(node);
  }

  get headerRows(): number {
    if (this.#head > 0) return this.#head;
    return this.#firstIsHeading ? 1 : 0;
  }

  group({ element, rows, name }: Group, style: Style): void {
    const inner = element ? styled(element, declarations(element), style) : style;
    const shown = rows.filter((row) => this.#converter.shown(row));
    for (const [at, row] of shown.entries()) {
      const context = { style: styled(row, declarations(row), inner), left: shown.length - at };
      const cells = this.#cells(row);
      const made = cells.map((cell) => cellOf(this.#converter, cell, context));
      if (this.#add(cells, made) && name === "thead") this.#head++;
    }
  }

  #cells(row: XmlElement): XmlElement[] {
    const cells: XmlElement[] = [];
    for (const node of row.children) {
      if (isCell(node)) {
        if (this.#converter.shown(node)) cells.push(node);
      } else if (!isBlankText(node)) this.stray.push(node);
    }
    return cells;
  }

  #add(cells: readonly XmlElement[], made: readonly TableCell[]): boolean {
    const row = this.rows.length;
    if (made.length === 0 && row >= this.#covered) return false;
    if (row === 0) this.#firstIsHeading = allHeadings(cells);
    this.#note(made);
    this.rows.push({ cells: made });
    return true;
  }

  #note(made: readonly TableCell[]): void {
    for (const cell of made) {
      this.#covered = Math.max(this.#covered, this.rows.length + (cell.rowSpan ?? 1));
      this.filled ||= cell.blocks.length > 0;
    }
  }
}

export function table(converter: Converter, element: XmlElement, { flow, style }: Spot): void {
  const { caption, groups, stray } = new Parts(element);
  flow.end();
  const rows = new Rows(converter, stray);
  const shown = groups.filter((group) => !group.element || converter.shown(group.element));
  for (const group of shown) rows.group(group, style);
  converter.walk(rows.stray, { flow, style });
  flow.end();
  const title =
    caption && converter.shown(caption) ? converter.inline(caption.children, style) : [];
  const { headerRows } = rows;
  if (rows.filled) {
    flow.add({
      type: "table",
      rows: rows.rows,
      ...(headerRows > 0 && { headerRows }),
      ...(title.length > 0 && { caption: title }),
    });
  } else if (title.length > 0) flow.add({ type: "paragraph", content: title });
}
