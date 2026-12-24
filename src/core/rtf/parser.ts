/** Walks the tokens once, keeping the open groups on a stack. */
import { codePageOf, decodeBytes, type Glyphs, symbolText } from "./charsets.ts";
import type { RtfContext } from "./context.ts";
import { type Destination, Group, PLAIN_CHARS, SKIP } from "./group.ts";
import type { RtfTokenizer, TokenKind } from "./tokenizer.ts";

/** Deepest nesting with its own formatting, far past what writers make. */
const MAX_GROUPS = 1000;

/** The group of `\upr` that only holds the pre-Unicode copy. */
const PLAIN_COPY: Destination = { opens: () => false };

/** Words that stand for one character. */
const CHARACTERS: Readonly<Record<string, string>> = {
  tab: "\t",
  emdash: "\u2014",
  endash: "\u2013",
  emspace: "\u2003",
  enspace: "\u2002",
  qmspace: "\u2005",
  bullet: "\u2022",
  lquote: "\u2018",
  rquote: "\u2019",
  ldblquote: "\u201C",
  rdblquote: "\u201D",
  zwj: "\u200D",
  zwnj: "\u200C",
  zwbo: "\u200B",
  zwnbo: "\u2060",
  ltrmark: "\u200E",
  rtlmark: "\u200F",
};

/** Control symbols that stand for one character: nonbreaking space and hyphen. */
const SYMBOLS: Readonly<Record<string, string>> = { "~": "\u00A0", _: "\u2011" };

type StateWord = (group: Group, param: number | undefined, context: RtfContext) => void;

type Flag = "bold" | "italic" | "underline" | "strike" | "hidden" | "deleted";

const flag =
  (name: Flag): StateWord =>
  (group, param) => {
    group.editChars()[name] = param !== 0;
  };

const script =
  (superscript: boolean, subscript: boolean): StateWord =>
  (group) => {
    const chars = group.editChars();
    chars.superscript = superscript;
    chars.subscript = subscript;
    chars.shift = 0;
    chars.proportion = PLAIN_CHARS.proportion;
  };

const shift =
  (direction: 1 | -1): StateWord =>
  (group, param) => {
    group.editChars().shift = direction * Math.max(param ?? 6, 0);
  };

const codePage =
  (page: number): StateWord =>
  (_group, _param, context) => {
    context.codePage = page;
  };

/** Words that change formatting or document settings, wherever they stand. */
const STATE: Readonly<Record<string, StateWord>> = {
  b: flag("bold"),
  i: flag("italic"),
  ul: flag("underline"),
  uld: flag("underline"),
  uldash: flag("underline"),
  uldashd: flag("underline"),
  uldashdd: flag("underline"),
  uldb: flag("underline"),
  ulhair: flag("underline"),
  ulhwave: flag("underline"),
  ulldash: flag("underline"),
  ulth: flag("underline"),
  ulthd: flag("underline"),
  ulthdash: flag("underline"),
  ulthdashd: flag("underline"),
  ulthdashdd: flag("underline"),
  ulthldash: flag("underline"),
  ululdbwave: flag("underline"),
  ulw: flag("underline"),
  ulwave: flag("underline"),
  ulnone: (group) => {
    group.editChars().underline = false;
  },
  strike: flag("strike"),
  striked: flag("strike"),
  v: flag("hidden"),
  deleted: flag("deleted"),
  super: script(true, false),
  sub: script(false, true),
  nosupersub: script(false, false),
  /** `\up` and `\dn` move text by half points, 6 when they name none. */
  up: shift(1),
  dn: shift(-1),
  fs: (group, param) => {
    group.editChars().size = param ?? 24;
  },
  plain: (group, _param, context) => group.resetChars(context.defaultFont),
  f: (group, param) => {
    group.editChars().font = param;
  },
  cs: (group, param, context) => {
    const chars = group.editChars();
    chars.style = param;
    const style = param === undefined ? undefined : context.styles.character.get(param);
    if (style?.hidden) chars.hidden = true;
    if (style?.deleted) chars.deleted = true;
  },
  uc: (group, param) => {
    group.uc = Math.max(param ?? 1, 0);
  },
  pard: (group) => group.resetParagraph(),
  s: (group, param) => {
    group.editParagraph().style = param;
  },
  outlinelevel: (group, param) => {
    group.editParagraph().outline = param;
  },
  intbl: (group) => {
    group.editParagraph().intbl = true;
  },
  itap: (group, param) => {
    group.editParagraph().itap = param;
  },
  ls: (group, param) => {
    group.editParagraph().ls = param;
  },
  ilvl: (group, param) => {
    group.editParagraph().ilvl = param ?? 0;
  },
  pagebb: (group, param) => {
    group.editParagraph().pagebb = param !== 0;
  },
  deff: (group, param, context) => {
    context.defaultFont = param;
    group.editChars().font = param;
  },
  ansi: codePage(1252),
  mac: codePage(10000),
  pc: codePage(437),
  pca: codePage(850),
  ansicpg: (_group, param, context) => {
    if (param !== undefined && param > 0) context.codePage = param;
  },
};

/** Text bytes waiting to be decoded, so a double-byte character split in two is read whole. */
class Pending {
  #bytes = new Uint8Array(256);
  #length = 0;

  get empty(): boolean {
    return this.#length === 0;
  }

  append(bytes: Uint8Array): void {
    this.#reserve(bytes.length);
    this.#bytes.set(bytes, this.#length);
    this.#length += bytes.length;
  }

  push(byte: number): void {
    this.#reserve(1);
    this.#bytes[this.#length++] = byte;
  }

  take(): Uint8Array {
    /** A view of the buffer, decoded before the next bytes arrive. */
    const bytes = this.#bytes.subarray(0, this.#length);
    this.#length = 0;
    return bytes;
  }

  #reserve(more: number): void {
    if (this.#length + more <= this.#bytes.length) return;
    const grown = new Uint8Array(Math.max(this.#bytes.length * 2, this.#length + more));
    grown.set(this.#bytes.subarray(0, this.#length));
    this.#bytes = grown;
  }
}

export class RtfParser {
  readonly #context: RtfContext;
  readonly #tokens: RtfTokenizer;
  readonly #stack: Group[];
  readonly #pending = new Pending();
  #group: Group;
  /** Characters a `\u` still has to skip. */
  #skip = 0;
  /** A high surrogate from `\u` waiting for its low half. */
  #surrogate = 0;
  #starred = false;
  /** Groups past the nesting limit, which share the formatting of the last one kept. */
  #overflow = 0;
  #damaged = false;
  #closed = false;
  /** Where the last `\par` of the file starts, looked for once. */
  #lastParagraph: number | undefined;

  /**
   * @param context - What the file shares
   * @param tokens - Tokenizer past the opening brace of the file
   * @param body - Destination of the text
   */
  constructor(context: RtfContext, tokens: RtfTokenizer, body: Destination) {
    this.#context = context;
    this.#tokens = tokens;
    this.#group = new Group(body);
    this.#stack = [this.#group];
  }

  /**
   * Reads the file and closes what it leaves open.
   * @returns {boolean} Whether the file is damaged
   */
  run(): boolean {
    for (let kind = this.#tokens.next(); kind !== "end"; kind = this.#tokens.next()) {
      if (!this.#token(kind)) break;
    }
    this.#flush();
    const damaged = this.#damaged || !this.#closed || this.#tokens.cut;
    while (this.#stack.length > 0) this.#leave();
    return damaged;
  }

  #token(kind: TokenKind): boolean {
    switch (kind) {
      case "text":
        this.#text();
        break;
      case "hex":
        this.#hex();
        break;
      case "word":
        this.#word();
        break;
      case "symbol":
        this.#symbol();
        break;
      case "bin":
        this.#binary();
        break;
      default:
        return this.#brace(kind === "open");
    }
    return true;
  }

  #brace(open: boolean): boolean {
    this.#flush();
    this.#skip = 0;
    this.#starred = false;
    if (open) this.#enter();
    else if (this.#overflow > 0) this.#overflow--;
    else if (this.#stack.length > 1) this.#leave();
    else return this.#rootClosed();
    return true;
  }

  #enter(): void {
    this.#closed = false;
    if (this.#stack.length >= MAX_GROUPS) {
      this.#overflow++;
      this.#damaged = true;
      this.#context.hold();
      return;
    }
    const parent = this.#group;
    this.#group = new Group(parent);
    this.#stack.push(this.#group);
    parent.dest.enter?.(this.#group);
  }

  #leave(): void {
    const group = this.#stack.pop()!;
    if (group.owned) for (let at = group.owned.length - 1; at >= 0; at--) group.owned[at]!(group);
    this.#group = this.#stack.at(-1) ?? group;
  }

  /**
   * The brace that closes the file. Anything after it but blanks is damage, and an extra brace in
   * the middle of the text is passed over.
   * @returns {boolean} Whether to read on
   */
  #rootClosed(): boolean {
    const { bytes, pos } = this.#tokens;
    this.#closed = true;
    let at = pos;
    while (at < bytes.length && [0, 0x09, 0x0a, 0x0d, 0x20].includes(bytes[at]!)) at++;
    if (at === bytes.length) return false;
    this.#damaged = true;
    this.#lastParagraph ??= lastParagraphIn(bytes);
    const more = this.#lastParagraph >= at;
    this.#closed = !more;
    return more;
  }

  #text(): void {
    const { bytes, end } = this.#tokens;
    let { start } = this.#tokens;
    const skipped = Math.min(this.#skip, end - start);
    this.#skip -= skipped;
    start += skipped;
    if (start === end) return;
    if (this.#group.dest.raw) this.#group.dest.raw(start, end, false);
    else this.#pending.append(bytes.subarray(start, end));
  }

  #hex(): void {
    if (this.#skip > 0) this.#skip--;
    else this.#pending.push(this.#tokens.start);
  }

  #binary(): void {
    if (this.#skip > 0) {
      this.#skip--;
      return;
    }
    this.#flush();
    this.#group.dest.raw?.(this.#tokens.start, this.#tokens.end, true);
  }

  #symbol(): void {
    if (this.#skip > 0) {
      this.#skip--;
      return;
    }
    const { name, start } = this.#tokens;
    if (name === "{" || name === "}" || name === "\\") {
      this.#pending.push(this.#tokens.bytes[start]!);
      return;
    }
    this.#flush();
    if (name === "*") this.#starred = true;
    else if (Object.hasOwn(SYMBOLS, name)) this.#emit(SYMBOLS[name]!);
  }

  #word(): void {
    if (this.#skip > 0) {
      this.#skip--;
      return;
    }
    this.#flush();
    const { name, param } = this.#tokens;
    const group = this.#group;
    if (this.#starred) this.#destination(group, name, param);
    else this.#control(group, name, param);
    if (group.dest === SKIP) this.#tokens.skipGroup();
  }

  #destination(group: Group, name: string, param: number | undefined): void {
    this.#starred = false;
    if (name === "ud" && group.unicode) group.dest = group.unicode;
    else if (!group.dest.opens(name, group, param)) group.dest = SKIP;
  }

  #control(group: Group, name: string, param: number | undefined): void {
    if (name === "u") this.#unicode(param ?? 0);
    else if (name === "upr") {
      group.unicode = group.dest;
      group.dest = PLAIN_COPY;
    } else if (Object.hasOwn(CHARACTERS, name)) this.#emit(CHARACTERS[name]!);
    else if (!group.dest.opens(name, group, param) && !group.dest.word?.(name, param, group)) {
      if (Object.hasOwn(STATE, name)) STATE[name]!(group, param, this.#context);
    }
  }

  #unicode(param: number): void {
    const code = param < 0 ? param + 0x10000 : param;
    this.#skip = this.#group.uc;
    if (code >= 0xd800 && code < 0xdc00) {
      if (this.#surrogate) this.#emit("");
      this.#surrogate = code;
    } else if (code >= 0xdc00 && code < 0xe000 && this.#surrogate) {
      const pair = String.fromCodePoint(this.#surrogate, code);
      this.#surrogate = 0;
      this.#emit(pair);
    } else this.#emit(this.#character(code));
  }

  #character(code: number): string {
    const glyphs = this.#glyphs();
    if (glyphs) return symbolText([code], glyphs);
    const scalar = code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return scalar ? String.fromCodePoint(code) : "\uFFFD";
  }

  #glyphs(): Glyphs | undefined {
    const { font } = this.#group.chars;
    return font === undefined ? undefined : this.#context.fonts.get(font)?.glyphs;
  }

  #emit(text: string): void {
    const whole = this.#surrogate ? `\uFFFD${text}` : text;
    this.#surrogate = 0;
    this.#group.dest.text?.(whole, this.#group);
  }

  #flush(): void {
    if (this.#pending.empty) return;
    const bytes = this.#pending.take();
    if (!this.#group.dest.text) return;
    const glyphs = this.#glyphs();
    if (glyphs) {
      this.#emit(symbolText(bytes, glyphs));
      return;
    }
    const { font } = this.#group.chars;
    const info = font === undefined ? undefined : this.#context.fonts.get(font);
    this.#emit(decodeBytes(bytes, codePageOf(info, this.#context.codePage)));
  }
}

function lastParagraphIn(bytes: Uint8Array): number {
  for (let at = bytes.lastIndexOf(0x5c); at >= 0; at = bytes.lastIndexOf(0x5c, at - 1)) {
    if (bytes[at + 1] === 0x70 && bytes[at + 2] === 0x61 && bytes[at + 3] === 0x72) return at;
    if (at === 0) break;
  }
  return -1;
}
