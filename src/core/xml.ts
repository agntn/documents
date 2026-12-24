/**
 * XML as office files and books use it. A pull reader walks the text once, and `element` turns the
 * part a caller wants into a tree, so a sheet with a million rows never sits in memory whole.
 * A DTD is skipped, not read: no entity expands but the five of XML itself.
 */
import type { Budget } from "./bytes.ts";
import { MalformedError } from "./errors.ts";

export type XmlAttributes = Readonly<Record<string, string>>;

export interface XmlElement {
  /** Local name under the prefix this package gives the namespace, such as `w:p`. */
  readonly name: string;
  readonly attributes: XmlAttributes;
  readonly children: readonly XmlNode[];
}

export type XmlNode = XmlElement | string;

/** Namespace URI to the prefix the code matches on, whatever prefix the file picked. */
export type XmlPrefixes = Readonly<Record<string, string>>;

/** Deepest nesting a file may have. Office files stay under a hundred. */
const MAX_DEPTH = 1000;
/** Elements between two looks at the budget. */
const CHARGE_EVERY = 4096;
/** Attributes one tag may have. The busiest Office files stay under a hundred. */
const MAX_ATTRIBUTES = 10_000;
/** Attributes and texts that take the memory of one element. */
const PER_ELEMENT = 4;

const NO_ATTRIBUTES: XmlAttributes = Object.freeze(Object.create(null) as Record<string, string>);
const NAME = /[^\s/>=]+/uy;
const ATTRIBUTE = /\s*([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/uy;
const ENTITY = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|amp|lt|gt|quot|apos);/gu;
const NAMED: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

/**
 * Turns a numeric reference into its character.
 * @param code - Code point as the file gives it
 * @returns {string} The character, or U+FFFD for one that can't exist
 */
export function characterOf(code: number): string {
  const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
  return String.fromCodePoint(valid ? code : 0xfffd);
}

function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replaceAll(ENTITY, (entity) => {
    const named = NAMED[entity];
    if (named !== undefined) return named;
    const digits = entity.slice(2, -1);
    return characterOf(Number(/^x/iu.test(digits) ? `0${digits}` : digits));
  });
}

/**
 * Turns tabs and line ends of an attribute into spaces, as XML reads them.
 * @param raw - What stands between the quotes
 * @returns {string} The value
 */
function attributeValue(raw: string): string {
  const flat = /[\t\n\r]/u.test(raw) ? raw.replaceAll(/[\t\n\r]/gu, " ") : raw;
  return decodeEntities(flat);
}

/** Byte order marks and what they announce. */
const MARKS: readonly (readonly [readonly number[], string])[] = [
  [[0xef, 0xbb, 0xbf], "utf-8"],
  [[0xff, 0xfe], "utf-16le"],
  [[0xfe, 0xff], "utf-16be"],
  [[0x3c, 0x00], "utf-16le"],
  [[0x00, 0x3c], "utf-16be"],
];

/**
 * Decodes markup by its byte order mark, then by the encoding it names, then as UTF-8.
 * @param bytes - The file
 * @param declared - Finds the encoding name in the start of the file
 * @returns {string} The text
 */
export function decodeMarkup(
  bytes: Uint8Array,
  declared: (head: string) => string | undefined,
): string {
  const mark = MARKS.find(([start]) => start.every((byte, at) => bytes[at] === byte))?.[1];
  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, 1024));
  const label = mark ?? declared(head) ?? "utf-8";
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function xmlEncoding(head: string): string | undefined {
  return /^[^<]*<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)["']/iu.exec(head)?.[1];
}

/** Walks a document token by token. `next` moves on, the fields say where it stands. */
export class XmlReader {
  /** What the last `next` found. */
  kind: "open" | "close" | "text" = "text";
  /** Name of the element that opens or closes. */
  name = "";
  attributes: XmlAttributes = NO_ATTRIBUTES;
  /** Characters of a text token. */
  text = "";
  /** Whether the markup broke somewhere, so the end may be missing. */
  damaged = false;
  readonly #source: string;
  readonly #prefixes: XmlPrefixes;
  readonly #open: { raw: string; name: string; scope: Scope }[] = [];
  #scope: Scope = new Scope(new Map([["xml", "xml"]]));
  #at = 0;
  /** Set after a self-closing tag, whose close comes next. */
  #closing = false;
  /** Texts and attributes read, for the memory charge. */
  #small = 0;

  /**
   * @param source - The document, as bytes or as text
   * @param prefixes - Namespaces the caller knows
   */
  constructor(source: Uint8Array | string, prefixes: XmlPrefixes = {}) {
    this.#source = typeof source === "string" ? source : decodeMarkup(source, xmlEncoding);
    this.#prefixes = prefixes;
  }

  /**
   * How many elements are open, the one just opened included.
   * @returns {number} Zero outside the root
   */
  get depth(): number {
    return this.#open.length;
  }

  /**
   * Moves to the next tag or text.
   * @returns {boolean} False at the end
   * @throws {MalformedError} When elements nest too deep to be a real document
   */
  next(): boolean {
    if (this.#closing) {
      this.#closing = false;
      return this.#close();
    }
    while (this.#at < this.#source.length) {
      if (this.#source[this.#at] === "<" ? this.#markup() : this.#characters()) return true;
    }
    if (this.#open.length === 0) return false;
    this.damaged = true;
    return this.#close();
  }

  /**
   * Moves to the next element with a name, at any depth.
   * @param name - Name with its prefix
   * @returns {boolean} False when there is none left
   */
  seek(name: string): boolean {
    while (this.next()) if (this.kind === "open" && this.name === name) return true;
    return false;
  }

  /**
   * Reads the element that just opened as a tree and leaves the reader on its end.
   * @param budget - Pays for a tree that stays in memory
   * @returns {XmlElement} The element with everything inside
   * @throws {LimitError} When the tree takes more than the budget has left
   */
  element(budget?: Budget): XmlElement {
    const root = { name: this.name, attributes: this.attributes, children: [] as XmlNode[] };
    const stack = [root];
    const start = this.#at;
    this.#small = 0;
    let [built, next, charged] = [1, CHARGE_EVERY, 0];
    while (stack.length > 0 && this.next()) {
      const top = stack.at(-1)!;
      if (this.kind === "text") top.children.push(this.text);
      else if (this.kind === "close") stack.pop();
      else {
        const child = { name: this.name, attributes: this.attributes, children: [] as XmlNode[] };
        top.children.push(child);
        stack.push(child);
        built++;
      }
      const objects = built + Math.floor(this.#small / PER_ELEMENT);
      if (objects < next) continue;
      charged = budget?.hold(objects, this.#at - start, charged) ?? 0;
      next = objects + CHARGE_EVERY;
    }
    return root;
  }

  /** Passes over the element that just opened. */
  skip(): void {
    const outside = this.#open.length - 1;
    while (this.#open.length > outside && this.next());
  }

  #close(): boolean {
    const closed = this.#open.pop()!;
    this.kind = "close";
    this.name = closed.name;
    this.attributes = NO_ATTRIBUTES;
    this.#scope = closed.scope;
    return true;
  }

  #characters(): boolean {
    const end = this.#source.indexOf("<", this.#at);
    const raw = this.#source.slice(this.#at, end === -1 ? undefined : end);
    this.#at += raw.length;
    if (this.#open.length === 0) return false;
    this.kind = "text";
    this.text = decodeEntities(raw.includes("\r") ? raw.replaceAll(/\r\n?/gu, "\n") : raw);
    this.#small++;
    return true;
  }

  /**
   * Reads what a `<` starts.
   * @returns {boolean} Whether it is a token, not a comment or a declaration
   */
  #markup(): boolean {
    const source = this.#source;
    const second = source[this.#at + 1];
    if (second === "/") return this.#endTag();
    if (second === "?") return this.#past("?>");
    if (second !== "!") return this.#startTag();
    if (source.startsWith("<!--", this.#at)) return this.#past("-->");
    if (source.startsWith("<![CDATA[", this.#at)) return this.#cdata();
    return this.#doctype();
  }

  #past(end: string): false {
    const found = this.#source.indexOf(end, this.#at);
    if (found === -1) this.damaged = true;
    this.#at = found === -1 ? this.#source.length : found + end.length;
    return false;
  }

  #cdata(): boolean {
    const start = this.#at + 9;
    const end = this.#source.indexOf("]]>", start);
    this.#past("]]>");
    if (this.#open.length === 0) return false;
    this.kind = "text";
    this.text = this.#source.slice(start, end === -1 ? undefined : end);
    return true;
  }

  /**
   * Passes over a DTD with everything declared in it. It stands in front of the root, a `<!`
   * further in is damage.
   * @returns {false} It is no token
   */
  #doctype(): false {
    const end = this.#source.indexOf(">", this.#at);
    const subset = this.#source.slice(this.#at, Math.max(end, this.#at)).indexOf("[");
    if (subset === -1 || this.#open.length > 0) return this.#past(">");
    const parts = /["'\]]|<!--/gu;
    parts.lastIndex = this.#at + subset + 1;
    let part = parts.exec(this.#source);
    while (part && part[0] !== "]") {
      const close = part[0] === "<!--" ? "-->" : part[0];
      const found = this.#source.indexOf(close, parts.lastIndex);
      if (found === -1) break;
      parts.lastIndex = found + close.length;
      part = parts.exec(this.#source);
    }
    this.#at = part?.[0] === "]" ? parts.lastIndex : this.#source.length;
    return this.#past(">");
  }

  #endTag(): boolean {
    NAME.lastIndex = this.#at + 2;
    const raw = NAME.exec(this.#source)?.[0] ?? "";
    this.#past(">");
    if (this.#open.at(-1)?.raw === raw) return this.#close();
    this.damaged = true;
    if (!this.#open.some((open) => open.raw === raw)) return false;
    this.#at = this.#source.lastIndexOf("</", this.#at - 1);
    return this.#close();
  }

  #startTag(): boolean {
    NAME.lastIndex = this.#at + 1;
    const raw = NAME.exec(this.#source)?.[0];
    if (raw === undefined || !/^[\p{L}_:]/u.test(raw)) return this.#strayBracket();
    if (this.#open.length >= MAX_DEPTH) {
      throw new MalformedError(`elements nest deeper than ${MAX_DEPTH}`);
    }
    this.#at = NAME.lastIndex;
    const outer = this.#scope;
    const attributes = this.#readAttributes();
    this.kind = "open";
    this.name = this.#scope.resolve(raw);
    this.attributes = attributes;
    this.#open.push({ raw, name: this.name, scope: outer });
    return true;
  }

  /**
   * Takes a `<` that starts no tag as a character.
   * @returns {boolean} Whether it is a token
   */
  #strayBracket(): boolean {
    this.damaged = true;
    this.#at++;
    if (this.#open.length === 0) return false;
    this.kind = "text";
    this.text = "<";
    return true;
  }

  /**
   * Reads up to the end of a start tag. Namespace declarations change the scope.
   * @returns {XmlAttributes} The attributes that are no declarations
   */
  #readAttributes(): XmlAttributes {
    const found: [string, string][] = [];
    const declared: [string, string][] = [];
    for (;;) {
      ATTRIBUTE.lastIndex = this.#at;
      const match = ATTRIBUTE.exec(this.#source);
      if (!match) break;
      this.#at = ATTRIBUTE.lastIndex;
      const name = match[1]!;
      const pair: [string, string] = [name, attributeValue(match[2]!.slice(1, -1))];
      (/^xmlns(?::|$)/u.test(name) ? declared : found).push(pair);
      if (found.length + declared.length > MAX_ATTRIBUTES) {
        throw new MalformedError(`a tag has more than ${MAX_ATTRIBUTES} attributes`);
      }
    }
    this.#small += found.length + declared.length;
    this.#endStartTag();
    if (declared.length > 0) this.#declare(declared);
    if (found.length === 0) return NO_ATTRIBUTES;
    const attributes = Object.create(null) as Record<string, string>;
    for (const [name, value] of found) {
      attributes[name.includes(":") ? this.#scope.resolve(name) : name] = value;
    }
    return attributes;
  }

  #endStartTag(): void {
    const start = this.#at;
    this.#past(">");
    const rest = this.#source.slice(start, this.#at);
    this.#closing = rest.endsWith("/>");
    if (!/^\s*\/?>$/u.test(rest)) this.damaged = true;
  }

  #declare(declared: readonly (readonly [string, string])[]): void {
    const own = new Map<string, string>();
    for (const [name, uri] of declared) {
      const prefix = name.slice(6);
      own.set(prefix, Object.hasOwn(this.#prefixes, uri) ? this.#prefixes[uri]! : prefix);
    }
    this.#scope = this.#scope.with(own);
  }
}

/** Prefixes in force, with the names already resolved under them. */
class Scope {
  readonly #own: ReadonlyMap<string, string>;
  readonly #outer: Scope | undefined;
  readonly #names = new Map<string, string>();

  constructor(own: ReadonlyMap<string, string>, outer?: Scope) {
    this.#own = own;
    this.#outer = outer;
  }

  with(own: ReadonlyMap<string, string>): Scope {
    const isNews = [...own].some(([prefix, known]) => this.#prefix(prefix) !== known);
    return isNews ? new Scope(own, this) : this;
  }

  #prefix(prefix: string): string | undefined {
    const own = this.#own.get(prefix);
    return own === undefined && this.#outer ? this.#outer.#prefix(prefix) : own;
  }

  resolve(raw: string): string {
    const seen = this.#names.get(raw);
    if (seen !== undefined) return seen;
    const colon = raw.indexOf(":");
    const prefix = colon === -1 ? "" : raw.slice(0, colon);
    const known = this.#prefix(prefix) ?? prefix;
    const name = known === "" ? raw.slice(colon + 1) : `${known}:${raw.slice(colon + 1)}`;
    this.#names.set(raw, name);
    return name;
  }
}

/**
 * Reads a whole document as a tree.
 * @param source - The document
 * @param prefixes - Namespaces the caller knows
 * @param budget - Pays for the tree
 * @returns {XmlElement | undefined} The root, or nothing when there is no element
 */
export function parseXml(
  source: Uint8Array | string,
  prefixes: XmlPrefixes = {},
  budget?: Budget,
): XmlElement | undefined {
  const reader = new XmlReader(source, prefixes);
  while (reader.next()) if (reader.kind === "open") return reader.element(budget);
  return undefined;
}

/**
 * Lists the elements directly inside another.
 * @param parent - The outer element
 * @param name - Only those with this name
 * @returns {XmlElement[]} In document order
 */
export function elements(parent: XmlElement | undefined, name?: string): XmlElement[] {
  if (!parent) return [];
  return parent.children.filter(
    (node): node is XmlElement =>
      typeof node !== "string" && (name === undefined || node.name === name),
  );
}

/**
 * Follows a path of names from one element down.
 * @param parent - Where to start
 * @param names - One name per step
 * @returns {XmlElement | undefined} The first element at the end of the path
 */
export function child(
  parent: XmlElement | undefined,
  ...names: readonly string[]
): XmlElement | undefined {
  let at = parent;
  for (const name of names) {
    at = at?.children.find(
      (node): node is XmlElement => typeof node !== "string" && node.name === name,
    );
  }
  return at;
}

/**
 * Walks the elements with a name inside another, at any depth. None of them lies in another one, or
 * the text of nested ones would be taken once per level.
 * @param parent - The outer element
 * @param name - Name with its prefix
 * @yields {XmlElement} In document order
 */
export function* descendants(
  parent: XmlElement | undefined,
  name: string,
): Generator<XmlElement, void> {
  const waiting = elements(parent).toReversed();
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    if (next.name === name) yield next;
    else for (const inside of elements(next).toReversed()) waiting.push(inside);
  }
}

/**
 * Joins the characters inside an element, at any depth.
 * @param node - The element
 * @returns {string} Its text
 */
export function textOf(node: XmlNode | undefined): string {
  if (node === undefined) return "";
  return typeof node === "string" ? node : node.children.map(textOf).join("");
}
