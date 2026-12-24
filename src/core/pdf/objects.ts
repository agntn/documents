/** The values a PDF is made of. */

/** `/Name`. */
export class PdfName {
  readonly value: string;

  constructor(value: string) {
    this.value = value;
  }
}

/** `12 0 R`, a pointer to another object. */
export class PdfRef {
  readonly number: number;
  readonly generation: number;

  constructor(number: number, generation: number) {
    this.number = number;
    this.generation = generation;
  }
}

/** A string, one character per byte. What the bytes mean depends on where it stands. */
export class PdfString {
  readonly raw: string;

  constructor(raw: string) {
    this.raw = raw;
  }
}

/** Bytes with a dictionary in front, still packed. */
export class PdfStream {
  readonly dict: PdfDict;
  readonly raw: Uint8Array;
  /** The object it sits in, which goes into its decryption key. */
  readonly ref: PdfRef | undefined;

  constructor(dict: PdfDict, raw: Uint8Array, ref?: PdfRef) {
    this.dict = dict;
    this.raw = raw;
    this.ref = ref;
  }
}

/** A bare word: an operator in a page, `endobj` and the like in the file. */
export class PdfKeyword {
  readonly value: string;

  constructor(value: string) {
    this.value = value;
  }
}

/** Wrapped, because lint knows the bare map only by its own name, not by this one. */
export type PdfDict = Readonly<ReadonlyMap<string, PdfValue>>;

export type PdfValue =
  | null
  | boolean
  | number
  | PdfName
  | PdfRef
  | PdfString
  | PdfStream
  | PdfDict
  | readonly PdfValue[];

export const EMPTY_DICT: PdfDict = new Map();

/**
 * Reads a string meant for people: UTF-16 or UTF-8 with a mark, else PDFDocEncoding.
 * @param raw - One character per byte
 * @returns {string} The text, without the language codes a UTF-16 string may carry
 */
export function textString(raw: string): string {
  const bytes = Uint8Array.from(raw, (character) => character.codePointAt(0)!);
  if (raw.startsWith("\u00FE\u00FF")) return withoutLanguage(decode("utf-16be", bytes, 2));
  if (raw.startsWith("\u00FF\u00FE")) return withoutLanguage(decode("utf-16le", bytes, 2));
  if (raw.startsWith("\u00EF\u00BB\u00BF")) return decode("utf-8", bytes, 3);
  return Array.from(raw, (character) => DOC_ENCODING[character] ?? character).join("");
}

function decode(label: string, bytes: Uint8Array, skip: number): string {
  return new TextDecoder(label).decode(bytes.subarray(skip));
}

function withoutLanguage(text: string): string {
  return text.replaceAll(/(\p{Cc})[a-zA-Z]{2,4}\1/gu, (run, mark: string) =>
    mark === "\u001B" ? "" : run,
  );
}

/** Where PDFDocEncoding differs from Latin-1. */
const DOC_ENCODING: Readonly<Record<string, string>> = {
  "\u0018": "\u02D8",
  "\u0019": "\u02C7",
  "\u001A": "\u02C6",
  "\u001B": "\u02D9",
  "\u001C": "\u02DD",
  "\u001D": "\u02DB",
  "\u001E": "\u02DA",
  "\u001F": "\u02DC",
  "\u0080": "\u2022",
  "\u0081": "\u2020",
  "\u0082": "\u2021",
  "\u0083": "\u2026",
  "\u0084": "\u2014",
  "\u0085": "\u2013",
  "\u0086": "\u0192",
  "\u0087": "\u2044",
  "\u0088": "\u2039",
  "\u0089": "\u203A",
  "\u008A": "\u2212",
  "\u008B": "\u2030",
  "\u008C": "\u201E",
  "\u008D": "\u201C",
  "\u008E": "\u201D",
  "\u008F": "\u2018",
  "\u0090": "\u2019",
  "\u0091": "\u201A",
  "\u0092": "\u2122",
  "\u0093": "\uFB01",
  "\u0094": "\uFB02",
  "\u0095": "\u0141",
  "\u0096": "\u0152",
  "\u0097": "\u0160",
  "\u0098": "\u0178",
  "\u0099": "\u017D",
  "\u009A": "\u0131",
  "\u009B": "\u0142",
  "\u009C": "\u0153",
  "\u009D": "\u0161",
  "\u009E": "\u017E",
  "\u00A0": "\u20AC",
};
