/** Reads a chart as the table behind it, from the values Office saves next to the drawing. */
import type { Budget } from "../bytes.ts";
import type { Block, Table, TableRow } from "../model.ts";
import { child, descendants, elements, textOf, type XmlElement } from "../xml.ts";

/** Points of one series a table takes. A chart with more is a plot, not a table. */
const MAX_POINTS = 1000;

/** Series one chart may hold in Excel. */
const MAX_SERIES = 255;

/** Levels of categories that are joined into one label. */
const MAX_LEVELS = 8;

/** Longest number format Excel saves; a longer one is not applied. */
const MAX_CODE = 255;

/** Bytes of the budget one point takes, gaps between points included. */
const POINT_BYTES = 16;

/** Bytes of the budget one table cell takes, so a read holds about a million chart cells. */
const CELL_BYTES = 256;

/** Where a cache holds its points, the levels of a multi-level one first. */
const CACHES = ["c:multiLvlStrCache", "c:strCache", "c:numCache", "c:strLit", "c:numLit", "c:lvl"];

interface Series {
  readonly name: string;
  readonly labels: readonly string[];
  readonly values: readonly string[];
  /** Of a bubble chart, empty elsewhere. */
  readonly sizes: readonly string[];
}

/** One column of a table: its heading and what stands under it. */
interface Column {
  readonly name: string;
  readonly values: readonly string[];
}

/** Writes a saved number the way its format code shows it. */
export type ValueFormat = (value: string, code: string) => string;

export interface ChartOptions {
  /** Pays for every point and cell, gaps included. */
  readonly budget: Budget;
  /** Number format, for dates and percentages. Default: the value as saved. */
  readonly format?: ValueFormat;
}

export interface Chart {
  /** One table for every set of labels the series share. Empty when no values were saved. */
  readonly tables: Block[];
  /** Whether series, points or category levels past the limits were dropped. */
  readonly truncated: boolean;
}

/* One level of a multi-level category names a group from its first point to the next. */
function carried(level: readonly string[], length: number): string[] {
  let last = "";
  return Array.from({ length }, (_, at) => {
    last = level[at] || last;
    return last;
  });
}

function rowOf(texts: readonly string[]): TableRow {
  const cells = texts.map((text) => ({
    blocks: [{ type: "paragraph" as const, content: [{ type: "text" as const, text }] }],
  }));
  return { cells };
}

/* Series that share their labels share a table. */
function grouped(series: readonly Series[]): Series[][] {
  const groups = new Map<string, Series[]>();
  for (const one of series) {
    const key = one.labels.join("\n");
    const group = groups.get(key);
    if (group) group.push(one);
    else groups.set(key, [one]);
  }
  return [...groups.values()];
}

function columnsOf({ name, values, sizes }: Series): Column[] {
  const size = sizes.length > 0 ? [{ name: `${name} size`, values: sizes }] : [];
  return [{ name, values }, ...size];
}

/** Walks one chart part and remembers whether anything was cut. */
class ChartPart {
  truncated = false;
  readonly #budget: Budget;
  readonly #format: ValueFormat;

  constructor({ budget, format = (value) => value }: ChartOptions) {
    this.#budget = budget;
    this.#format = format;
  }

  tables(chart: XmlElement | undefined): Block[] {
    const plotArea = child(chart, "c:plotArea");
    const caption = [chart, ...this.#axes(plotArea)]
      .map((titled) => this.#title(child(titled, "c:title", "c:tx")))
      .filter((title) => title !== "")
      .join("; ");
    return grouped(this.#series(plotArea)).map((series) => this.#table(series, caption));
  }

  /* The axes a plot shows; their titles often carry the unit of the numbers. */
  #axes(plotArea: XmlElement | undefined): XmlElement[] {
    return elements(plotArea)
      .filter((node) => node.name.endsWith("Ax"))
      .filter((axis) => child(axis, "c:delete")?.attributes["val"] !== "1")
      .slice(0, MAX_LEVELS);
  }

  /* The typed title, else the value of the cell it is linked to. */
  #title(text: XmlElement | undefined): string {
    const typed = [...descendants(text, "a:t")].map(textOf).join("");
    return typed || this.#points(text).join(" ").trim();
  }

  #series(plotArea: XmlElement | undefined): Series[] {
    const all = elements(plotArea).flatMap((plot) =>
      elements(plot, "c:ser").map((node, at) => ({ node, at })),
    );
    if (all.length > MAX_SERIES) this.truncated = true;
    return all
      .slice(0, MAX_SERIES)
      .map(({ node, at }) => ({
        name: this.#points(child(node, "c:tx")).join(" ").trim() || `Series ${at + 1}`,
        labels: this.#points(child(node, "c:cat") ?? child(node, "c:xVal")),
        values: this.#points(child(node, "c:val") ?? child(node, "c:yVal")),
        sizes: this.#points(child(node, "c:bubbleSize")),
      }))
      .filter(({ values }) => values.length > 0);
  }

  /* One text per point of a cached or typed reference, empty where there is a gap. */
  #points(node: XmlElement | undefined): string[] {
    const cache = CACHES.map((name) => descendants(node, name).next().value).find(Boolean);
    if (cache?.name === "c:multiLvlStrCache") return this.#levels(cache);
    if (cache) return this.#level(cache);
    const typed = textOf(child(node, "c:v"));
    return typed === "" ? [] : [typed];
  }

  /* Outer levels first, each carried over the points it spans. */
  #levels(cache: XmlElement): string[] {
    const all = elements(cache, "c:lvl");
    if (all.length > MAX_LEVELS) this.truncated = true;
    const [inner = [], ...outer] = all.slice(0, MAX_LEVELS).map((level) => this.#level(level));
    const columns = outer.map((level) => carried(level, inner.length)).toReversed();
    return inner.map((label, at) =>
      [...columns.map((column) => column[at]), label].filter(Boolean).join(" "),
    );
  }

  #level(cache: XmlElement): string[] {
    const code = textOf(child(cache, "c:formatCode"));
    const found: string[] = [];
    for (const point of elements(cache, "c:pt")) {
      const at = Math.trunc(Number(point.attributes["idx"]));
      if (at >= MAX_POINTS) this.truncated = true;
      if (!(at >= 0 && at < MAX_POINTS)) continue;
      found[at] = this.#shown(textOf(child(point, "c:v")), point.attributes["formatCode"] ?? code);
    }
    this.#budget.spend(found.length * POINT_BYTES);
    return Array.from(found, (value) => value ?? "");
  }

  #shown(value: string, code: string): string {
    const plain = code === "" || code === "General" || code.length > MAX_CODE;
    return plain ? value : this.#format(value, code);
  }

  #table(series: readonly Series[], caption: string): Table {
    const labels = series[0]!.labels;
    const columns = series.flatMap(columnsOf);
    const length = Math.max(labels.length, ...columns.map((column) => column.values.length));
    this.#budget.spend((length + 1) * (columns.length + 1) * CELL_BYTES + caption.length);
    const rows = Array.from({ length }, (_, at) =>
      rowOf([labels[at] ?? "", ...columns.map((column) => column.values[at] ?? "")]),
    );
    return {
      type: "table",
      headerRows: 1,
      ...(caption !== "" && { caption: [{ type: "text", text: caption }] }),
      rows: [rowOf(["", ...columns.map((column) => column.name)]), ...rows],
    };
  }
}

/**
 * Reads a chart part as tables.
 * @param root - `c:chartSpace`
 * @param options - Budget and number format
 * @returns {Chart} The tables, and whether the limits cut something
 * @throws {LimitError} When the cells outgrow the budget
 */
export function chartTables(root: XmlElement | undefined, options: ChartOptions): Chart {
  const part = new ChartPart(options);
  const tables = part.tables(child(root, "c:chart"));
  return { tables, truncated: part.truncated };
}
