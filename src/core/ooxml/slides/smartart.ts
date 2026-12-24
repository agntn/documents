/** SmartArt as the list it was drawn from: its data part, else the shapes of its drawing. */
import { arrange, type FlatBlock } from "../../arrange.ts";
import type { Block } from "../../model.ts";
import { child, descendants, elements, type XmlElement } from "../../xml.ts";
import type { Relationship } from "../package.ts";
import { relationOf, type SlideContext } from "./context.ts";
import { proseBlocks } from "./text.ts";

const MAX_LEVEL = 8;

interface Step {
  readonly id: string;
  readonly level: number;
}

function typeOf(point: XmlElement): string {
  return point.attributes["type"] ?? "node";
}

function itemsOf(body: XmlElement | undefined, level: number, context: SlideContext): FlatBlock[] {
  return proseBlocks(body, {}, context).map((block) => ({
    block,
    list: { level, ordered: false },
  }));
}

/* Which points hang under each, in the order the diagram shows them. */
function childrenOf(root: XmlElement | undefined): ReadonlyMap<string, readonly string[]> {
  const links = elements(child(root, "dgm:cxnLst"), "dgm:cxn")
    .filter((link) => (link.attributes["type"] ?? "parOf") === "parOf")
    .toSorted((a, b) => Number(a.attributes["srcOrd"]) - Number(b.attributes["srcOrd"]));
  const children = new Map<string, string[]>();
  for (const { attributes } of links) {
    const from = attributes["srcId"] ?? "";
    const list = children.get(from) ?? [];
    list.push(attributes["destId"] ?? "");
    children.set(from, list);
  }
  return children;
}

/* Walks the tree under the document point, each point once. */
function walked(root: XmlElement | undefined, points: readonly XmlElement[]): Step[] {
  const children = childrenOf(root);
  const start = points.find((point) => typeOf(point) === "doc")?.attributes["modelId"] ?? "";
  const seen = new Set<string>([start]);
  const waiting: Step[] = [{ id: start, level: -1 }];
  const steps: Step[] = [];
  for (let step = waiting.pop(); step; step = waiting.pop()) {
    if (step.level >= 0) steps.push(step);
    const level = Math.min(step.level + 1, MAX_LEVEL);
    for (const id of (children.get(step.id) ?? []).toReversed()) {
      if (seen.has(id)) continue;
      seen.add(id);
      waiting.push({ id, level });
    }
  }
  return steps;
}

function dataItems(root: XmlElement | undefined, context: SlideContext): FlatBlock[] {
  const points = elements(child(root, "dgm:ptLst"), "dgm:pt");
  const byId = new Map(
    points
      .filter((point) => typeOf(point) === "node" || typeOf(point) === "asst")
      .map((point) => [point.attributes["modelId"] ?? "", point]),
  );
  const items = walked(root, points).flatMap(({ id, level }) =>
    itemsOf(child(byId.get(id), "dgm:t"), level, context),
  );
  if (items.length > 0) return items;
  return [...byId.values()].flatMap((point) => itemsOf(child(point, "dgm:t"), 0, context));
}

/* The only drawing of each slide, looked up once however many diagrams ask. */
const sole = new WeakMap<readonly Relationship[], string | undefined>();

function soleDrawing({ office, part }: SlideContext): string | undefined {
  const relations = office.relationships(part);
  if (!sole.has(relations)) {
    const drawings = office.related(part, "diagramDrawing");
    sole.set(relations, drawings.length === 1 ? drawings[0]?.target : undefined);
  }
  return sole.get(relations);
}

function drawingPart(data: XmlElement | undefined, context: SlideContext): string | undefined {
  const id = descendants(data, "dsp:dataModelExt").next().value?.attributes["relId"];
  return relationOf(context.office, context.part, id)?.target ?? soleDrawing(context);
}

function drawingItems(data: XmlElement | undefined, context: SlideContext): FlatBlock[] {
  const part = drawingPart(data, context);
  if (part === undefined) return [];
  const own = { ...context, part };
  return [...descendants(context.office.xml(part), "dsp:txBody")].flatMap((body) =>
    itemsOf(body, 0, own),
  );
}

/**
 * Reads a diagram as nested list items, its pictures lost.
 * @param ids - `dgm:relIds` of its graphic frame
 * @param context - Of the slide
 * @returns {Block[]} A list, or nothing when the diagram holds no text
 */
export function smartArtBlocks(ids: XmlElement, context: SlideContext): Block[] {
  const part = relationOf(context.office, context.part, ids.attributes["r:dm"])?.target;
  const data = part === undefined ? undefined : context.office.xml(part);
  const own = dataItems(data, { ...context, part: part ?? context.part });
  const items = own.length > 0 ? own : drawingItems(data, context);
  const pictures = !descendants(data, "a:blip").next().done;
  if (items.length === 0 || pictures) {
    context.reading.losses.add("drawing", { page: context.page, detail: "SmartArt" });
  }
  return arrange(items);
}
