/** Reads what floats over a sheet: pictures, charts and text boxes. */
import type { Budget } from "../../bytes.ts";
import { InlineBuilder } from "../../inline.ts";
import type { LossLog } from "../../losses.ts";
import type { Block, Inline, LossKind, Mark } from "../../model.ts";
import { outsideHref } from "../../walk.ts";
import { child, descendants, elements, textOf, type XmlElement } from "../../xml.ts";
import { chartTables } from "../chart.ts";
import type { OfficePackage } from "../package.ts";
import { compileFormat, type Formatter } from "./numbers.ts";
import type { Relations } from "./relations.ts";
import { addLines, shown } from "./strings.ts";

/** What the drawing of one sheet needs. */
export interface DrawingSource {
  readonly pkg: OfficePackage;
  readonly relations: Relations;
  /** Pays for the cells of chart tables. */
  readonly budget: Budget;
  /** The drawing part. */
  readonly part: string;
  readonly losses: LossLog;
  readonly page: number;
  readonly date1904: boolean;
}

function marksOf(attributes: Readonly<Record<string, string>>): Mark[] {
  const { b, i, u = "none", strike = "noStrike", baseline = "0" } = attributes;
  const on: readonly (readonly [boolean, Mark])[] = [
    [b === "1" || b === "true", "bold"],
    [i === "1" || i === "true", "italic"],
    [u !== "none", "underline"],
    [strike !== "noStrike", "strike"],
    [Number(baseline) > 0, "superscript"],
    [Number(baseline) < 0, "subscript"],
  ];
  return on.filter(([set]) => set).map(([, mark]) => mark);
}

function position(anchor: XmlElement): readonly [number, number] {
  const from = child(anchor, "xdr:from");
  return [Number(textOf(child(from, "xdr:row"))), Number(textOf(child(from, "xdr:col")))];
}

function properties(shape: XmlElement): Readonly<Record<string, string>> {
  return child(elements(shape)[0], "xdr:cNvPr")?.attributes ?? {};
}

class Drawing {
  readonly blocks: Block[] = [];
  readonly #source: DrawingSource;
  /** Chart number formats, each read once. */
  readonly #formats = new Map<string, Formatter>();

  constructor(source: DrawingSource) {
    this.#source = source;
  }

  shape(node: XmlElement): void {
    switch (node.name) {
      case "xdr:pic":
        return this.#picture(node);
      case "xdr:graphicFrame":
        return this.#frame(node);
      case "xdr:sp":
        return this.#textBox(node);
      case "xdr:cxnSp":
      case "xdr:contentPart":
        return this.#lose("drawing");
      default:
        return this.#group(node);
    }
  }

  #group(node: XmlElement): void {
    if (node.name === "mc:AlternateContent") {
      const picked = child(node, "mc:Choice") ?? child(node, "mc:Fallback");
      for (const inner of elements(picked)) this.shape(inner);
    } else if (/^xdr:(?:grpSp|\w+Anchor)$/u.test(node.name)) {
      for (const inner of elements(node)) this.shape(inner);
    }
  }

  #lose(kind: LossKind): void {
    this.#source.losses.add(kind, { page: this.#source.page });
  }

  #paragraph(content: readonly Inline[]): void {
    this.blocks.push({ type: "paragraph", content });
  }

  #picture(node: XmlElement): void {
    const { hidden, descr, title } = properties(node);
    if (hidden === "1") return this.#lose("hidden-text");
    const media = child(node, "xdr:nvPicPr", "xdr:nvPr");
    if (elements(media).some(({ name }) => /:(?:videoFile|audioFile)$/u.test(name))) {
      this.#lose("media");
    }
    const source = this.#image(node);
    if (!source) return this.#lose("drawing");
    const alt = descr?.trim() || title?.trim();
    if (!alt) this.#lose("image-without-alt");
    const image: Inline = { type: "image", ...source, ...(alt && { alt }) };
    const click = child(node, "xdr:nvPicPr", "xdr:cNvPr", "a:hlinkClick");
    this.#paragraph(this.#linked([image], click));
  }

  #image(node: XmlElement): { attachment: string } | { href: string } | undefined {
    const { pkg, relations, part, page } = this.#source;
    const blip = child(node, "xdr:blipFill", "a:blip")?.attributes;
    const relation = relations.get(part, blip?.["r:embed"] ?? blip?.["r:link"]);
    if (!relation) return undefined;
    if (relation.external) return { href: relation.target };
    const attachment = pkg.attach(relation.target, page);
    return attachment === undefined ? undefined : { attachment };
  }

  #linked(content: readonly Inline[], click: XmlElement | undefined): readonly Inline[] {
    if (!click) return content;
    const { relations, part, budget } = this.#source;
    const target = relations.get(part, click.attributes["r:id"])?.target ?? "";
    budget.spend(target.length);
    const href = outsideHref(target);
    if (href === undefined) this.#lose("internal-link");
    return href === undefined ? content : [{ type: "link", href, content }];
  }

  #frame(node: XmlElement): void {
    if (properties(node)["hidden"] === "1") return this.#lose("hidden-text");
    const data = child(node, "a:graphic", "a:graphicData");
    if (child(data, "c:chart")) return this.#chart(child(data, "c:chart")!);
    this.#lose(child(data, "cx:chart") ? "chart" : "drawing");
  }

  #chart(node: XmlElement): void {
    const { pkg, relations, budget, part, page, losses } = this.#source;
    const relation = relations.get(part, node.attributes["r:id"]);
    const { tables, truncated } = chartTables(relation && pkg.xml(relation.target), {
      budget,
      format: (value, code) => this.#format(value, code),
    });
    if (truncated) losses.add("truncated", { page, detail: "chart" });
    if (tables.length === 0) this.#lose("chart");
    for (const table of tables) this.blocks.push(table);
  }

  #format(value: string, code: string): string {
    const number = Number(value);
    if (value.trim() === "" || !Number.isFinite(number)) return value;
    let format = this.#formats.get(code);
    if (!format) {
      format = compileFormat(code, this.#source.date1904);
      this.#formats.set(code, format);
    }
    return format(number);
  }

  #textBox(node: XmlElement): void {
    const lines = elements(child(node, "xdr:txBody"), "a:p")
      .map((paragraph) => this.#line(paragraph))
      .filter((content) => content.length > 0);
    if (properties(node)["hidden"] === "1") {
      if (lines.length > 0) this.#lose("hidden-text");
      return;
    }
    if (lines.length === 0) return this.#lose("drawing");
    for (const content of lines) this.#paragraph(content);
  }

  #line(paragraph: XmlElement): readonly Inline[] {
    const line = new InlineBuilder();
    for (const part of elements(paragraph)) this.#part(line, part);
    return shown(line);
  }

  #part(line: InlineBuilder, part: XmlElement): void {
    if (part.name === "a:br") line.push({ type: "break" });
    else if (part.name === "a14:m") this.#equation(line, part);
    else if (part.name === "a:r" || part.name === "a:fld") this.#run(line, part);
  }

  #equation(line: InlineBuilder, part: XmlElement): void {
    this.#lose("equation");
    const text = [...descendants(part, "m:t")].map((node) => textOf(node)).join("");
    line.push({ type: "math", text, notation: "text" });
  }

  #run(line: InlineBuilder, run: XmlElement): void {
    const style = child(run, "a:rPr");
    const click = child(style, "a:hlinkClick");
    const text = new InlineBuilder();
    addLines(text, textOf(child(run, "a:t")), marksOf(style?.attributes ?? {}));
    for (const inline of this.#linked(text.take(), click)) line.push(inline);
  }
}

/**
 * Reads a drawing part.
 * @param source - The package, the part and where losses go
 * @returns {Block[]} Pictures, chart tables and text in reading order
 */
export function drawingBlocks(source: DrawingSource): Block[] {
  const drawing = new Drawing(source);
  const anchors = elements(source.pkg.xml(source.part)).map(
    (anchor) => [position(anchor), anchor] as const,
  );
  anchors.sort(([a], [b]) => a[0] - b[0] || a[1] - b[1]);
  for (const [, anchor] of anchors) drawing.shape(anchor);
  return drawing.blocks;
}
