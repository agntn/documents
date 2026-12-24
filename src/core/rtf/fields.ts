/** Word fields: what `\fldinst` asks for and what to do with `\fldrslt`. */
import { symbolCharacter, symbolFont } from "../symbols.ts";
import { outsideHref } from "../walk.ts";
import { decodeBytes } from "./charsets.ts";
import type { Flow } from "./flow.ts";
import { type Destination, type Group, SKIP } from "./group.ts";
import { Capture } from "./info.ts";

export interface Instruction {
  /** Uppercase field name, such as `HYPERLINK`. */
  readonly name: string;
  readonly args: readonly string[];
  /** Switches without their backslash, with the argument of those that take one. */
  readonly switches: ReadonlyMap<string, string>;
}

/** Longest instruction read, past what Word accepts. */
const MAX_INSTRUCTION = 8192;

/** Switches of `HYPERLINK` and `SYMBOL` that are followed by a value. */
const VALUED: Readonly<Record<string, true>> = { l: true, o: true, t: true, f: true, s: true };

function unquoted(token: string): string {
  const inner = token.startsWith('"') ? token.slice(1, -1) : token;
  return inner.replaceAll(/\\(.)/gu, "$1");
}

export function parseInstruction(text: string): Instruction {
  const tokens = text.slice(0, MAX_INSTRUCTION).match(/"(?:\\.|[^"\\])*"|[^\s"]+/gu) ?? [];
  const args: string[] = [];
  const switches = new Map<string, string>();
  for (let at = 1; at < tokens.length; at++) {
    const token = tokens[at]!;
    if (!/^\\[a-z@*#!]/iu.test(token)) {
      args.push(unquoted(token));
      continue;
    }
    const name = token.slice(1).toLowerCase();
    switches.set(name, Object.hasOwn(VALUED, name) ? unquoted(tokens[++at] ?? "") : "");
  }
  return { name: (tokens[0] ?? "").toUpperCase(), args, switches };
}

/** The `\formfield` settings of a check box or drop-down. */
class FormField implements Destination {
  result: number | undefined;
  fallback = 0;
  readonly items: string[] = [];
  readonly #flow: Flow;

  constructor(flow: Flow) {
    this.#flow = flow;
  }

  opens(word: string, group: Group): boolean {
    if (word !== "ffl") return false;
    group.become(
      new Capture((text) => {
        this.items.push(text);
        this.#flow.context.hold();
      }),
    );
    return true;
  }

  word(word: string, param: number | undefined): boolean {
    if (word === "ffres") this.result = param;
    else if (word === "ffdefres") this.fallback = param ?? 0;
    else return false;
    return true;
  }

  get value(): number {
    return this.result === undefined || this.result === 25 ? this.fallback : this.result;
  }
}

class InstructionText extends Capture {
  readonly #form: FormField;

  constructor(done: (text: string) => void, form: FormField) {
    super(done);
    this.#form = form;
  }

  override opens(word: string, group: Group): boolean {
    if (word !== "formfield") return false;
    group.become(this.#form);
    return true;
  }
}

function symbolOf({ args, switches }: Instruction): string {
  const code = Number(args[0]);
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return "\uFFFD";
  const font = switches.get("f") ?? "";
  if (symbolFont(font)) return symbolCharacter(font, code) ?? "\uFFFD";
  if (code > 0xff || switches.has("u")) return String.fromCodePoint(code);
  return decodeBytes(Uint8Array.of(code), 1252);
}

function computed(instruction: Instruction, form: FormField): string | undefined {
  if (instruction.name === "SYMBOL") return symbolOf(instruction);
  if (instruction.name === "FORMCHECKBOX") return form.value === 1 ? "\u2612" : "\u2610";
  return instruction.name === "FORMDROPDOWN" ? (form.items[form.value] ?? "") : undefined;
}

const PAGE_FIELDS: Readonly<Record<string, true>> = {
  PAGE: true,
  NUMPAGES: true,
  SECTIONPAGES: true,
};

export class FieldDestination implements Destination {
  readonly #body: Destination;
  readonly #flow: Flow;
  readonly #form: FormField;
  /** Parsed once, however many results follow. */
  #instruction = parseInstruction("");

  constructor(body: Destination, flow: Flow) {
    this.#body = body;
    this.#flow = flow;
    this.#form = new FormField(flow);
  }

  opens(word: string, group: Group): boolean {
    if (word === "fldinst") {
      group.become(
        new InstructionText((text) => (this.#instruction = parseInstruction(text)), this.#form),
      );
    } else if (word === "fldrslt") this.#result(group, this.#instruction);
    else return false;
    return true;
  }

  close(group: Group): void {
    const instruction = this.#instruction;
    const shown = computed(instruction, this.#form);
    if (shown !== undefined) this.#flow.text(shown, group);
    if (instruction.name === "EQ") this.#lose("equation");
  }

  #lose(kind: "equation" | "contents" | "internal-link"): void {
    const page = this.#flow.page;
    this.#flow.context.reading.losses.add(kind, page === undefined ? {} : { page });
  }

  #result(group: Group, instruction: Instruction): void {
    const { name } = instruction;
    group.dest = this.#body;
    if (name === "HYPERLINK") this.#link(group, instruction);
    else if (name === "TOC") this.#contents(group);
    else if (Object.hasOwn(PAGE_FIELDS, name)) this.#pageNumber(group);
    else if (computed(instruction, this.#form) !== undefined) group.dest = SKIP;
  }

  #link(group: Group, { args, switches }: Instruction): void {
    const anchor = switches.get("l");
    const url = args[0];
    const href = url === undefined ? undefined : anchor ? `${url}#${anchor}` : url;
    const target = outsideHref(href);
    if (target === undefined) {
      this.#lose("internal-link");
      return;
    }
    if (this.#flow.openLink(target)) group.atClose(() => this.#flow.closeLink());
  }

  #contents(group: Group): void {
    this.#lose("contents");
    this.#flow.mute(true);
    group.atClose(() => this.#flow.mute(false));
  }

  #pageNumber(group: Group): void {
    this.#flow.numberField(true);
    group.atClose(() => this.#flow.numberField(false));
  }
}
