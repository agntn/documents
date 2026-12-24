/* Builds presentations from readable XML: a deck of slides over one layout and master. */
import { zipOf } from "./zip.ts";

const RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NAMESPACES = [
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
  `xmlns:r="${RELATIONSHIPS}"`,
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"',
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"',
  'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"',
  'xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main"',
].join(" ");

/* One relationship: id, the last word of its type, target, and whether it leaves the file. */
export type Rel = readonly [id: string, type: string, target: string, external?: "external"];

export interface FixtureSlide {
  /* What goes into `p:spTree`. */
  readonly shapes: string;
  /* Attributes of `p:sld`, such as `show="0"`. */
  readonly attributes?: string;
  readonly rels?: readonly Rel[];
}

export interface Deck {
  readonly slides: readonly FixtureSlide[];
  /* Parts added or replaced, by their path in the package. */
  readonly parts?: Readonly<Record<string, string>>;
  /* Relationships of `ppt/presentation.xml` next to the slides and the master. */
  readonly rels?: readonly Rel[];
}

export function relsOf(rels: readonly Rel[]): string {
  const lines = rels.map(([id, type, target, mode]) => {
    const external = mode === "external" ? ' TargetMode="External"' : "";
    return `<Relationship Id="${id}" Type="${RELATIONSHIPS}/${type}" Target="${target}"${external}/>`;
  });
  return `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${lines.join("")}</Relationships>`;
}

export function partOf(root: string, content: string, attributes = ""): string {
  return `<?xml version="1.0" encoding="UTF-8"?><${root} ${NAMESPACES} ${attributes}>${content}</${root}>`;
}

function sheetOf(root: string, shapes: string, extra = ""): string {
  return partOf(root, `<p:cSld><p:spTree>${shapes}</p:spTree></p:cSld>${extra}`);
}

export interface Shape {
  /* Attributes of `p:ph`, such as `type="title"`. Left out for a text box. */
  readonly ph?: string;
  /* Left, top, width, height. */
  readonly at?: readonly [number, number, number, number];
  /* Paragraphs of the text body. */
  readonly text?: string;
  /* Attributes of `p:cNvPr` after the id and name. */
  readonly properties?: string;
  /* Children of `p:cNvPr`. */
  readonly click?: string;
  readonly list?: string;
}

export function xfrm(
  [left, top, width, height]: readonly [number, number, number, number],
  tag = "a:xfrm",
): string {
  return `<${tag}><a:off x="${left}" y="${top}"/><a:ext cx="${width}" cy="${height}"/></${tag}>`;
}

export function sp({ ph, at, text, properties = "", click = "", list = "" }: Shape): string {
  const placeholder = ph === undefined ? "" : `<p:ph ${ph}/>`;
  const body =
    text === undefined
      ? ""
      : `<p:txBody><a:bodyPr/><a:lstStyle>${list}</a:lstStyle>${text}</p:txBody>`;
  return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Shape" ${properties}>${click}</p:cNvPr><p:cNvSpPr/><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr><p:spPr>${at ? xfrm(at) : ""}</p:spPr>${body}</p:sp>`;
}

/* A run; `properties` are attributes of `a:rPr`, `inside` its children. */
export function r(text: string, properties = "", inside = ""): string {
  return `<a:r><a:rPr lang="en-US" ${properties}>${inside}</a:rPr><a:t>${text}</a:t></a:r>`;
}

/* A paragraph of one run or of the given runs. */
export function p(content: string, properties = ""): string {
  const runs = content.startsWith("<") ? content : r(content);
  return `<a:p><a:pPr ${properties}/>${runs}</a:p>`;
}

/* A paragraph with children in its properties, such as a bullet. */
export function pb(content: string, bullet: string, level = 0): string {
  return `<a:p><a:pPr lvl="${level}">${bullet}</a:pPr>${content.startsWith("<") ? content : r(content)}</a:p>`;
}

export function title(text: string): string {
  return sp({ ph: 'type="title"', text: p(text) });
}

const LAYOUT = sheetOf(
  "p:sldLayout",
  [
    sp({ ph: 'type="title"' }),
    sp({ ph: 'idx="1"' }),
    sp({ ph: 'type="subTitle" idx="2"', list: "<a:lvl1pPr><a:buNone/></a:lvl1pPr>" }),
    sp({ ph: 'sz="half" idx="3"', at: [5000, 2000, 3000, 3000] }),
  ].join(""),
);

const MASTER = sheetOf(
  "p:sldMaster",
  [
    sp({ ph: 'type="title"', at: [0, 0, 9000, 1000] }),
    sp({ ph: 'type="body" idx="1"', at: [0, 2000, 4000, 3000] }),
  ].join(""),
  `<p:txStyles><p:titleStyle/><p:bodyStyle><a:lvl1pPr><a:buChar char="•"/></a:lvl1pPr><a:lvl2pPr><a:buChar char="–"/></a:lvl2pPr><a:lvl3pPr><a:buChar char="•"/></a:lvl3pPr></p:bodyStyle><p:otherStyle/></p:txStyles>`,
);

function slideParts(slides: readonly FixtureSlide[]): Record<string, string> {
  const parts: Record<string, string> = {};
  for (const [at, { shapes, attributes = "", rels = [] }] of slides.entries()) {
    const name = `slide${at + 1}.xml`;
    parts[`ppt/slides/${name}`] = partOf(
      "p:sld",
      `<p:cSld><p:spTree>${shapes}</p:spTree></p:cSld>`,
      attributes,
    );
    parts[`ppt/slides/_rels/${name}.rels`] = relsOf([
      ["rIdLayout", "slideLayout", "../slideLayouts/slideLayout1.xml"],
      ...rels,
    ]);
  }
  return parts;
}

export function presentationOf(count: number): string {
  const ids = Array.from(
    { length: count },
    (_, at) => `<p:sldId id="${256 + at}" r:id="rId${at + 1}"/>`,
  );
  return partOf("p:presentation", `<p:sldIdLst>${ids.join("")}</p:sldIdLst><p:defaultTextStyle/>`);
}

export function pptxOf({ slides, parts = {}, rels = [] }: Deck): Uint8Array {
  const slideRels: Rel[] = slides.map((_, at) => [
    `rId${at + 1}`,
    "slide",
    `slides/slide${at + 1}.xml`,
  ]);
  return zipOf({
    "_rels/.rels": relsOf([["rId1", "officeDocument", "ppt/presentation.xml"]]),
    "ppt/presentation.xml": presentationOf(slides.length),
    "ppt/_rels/presentation.xml.rels": relsOf([...slideRels, ...rels]),
    "ppt/slideLayouts/slideLayout1.xml": LAYOUT,
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": relsOf([
      ["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"],
    ]),
    "ppt/slideMasters/slideMaster1.xml": MASTER,
    ...slideParts(slides),
    ...parts,
  });
}
