/** Finds the character set of a page or a book chapter the way browsers do. */
import { descendants, type XmlAttributes } from "../xml.ts";
import { parseHtml } from "./parse.ts";

/** How far into a file a `<meta charset>` counts. */
const PRESCAN = 4096;

const BOMS: readonly (readonly [readonly number[], string])[] = [
  [[0xef, 0xbb, 0xbf], "utf-8"],
  [[0xff, 0xfe], "utf-16le"],
  [[0xfe, 0xff], "utf-16be"],
];

export interface Decoded {
  readonly text: string;
  /** Characters that had no meaning in the declared character set. */
  readonly replaced: number;
}

/**
 * Recognizes standalone XHTML when no media type came with the page.
 * @param text - The page or its opening bytes as text
 * @returns {boolean} Whether to honor self-closing tags
 */
export function isXhtml(text: string): boolean {
  const head = text.slice(0, 1024);
  return (
    /^\s*<\?xml\s/u.test(head) ||
    /\sxmlns\s*=\s*["']http:\/\/www\.w3\.org\/1999\/xhtml["']/u.test(head)
  );
}

/**
 * Turns the bytes of a page into text: by byte order mark, by the encoding it declares, as UTF-8
 * when that reads cleanly, else as windows-1252.
 * @param bytes - The file
 * @param xhtml - Whether the book declares this chapter as XHTML
 * @returns {Decoded} The text and how much didn't decode
 */
export function decodeHtml(bytes: Uint8Array, xhtml?: boolean): Decoded {
  const mark = BOMS.find(([start]) => start.every((byte, at) => bytes[at] === byte))?.[1];
  const decoder = mark === undefined ? declared(bytes, xhtml) : new TextDecoder(mark);
  if (!decoder) return sniffed(bytes);
  const text = decoder.decode(bytes);
  return { text, replaced: countReplaced(text) };
}

function countReplaced(text: string): number {
  let count = 0;
  for (let at = text.indexOf("\uFFFD"); at !== -1; at = text.indexOf("\uFFFD", at + 1)) count++;
  return count;
}

function decoderFor(label: string | undefined): InstanceType<typeof TextDecoder> | undefined {
  if (label === undefined) return undefined;
  try {
    const name = label.trim().toLowerCase();
    if (name === "x-user-defined") return new TextDecoder("windows-1252");
    const decoder = new TextDecoder(name);
    return decoder.encoding.startsWith("utf-16") ? new TextDecoder("utf-8") : decoder;
  } catch {
    return undefined;
  }
}

function sniffed(bytes: Uint8Array): Decoded {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), replaced: 0 };
  } catch {
    return { text: new TextDecoder("windows-1252").decode(bytes), replaced: 0 };
  }
}

function declared(
  bytes: Uint8Array,
  xhtml?: boolean,
): InstanceType<typeof TextDecoder> | undefined {
  const head = new TextDecoder("windows-1252").decode(bytes.subarray(0, PRESCAN));
  const xml = /^\s*<\?xml[^>]{0,200}?\sencoding\s*=\s*["']([\w.:-]{1,40})["']/iu.exec(head)?.[1];
  const decoder = decoderFor(xml);
  if (decoder || !/<meta[\t\n\f\r /]/iu.test(head)) return decoder;
  const { root } = parseHtml(head, { xhtml: xhtml ?? isXhtml(head) });
  for (const meta of descendants(root, "meta")) {
    const found = decoderFor(metaCharset(meta.attributes));
    if (found) return found;
  }
  return undefined;
}

function metaCharset(attributes: XmlAttributes): string | undefined {
  if (attributes["charset"] !== undefined) return attributes["charset"];
  if (attributes["http-equiv"]?.toLowerCase() !== "content-type") return undefined;
  return /(?:^|;)\s*charset\s*=\s*["']?\s*([\w.:-]+)/iu.exec(attributes["content"] ?? "")?.[1];
}
