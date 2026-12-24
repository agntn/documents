/** Pictures, shapes, text boxes, charts, diagrams and embedded objects of a Word document. */
import type { Block, Inline, InlineImage } from "../../model.ts";
import { child, elements, textOf, type XmlElement } from "../../xml.ts";
import { chartTables } from "../chart.ts";
import { formatValue } from "../excel/numbers.ts";
import type { LinkTarget } from "./line.ts";
import { chosen, Collected, type Story } from "./story.ts";

/** What a drawing holds: something in the line, a text box to read, or blocks of its own. */
export type Drawn =
  | { readonly inline: Inline; readonly link?: LinkTarget }
  | { readonly box: XmlElement }
  | { readonly blocks: readonly Block[] };

/** What the elements around a picture say about it. */
interface Frame {
  readonly alt?: string;
  readonly decorative?: boolean;
  /** Where a click on the picture leads. */
  readonly link?: LinkTarget;
}

interface Scan {
  readonly story: Story;
  readonly found: Collected<Drawn>;
  /** One entry for each thing that was there, shown or counted as lost. */
  readonly taken: Collected<XmlElement | undefined>;
}

function isDecorative(properties: XmlElement | undefined): boolean {
  return elements(child(properties, "a:extLst"), "a:ext").some((extension) => {
    const mark = child(extension, "adec:decorative")?.attributes["val"];
    return mark === "1" || mark === "true";
  });
}

function clickOf(properties: XmlElement | undefined, story: Story): LinkTarget | undefined {
  const id = child(properties, "a:hlinkClick")?.attributes["r:id"];
  const relation = story.word.office.relation(story.part, id);
  if (!relation) return undefined;
  return { href: relation.external ? story.word.outside(relation.target) : undefined };
}

function shaped(node: XmlElement, outer: Frame, story: Story): Frame {
  if (!node.name.startsWith("v:")) return outer;
  const { alt, href } = node.attributes;
  if (!alt && !href) return outer;
  const link = href ? { href: story.word.outside(href) } : outer.link;
  return { ...outer, ...(alt && { alt }), ...(link && { link }) };
}

function described(properties: XmlElement | undefined, story: Story): Frame {
  const alt = properties?.attributes["descr"] || properties?.attributes["title"];
  const link = clickOf(properties, story);
  return { ...(alt && { alt }), ...(link && { link }), decorative: isDecorative(properties) };
}

function framed(node: XmlElement, outer: Frame, story: Story): Frame {
  if (node.name === "wp:inline" || node.name === "wp:anchor") {
    return described(child(node, "wp:docPr"), story);
  }
  if (node.name !== "pic:pic") return shaped(node, outer, story);
  const link = clickOf(child(node, "pic:nvPicPr", "pic:cNvPr"), story);
  return link ? { ...outer, link } : outer;
}

function source(
  ids: { readonly embed: string | undefined; readonly link: string | undefined },
  story: Story,
): Pick<InlineImage, "attachment" | "href"> {
  const { office } = story.word;
  const embedded = office.relation(story.part, ids.embed);
  const linked = office.relation(story.part, ids.link);
  const outside = [linked, embedded].find((relation) => relation?.external === true)?.target;
  const href = outside === undefined ? undefined : story.word.outside(outside);
  const inside = embedded?.external === false ? embedded.target : undefined;
  const attachment = inside === undefined ? undefined : office.attach(inside, story.page);
  return { ...(attachment !== undefined && { attachment }), ...(href !== undefined && { href }) };
}

function picture(
  ids: { readonly embed: string | undefined; readonly link: string | undefined },
  frame: Frame,
  scan: Scan,
): void {
  if (ids.embed === undefined && ids.link === undefined) return;
  scan.taken.push(undefined);
  const where = source(ids, scan.story);
  if (where.attachment === undefined && where.href === undefined) {
    scan.story.lose("damaged", "picture without its file");
    return;
  }
  scan.found.push(imageOf(where, frame, scan.story));
}

function imageOf(
  where: Pick<InlineImage, "attachment" | "href">,
  frame: Frame,
  story: Story,
): Drawn {
  const { decorative, link } = frame;
  const alt = frame.alt === undefined ? undefined : story.decode(frame.alt);
  if (alt === undefined && decorative !== true) story.lose("image-without-alt");
  const image: Inline = { type: "image", ...where, ...(alt !== undefined && { alt }) };
  return { inline: image, ...(link && { link }) };
}

function related(node: XmlElement, id: string, story: Story): XmlElement | undefined {
  const relation = story.word.office.relation(story.part, node.attributes[id]);
  return relation && !relation.external ? story.word.shared(relation.target) : undefined;
}

function unlinked(frame: Frame, scan: Scan): void {
  if (frame.link) scan.story.lose("link-target");
}

function chart(node: XmlElement, scan: Scan, frame: Frame): void {
  scan.taken.push(undefined);
  unlinked(frame, scan);
  const root = related(node, "r:id", scan.story);
  const flag = child(root, "c:date1904");
  const date1904 = flag !== undefined && !["0", "false"].includes(flag.attributes["val"] ?? "");
  const format = (value: string, code: string): string => {
    const number = Number(value);
    const numeric = value.trim() !== "" && Number.isFinite(number);
    return numeric ? formatValue(number, code, date1904) : value;
  };
  const { tables, truncated } = chartTables(root, { budget: scan.story.word.budget, format });
  if (truncated) scan.story.lose("truncated", "chart");
  if (tables.length === 0) scan.story.lose("chart");
  else scan.found.push({ blocks: tables });
}

function diagramTexts(data: XmlElement | undefined): string[] {
  const skipped = new Set(["pres", "parTrans", "sibTrans"]);
  return elements(child(data, "dgm:ptLst"), "dgm:pt")
    .filter((point) => !skipped.has(point.attributes["type"] ?? ""))
    .flatMap((point) => elements(child(point, "dgm:t"), "a:p"))
    .map((paragraph) =>
      elements(paragraph)
        .map((run) => textOf(child(run, "a:t")))
        .join("")
        .trim(),
    )
    .filter((text) => text !== "");
}

function diagram(node: XmlElement, scan: Scan, frame: Frame): void {
  scan.taken.push(undefined);
  unlinked(frame, scan);
  const blocks = diagramTexts(related(node, "r:dm", scan.story)).map((text): Block => {
    return { type: "paragraph", content: [{ type: "text", text: scan.story.decode(text) }] };
  });
  if (blocks.length === 0) scan.story.lose("drawing");
  else scan.found.push({ blocks });
}

function textBox(node: XmlElement, scan: Scan, frame: Frame): void {
  scan.taken.push(undefined);
  unlinked(frame, scan);
  const content = child(node, "w:txbxContent");
  if (content) scan.found.push({ box: content });
}

function wordArt(node: XmlElement, scan: Scan): void {
  const text = scan.story.decode(node.attributes["string"]?.trim() ?? "");
  if (!text) return;
  scan.taken.push(undefined);
  scan.found.push({
    blocks: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

type Handler = (node: XmlElement, scan: Scan, frame: Frame) => void;

const HANDLERS: Readonly<Record<string, Handler>> = {
  "a:blip": (node, scan, frame) =>
    picture({ embed: node.attributes["r:embed"], link: node.attributes["r:link"] }, frame, scan),
  "v:imagedata": (node, scan, frame) =>
    picture({ embed: node.attributes["r:id"], link: node.attributes["r:href"] }, frame, scan),
  "wps:txbx": textBox,
  "v:textbox": textBox,
  "c:chart": chart,
  "dgm:relIds": diagram,
  "v:textpath": wordArt,
  "o:OLEObject": (_, scan) => {
    scan.taken.push(undefined);
    scan.story.lose("object");
  },
  "v:shapetype": () => {},
};

function isRule(node: XmlElement): boolean {
  const flag = node.attributes["o:hr"];
  return flag === "t" || flag === "true";
}

function scanInto(node: XmlElement, scan: Scan, outer: Frame): void {
  if (node.name === "mc:AlternateContent") {
    const branch = chosen(node, scan.story);
    scan.taken.push(undefined);
    if (branch) scanInto(branch, scan, outer);
    return;
  }
  if (isRule(node)) {
    scan.taken.push(undefined);
    scan.found.push({ blocks: [{ type: "rule" }] });
    return;
  }
  const frame = framed(node, outer, scan.story);
  const handler = Object.hasOwn(HANDLERS, node.name) ? HANDLERS[node.name] : undefined;
  if (handler) {
    handler(node, scan, frame);
    return;
  }
  for (const inner of elements(node)) scanInto(inner, scan, frame);
}

/**
 * Reads what a `w:drawing`, `w:pict` or `w:object` shows.
 * @param node - The element
 * @param story - Where it stands
 * @returns {Drawn[]} In the order the file lists them; a bare shape goes to the losses
 */
export function drawn(node: XmlElement, story: Story): readonly Drawn[] {
  const scan: Scan = { story, found: new Collected(), taken: new Collected() };
  scanInto(node, scan, {});
  const bare = scan.found.items.length === 0 && scan.taken.items.length === 0;
  if (bare && elements(node).some((part) => part.name !== "v:shapetype")) story.lose("drawing");
  return scan.found.items;
}
