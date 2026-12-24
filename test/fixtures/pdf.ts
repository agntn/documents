/* Builds small PDF files for the tests: objects, streams, the cross-reference and pages. */
import { deflateSync } from "node:zlib";
import { type Block, type Document, type ReadOptions, toMarkdown } from "../../src/index.ts";
import { read } from "../../src/pdf.ts";

/* What one object holds: the text of a dictionary or array, or a stream already put together. */
export type Body = string | Uint8Array;

/* Objects by their number. */
export type Objects = Readonly<Record<number, Body>>;

export function latin1(value: string): Uint8Array {
  return Uint8Array.from(value, (character) => character.codePointAt(0)!);
}

export function join(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const bytesOf = (body: Body): Uint8Array => (typeof body === "string" ? latin1(body) : body);

/* A stream object: its dictionary entries, and the data as it sits in the file. */
export function stream(data: Body, entries = ""): Uint8Array {
  const raw = bytesOf(data);
  return join([
    latin1(`<< /Length ${raw.length} ${entries} >>\nstream\n`),
    raw,
    latin1("\nendstream"),
  ]);
}

export function flate(data: Body, entries = ""): Uint8Array {
  return stream(deflateSync(bytesOf(data)), `/Filter /FlateDecode ${entries}`);
}

interface Written {
  readonly parts: Uint8Array[];
  readonly offsets: Map<number, number>;
  readonly length: number;
}

function writeObjects(objects: Objects): Written {
  const parts = [latin1("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n")];
  const offsets = new Map<number, number>();
  let length = parts[0]!.length;
  for (const [number, body] of Object.entries(objects)) {
    const part = join([latin1(`${number} 0 obj\n`), bytesOf(body), latin1("\nendobj\n")]);
    offsets.set(Number(number), length);
    parts.push(part);
    length += part.length;
  }
  return { parts, offsets, length };
}

/* The file with a classic cross-reference table. */
export function pdf(objects: Objects, trailer = "/Root 1 0 R"): Uint8Array {
  const { parts, offsets, length } = writeObjects(objects);
  const size = Math.max(...offsets.keys()) + 1;
  const rows = Array.from({ length: size }, (_, number) => {
    const offset = offsets.get(number);
    if (offset === undefined) return "0000000000 65535 f \n";
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const tail = `xref\n0 ${size}\n${rows.join("")}trailer\n<< /Size ${size} ${trailer} >>\n`;
  return join([...parts, latin1(`${tail}startxref\n${length}\n%%EOF\n`)]);
}

/*
 * The file as PDF 1.5 writes it: plain objects packed into an object stream, and a
 * cross-reference stream instead of a table.
 */
export function packedPdf(objects: Objects, trailer = "/Root 1 0 R"): Uint8Array {
  const all = Object.entries(objects).map(([number, body]) => [Number(number), body] as const);
  const packed = all.filter(([, body]) => typeof body === "string");
  const last = Math.max(...all.map(([number]) => number));
  const [container, table] = [last + 1, last + 2];
  let position = 0;
  const index = packed.map(([number, body]) => {
    const entry = `${number} ${position} `;
    position += String(body).length + 1;
    return entry;
  });
  const head = index.join("");
  const content = head + packed.map(([, body]) => `${String(body)}\n`).join("");
  const plain = Object.fromEntries(all.filter(([, body]) => typeof body !== "string"));
  const holder = flate(content, `/Type /ObjStm /N ${packed.length} /First ${head.length}`);
  const { parts, offsets, length } = writeObjects({ ...plain, [container]: holder });
  offsets.set(table, length);
  const rows = new Uint8Array((table + 1) * 7);
  const view = new DataView(rows.buffer);
  /* An entry is its type, an offset or the container, and the place in the container. */
  const put = (number: number, [type, second, third]: readonly [number, number, number]): void => {
    view.setUint8(number * 7, type);
    view.setUint32(number * 7 + 1, second);
    view.setUint16(number * 7 + 5, third);
  };
  for (const [number, offset] of offsets) put(number, [1, offset, 0]);
  for (const [at, [number]] of packed.entries()) put(number, [2, container, at]);
  const xref = flate(rows, `/Type /XRef /Size ${table + 1} /W [1 4 2] ${trailer}`);
  return join([
    ...parts,
    latin1(`${table} 0 obj\n`),
    xref,
    latin1(`\nendobj\nstartxref\n${length}\n%%EOF\n`),
  ]);
}

export interface PageSpec {
  readonly content?: string;
  /* More entries of the font dictionary, such as `/T1 10 0 R`, or false for a page without one. */
  readonly fonts?: string | false;
  /* More entries of the resource dictionary, such as `/XObject << ... >>`. */
  readonly resources?: string;
  /* More entries of the page dictionary, such as `/Annots [20 0 R]`. */
  readonly entries?: string;
}

export interface BookSpec {
  /* Objects 10 to 99, for whatever the pages or the catalog refer to. */
  readonly objects?: Objects;
  /* More entries of the catalog. */
  readonly catalog?: string;
  /* More entries of the trailer. */
  readonly trailer?: string;
}

/* The object number of a page, counted from 1. Its content stream is the next one. */
export const pageNumber = (page: number): number => 98 + 2 * page;

const FONTS = ["Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Courier"];

/* A page object and its content stream, under the numbers from `number` on. */
function pageObjects(page: string | PageSpec, number: number): Objects {
  const spec = typeof page === "string" ? { content: page } : page;
  const { content = "", fonts = "", resources = "", entries = "" } = spec;
  const font =
    fonts === false ? "" : `/Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R ${fonts} >>`;
  return {
    [number]:
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${number + 1} 0 R ` +
      `/Resources << ${font} ${resources} >> ${entries} >>`,
    [number + 1]: stream(content),
  };
}

/*
 * The objects of a document: catalog 1, page tree 2, the fonts /F1 regular, /F2 bold, /F3 italic
 * and /F4 monospaced at 3 to 6, then the pages.
 */
export function objectsOf(pages: readonly (string | PageSpec)[], spec: BookSpec = {}): Objects {
  const kids = pages.map((_, at) => `${pageNumber(at + 1)} 0 R`).join(" ");
  const objects: Record<number, Body> = {
    1: `<< /Type /Catalog /Pages 2 0 R ${spec.catalog ?? ""} >>`,
    2: `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    ...spec.objects,
  };
  for (const [at, name] of FONTS.entries()) {
    objects[at + 3] =
      `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`;
  }
  for (const [at, page] of pages.entries()) {
    Object.assign(objects, pageObjects(page, pageNumber(at + 1)));
  }
  return objects;
}

export function book(pages: readonly (string | PageSpec)[], spec: BookSpec = {}): Uint8Array {
  return pdf(objectsOf(pages, spec), `/Root 1 0 R ${spec.trailer ?? ""}`);
}

export interface Look {
  readonly size?: number;
  /* Name of a font resource. */
  readonly font?: string;
}

/* One run of text whose baseline starts at a point, in points from the lower left corner. */
export function write(value: string, [x, y]: readonly [number, number], look: Look = {}): string {
  const { size = 12, font = "F1" } = look;
  const escaped = value.replaceAll(/[()\\]|[^ -~]/g, (character) => {
    if ("()\\".includes(character)) return `\\${character}`;
    return `\\${character.codePointAt(0)!.toString(8).padStart(3, "0")}`;
  });
  return `BT /${font} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${escaped}) Tj ET\n`;
}

/* Lines below each other, 1.2 times the size apart. */
export function lines(
  values: readonly string[],
  [x, y]: readonly [number, number],
  look: Look = {},
): string {
  const step = (look.size ?? 12) * 1.2;
  return values.map((value, at) => write(value, [x, y - at * step], look)).join("");
}

export function ascii85(data: Uint8Array): Uint8Array {
  let out = "";
  for (let at = 0; at < data.length; at += 4) {
    const group = data.subarray(at, at + 4);
    let value = 0;
    for (let index = 0; index < 4; index++) value = value * 256 + (group[index] ?? 0);
    if (value === 0 && group.length === 4) {
      out += "z";
      continue;
    }
    const digits = Array.from({ length: 5 }, (_, index) =>
      String.fromCodePoint(33 + (Math.floor(value / 85 ** (4 - index)) % 85)),
    );
    out += digits.slice(0, group.length + 1).join("");
  }
  return latin1(`${out}~>`);
}

export function asciiHex(data: Uint8Array): Uint8Array {
  return latin1(`${[...data].map((byte) => byte.toString(16).padStart(2, "0")).join(" ")}>`);
}

/* Repeats as runs, everything else as literals of one byte. */
export function runLength(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let at = 0; at < data.length;) {
    let count = 1;
    while (count < 128 && data[at + count] === data[at]) count++;
    out.push(count > 1 ? 257 - count : 0, data[at]!);
    at += count;
  }
  return Uint8Array.from([...out, 128]);
}

/* LZW as PDF reads it by default: codes grow one early, the table is cleared before 4096. */
export function lzw(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let [pending, held, width, next] = [0, 0, 9, 258];
  let table = new Map<string, number>();
  const emit = (code: number): void => {
    pending = (pending << width) | code;
    held += width;
    while (held >= 8) {
      held -= 8;
      out.push((pending >> held) & 255);
    }
    pending &= (1 << held) - 1;
  };
  const code = (word: string): number =>
    word.length === 1 ? word.codePointAt(0)! : table.get(word)!;
  emit(256);
  let word = "";
  for (const byte of data) {
    const grown = word + String.fromCodePoint(byte);
    if (word === "" || table.has(grown)) {
      word = grown;
      continue;
    }
    emit(code(word));
    table.set(grown, next++);
    word = String.fromCodePoint(byte);
    if (next === 1 << width && width < 12) width++;
    if (next === 4094) {
      emit(256);
      [width, next] = [9, 258];
      table = new Map();
    }
  }
  if (word !== "") emit(code(word));
  emit(257);
  if (held > 0) out.push((pending << (8 - held)) & 255);
  return Uint8Array.from(out);
}

function paeth(left: number, up: number, corner: number): number {
  const guess = left + up - corner;
  const [a, b, c] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)];
  if (a <= b && a <= c) return left;
  return b <= c ? up : corner;
}

/* The bytes left of, above and above left of one, zero outside the picture. */
export function neighbors(
  data: Uint8Array,
  at: number,
  { row, step }: { readonly row: number; readonly step: number },
): readonly [number, number, number] {
  const inside = at % row >= step;
  return [
    inside ? data[at - step]! : 0,
    data[at - row] ?? 0,
    inside ? (data[at - row - step] ?? 0) : 0,
  ];
}

/* What a PNG row filter predicts for one byte, by the number of the filter. */
export function predicted(filter: number, [left, up, corner]: readonly number[]): number {
  return [0, left!, up!, (left! + up!) >> 1, paeth(left!, up!, corner!)][filter]!;
}

/* Rows of one byte per pixel as predictor 15 stores them, each with another PNG filter. */
export function pngPredicted(data: Uint8Array, columns: number): Uint8Array {
  const out: number[] = [];
  for (let at = 0; at < data.length; at += columns) {
    const filter = (at / columns) % 5;
    out.push(filter);
    for (let x = 0; x < columns; x++) {
      const around = neighbors(data, at + x, { row: columns, step: 1 });
      out.push((data[at + x]! - predicted(filter, around)) & 255);
    }
  }
  return Uint8Array.from(out);
}

/*
 * One page saying "Secret meeting at noon", titled "Plan", encrypted by qpdf 12 with the user
 * password "user" and the owner password "owner". The last one has an empty user password.
 */
export const ENCRYPTED = {
  aes256:
    "JVBERi0xLjcKJb/3ov4KMSAwIG9iago8PCAvRXh0ZW5zaW9ucyA8PCAvQURCRSA8PCAvQmFzZVZlcnNpb24gLzEuNyAv" +
    "RXh0ZW5zaW9uTGV2ZWwgOCA+PiA+PiAvUGFnZXMgMyAwIFIgL1R5cGUgL0NhdGFsb2cgPj4KZW5kb2JqCjIgMCBvYmoK" +
    "PDwgL1RpdGxlIDw3OGVjYjRkNDUxZTU2OWY3MDhmNDZjOWFiYmQzOGYzOWY4OTdjZWIwYzk3MDc0NDY2Y2I1ZTI2NDll" +
    "Zjg3Mjg4PiA+PgplbmRvYmoKMyAwIG9iago8PCAvQ291bnQgMSAvS2lkcyBbIDQgMCBSIF0gL1R5cGUgL1BhZ2VzID4+" +
    "CmVuZG9iago0IDAgb2JqCjw8IC9Db250ZW50cyA1IDAgUiAvTWVkaWFCb3ggWyAwIDAgNjEyIDc5MiBdIC9QYXJlbnQg" +
    "MyAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNiAwIFIgL0YyIDcgMCBSIC9GMyA4IDAgUiAvRjQgOSAwIFIg" +
    "Pj4gPj4gL1R5cGUgL1BhZ2UgPj4KZW5kb2JqCjUgMCBvYmoKPDwgL0xlbmd0aCA5NiAvRmlsdGVyIC9GbGF0ZURlY29k" +
    "ZSA+PgpzdHJlYW0Kg8zvET0PCyi+hetFWAdp9PbFBcoebIj7R01JZ9zeLX6yxLCQdQVoDAwQLxzOUQo+RvlP0udWptgV" +
    "DF5my0zA0bfzLcnTxSaB6ITqUAP6M1HA5R79ktO+w8PSCWv4AVOwZW5kc3RyZWFtCmVuZG9iago2IDAgb2JqCjw8IC9C" +
    "YXNlRm9udCAvSGVsdmV0aWNhIC9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nIC9TdWJ0eXBlIC9UeXBlMSAvVHlwZSAv" +
    "Rm9udCA+PgplbmRvYmoKNyAwIG9iago8PCAvQmFzZUZvbnQgL0hlbHZldGljYS1Cb2xkIC9FbmNvZGluZyAvV2luQW5z" +
    "aUVuY29kaW5nIC9TdWJ0eXBlIC9UeXBlMSAvVHlwZSAvRm9udCA+PgplbmRvYmoKOCAwIG9iago8PCAvQmFzZUZvbnQg" +
    "L0hlbHZldGljYS1PYmxpcXVlIC9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nIC9TdWJ0eXBlIC9UeXBlMSAvVHlwZSAv" +
    "Rm9udCA+PgplbmRvYmoKOSAwIG9iago8PCAvQmFzZUZvbnQgL0NvdXJpZXIgL0VuY29kaW5nIC9XaW5BbnNpRW5jb2Rp" +
    "bmcgL1N1YnR5cGUgL1R5cGUxIC9UeXBlIC9Gb250ID4+CmVuZG9iagoxMCAwIG9iago8PCAvQ0YgPDwgL1N0ZENGIDw8" +
    "IC9BdXRoRXZlbnQgL0RvY09wZW4gL0NGTSAvQUVTVjMgL0xlbmd0aCAzMiA+PiA+PiAvRmlsdGVyIC9TdGFuZGFyZCAv" +
    "TGVuZ3RoIDI1NiAvTyA8NTNlNzczYmUyMmM0ZGZiYzE4Njk3Y2ViNmIyMjc1M2E0YzdkNjBmODY3NDFlNTc2Njc2MTZm" +
    "YmExNThmNTI1ZDZhNDYwMTEzMDQ4MmNjZjBlMTc0NDcxNGU4NWExMDY1PiAvT0UgPGU1N2U2OGY5NzUzMjEwODE0MjE3" +
    "YzEyOGMxNzFhY2ZmOTYxYjUxMjAwOWNhMmM5MDkyYmMwOTg1Mjk2Y2NjYzE+IC9QIC00IC9QZXJtcyA8ZmExNzU2MGFm" +
    "NWExZDhiNGFjODk0ZGQ5MTRjOTI1ZGQ+IC9SIDYgL1N0bUYgL1N0ZENGIC9TdHJGIC9TdGRDRiAvVSA8YWZiNmNmNzk4" +
    "N2M3MmIwYjY2YWVmMmVjYjI3MjMzMGE1N2Y3ZWI0Njc2ZmZmNGUzZTcxYjNkYzZjMTNjN2FmNmU1NTM5ZDEyZjhmOTIy" +
    "NjM5MTdhODk3NDJlN2E5YjJjPiAvVUUgPDE2NjMyMTBiY2U3MjNiYjE3Mzk4MzBkZDM1NDdhNmZhOTlhNTA0NTFjM2I4" +
    "ZjUzOThmZTNmOTI0MjI3NDg3ODU+IC9WIDUgPj4KZW5kb2JqCnhyZWYKMCAxMQowMDAwMDAwMDAwIDY1NTM1IGYgCjAw" +
    "MDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDEzMCAwMDAwMCBuIAowMDAwMDAwMjI1IDAwMDAwIG4gCjAwMDAwMDAyODQg" +
    "MDAwMDAgbiAKMDAwMDAwMDQ0MiAwMDAwMCBuIAowMDAwMDAwNjA4IDAwMDAwIG4gCjAwMDAwMDA3MDUgMDAwMDAgbiAK" +
    "MDAwMDAwMDgwNyAwMDAwMCBuIAowMDAwMDAwOTEyIDAwMDAwIG4gCjAwMDAwMDEwMDcgMDAwMDAgbiAKdHJhaWxlciA8" +
    "PCAvSW5mbyAyIDAgUiAvUm9vdCAxIDAgUiAvU2l6ZSAxMSAvSUQgWzwzMTQxNTkyNjUzNTg5NzkzMjM4NDYyNjQzMzgz" +
    "Mjc5NT48MzE0MTU5MjY1MzU4OTc5MzIzODQ2MjY0MzM4MzI3OTU+XSAvRW5jcnlwdCAxMCAwIFIgPj4Kc3RhcnR4cmVm" +
    "CjE1NTUKJSVFT0YK",
  aes128:
    "JVBERi0xLjcKJb/3ov4KMSAwIG9iago8PCAvUGFnZXMgMyAwIFIgL1R5cGUgL0NhdGFsb2cgPj4KZW5kb2JqCjIgMCBv" +
    "YmoKPDwgL1RpdGxlIDxjNjRjNTFiOThhMjgxMDQxYjU1MDY3ZjRkOGU5ZmRmNjgyNDg4ZjBkYWMyYTQ1MGIzM2Y0YTJm" +
    "ZTU0OGE0MTNhPiA+PgplbmRvYmoKMyAwIG9iago8PCAvQ291bnQgMSAvS2lkcyBbIDQgMCBSIF0gL1R5cGUgL1BhZ2Vz" +
    "ID4+CmVuZG9iago0IDAgb2JqCjw8IC9Db250ZW50cyA1IDAgUiAvTWVkaWFCb3ggWyAwIDAgNjEyIDc5MiBdIC9QYXJl" +
    "bnQgMyAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNiAwIFIgL0YyIDcgMCBSIC9GMyA4IDAgUiAvRjQgOSAw" +
    "IFIgPj4gPj4gL1R5cGUgL1BhZ2UgPj4KZW5kb2JqCjUgMCBvYmoKPDwgL0xlbmd0aCA5NiAvRmlsdGVyIC9GbGF0ZURl" +
    "Y29kZSA+PgpzdHJlYW0Kgf346pLyfzDodICwDhWVktKVFFH6Xkiddj+Jp63lSGQEypTgXt6wUkfSJWoMGezMndxEbXa7" +
    "x45St5zs6lZSEPlK9lmR1CyGHenclSsD9hksYGJm/Y5TXSs6I3uUyl9hZW5kc3RyZWFtCmVuZG9iago2IDAgb2JqCjw8" +
    "IC9CYXNlRm9udCAvSGVsdmV0aWNhIC9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nIC9TdWJ0eXBlIC9UeXBlMSAvVHlw" +
    "ZSAvRm9udCA+PgplbmRvYmoKNyAwIG9iago8PCAvQmFzZUZvbnQgL0hlbHZldGljYS1Cb2xkIC9FbmNvZGluZyAvV2lu" +
    "QW5zaUVuY29kaW5nIC9TdWJ0eXBlIC9UeXBlMSAvVHlwZSAvRm9udCA+PgplbmRvYmoKOCAwIG9iago8PCAvQmFzZUZv" +
    "bnQgL0hlbHZldGljYS1PYmxpcXVlIC9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nIC9TdWJ0eXBlIC9UeXBlMSAvVHlw" +
    "ZSAvRm9udCA+PgplbmRvYmoKOSAwIG9iago8PCAvQmFzZUZvbnQgL0NvdXJpZXIgL0VuY29kaW5nIC9XaW5BbnNpRW5j" +
    "b2RpbmcgL1N1YnR5cGUgL1R5cGUxIC9UeXBlIC9Gb250ID4+CmVuZG9iagoxMCAwIG9iago8PCAvQ0YgPDwgL1N0ZENG" +
    "IDw8IC9BdXRoRXZlbnQgL0RvY09wZW4gL0NGTSAvQUVTVjIgL0xlbmd0aCAxNiA+PiA+PiAvRmlsdGVyIC9TdGFuZGFy" +
    "ZCAvTGVuZ3RoIDEyOCAvTyA8MGJhMzgzNWY4OGY5MDM4OGU3NGU1NDU4NDEyNWNlMTQyYmUwZGUyNGM2YjBkMzc3NDZl" +
    "MDc1Yjg5MTc1NjY3MT4gL09FIDw+IC9QIC00IC9SIDQgL1N0bUYgL1N0ZENGIC9TdHJGIC9TdGRDRiAvVSA8NzYzZjk1" +
    "NGQxNjYyMjAxNWVlODhiNjBiM2ViOGY3NTkwMDIxNDQ2OTkwYjllNDExNDA3MWE0ZDkxMDQ5ODRjMT4gL1VFIDw+IC9W" +
    "IDQgPj4KZW5kb2JqCnhyZWYKMCAxMQowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAw" +
    "MDA2NCAwMDAwMCBuIAowMDAwMDAwMTU5IDAwMDAwIG4gCjAwMDAwMDAyMTggMDAwMDAgbiAKMDAwMDAwMDM3NiAwMDAw" +
    "MCBuIAowMDAwMDAwNTQyIDAwMDAwIG4gCjAwMDAwMDA2MzkgMDAwMDAgbiAKMDAwMDAwMDc0MSAwMDAwMCBuIAowMDAw" +
    "MDAwODQ2IDAwMDAwIG4gCjAwMDAwMDA5NDEgMDAwMDAgbiAKdHJhaWxlciA8PCAvSW5mbyAyIDAgUiAvUm9vdCAxIDAg" +
    "UiAvU2l6ZSAxMSAvSUQgWzwzMTQxNTkyNjUzNTg5NzkzMjM4NDYyNjQzMzgzMjc5NT48MzE0MTU5MjY1MzU4OTc5MzIz" +
    "ODQ2MjY0MzM4MzI3OTU+XSAvRW5jcnlwdCAxMCAwIFIgPj4Kc3RhcnR4cmVmCjEyNTUKJSVFT0YK",
  rc4128:
    "JVBERi0xLjcKJb/3ov4KMSAwIG9iago8PCAvUGFnZXMgMyAwIFIgL1R5cGUgL0NhdGFsb2cgPj4KZW5kb2JqCjIgMCBv" +
    "YmoKPDwgL1RpdGxlIDxhYmNkZTc2MT4gPj4KZW5kb2JqCjMgMCBvYmoKPDwgL0NvdW50IDEgL0tpZHMgWyA0IDAgUiBd" +
    "IC9UeXBlIC9QYWdlcyA+PgplbmRvYmoKNCAwIG9iago8PCAvQ29udGVudHMgNSAwIFIgL01lZGlhQm94IFsgMCAwIDYx" +
    "MiA3OTIgXSAvUGFyZW50IDMgMCBSIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDYgMCBSIC9GMiA3IDAgUiAvRjMg" +
    "OCAwIFIgL0Y0IDkgMCBSID4+ID4+IC9UeXBlIC9QYWdlID4+CmVuZG9iago1IDAgb2JqCjw8IC9MZW5ndGggNjkgL0Zp" +
    "bHRlciAvRmxhdGVEZWNvZGUgPj4Kc3RyZWFtCtady2kiYhmDf/L0BzmXvaWybjbUXh9w2BkOqNhTSCzM/5MKMV0z7Oiv" +
    "g7z4RBgi2Xb6/rDBmiX/MadZXPDjfx13GyVyu2VuZHN0cmVhbQplbmRvYmoKNiAwIG9iago8PCAvQmFzZUZvbnQgL0hl" +
    "bHZldGljYSAvRW5jb2RpbmcgL1dpbkFuc2lFbmNvZGluZyAvU3VidHlwZSAvVHlwZTEgL1R5cGUgL0ZvbnQgPj4KZW5k" +
    "b2JqCjcgMCBvYmoKPDwgL0Jhc2VGb250IC9IZWx2ZXRpY2EtQm9sZCAvRW5jb2RpbmcgL1dpbkFuc2lFbmNvZGluZyAv" +
    "U3VidHlwZSAvVHlwZTEgL1R5cGUgL0ZvbnQgPj4KZW5kb2JqCjggMCBvYmoKPDwgL0Jhc2VGb250IC9IZWx2ZXRpY2Et" +
    "T2JsaXF1ZSAvRW5jb2RpbmcgL1dpbkFuc2lFbmNvZGluZyAvU3VidHlwZSAvVHlwZTEgL1R5cGUgL0ZvbnQgPj4KZW5k" +
    "b2JqCjkgMCBvYmoKPDwgL0Jhc2VGb250IC9Db3VyaWVyIC9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nIC9TdWJ0eXBl" +
    "IC9UeXBlMSAvVHlwZSAvRm9udCA+PgplbmRvYmoKMTAgMCBvYmoKPDwgL0ZpbHRlciAvU3RhbmRhcmQgL0xlbmd0aCAx" +
    "MjggL08gPDBiYTM4MzVmODhmOTAzODhlNzRlNTQ1ODQxMjVjZTE0MmJlMGRlMjRjNmIwZDM3NzQ2ZTA3NWI4OTE3NTY2" +
    "NzE+IC9QIC00IC9SIDMgL1UgPDc2M2Y5NTRkMTY2MjIwMTVlZTg4YjYwYjNlYjhmNzU5MDAyMTQ0Njk5MGI5ZTQxMTQw" +
    "NzFhNGQ5MTA0OTg0YzE+IC9WIDIgPj4KZW5kb2JqCnhyZWYKMCAxMQowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAw" +
    "MTUgMDAwMDAgbiAKMDAwMDAwMDA2NCAwMDAwMCBuIAowMDAwMDAwMTAzIDAwMDAwIG4gCjAwMDAwMDAxNjIgMDAwMDAg" +
    "biAKMDAwMDAwMDMyMCAwMDAwMCBuIAowMDAwMDAwNDU5IDAwMDAwIG4gCjAwMDAwMDA1NTYgMDAwMDAgbiAKMDAwMDAw" +
    "MDY1OCAwMDAwMCBuIAowMDAwMDAwNzYzIDAwMDAwIG4gCjAwMDAwMDA4NTggMDAwMDAgbiAKdHJhaWxlciA8PCAvSW5m" +
    "byAyIDAgUiAvUm9vdCAxIDAgUiAvU2l6ZSAxMSAvSUQgWzwzMTQxNTkyNjUzNTg5NzkzMjM4NDYyNjQzMzgzMjc5NT48" +
    "MzE0MTU5MjY1MzU4OTc5MzIzODQ2MjY0MzM4MzI3OTU+XSAvRW5jcnlwdCAxMCAwIFIgPj4Kc3RhcnR4cmVmCjEwNjYK" +
    "JSVFT0YK",
  emptyPassword:
    "JVBERi0xLjcKJb/3ov4KMSAwIG9iago8PCAvRXh0ZW5zaW9ucyA8PCAvQURCRSA8PCAvQmFzZVZlcnNpb24gLzEuNyAv" +
    "RXh0ZW5zaW9uTGV2ZWwgOCA+PiA+PiAvUGFnZXMgMyAwIFIgL1R5cGUgL0NhdGFsb2cgPj4KZW5kb2JqCjIgMCBvYmoK" +
    "PDwgL1RpdGxlIDwxNDAwNzExMmE5MzVjNTM0YTY5ZTBiMjA2NzJkNzEyYjcxMWZlZjNhYzUwYjAyNWJkMmRjZTZkN2Qz" +
    "ZmY4M2IzPiA+PgplbmRvYmoKMyAwIG9iago8PCAvQ291bnQgMSAvS2lkcyBbIDQgMCBSIF0gL1R5cGUgL1BhZ2VzID4+" +
    "CmVuZG9iago0IDAgb2JqCjw8IC9Db250ZW50cyA1IDAgUiAvTWVkaWFCb3ggWyAwIDAgNjEyIDc5MiBdIC9QYXJlbnQg" +
    "MyAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNiAwIFIgL0YyIDcgMCBSIC9GMyA4IDAgUiAvRjQgOSAwIFIg" +
    "Pj4gPj4gL1R5cGUgL1BhZ2UgPj4KZW5kb2JqCjUgMCBvYmoKPDwgL0xlbmd0aCA5NiAvRmlsdGVyIC9GbGF0ZURlY29k" +
    "ZSA+PgpzdHJlYW0K1u+XdzwsVSJlLZoiLNJh3Zgg4r9Lq47CO2X8FpVF98OMAG7CTuATSow8I2caC6FjutRrULXWWNry" +
    "XJNSkWZcMhMWkg5miEBv619LlULu1pxWXXyAQZl82EiJZUrzwqdlZW5kc3RyZWFtCmVuZG9iago2IDAgb2JqCjw8IC9C" +
    "YXNlRm9udCAvSGVsdmV0aWNhIC9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nIC9TdWJ0eXBlIC9UeXBlMSAvVHlwZSAv" +
    "Rm9udCA+PgplbmRvYmoKNyAwIG9iago8PCAvQmFzZUZvbnQgL0hlbHZldGljYS1Cb2xkIC9FbmNvZGluZyAvV2luQW5z" +
    "aUVuY29kaW5nIC9TdWJ0eXBlIC9UeXBlMSAvVHlwZSAvRm9udCA+PgplbmRvYmoKOCAwIG9iago8PCAvQmFzZUZvbnQg" +
    "L0hlbHZldGljYS1PYmxpcXVlIC9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nIC9TdWJ0eXBlIC9UeXBlMSAvVHlwZSAv" +
    "Rm9udCA+PgplbmRvYmoKOSAwIG9iago8PCAvQmFzZUZvbnQgL0NvdXJpZXIgL0VuY29kaW5nIC9XaW5BbnNpRW5jb2Rp" +
    "bmcgL1N1YnR5cGUgL1R5cGUxIC9UeXBlIC9Gb250ID4+CmVuZG9iagoxMCAwIG9iago8PCAvQ0YgPDwgL1N0ZENGIDw8" +
    "IC9BdXRoRXZlbnQgL0RvY09wZW4gL0NGTSAvQUVTVjMgL0xlbmd0aCAzMiA+PiA+PiAvRmlsdGVyIC9TdGFuZGFyZCAv" +
    "TGVuZ3RoIDI1NiAvTyA8MTlmNjkzMDIyYTE2Nzg5NTQyNzQzMjMxM2ZhNDEwNmE5OTYxMjg1OGY3MGIxNzExMjFjYTAw" +
    "NmM3MDI4Yzc4Nzg0YmQ2MjVlYmMzYmQyMDRlY2FmNjk0ZDZmMjliNTA0PiAvT0UgPDIyZWJjOTY5OTI3NThmNGJmYTJh" +
    "MThkMGFhMjg0Y2M0ZDAzNWM0MWVkMjAyMzk4OTNlM2ExMTdlOWNjM2MyODU+IC9QIC00IC9QZXJtcyA8MzlkOGUzMjVj" +
    "ODJiNTc3MzVmNTE0OWM1NGQ2MzA1NmY+IC9SIDYgL1N0bUYgL1N0ZENGIC9TdHJGIC9TdGRDRiAvVSA8ZDUxZTMwMDI2" +
    "NzYxMWZjNTMxYjk1OThiZmIxMTYyNGQ0ZDZhNDExMGYyZGE5ZmMxMzgyZTJkOWUwN2NkYTlmMDI3Njg1MWNiNTEwNGUz" +
    "YTg5NWNlM2NiY2QzMTdhNjVhPiAvVUUgPDVhMzQ1OWFkZjk3MjE0MWYyZWUzY2VhY2IyOWVkY2ZhOTAzZTUyYjRiM2Jl" +
    "NzkyMzQwMzkyMjlkNjJkMjU4YWQ+IC9WIDUgPj4KZW5kb2JqCnhyZWYKMCAxMQowMDAwMDAwMDAwIDY1NTM1IGYgCjAw" +
    "MDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDEzMCAwMDAwMCBuIAowMDAwMDAwMjI1IDAwMDAwIG4gCjAwMDAwMDAyODQg" +
    "MDAwMDAgbiAKMDAwMDAwMDQ0MiAwMDAwMCBuIAowMDAwMDAwNjA4IDAwMDAwIG4gCjAwMDAwMDA3MDUgMDAwMDAgbiAK" +
    "MDAwMDAwMDgwNyAwMDAwMCBuIAowMDAwMDAwOTEyIDAwMDAwIG4gCjAwMDAwMDEwMDcgMDAwMDAgbiAKdHJhaWxlciA8" +
    "PCAvSW5mbyAyIDAgUiAvUm9vdCAxIDAgUiAvU2l6ZSAxMSAvSUQgWzwzMTQxNTkyNjUzNTg5NzkzMjM4NDYyNjQzMzgz" +
    "Mjc5NT48MzE0MTU5MjY1MzU4OTc5MzIzODQ2MjY0MzM4MzI3OTU+XSAvRW5jcnlwdCAxMCAwIFIgPj4Kc3RhcnR4cmVm" +
    "CjE1NTUKJSVFT0YK",
} as const;

export function blocks(document: Document): Block[] {
  return document.pages.flatMap((page) => [...page.blocks]);
}

export function kinds(document: Document): string[] {
  return document.losses.map((loss) => loss.kind);
}

export function markdown(bytes: Uint8Array, options?: ReadOptions): string {
  return toMarkdown(read(bytes, options)).text.trimEnd();
}
