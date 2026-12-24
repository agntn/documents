/** Tells what a file is from its bytes. A name or an ending is never looked at. */
import { binaryString, Budget } from "./bytes.ts";
import { DocumentError } from "./errors.ts";
import { hasOleStream, isOle } from "./ole.ts";
import { claimedBy, formats, info } from "./registry.ts";
import { decodeMarkup, elements, parseXml } from "./xml.ts";
import { Zip } from "./zip.ts";

export interface Identification {
  /** Registry key, or a short name such as `doc` for a file this package can't read. */
  readonly format: string;
  readonly label: string;
  readonly mediaType: string;
  /** 0 to 100, how sure the bytes make it. */
  readonly confidence: number;
  /** Whether `read` takes it. */
  readonly readable: boolean;
  /** What gave it away. */
  readonly reason: string;
  /** What to do about a file that isn't readable. */
  readonly hint?: string;
}

interface Hit {
  readonly format: string;
  readonly confidence: number;
  readonly reason: string;
  /** The exact variant, when the file names one. */
  readonly mediaType?: string;
}

interface Foreign {
  readonly label: string;
  readonly mediaType: string;
  readonly hint?: string;
}

const IMAGE_HINT = "a picture has no text layer, look at it or run OCR";

/** Files people take for a document, or hand over instead of one. */
const FOREIGN: Readonly<Record<string, Foreign>> = {
  doc: {
    label: "Word 97-2003 document",
    mediaType: "application/msword",
    hint: "save it as DOCX first",
  },
  xls: {
    label: "Excel 97-2003 workbook",
    mediaType: "application/vnd.ms-excel",
    hint: "save it as XLSX first",
  },
  ppt: {
    label: "PowerPoint 97-2003 presentation",
    mediaType: "application/vnd.ms-powerpoint",
    hint: "save it as PPTX first",
  },
  xlsb: {
    label: "binary Excel workbook",
    mediaType: "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
    hint: "save it as XLSX first",
  },
  "office-encrypted": {
    label: "Office file with a password",
    mediaType: "application/x-ole-storage",
    hint: "open it in Office and save it without the password",
  },
  msg: { label: "Outlook message", mediaType: "application/vnd.ms-outlook" },
  ole: { label: "OLE container", mediaType: "application/x-ole-storage" },
  iwork: {
    label: "Pages, Numbers or Keynote file",
    mediaType: "application/x-iwork",
    hint: "export it as PDF or an Office file first",
  },
  xps: { label: "XPS document", mediaType: "application/oxps", hint: "print it to PDF first" },
  opendocument: {
    label: "OpenDocument file without text",
    mediaType: "application/vnd.oasis.opendocument",
  },
  fodt: {
    label: "flat OpenDocument file",
    mediaType: "application/vnd.oasis.opendocument.text-flat-xml",
    hint: "save it as ODT first",
  },
  fb2: { label: "FictionBook file", mediaType: "application/x-fictionbook+xml" },
  mhtml: { label: "saved web archive", mediaType: "multipart/related" },
  postscript: {
    label: "PostScript file",
    mediaType: "application/postscript",
    hint: "turn it into a PDF with ps2pdf first",
  },
  djvu: { label: "DjVu scan", mediaType: "image/vnd.djvu", hint: "turn it into a PDF first" },
  zip: { label: "ZIP archive", mediaType: "application/zip", hint: "unpack it first" },
  gzip: { label: "gzip file", mediaType: "application/gzip", hint: "unpack it first" },
  png: { label: "PNG image", mediaType: "image/png", hint: IMAGE_HINT },
  jpeg: { label: "JPEG image", mediaType: "image/jpeg", hint: IMAGE_HINT },
  gif: { label: "GIF image", mediaType: "image/gif", hint: IMAGE_HINT },
  tiff: { label: "TIFF image", mediaType: "image/tiff", hint: IMAGE_HINT },
  webp: { label: "WebP image", mediaType: "image/webp", hint: IMAGE_HINT },
  text: { label: "text file", mediaType: "text/plain", hint: "it is text already, just read it" },
};

/** Files known by how they start, spaces for bytes that vary. */
const STARTS: readonly (readonly [string, string])[] = [
  ["%PDF-", "pdf"],
  ["{\\rtf", "rtf"],
  ["\u001F\u008B", "gzip"],
  ["%!PS", "postscript"],
  ["AT&TFORM", "djvu"],
  ["\u0089PNG\r\n", "png"],
  ["\u00FF\u00D8\u00FF", "jpeg"],
  ["GIF8", "gif"],
  ["II*\0", "tiff"],
  ["MM\0*", "tiff"],
  ["RIFF    WEBP", "webp"],
];

/** Streams of an OLE file, the telling one first. */
const OLE_STREAMS: readonly (readonly [string, string])[] = [
  ["EncryptedPackage", "office-encrypted"],
  ["WordDocument", "doc"],
  ["PowerPoint Document", "ppt"],
  ["Workbook", "xls"],
  ["__substg1.0_", "msg"],
  ["Book", "xls"],
];

/** Parts only one kind of ZIP has. */
const PARTS: readonly (readonly [string, string])[] = [
  ["word/document.xml", "docx"],
  ["xl/workbook.xml", "xlsx"],
  ["ppt/presentation.xml", "pptx"],
  ["META-INF/container.xml", "epub"],
  ["Index/Document.iwa", "iwork"],
  ["Index.zip", "iwork"],
  ["FixedDocSeq.fdseq", "xps"],
  ["FixedDocumentSequence.fdseq", "xps"],
];

/** Unpacked bytes the few parts that name a format may take. */
const PEEK_BYTES = 8 * 1024 * 1024;
/** Bytes read of a file that may be text. */
const TEXT_REACH = 4096;
/** How far in a PDF header may stand, behind the headers of a mail for example. */
const PDF_REACH = 1024;
/** How far in the first object of a PDF stands. */
const OBJECT_REACH = 65_536;
/** How close to the end a PDF says where its table of objects is. */
const PDF_END = 2048;
const OPENDOCUMENT = "application/vnd.oasis.opendocument.";
const CONTENT_TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";
const MANIFEST = "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0";
const HTML_TAG =
  /^<(?:html|head|body|title|meta|link|base|table|form|div|p|h[1-6]|ul|ol|dl|article|section|main|header|nav|pre|blockquote|span|a|b|i|strong|em|br|hr|img|center|font|style|script)\b/iu;

/**
 * Tells what a file is.
 * @param bytes - The file
 * @returns {Identification | undefined} The one format that fits, or nothing for unknown bytes
 */
export function identify(bytes: Uint8Array): Identification | undefined {
  const hit = findHit(bytes);
  if (!hit) return undefined;
  const { format, confidence, reason } = hit;
  const known = info(format);
  if (known) {
    const mediaType = hit.mediaType ?? known.mediaTypes[0] ?? "application/octet-stream";
    return { format, label: known.label, mediaType, confidence, readable: true, reason };
  }
  const foreign = FOREIGN[format];
  return foreign && { ...foreign, format, confidence, readable: false, reason };
}

function findHit(bytes: Uint8Array): Hit | undefined {
  const claimed = claimedBy(bytes);
  if (claimed) {
    return { format: claimed.name, confidence: 100, reason: "a registered format claims it" };
  }
  const known = startHit(bytes) ?? oleHit(bytes) ?? zipHit(bytes);
  if (known) return known;
  const start = readStart(bytes);
  return latePdfHit(bytes, true) ?? markupHit(start) ?? latePdfHit(bytes, false) ?? textHit(start);
}

function startsWith(bytes: Uint8Array, start: string, at = 0): boolean {
  for (let index = 0; index < start.length; index++) {
    const code = start.codePointAt(index);
    if (code !== 0x20 && bytes[at + index] !== code) return false;
  }
  return bytes.length >= at + start.length;
}

function startHit(bytes: Uint8Array): Hit | undefined {
  const start = STARTS.find(([text]) => startsWith(bytes, text));
  return start && { format: start[1], confidence: 100, reason: "starts with its signature" };
}

/**
 * Finds a PDF with other bytes in front of it. A page about PDF files mentions the header too.
 * @param bytes - The file
 * @param isWhole - Whether it has to end like a PDF. A cut off one needs an object at least
 * @returns {Hit | undefined} PDF or nothing
 */
function latePdfHit(bytes: Uint8Array, isWhole: boolean): Hit | undefined {
  const at = binaryString(bytes.subarray(0, PDF_REACH)).search(isWhole ? /%PDF-/u : /^%PDF-/mu);
  if (at === -1) return undefined;
  const sign = isWhole
    ? binaryString(bytes.subarray(-PDF_END)).includes("startxref")
    : /\d \d+ obj\b/u.test(binaryString(bytes.subarray(at, at + OBJECT_REACH)));
  return sign
    ? { format: "pdf", confidence: 90, reason: `%PDF after ${at} other bytes` }
    : undefined;
}

function oleHit(bytes: Uint8Array): Hit | undefined {
  if (!isOle(bytes)) return undefined;
  const stream = OLE_STREAMS.find(([name]) => hasOleStream(bytes, name));
  if (!stream) return { format: "ole", confidence: 60, reason: "OLE container, streams unknown" };
  return { format: stream[1], confidence: 95, reason: `OLE container with ${stream[0]}` };
}

function zipHit(bytes: Uint8Array): Hit | undefined {
  if (!startsWith(bytes, "PK\u0003\u0004") && !startsWith(bytes, "PK\u0005\u0006")) {
    return undefined;
  }
  try {
    const zip = new Zip(bytes, new Budget(PEEK_BYTES));
    return (
      mimetypeHit(zip) ??
      contentTypesHit(zip) ??
      partHit(zip) ??
      manifestHit(zip) ?? { format: "zip", confidence: 100, reason: "ZIP with no document inside" }
    );
  } catch (error) {
    if (!(error instanceof DocumentError)) throw error;
    return { format: "zip", confidence: 50, reason: `starts like a ZIP, but ${error.message}` };
  }
}

/**
 * Finds the registered format with a media type.
 * @param mediaType - As a container names it
 * @returns {string | undefined} Its key
 */
function formatWith(mediaType: string): string | undefined {
  return formats().find((name) => info(name)?.mediaTypes.includes(mediaType));
}

function mimetypeHit(zip: Zip): Hit | undefined {
  const part = zip.read("mimetype");
  const mediaType = part && new TextDecoder().decode(part.subarray(0, 200)).trim();
  if (!mediaType) return undefined;
  const format = formatWith(mediaType);
  const reason = `ZIP whose mimetype is ${mediaType.replaceAll(/[^\w.+/-]/gu, "?")}`;
  if (format) return { format, confidence: 100, reason, mediaType };
  if (!mediaType.startsWith(OPENDOCUMENT)) return undefined;
  return { format: "opendocument", confidence: 95, reason };
}

/** Main parts of an Office file by a word in their content type. */
const MAIN_PARTS: readonly (readonly [RegExp, string])[] = [
  [/sheet\.binary/u, "xlsb"],
  [/wordprocessingml|ms-word/u, "docx"],
  [/spreadsheetml|ms-excel/u, "xlsx"],
  [/presentationml|ms-powerpoint/u, "pptx"],
];

function contentTypesHit(zip: Zip): Hit | undefined {
  const part = zip.read("[Content_Types].xml");
  if (!part) return undefined;
  const types = elements(parseXml(part, { [CONTENT_TYPES]: "" }, zip.budget), "Override").map(
    ({ attributes }) => attributes["ContentType"] ?? "",
  );
  for (const type of types) {
    if (!/\.main(?:\+xml)?$/u.test(type)) continue;
    const format = MAIN_PARTS.find(([pattern]) => pattern.test(type))?.[1];
    if (!format) continue;
    const bare = type.replace(/\.main(?:\+xml)?$/u, "");
    const mediaType = [bare, `${bare}.12`].find((name) => formatWith(name) === format);
    const reason = `Office package for ${bare}`;
    return { format, confidence: 100, reason, ...(mediaType && { mediaType }) };
  }
  return undefined;
}

function partHit(zip: Zip): Hit | undefined {
  const part = PARTS.find(([name]) => zip.has(name));
  return part && { format: part[1], confidence: 90, reason: `ZIP with ${part[0]}` };
}

function manifestHit(zip: Zip): Hit | undefined {
  const part = zip.read("META-INF/manifest.xml");
  const root = part && parseXml(part, { [MANIFEST]: "m" }, zip.budget);
  const main = elements(root, "m:file-entry").find(
    ({ attributes }) => attributes["m:full-path"] === "/",
  );
  const mediaType = main?.attributes["m:media-type"];
  const format = mediaType && formatWith(mediaType);
  if (!format) return undefined;
  return { format, confidence: 90, reason: "ZIP whose manifest names the type", mediaType };
}

/** How a file starts, read as text. */
interface Start {
  readonly text: string;
  /** Without the comments and declarations in front. */
  readonly body: string;
}

/**
 * Reads the start of a file as text, further in when a long comment comes first.
 * @param bytes - The file
 * @returns {Start} Its first few thousand characters
 */
function readStart(bytes: Uint8Array): Start {
  for (let reach = TEXT_REACH; ; reach *= 4) {
    const text = decodeMarkup(bytes.subarray(0, reach), () => undefined);
    const body = text.replace(/^(?:\s+|<\?[\s\S]*?\?>|<!--[\s\S]*?-->)+/u, "");
    if (!/^(?:$|<!--)/u.test(body) || reach >= bytes.length) return { text, body };
  }
}

function markupHit({ text, body }: Start): Hit | undefined {
  if (body.startsWith("{\\rtf")) {
    return { format: "rtf", confidence: 95, reason: "its signature after white space" };
  }
  if (/^<!doctype\s+html|^<html\b/iu.test(body)) {
    return { format: "html", confidence: 95, reason: "starts as an HTML page" };
  }
  if (/^<(?:\w+:)?FictionBook\b/u.test(body)) {
    return { format: "fb2", confidence: 95, reason: "its root is FictionBook" };
  }
  if (/^<office:document\b/u.test(body)) {
    return { format: "fodt", confidence: 95, reason: "its root is office:document" };
  }
  if (/^(?:From|MIME-Version|Subject|Date|Content-Type):[\s\S]*multipart\/related/iu.test(text)) {
    return { format: "mhtml", confidence: 80, reason: "mail headers with related parts" };
  }
  if (HTML_TAG.test(body)) {
    return { format: "html", confidence: 60, reason: "starts with an HTML tag" };
  }
  return undefined;
}

function textHit({ text, body }: Start): Hit | undefined {
  const isBinary = /(?![\t\n\f\r])[\p{Cc}\uFFFD]/u.test(text.slice(0, -1));
  if (body.trim() === "" || isBinary) return undefined;
  return { format: "text", confidence: 50, reason: "readable text without markup" };
}

/**
 * Puts a label into a sentence.
 * @param label - Name of a kind of file
 * @returns {string} Such as `an Outlook message`
 */
export function withArticle(label: string): string {
  return `${/^(?:[AEIO]|XPS)/u.test(label) ? "an" : "a"} ${label}`;
}

/**
 * Describes a file `read` turns down, for its error.
 * @param bytes - The file
 * @returns {string} One sentence
 */
export function whyUnreadable(bytes: Uint8Array): string {
  const found = identify(bytes);
  if (!found) return "the bytes match no document format";
  const { label, reason, hint } = found;
  return `this is ${withArticle(label)} (${reason})${hint === undefined ? "" : `, ${hint}`}`;
}
