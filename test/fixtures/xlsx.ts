import { zipOf } from "./zip.ts";

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const DRAWING = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";

export interface Sheet {
  readonly name: string;
  /* What goes inside `<worksheet>`, `sheetData` included. */
  readonly xml: string;
  readonly state?: "hidden" | "veryHidden";
  /* Relationships of the sheet: id, last word of the type, target and whether it leaves. */
  readonly links?: readonly (readonly [string, string, string, "External"?])[];
}

export interface Workbook {
  readonly sheets: readonly Sheet[];
  readonly shared?: readonly string[];
  /* One number format code per cell style from 1 on, style 0 being General. */
  readonly formats?: readonly (string | number)[];
  readonly date1904?: boolean;
  /* More parts by path, `[id, type, target]` rows go into the workbook relationships. */
  readonly parts?: Readonly<Record<string, string>>;
  readonly related?: readonly (readonly [string, string, string])[];
}

const relationships = (rows: readonly (readonly (string | undefined)[])[]): string =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rows
    .map(
      ([id, type, target, mode]) =>
        `<Relationship Id="${id}" Type="${RELS}/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ""}/>`,
    )
    .join("")}</Relationships>`;

function stylesOf(formats: readonly (string | number)[]): string {
  const codes = formats.flatMap((code, at) =>
    typeof code === "string"
      ? [`<numFmt numFmtId="${164 + at}" formatCode="${code.replaceAll('"', "&quot;")}"/>`]
      : [],
  );
  const styles = formats.map(
    (code, at) => `<xf numFmtId="${typeof code === "number" ? code : 164 + at}"/>`,
  );
  return `<styleSheet xmlns="${MAIN}"><numFmts>${codes.join("")}</numFmts>
    <cellXfs><xf numFmtId="0"/>${styles.join("")}</cellXfs></styleSheet>`;
}

function sheetParts(sheets: readonly Sheet[]): Record<string, string> {
  const parts: Record<string, string> = {};
  sheets.forEach(({ xml, links }, at) => {
    parts[`xl/worksheets/sheet${at + 1}.xml`] =
      `<worksheet xmlns="${MAIN}" xmlns:r="${RELS}">${xml}</worksheet>`;
    if (links) parts[`xl/worksheets/_rels/sheet${at + 1}.xml.rels`] = relationships(links);
  });
  return parts;
}

/* A workbook as Excel lays one out, written from readable pieces. */
export function xlsxOf({
  sheets,
  shared,
  formats = [],
  date1904 = false,
  parts = {},
  related = [],
}: Workbook): Uint8Array {
  const list = sheets
    .map(
      ({ name, state }, at) =>
        `<sheet name="${name}" sheetId="${at + 1}" r:id="rId${at + 1}"${state ? ` state="${state}"` : ""}/>`,
    )
    .join("");
  const rows = [
    ...sheets.map((_, at) => [`rId${at + 1}`, "worksheet", `worksheets/sheet${at + 1}.xml`]),
    ["rStyles", "styles", "styles.xml"],
    ...(shared ? [["rShared", "sharedStrings", "sharedStrings.xml"]] : []),
    ...related,
  ];
  return zipOf({
    "_rels/.rels": relationships([["rId1", "officeDocument", "xl/workbook.xml"]]),
    "xl/workbook.xml": `<workbook xmlns="${MAIN}" xmlns:r="${RELS}">
      <workbookPr${date1904 ? ' date1904="1"' : ""}/><sheets>${list}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relationships(rows),
    "xl/styles.xml": stylesOf(formats),
    ...(shared && {
      "xl/sharedStrings.xml": `<sst xmlns="${MAIN}">${shared.map((item) => `<si>${item}</si>`).join("")}</sst>`,
    }),
    ...sheetParts(sheets),
    ...parts,
  });
}

/* Rows of inline strings and numbers: `sheetData([["a", 1]])` fills A1 and B1. */
export function sheetData(rows: readonly (readonly (string | number)[])[]): string {
  const cell = (value: string | number): string =>
    typeof value === "number"
      ? `<c><v>${value}</v></c>`
      : `<c t="inlineStr"><is><t>${value}</t></is></c>`;
  return `<sheetData>${rows.map((row) => `<row>${row.map(cell).join("")}</row>`).join("")}</sheetData>`;
}

export function drawingOf(anchors: string): string {
  return `<xdr:wsDr xmlns:xdr="${DRAWING}" xmlns:a="${A}" xmlns:r="${RELS}"
    xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">${anchors}</xdr:wsDr>`;
}

export { relationships };
