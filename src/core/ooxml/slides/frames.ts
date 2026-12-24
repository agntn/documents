/** What a graphic frame holds: a table, a chart, a diagram or an embedded object. */
import type { Block, TableCell, TableRow } from "../../model.ts";
import { child, descendants, elements, textOf, type XmlElement } from "../../xml.ts";
import { chartTables } from "../chart.ts";
import { formatValue } from "../excel/numbers.ts";
import { contentOf, isOn } from "./compat.ts";
import { relationOf, type SlideContext } from "./context.ts";
import { imageOf } from "./pictures.ts";
import { nonVisualOf } from "./placeholders.ts";
import { smartArtBlocks } from "./smartart.ts";
import { listBlocks } from "./text.ts";

/** How many columns and rows are left for a cell to cover. */
interface Room {
  readonly columns: number;
  readonly rows: number;
}

type Reader = (node: XmlElement, frame: XmlElement, context: SlideContext) => Block[];

function spanOf(value: string | undefined, room: number): number {
  const span = Math.trunc(Number(value ?? 1));
  return span > 1 ? Math.min(span, room) : 1;
}

function cellOf(cell: XmlElement, room: Room, context: SlideContext): TableCell[] {
  const { gridSpan, rowSpan, hMerge, vMerge } = cell.attributes;
  if (isOn(hMerge) || isOn(vMerge)) {
    const hidden = [...descendants(cell, "a:t")].some((node) => textOf(node).trim() !== "");
    if (hidden) context.reading.losses.add("merged-cell", { page: context.page });
    return [];
  }
  const chain = [context.inheritance.defaults];
  const blocks = listBlocks(child(cell, "a:txBody"), { chain }, context);
  const colSpan = spanOf(gridSpan, room.columns);
  const rows = spanOf(rowSpan, room.rows);
  return [{ blocks, ...(colSpan > 1 && { colSpan }), ...(rows > 1 && { rowSpan: rows }) }];
}

/* A table without a word in it is decoration. */
function tableBlocks(table: XmlElement, _: XmlElement, context: SlideContext): Block[] {
  const rows = elements(table, "a:tr");
  const columns = elements(child(table, "a:tblGrid"), "a:gridCol").length;
  const built: TableRow[] = rows.map((row, at) => {
    const cells = elements(row, "a:tc");
    const width = Math.max(columns, cells.length);
    return {
      cells: cells.flatMap((cell, column) =>
        cellOf(cell, { columns: width - column, rows: rows.length - at }, context),
      ),
    };
  });
  if (!built.some((row) => row.cells.some((cell) => cell.blocks.length > 0))) return [];
  const header = isOn(child(table, "a:tblPr")?.attributes["firstRow"]);
  return [{ type: "table", rows: built, ...(header && { headerRows: 1 }) }];
}

function chartLost(context: SlideContext): Block[] {
  context.reading.losses.add("chart", { page: context.page });
  return [];
}

function chartBlocks(chart: XmlElement, _: XmlElement, context: SlideContext): Block[] {
  const relation = relationOf(context.office, context.part, chart.attributes["r:id"]);
  const root = relation && context.office.xml(relation.target);
  const date1904 = isOn(child(root, "c:date1904")?.attributes["val"]);
  const format = (value: string, code: string): string => {
    const number = Number(value);
    return value.trim() !== "" && Number.isFinite(number)
      ? formatValue(number, code, date1904)
      : value;
  };
  const { tables, truncated } = chartTables(root, { budget: context.reading.budget, format });
  if (truncated) {
    context.reading.losses.add("truncated", { page: context.page, detail: "chart" });
  }
  return tables.length > 0 ? tables : chartLost(context);
}

/* The object is lost, the picture PowerPoint shows in its place stays. */
function oleBlocks(object: XmlElement, frame: XmlElement, context: SlideContext): Block[] {
  const detail = object.attributes["progId"];
  context.reading.losses.add("object", { page: context.page, ...(detail && { detail }) });
  const preview = child(object, "p:pic");
  const own = preview && child(nonVisualOf(preview), "p:cNvPr");
  const properties = own?.attributes["descr"] ? own : child(nonVisualOf(frame), "p:cNvPr");
  const image = imageOf(child(preview, "p:blipFill"), properties, context);
  return image ? [{ type: "paragraph", content: [image] }] : [];
}

const READERS: Readonly<Record<string, Reader>> = {
  "a:tbl": tableBlocks,
  "c:chart": chartBlocks,
  "cx:chart": (_, __, context) => chartLost(context),
  "dgm:relIds": (node, _, context) => smartArtBlocks(node, context),
  "p:oleObj": oleBlocks,
};

/**
 * Reads what a graphic frame shows.
 * @param frame - `p:graphicFrame`
 * @param context - Where it stands
 * @returns {Block[]} Its content, or nothing with the loss named
 */
export function frameBlocks(frame: XmlElement, context: SlideContext): Block[] {
  for (const node of contentOf(child(frame, "a:graphic", "a:graphicData"))) {
    if (Object.hasOwn(READERS, node.name)) return READERS[node.name]!(node, frame, context);
  }
  context.reading.losses.add("drawing", { page: context.page });
  return [];
}
