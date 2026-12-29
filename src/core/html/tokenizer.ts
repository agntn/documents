/**
 * Splits markup into tags and text the way browsers do, forgiving whatever is broken. Every scan
 * moves forward only, so hostile input takes linear time.
 */
import { html } from "@agntn/encodings/html";
import type { XmlAttributes } from "../xml.ts";

/** Elements whose content is text, with whether references count in it. */
export const RAW: Readonly<Record<string, boolean>> = {
  script: false,
  style: false,
  xmp: false,
  iframe: false,
  noembed: false,
  noframes: false,
  plaintext: false,
  textarea: true,
  title: true,
};

/** The parts of a tag, each matched where the tokenizer stands. */
const PARTS = {
  /** Up to white space, a slash or the end of the tag. */
  tagName: /[^\t\n\f\r />]*/uy,
  /** White space and stray slashes between attributes. */
  gap: /[\t\n\f\r /]*/uy,
  /** An attribute name may start with `=`, as browsers read it. */
  attributeName: /[^\t\n\f\r />][^\t\n\f\r />=]*/uy,
  spaces: /[\t\n\f\r ]*/uy,
  unquoted: /[^\t\n\f\r >]*/uy,
  /** A declaration up to its end or its internal subset. */
  declaration: /<![^>[]*/uy,
};
const TEXT_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });
export const NO_ATTRIBUTES: XmlAttributes = Object.freeze(
  Object.create(null) as Record<string, string>,
);

/**
 * Reads character references as browsers read them in text.
 * @param text - Characters with references
 * @returns {string} What they stand for
 */
export function decodeReferences(text: string): string {
  return text.includes("&") ? TEXT_DECODER.decode(html.decode(text)) : text;
}

function decodeValue(raw: string): string {
  if (!raw.includes("&")) return raw;
  return decodeReferences(raw.replaceAll(/&(?=[A-Za-z][A-Za-z0-9]{0,31}=)/gu, "&amp;"));
}

function clean(text: string): string {
  const lines = text.includes("\r") ? text.replaceAll(/\r\n?/gu, "\n") : text;
  return lines.includes("\u0000") ? lines.replaceAll("\u0000", "") : lines;
}

function startsMarkup(source: string, at: number): boolean {
  return /^[A-Za-z/!?]/u.test(source.charAt(at + 1));
}

/** Walks markup token by token. `next` moves on, the fields say where it stands. */
export class HtmlTokenizer {
  /** What the last `next` found. */
  kind: "open" | "close" | "text" = "text";
  /** Lowercase name of the tag, prefix and all. */
  name = "";
  attributes: XmlAttributes = NO_ATTRIBUTES;
  /** Characters of a text token. */
  text = "";
  /** Whether a start tag closed itself with `/>`. */
  selfClosing = false;
  /** Attributes met so far, each of them memory the tree keeps. */
  attributeCount = 0;
  /** Whether something was cut off or never closed. */
  damaged = false;
  /** Set while inside `svg` or `math`, where CDATA counts. */
  foreign = false;
  readonly #source: string;
  readonly #xhtml: boolean;
  #at = 0;
  /** Quote characters that never close again, so no scan looks for them twice. */
  readonly #unclosed = new Set<string>();

  /**
   * @param source - The markup
   * @param xhtml - Whether to read it as XHTML
   */
  constructor(source: string, xhtml: boolean) {
    this.#source = source;
    this.#xhtml = xhtml;
  }

  /**
   * How much of the source has been read.
   * @returns {number} Characters
   */
  get read(): number {
    return this.#at;
  }

  /**
   * Moves to the next tag or text.
   * @returns {boolean} False at the end
   */
  next(): boolean {
    const source = this.#source;
    while (this.#at < source.length) {
      if (source[this.#at] !== "<" || !startsMarkup(source, this.#at)) return this.#characters();
      if (this.#markup()) return true;
    }
    return false;
  }

  /**
   * Reads up to the end tag of an element whose content isn't markup, such as `script`.
   * @param name - Name of the element
   * @param references - Whether references count, as in `title`
   * @returns {string} The content
   */
  raw(name: string, references: boolean): string {
    const end = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "giu");
    end.lastIndex = this.#at;
    const found = name === "plaintext" ? null : end.exec(this.#source);
    if (!found && name !== "plaintext") this.damaged = true;
    const content = clean(this.#source.slice(this.#at, found?.index));
    this.#at = found ? found.index : this.#source.length;
    return references ? decodeReferences(content) : content;
  }

  #characters(): boolean {
    const source = this.#source;
    let end = source.indexOf("<", this.#at + 1);
    while (end !== -1 && !startsMarkup(source, end)) end = source.indexOf("<", end + 1);
    const stop = end === -1 ? source.length : end;
    this.kind = "text";
    this.text = decodeReferences(clean(source.slice(this.#at, stop)));
    this.#at = stop;
    return true;
  }

  /**
   * Reads what a `<` starts.
   * @returns {boolean} Whether it is a token, not a comment or a declaration
   */
  #markup(): boolean {
    const second = this.#source[this.#at + 1]!;
    if (second === "/") return this.#endTag();
    if (second === "!") return this.#declaration();
    if (second === "?") return this.#past(this.#xhtml ? "?>" : ">");
    return this.#startTag();
  }

  #past(end: string): false {
    const found = this.#source.indexOf(end, this.#at);
    if (found === -1) this.damaged = true;
    this.#at = found === -1 ? this.#source.length : found + end.length;
    return false;
  }

  #declaration(): boolean {
    if (this.#source.startsWith("<!--", this.#at)) return this.#comment();
    if (this.#source.startsWith("<![CDATA[", this.#at) && (this.#xhtml || this.foreign)) {
      return this.#cdata();
    }
    this.#match("declaration");
    const subset = this.#xhtml && this.#source[this.#at] === "[";
    return this.#past(subset ? "]>" : ">");
  }

  #comment(): false {
    const start = this.#at + 4;
    if (this.#source[start] === ">" || this.#source.startsWith("->", start)) return this.#past(">");
    const end = /--!?>/gu;
    end.lastIndex = start;
    const found = end.exec(this.#source);
    if (!found) this.damaged = true;
    this.#at = found ? end.lastIndex : this.#source.length;
    return false;
  }

  #cdata(): boolean {
    const start = this.#at + 9;
    const end = this.#source.indexOf("]]>", start);
    this.#past("]]>");
    this.kind = "text";
    this.text = clean(this.#source.slice(start, end === -1 ? undefined : end));
    return true;
  }

  #match(part: keyof typeof PARTS): string {
    const pattern = PARTS[part];
    pattern.lastIndex = this.#at;
    const found = pattern.exec(this.#source)?.[0] ?? "";
    this.#at += found.length;
    return found;
  }

  #endTag(): boolean {
    const first = this.#source.charAt(this.#at + 2);
    if (!/^[A-Za-z]/u.test(first)) return this.#past(">");
    this.#at += 2;
    const name = this.#match("tagName").toLowerCase();
    if (!this.#attributes()) return false;
    this.kind = "close";
    this.name = name;
    this.attributes = NO_ATTRIBUTES;
    return true;
  }

  #startTag(): boolean {
    this.#at++;
    const name = this.#match("tagName").toLowerCase();
    const attributes = this.#attributes();
    if (!attributes) return false;
    this.kind = "open";
    this.name = name;
    this.attributes = attributes;
    return true;
  }

  /**
   * Reads to the end of a tag.
   * @returns {XmlAttributes | undefined} The attributes, or nothing when the file ends first
   */
  #attributes(): XmlAttributes | undefined {
    let attributes: Record<string, string> | undefined;
    for (;;) {
      const gap = this.#match("gap");
      if (this.#source[this.#at] === ">") {
        this.#at++;
        this.selfClosing = gap.endsWith("/");
        return attributes ?? NO_ATTRIBUTES;
      }
      if (this.#at >= this.#source.length) {
        this.damaged = true;
        return undefined;
      }
      attributes ??= Object.create(null) as Record<string, string>;
      const [name, value] = this.#attribute();
      if (name in attributes) continue;
      attributes[name] = value;
      this.attributeCount++;
    }
  }

  #attribute(): readonly [string, string] {
    const name = this.#match("attributeName").toLowerCase();
    this.#match("spaces");
    let value = "";
    if (this.#source[this.#at] === "=") {
      this.#at++;
      this.#match("spaces");
      value = this.#value();
    }
    return [name, value];
  }

  #value(): string {
    const quote = this.#source[this.#at];
    if (quote !== '"' && quote !== "'") return decodeValue(clean(this.#match("unquoted")));
    const end = this.#unclosed.has(quote) ? -1 : this.#source.indexOf(quote, this.#at + 1);
    if (end === -1) {
      this.#unclosed.add(quote);
      this.damaged = true;
      return decodeValue(clean(this.#match("unquoted")));
    }
    const value = this.#source.slice(this.#at + 1, end);
    this.#at = end + 1;
    return decodeValue(clean(value));
  }
}
