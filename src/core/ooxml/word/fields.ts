/** Word fields: the instruction stays hidden, the result shows, a few kinds mean more. */
import type { LossKind } from "../../model.ts";
import { symbolCharacter, symbolFont } from "../../symbols.ts";
import { outsideHref } from "../../walk.ts";
import { child, elements, type XmlElement } from "../../xml.ts";
import type { LinkTarget } from "./line.ts";
import { onOff } from "./styles.ts";

/** What a field is for. */
export type FieldKind = "link" | "contents" | "page" | "keep";

/** What a field without a result shows, which Word works out from the instruction. */
export interface Shown {
  readonly text?: string;
  readonly lost?: LossKind;
  /** Whether it would have printed a page number. */
  readonly pageNumber?: boolean;
}

interface Frame {
  instruction: string;
  /** Past the separator, where the result is. */
  result: boolean;
  kind: FieldKind;
  link?: LinkTarget;
  /** A form field whose value replaces its result. */
  readonly replaced: boolean;
}

/** `HYPERLINK` switches that take an argument of their own. */
const SWITCHES = new Set(["\\l", "\\o", "\\t"]);

/** What a field name stands for, anything else keeps its result. */
const KINDS: Readonly<Record<string, FieldKind>> = {
  TOC: "contents",
  PAGE: "page",
  NUMPAGES: "page",
  SECTIONPAGES: "page",
  HYPERLINK: "link",
  REF: "link",
  PAGEREF: "link",
  NOTEREF: "link",
};

function closingQuote(text: string, from: number): number {
  const special = /["\\]/gu;
  special.lastIndex = from;
  for (let found = special.exec(text); found; found = special.exec(text)) {
    if (found[0] === '"') return found.index;
    special.lastIndex = found.index + 2;
  }
  return text.length;
}

function argumentsOf(instruction: string): string[] {
  const found: string[] = [];
  const next = /"|[^\s"]+/gu;
  for (let token = next.exec(instruction); token; token = next.exec(instruction)) {
    if (token[0] !== '"') {
      found.push(token[0]);
      continue;
    }
    const end = closingQuote(instruction, next.lastIndex);
    found.push(instruction.slice(next.lastIndex, end).replaceAll(/\\([\s\S])/gu, "$1"));
    next.lastIndex = end + 1;
  }
  return found;
}

/**
 * Turns the code of a `w:sym` or a `SYMBOL` field into its character.
 * @param font - Font the code is in
 * @param code - The code, a byte of a symbol font or a Unicode value
 * @returns {string | undefined} Nothing when it stands for no character
 */
export function characterOf(font: string, code: number): string | undefined {
  if (symbolFont(font)) return symbolCharacter(font, code);
  const usable = code >= 0x20 && code <= 0x10ffff && (code < 0xd800 || code > 0xf8ff);
  return usable ? String.fromCodePoint(code) : undefined;
}

function fieldSymbol(args: readonly string[]): Shown {
  const fontAt = args.indexOf("\\f");
  const font = fontAt === -1 ? "" : (args[fontAt + 1] ?? "");
  const code = Number(args[0]);
  const ansi = !symbolFont(font) && !args.includes("\\u") && code >= 0x80 && code < 0xa0;
  const found = ansi
    ? new TextDecoder("windows-1252").decode(Uint8Array.of(code))
    : characterOf(font, code);
  return found === undefined ? { text: "\uFFFD", lost: "unmapped-text" } : { text: found };
}

/** Fields that mark a place or set a value and never show anything. */
const SILENT = new Set("XE TC TA RD SET ASK PRIVATE ADDIN ADVANCE".split(" "));

function macroButton(instruction: string): Shown | undefined {
  const before = /^\s*\S+\s+\S+\s+/u.exec(instruction)?.[0];
  return before === undefined ? undefined : { text: instruction.slice(before.length).trim() };
}

function unseparated(instruction: string): Shown | undefined {
  const [word = "", ...args] = argumentsOf(instruction);
  const name = word.toUpperCase();
  if (name === "" || SILENT.has(name)) return undefined;
  if (name === "SYMBOL") return fieldSymbol(args);
  if (name === "EQ") return { lost: "equation" };
  if (name === "MACROBUTTON") return macroButton(instruction);
  const kind = Object.hasOwn(KINDS, name) ? KINDS[name]! : "keep";
  if (kind === "contents") return { lost: "contents" };
  return { lost: "formula", pageNumber: kind === "page" };
}

function hyperlinkTarget(args: readonly string[]): string {
  const anchorAt = args.indexOf("\\l");
  const anchor = anchorAt === -1 ? undefined : args[anchorAt + 1];
  const url = args.find((arg, at) => !arg.startsWith("\\") && !SWITCHES.has(args[at - 1] ?? ""));
  return anchor === undefined ? (url ?? "#") : `${url ?? ""}#${anchor}`;
}

function read(instruction: string): { kind: FieldKind; link?: LinkTarget } {
  const [word = "", ...args] = argumentsOf(instruction);
  const name = word.toUpperCase();
  const kind = Object.hasOwn(KINDS, name) ? KINDS[name]! : "keep";
  if (kind !== "link") return { kind };
  const href = name === "HYPERLINK" ? outsideHref(hyperlinkTarget(args)) : undefined;
  return { kind, link: { href } };
}

function boxGlyph(box: XmlElement): string {
  const checked = onOff(child(box, "w:checked")) ?? onOff(child(box, "w:default"));
  return checked === true ? "☒" : "☐";
}

/**
 * Reads what a form field in `w:ffData` shows.
 * @param data - `w:ffData` of the field's first character
 * @returns {string | undefined} A box or the selected entry, nothing for a text field
 */
export function formValue(data: XmlElement | undefined): string | undefined {
  const box = child(data, "w:checkBox");
  if (box) return boxGlyph(box);
  const list = child(data, "w:ddList");
  if (!list) return undefined;
  const picked = child(list, "w:result") ?? child(list, "w:default");
  const at = Number(picked?.attributes["w:val"] ?? 0);
  return elements(list, "w:listEntry")[at]?.attributes["w:val"] ?? "";
}

/** Deepest nesting followed. Word stops at 20. */
const MAX_DEPTH = 50;

/** The fields open at one point of a story, outermost first. */
export class Fields {
  readonly #frames: Frame[] = [];
  /** Fields opened past the depth followed, which only need to close again. */
  #beyond = 0;

  /**
   * Opens a field.
   * @param replaced - Whether something else stands for its result
   */
  begin(replaced = false): void {
    if (this.#frames.length >= MAX_DEPTH) this.#beyond++;
    else this.#frames.push({ instruction: "", result: false, kind: "keep", replaced });
  }

  /**
   * Adds instruction text to the innermost field still reading one.
   * @param text - Part of the instruction
   */
  instruct(text: string): void {
    const frame = this.#frames.at(-1);
    if (this.#beyond === 0 && frame && !frame.result) frame.instruction += text;
  }

  /**
   * Ends the instruction of the innermost field.
   * @returns {FieldKind | undefined} What the field turns out to be
   */
  separate(): FieldKind | undefined {
    const frame = this.#frames.at(-1);
    if (this.#beyond > 0 || !frame || frame.result) return undefined;
    frame.result = true;
    const { kind, link } = read(frame.instruction);
    frame.kind = kind;
    if (link) frame.link = link;
    return kind;
  }

  /**
   * Closes the innermost field.
   * @returns {Shown | undefined} What it shows when it never had a result
   */
  end(): Shown | undefined {
    if (this.#beyond > 0) {
      this.#beyond--;
      return undefined;
    }
    const frame = this.#frames.pop();
    if (!frame || frame.result || frame.replaced) return undefined;
    return unseparated(frame.instruction);
  }

  /**
   * Whether text here stays out: instructions, a table of contents, a replaced form result.
   * @returns {boolean} True when nothing shows
   */
  get hidden(): boolean {
    return this.#frames.some(
      (frame) => !frame.result || frame.kind === "contents" || frame.replaced,
    );
  }

  /**
   * The link the innermost linking field makes.
   * @returns {LinkTarget | undefined} Nothing outside such a field
   */
  get link(): LinkTarget | undefined {
    return this.#frames.findLast((frame) => frame.link !== undefined)?.link;
  }

  /**
   * Whether this is the printed number of a page.
   * @returns {boolean} True inside `PAGE` and the like
   */
  get pageNumber(): boolean {
    return this.#frames.some((frame) => frame.kind === "page");
  }
}

/**
 * Finds the field starts that also end, so a broken field can't hide the rest of a document.
 * @param root - A whole part
 * @returns {Set<XmlElement>} The `w:fldChar` elements that open a complete field
 */
export function completeFields(root: XmlElement): Set<XmlElement> {
  const open: XmlElement[] = [];
  const complete = new Set<XmlElement>();
  const waiting = [root];
  for (let node = waiting.pop(); node; node = waiting.pop()) {
    const type = node.name === "w:fldChar" ? node.attributes["w:fldCharType"] : undefined;
    if (type === "begin") open.push(node);
    const start = type === "end" ? open.pop() : undefined;
    if (start) complete.add(start);
    if (node.name === "w:del" || node.name === "w:moveFrom") continue;
    const inner = elements(node);
    for (let at = inner.length - 1; at >= 0; at--) waiting.push(inner[at]!);
  }
  return complete;
}
