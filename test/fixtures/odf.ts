import { zipOf } from "./zip.ts";

const OASIS = "urn:oasis:names:tc:opendocument:xmlns";

const NAMESPACES = [
  `xmlns:office="${OASIS}:office:1.0"`,
  `xmlns:style="${OASIS}:style:1.0"`,
  `xmlns:text="${OASIS}:text:1.0"`,
  `xmlns:table="${OASIS}:table:1.0"`,
  `xmlns:draw="${OASIS}:drawing:1.0"`,
  `xmlns:fo="${OASIS}:xsl-fo-compatible:1.0"`,
  `xmlns:meta="${OASIS}:meta:1.0"`,
  `xmlns:svg="${OASIS}:svg-compatible:1.0"`,
  `xmlns:presentation="${OASIS}:presentation:1.0"`,
  `xmlns:chart="${OASIS}:chart:1.0"`,
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:dc="http://purl.org/dc/elements/1.1/"',
  'xmlns:math="http://www.w3.org/1998/Math/MathML"',
].join(" ");

export interface OdfParts {
  /* Named styles of styles.xml. */
  readonly styles?: string;
  /* Automatic styles of content.xml. */
  readonly automatic?: string;
  readonly masters?: string;
  readonly meta?: string;
  /* Extra entries of the package, a full path each. */
  readonly extra?: Readonly<Record<string, string>>;
}

function part(root: string, inner: string): string {
  return `<?xml version="1.0"?><office:${root} ${NAMESPACES}>${inner}</office:${root}>`;
}

/* The files of an OpenDocument package of one kind, as LibreOffice lays them out. */
export function odfFiles(body: string, parts: OdfParts = {}): Record<string, string> {
  const { styles = "", automatic = "", masters = "", meta = "", extra = {} } = parts;
  return {
    mimetype: "application/vnd.oasis.opendocument.text",
    "content.xml": part(
      "document-content",
      `<office:automatic-styles>${automatic}</office:automatic-styles><office:body>${body}</office:body>`,
    ),
    "styles.xml": part(
      "document-styles",
      `<office:styles>${styles}</office:styles><office:master-styles>${masters}</office:master-styles>`,
    ),
    "meta.xml": part("document-meta", `<office:meta>${meta}</office:meta>`),
    ...extra,
  };
}

export function odt(text: string, parts?: OdfParts): Uint8Array {
  return zipOf(odfFiles(`<office:text>${text}</office:text>`, parts));
}

export function ods(tables: string, parts?: OdfParts): Uint8Array {
  return zipOf(odfFiles(`<office:spreadsheet>${tables}</office:spreadsheet>`, parts));
}

export function odp(slides: string, parts?: OdfParts): Uint8Array {
  return zipOf(odfFiles(`<office:presentation>${slides}</office:presentation>`, parts));
}

/* A spreadsheet cell holding a string. */
export function cell(text: string, attributes = ""): string {
  return `<table:table-cell office:value-type="string"${attributes}><text:p>${text}</text:p></table:table-cell>`;
}

export function row(...cells: readonly string[]): string {
  return `<table:table-row>${cells.join("")}</table:table-row>`;
}
