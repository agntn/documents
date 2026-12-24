/* Word files written by hand, complete enough for LibreOffice to open them too. */
import { zipOf } from "./zip.ts";

const NAMESPACES =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" ' +
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" ' +
  'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' +
  'xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" ' +
  'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
  'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" ' +
  'xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"';

const RELATIONSHIPS = "http://schemas.openxmlformats.org/package/2006/relationships";
const TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const WORD = "application/vnd.openxmlformats-officedocument.wordprocessingml";

export interface DocxPart {
  /* Path under `word/`, such as `footnotes.xml`. */
  readonly name: string;
  /* Last word of the relationship type, such as `footnotes`. */
  readonly type: string;
  /* The part's XML, or bytes of a picture as text. */
  readonly content: string;
  readonly id?: string;
}

export interface DocxFile {
  readonly body: string;
  readonly styles?: string;
  readonly numbering?: string;
  readonly parts?: readonly DocxPart[];
  /* More relationships to files in `word/`, under whatever spelling is given. */
  readonly aliases?: readonly Omit<DocxPart, "content">[];
  /* Relationships that point outside the file. */
  readonly links?: Readonly<Record<string, string>>;
  readonly app?: string;
  readonly core?: string;
}

/* Wraps XML in a root element with every namespace the tests use. */
export function part(root: string, inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><${root} ${NAMESPACES}>${inner}</${root}>`;
}

function relationships(entries: readonly string[]): string {
  return `<?xml version="1.0"?><Relationships xmlns="${RELATIONSHIPS}">${entries.join("")}</Relationships>`;
}

function contentType(name: string, type: string): string {
  const kinds: Readonly<Record<string, string>> = {
    header: "header+xml",
    footer: "footer+xml",
    footnotes: "footnotes+xml",
    endnotes: "endnotes+xml",
    comments: "comments+xml",
    styles: "styles+xml",
    numbering: "numbering+xml",
  };
  const kind = kinds[type];
  return kind ? `<Override PartName="/word/${name}" ContentType="${WORD}.${kind}"/>` : "";
}

export function docx(file: DocxFile): Uint8Array {
  const parts: DocxPart[] = [...(file.parts ?? [])];
  if (file.styles !== undefined) {
    parts.push({ name: "styles.xml", type: "styles", content: part("w:styles", file.styles) });
  }
  if (file.numbering !== undefined) {
    const content = part("w:numbering", file.numbering);
    parts.push({ name: "numbering.xml", type: "numbering", content });
  }
  const rels = [...parts, ...(file.aliases ?? [])].map(
    (one, at) =>
      `<Relationship Id="${one.id ?? `rId${at + 1}`}" Type="${TYPE}/${one.type}" Target="${one.name}"/>`,
  );
  const links = Object.entries(file.links ?? {}).map(
    ([id, url]) =>
      `<Relationship Id="${id}" Type="${TYPE}/hyperlink" Target="${url}" TargetMode="External"/>`,
  );
  const types =
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>' +
    `<Override PartName="/word/document.xml" ContentType="${WORD}.document.main+xml"/>` +
    `${parts.map((one) => contentType(one.name, one.type)).join("")}</Types>`;
  return zipOf({
    "[Content_Types].xml": types,
    "_rels/.rels": relationships([
      `<Relationship Id="rId1" Type="${TYPE}/officeDocument" Target="word/document.xml"/>`,
    ]),
    "word/document.xml": part("w:document", `<w:body>${file.body}</w:body>`),
    "word/_rels/document.xml.rels": relationships([...rels, ...links]),
    ...(file.app !== undefined && { "docProps/app.xml": file.app }),
    ...(file.core !== undefined && { "docProps/core.xml": file.core }),
    ...Object.fromEntries(parts.map((one) => [`word/${one.name}`, one.content])),
  });
}

/* A run of text, with run properties when given. */
export function r(text: string, properties = ""): string {
  const rPr = properties && `<w:rPr>${properties}</w:rPr>`;
  return `<w:r>${rPr}<w:t xml:space="preserve">${text}</w:t></w:r>`;
}

/* A paragraph around some content, with paragraph properties when given. */
export function p(content: string, properties = ""): string {
  return `<w:p>${properties && `<w:pPr>${properties}</w:pPr>`}${content}</w:p>`;
}

/* A numbered paragraph. */
export function item(text: string, numId: number, level = 0): string {
  return p(r(text), `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr>`);
}

/* One level of an abstract list. */
export function level(at: number, format: string, text: string): string {
  return `<w:lvl w:ilvl="${at}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/></w:lvl>`;
}

/* A field as Word writes it: instruction, then its result. */
export function field(instruction: string, result: string, data = ""): string {
  const mark = (type: string, inner = ""): string =>
    `<w:r><w:fldChar w:fldCharType="${type}">${inner}</w:fldChar></w:r>`;
  return (
    mark("begin", data) +
    `<w:r><w:instrText xml:space="preserve"> ${instruction} </w:instrText></w:r>` +
    mark("separate") +
    result +
    mark("end")
  );
}

export function cell(content: string, properties = ""): string {
  return `<w:tc>${properties && `<w:tcPr>${properties}</w:tcPr>`}${p(r(content))}</w:tc>`;
}

export function row(cells: string, properties = ""): string {
  return `<w:tr>${properties && `<w:trPr>${properties}</w:trPr>`}${cells}</w:tr>`;
}
