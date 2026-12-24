/** Finds the character set of a page or a book chapter the way browsers do. */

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
 * Turns the bytes of a page into text: by byte order mark, by the encoding it declares, as UTF-8
 * when that reads cleanly, else as windows-1252.
 * @param bytes - The file
 * @returns {Decoded} The text and how much didn't decode
 */
export function decodeHtml(bytes: Uint8Array): Decoded {
  const mark = BOMS.find(([start]) => start.every((byte, at) => bytes[at] === byte))?.[1];
  const decoder = decoderFor(mark ?? declared(bytes));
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
    return new TextDecoder(label);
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

function declared(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("windows-1252")
    .decode(bytes.subarray(0, PRESCAN))
    .replaceAll(/<!--[\s\S]*?(?:-->|$)/gu, " ");
  const xml = /^\s*<\?xml[^>]{0,200}?\sencoding\s*=\s*["']([\w.:-]{1,40})["']/iu.exec(head)?.[1];
  const label = (xml ?? metaCharset(head))?.toLowerCase();
  if (label === undefined) return undefined;
  if (label.startsWith("utf-16")) return "utf-8";
  return label === "x-user-defined" ? "windows-1252" : label;
}

function metaCharset(head: string): string | undefined {
  for (const [meta] of head.matchAll(/<meta\b[^>]{0,1000}>/giu)) {
    const found = /charset\s*=\s*["']?\s*([\w.:-]{1,40})/iu.exec(meta)?.[1];
    if (found !== undefined) return found;
  }
  return undefined;
}
