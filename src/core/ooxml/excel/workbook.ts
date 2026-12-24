/** Reads the sheet list of a workbook and the settings every sheet shares. */
import { child, elements, type XmlElement } from "../../xml.ts";
import type { OfficePackage, Relationship } from "../package.ts";
import type { Relations } from "./relations.ts";

/** More sheets than this are left out: Excel files stay far below. */
const MAX_SHEETS = 10_000;

export interface SheetEntry {
  readonly name: string;
  readonly hidden: boolean;
  /** Its part, or nothing when the workbook points nowhere. */
  readonly part: Relationship | undefined;
}

export interface Workbook {
  readonly sheets: readonly SheetEntry[];
  /** Whether dates count from 1904, as old Mac workbooks do. */
  readonly date1904: boolean;
  /** Whether sheets past the limit were left out. */
  readonly cut: boolean;
}

function entry(pkg: OfficePackage, relations: Relations, { attributes }: XmlElement): SheetEntry {
  const relation = relations.get(pkg.main, attributes["r:id"]);
  const state = attributes["state"];
  return {
    name: attributes["name"] ?? "",
    hidden: state === "hidden" || state === "veryHidden",
    part: relation && !relation.external && pkg.zip.has(relation.target) ? relation : undefined,
  };
}

/**
 * Reads the main part.
 * @param pkg - The workbook
 * @param relations - Its relationships
 * @returns {Workbook} Sheets in tab order
 */
export function readWorkbook(pkg: OfficePackage, relations: Relations): Workbook {
  const root = pkg.xml(pkg.main);
  const date1904 = child(root, "x:workbookPr")?.attributes["date1904"];
  const sheets = elements(child(root, "x:sheets"), "x:sheet");
  return {
    sheets: sheets.slice(0, MAX_SHEETS).map((node) => entry(pkg, relations, node)),
    date1904: date1904 === "1" || date1904 === "true",
    cut: sheets.length > MAX_SHEETS,
  };
}
