/** Turns `ul`, `ol` and their relatives into lists, numbered as a browser numbers them. */
import type { ListItem } from "../model.ts";
import type { XmlElement, XmlNode } from "../xml.ts";
import type { Converter, Spot } from "./convert.ts";
import type { Flow } from "./line.ts";
import { declarations, inLayout, type Style, styled } from "./style.ts";

/** How deep a check box may sit inside the first element of a task. */
const CHECKBOX_REACH = 4;
/** Numbers past this are no numbers a list needs. */
const MAX_NUMBER = 1_000_000_000;

const STYLE_TYPES: Readonly<Record<string, string>> = {
  "lower-alpha": "a",
  "lower-latin": "a",
  "upper-alpha": "A",
  "upper-latin": "A",
  "lower-roman": "i",
  "upper-roman": "I",
  decimal: "1",
};

const ROMAN: readonly (readonly [number, string])[] = [
  [1000, "m"],
  [900, "cm"],
  [500, "d"],
  [400, "cd"],
  [100, "c"],
  [90, "xc"],
  [50, "l"],
  [40, "xl"],
  [10, "x"],
  [9, "ix"],
  [5, "v"],
  [4, "iv"],
  [1, "i"],
];

function roman(number: number): string {
  let left = number;
  let text = "";
  for (const [value, letters] of ROMAN) {
    for (; left >= value; left -= value) text += letters;
  }
  return text;
}

function letters(number: number): string {
  let left = number;
  let text = "";
  for (; left > 0; left = Math.floor((left - 1) / 26)) {
    text = String.fromCodePoint(97 + ((left - 1) % 26)) + text;
  }
  return text;
}

function marker(number: number, type: string): string | undefined {
  if (number < 1) return undefined;
  if (type === "a" || type === "A") {
    const text = letters(number);
    return type === "A" ? text.toUpperCase() : text;
  }
  if ((type !== "i" && type !== "I") || number >= 4000) return undefined;
  return type === "I" ? roman(number).toUpperCase() : roman(number);
}

function typeOf(element: XmlElement, inherited: string): string {
  const css = declarations(element).get("list-style-type") ?? "";
  if (Object.hasOwn(STYLE_TYPES, css)) return STYLE_TYPES[css]!;
  return element.attributes["type"] ?? inherited;
}

function integer(value: string | undefined): number | undefined {
  const number = Number.parseInt(value ?? "", 10);
  return Number.isNaN(number) ? undefined : Math.max(-MAX_NUMBER, Math.min(MAX_NUMBER, number));
}

/** The content of one item, its `li` element when it has one. */
interface Entry {
  readonly element?: XmlElement;
  readonly nodes: readonly XmlNode[];
  readonly counterOnly?: boolean;
}

function entries(converter: Converter, element: XmlElement): Entry[] {
  const found: { element?: XmlElement; nodes: XmlNode[]; counterOnly?: boolean }[] = [];
  for (const node of element.children) {
    if (typeof node !== "string" && node.name === "li") {
      if (converter.shown(node)) found.push({ element: node, nodes: [...node.children] });
      else if (inLayout(node, declarations(node))) {
        found.push({ element: node, nodes: [], counterOnly: true });
      }
    } else if (typeof node !== "string" || node.trim() !== "") {
      const last = found.at(-1);
      if (last) last.nodes.push(node);
      else found.push({ nodes: [node] });
    }
  }
  return found;
}

function checkbox(nodes: readonly XmlNode[], depth = 0): XmlElement | undefined {
  const first = nodes.find((node) => typeof node !== "string" || node.trim() !== "");
  if (first === undefined || typeof first === "string" || depth > CHECKBOX_REACH) return undefined;
  if (first.name === "input") {
    return first.attributes["type"]?.toLowerCase() === "checkbox" ? first : undefined;
  }
  return /^(?:p|label|span|div)$/u.test(first.name)
    ? checkbox(first.children, depth + 1)
    : undefined;
}

function isWrapper({ element, nodes }: Entry): boolean {
  return (
    !element && nodes.every((node) => typeof node !== "string" && /^(?:ol|ul)$/u.test(node.name))
  );
}

/** A list in the making, split where the numbering jumps. */
class Items {
  readonly #flow: Flow;
  readonly #ordered: boolean;
  #items: ListItem[] = [];
  #start = 1;
  #next = 1;

  constructor(flow: Flow, ordered: boolean) {
    this.#flow = flow;
    this.#ordered = ordered;
  }

  add(item: ListItem, number: number): void {
    if (
      this.#ordered &&
      this.#items.length > 0 &&
      number !== this.#next &&
      item.label === undefined
    ) {
      this.close();
    }
    if (this.#items.length === 0) this.#start = number;
    this.#items.push(item);
    this.#next = number + 1;
  }

  walkSiblings(converter: Converter, entry: Entry, spot: Spot): void {
    if (entry.nodes.length === 0) return;
    this.close();
    converter.walk(entry.nodes, spot);
  }

  close(): void {
    if (this.#items.length === 0) return;
    const start = this.#ordered && this.#start !== 1 ? { start: this.#start } : {};
    this.#flow.add({ type: "list", ordered: this.#ordered, ...start, items: this.#items });
    this.#items = [];
  }
}

/** How a list counts. */
interface Numbering {
  readonly ordered: boolean;
  readonly type: string;
  readonly reversed: boolean;
}

function labelOf(numbering: Numbering, entry: Entry, number: number): string | undefined {
  if (!numbering.ordered) return undefined;
  const type = entry.element ? typeOf(entry.element, numbering.type) : numbering.type;
  const text = marker(number, type) ?? (numbering.reversed ? `${number}` : undefined);
  return text === undefined ? undefined : `${text}.`;
}

function itemOf(converter: Converter, entry: Entry, style: Style): ListItem | undefined {
  if (entry.nodes.length === 0) return undefined;
  const box = checkbox(entry.nodes);
  if (box) converter.take(box);
  const inner = entry.element ? styled(entry.element, declarations(entry.element), style) : style;
  const blocks = converter.blocks(entry.nodes, inner);
  if (!box && blocks.length === 0) return undefined;
  return box ? { blocks, checked: box.attributes["checked"] !== undefined } : { blocks };
}

function numberingOf(element: XmlElement): Numbering {
  const css = declarations(element).get("list-style-type");
  return {
    ordered: element.name === "ol" && css !== "none",
    type: typeOf(element, "1"),
    reversed: element.attributes["reversed"] !== undefined,
  };
}

function firstNumber(element: XmlElement, { reversed }: Numbering, rows: readonly Entry[]): number {
  const start = integer(element.attributes["start"]);
  if (start !== undefined) return start;
  return reversed ? rows.reduce((count, row) => count + (row.element ? 1 : 0), 0) : 1;
}

export function list(converter: Converter, element: XmlElement, spot: Spot): void {
  const { flow, style } = spot;
  const numbering = numberingOf(element);
  flow.end();
  const rows = entries(converter, element);
  let next = firstNumber(element, numbering, rows);
  const items = new Items(flow, numbering.ordered);
  for (const entry of rows) {
    if (isWrapper(entry)) {
      items.walkSiblings(converter, entry, spot);
      continue;
    }
    const number = integer(entry.element?.attributes["value"]) ?? next;
    next = number + (numbering.reversed ? -1 : 1);
    if (entry.counterOnly) {
      items.walkSiblings(converter, entry, spot);
      continue;
    }
    const item = itemOf(converter, entry, style);
    if (!item) continue;
    const label = labelOf(numbering, entry, number);
    items.add(label === undefined ? item : { ...item, label }, number);
  }
  items.close();
}
