/** What the tools do. Loaded on the first call, so a host that only lists them reads no parser. */
import { createHash } from "node:crypto";
import { extname, join } from "node:path";
import { sanitizeLine, sanitizeText, type ToolContent, type ToolResult } from "@agntn/tools";
import { DocumentError, EncryptedError, InvalidOptionError, LimitError } from "./core/errors.ts";
import type { FormatInfo, Inspection, ReadOptions } from "./core/format.ts";
import { identify, whyUnreadable, withArticle, type Identification } from "./core/identify.ts";
import { type Rendering as Rendered, toMarkdown } from "./core/markdown.ts";
import type { Attachment, Document, Loss, Metadata, OutlineEntry } from "./core/model.ts";
import { inspect, read } from "./core/read.ts";
import { formats, info } from "./core/registry.ts";
import { toText } from "./core/text.ts";
import {
  entriesToOwn,
  openSource,
  outputFolder,
  quoted,
  refusal,
  type Source,
  type Standing,
  standing,
  writeNew,
} from "./files.ts";
import {
  DEFAULT_CHARS,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_UNPACKED_BYTES,
  MAX_WRITTEN,
  MAX_WRITE_TIME,
  MAX_WRITTEN_BYTES,
  type RENDERINGS,
} from "./tool-contract.ts";

/** Lines of a list an answer shows before it only counts the rest. */
const MAX_LISTED = 40;
const MAX_OUTLINE = 200;

type Rendering = (typeof RENDERINGS)[number];

function answer<Details>(text: string, details: Details): ToolResult<Details> {
  return { content: [{ type: "text", text: sanitizeText(text) }], details };
}

/**
 * Keeps the first lines of a list and counts the rest.
 * @param lines - All of them
 * @param most - How many to keep
 * @returns {string[]} The kept ones, and one more that says how many are missing
 */
function shortened(lines: readonly string[], most: number): string[] {
  if (lines.length <= most) return [...lines];
  return [...lines.slice(0, most), `and ${lines.length - most} more`];
}

function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const [value, unit] = bytes < 1024 ** 2 ? [bytes / 1024, "KB"] : [bytes / 1024 ** 2, "MB"];
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${unit}`;
}

/**
 * Shows text of a file or a caller on one line.
 * @param value - The text
 * @param most - Characters to keep
 * @returns {string} Without line breaks and control characters
 */
function oneLine(value: string, most = 300): string {
  const line = sanitizeLine(value);
  return line.length > most ? `${line.slice(0, most)}...` : line;
}

/**
 * Rewrites an error of the library for somebody who has the arguments of a tool, not its options.
 * @param error - What the reader threw
 * @returns {unknown} What the host should show
 */
function explained(error: unknown): unknown {
  if (error instanceof InvalidOptionError) {
    return refusal(error.option, error.message.slice(error.option.length + 2));
  }
  if (error instanceof LimitError) {
    const [problem] = error.message.split(", raise maxBytes");
    return problem === error.message
      ? error
      : new DocumentError(`${problem}, more than the tools read`);
  }
  if (error instanceof EncryptedError && error.reason !== "unsupported") {
    const way = error.reason === "password-needed" ? "pass it as password" : "try another one";
    return new DocumentError(`${error.message}, ${way}`);
  }
  return error;
}

/** What the tools take to open a document. */
interface Opening {
  readonly pages?: string | undefined;
  readonly password?: string | undefined;
}

function optionsOf({ pages, password }: Opening): ReadOptions {
  return {
    maxBytes: MAX_UNPACKED_BYTES,
    ...(pages !== undefined && pages.trim() !== "" && { pages }),
    ...(password !== undefined && password !== "" && { password }),
  };
}

/** A document that was read, with the print its cursors carry. */
interface Opened {
  readonly document: Document;
  /** Tells this file from any other, a changed one too. */
  readonly print: string;
  /** Its text and everything lost on the way to it. */
  readonly rendered: (as: Rendering) => Rendered;
}

/**
 * Writes the text of a document on demand and keeps it, since a long one goes out in many answers.
 * @param document - The document
 * @returns {(as: Rendering) => Rendered} Markdown or plain text
 */
function rendererOf(document: Document): (as: Rendering) => Rendered {
  const written = new Map<Rendering, Rendered>();
  return (as) => {
    const known = written.get(as);
    if (known) return known;
    const render = as === "text" ? toText : toMarkdown;
    const rendered = render(document, { pageMarks: true, running: true });
    written.set(as, rendered);
    return rendered;
  };
}

/**
 * The last document read. A long one is asked for part by part, and its pictures one by one, so the
 * next call mostly wants the same.
 */
let recent: (Opened & { readonly password: string; readonly pages: string }) | undefined;
let forget: NodeJS.Timeout | undefined;
const KEEP_MS = 5 * 60 * 1000;

/**
 * Reads a document, or takes the one just read.
 * @param source - The file
 * @param opening - Pages and password
 * @returns {Promise<Opened>} The document
 */
export async function openDocument(source: Source, opening: Opening): Promise<Opened> {
  const { pages = "", password = "" } = opening;
  const print = createHash("sha256").update(source.bytes).digest("hex");
  if (recent?.print !== print || recent.pages !== pages || recent.password !== password) {
    const document = await read(source.bytes, optionsOf(opening)).catch((error: unknown) => {
      throw explained(error);
    });
    recent = { document, print, rendered: rendererOf(document), password, pages };
  }
  clearTimeout(forget);
  forget = setTimeout(() => (recent = undefined), KEEP_MS).unref();
  return recent;
}

/** One loss as the details carry it. */
type LossDetails = Omit<Loss, "pages"> & { readonly pages?: number[] };

function lossDetails(losses: readonly Loss[]): LossDetails[] {
  return losses.map(({ pages, ...loss }) => ({ ...loss, ...(pages && { pages: [...pages] }) }));
}

function lossLines(losses: readonly Loss[]): string[] {
  if (losses.length === 0) return ["Lost in reading: nothing"];
  const lines = losses.map((loss) => `- ${oneLine(loss.message)}`);
  return ["Lost in reading:", ...shortened(lines, MAX_LISTED)];
}

/** One file inside a document as the details carry it. */
export type AttachmentDetails = Omit<Attachment, "bytes">;

function attachmentDetails({ name, mediaType, role, size, page }: Attachment): AttachmentDetails {
  return {
    name,
    mediaType,
    role,
    ...(size !== undefined && { size }),
    ...(page !== undefined && { page }),
  };
}

function attachmentLine({ name, mediaType, size, page }: AttachmentDetails, kind: string): string {
  const facts = [
    mediaType,
    ...(size === undefined ? [] : [sizeOf(size)]),
    ...(page === undefined ? [] : [`${kind} ${page}`]),
  ];
  return `- ${oneLine(name)} (${facts.join(", ")})`;
}

function kindOf(format: string): string {
  return info(format)?.pageKind ?? "page";
}

function counted(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? "" : "s"}`;
}

/** Where a text may be cut, the best place first, and what belongs to the part before it. */
const BREAKS = [
  ["\n\n<!-- ", 2],
  ["\n\n", 2],
  ["\n", 1],
  [" ", 1],
] as const;

/** Where one answer starts and ends in the whole text. */
export interface TextPart {
  readonly from: number;
  readonly to: number;
  readonly total: number;
}

/**
 * Finds where to cut a text: at a page, a paragraph or a line, when one ends near the limit.
 * @param text - The whole text
 * @param from - Where the part starts
 * @param size - Most characters it holds
 * @returns {number} Where it ends
 */
function partEnd(text: string, from: number, size: number): number {
  const end = from + size;
  if (end >= text.length) return text.length;
  const least = from + size * 0.7;
  for (const [mark, length] of BREAKS) {
    const at = text.lastIndexOf(mark, end - length);
    if (at >= least) return at + length;
  }
  /** Half of a surrogate pair is no character, and an answer without any would never go on. */
  if (!/[\uD800-\uDBFF]/u.test(text[end - 1]!)) return end;
  return end - 1 === from ? end + 1 : end - 1;
}

interface ReadInput extends Opening {
  readonly path: string;
  readonly as?: Rendering | undefined;
  readonly maxChars?: number | undefined;
  readonly cursor?: string | undefined;
}

export interface ReadDetails {
  readonly file: string;
  readonly format: string;
  /** Pages, slides, sheets or chapters in this reading. */
  readonly pages: number;
  readonly characters: TextPart;
  /** Pass it to go on. Absent at the end. */
  readonly cursor?: string;
  readonly losses: LossDetails[];
  readonly attachments: AttachmentDetails[];
}

/**
 * Ties a cursor to the file and to the settings that made the text.
 * @param print - The file's
 * @param input - The call
 * @returns {string} 12 hex digits
 */
function cursorPrint(print: string, input: ReadInput): string {
  const { pages = "", as = "markdown" } = input;
  const settings = `${print}\n${pages.trim()}\n${as}`;
  return createHash("sha256").update(settings).digest("hex").slice(0, 12);
}

function startOf(cursor: string | undefined, print: string, total: number): number {
  if (cursor === undefined || cursor.trim() === "") return 0;
  const [at = "", rest] = cursor.split("-");
  if (rest !== print) {
    throw refusal("cursor", "the file, pages or as changed since, start again without it");
  }
  if (Number(at) >= total) throw refusal("cursor", `the text ends at ${total}`);
  return Number(at);
}

/** What an answer says about a document before its text. */
interface Reported {
  readonly source: Source;
  readonly document: Document;
  readonly losses: readonly Loss[];
  readonly attachments: readonly AttachmentDetails[];
}

function headLines({ source, document, losses, attachments }: Reported): string[] {
  const kind = kindOf(document.format);
  const read = `${counted(document.pages.length, kind)} read`;
  const files = attachments.map((one) => attachmentLine(one, kind));
  return [
    `File: ${oneLine(source.name)} (${labelOf(document.format)}, ${read})`,
    ...lossLines(losses),
    ...(files.length > 0 ? [FILES_INSIDE, ...shortened(files, MAX_LISTED)] : []),
  ];
}

const FILES_INSIDE =
  "Files inside, for documents_attachment_get and documents_attachments_extract:";

function footLines({ from, to, total }: TextPart, cursor: string | undefined): string[] {
  if (cursor !== undefined) {
    const next = `call again with cursor "${cursor}" and the same path, pages and as`;
    return ["", "---", `Characters ${from + 1} to ${to} of ${total}. To go on, ${next}.`];
  }
  return from === 0 ? [] : ["", "---", `End of the text, ${total} characters.`];
}

/**
 * Reads a document from disk, one part per call.
 * @param input - Path, pages, and where to go on
 * @param signal - Cancels it
 * @returns {Promise<ToolResult<ReadDetails>>} The text with everything it lost
 */
export async function readDocument(
  input: ReadInput,
  signal?: AbortSignal,
): Promise<ToolResult<ReadDetails>> {
  const source = await openSource(input.path);
  signal?.throwIfAborted();
  const { document, print, rendered } = await openDocument(source, input);
  const { text, losses } = rendered(input.as ?? "markdown");
  const id = cursorPrint(print, input);
  const from = startOf(input.cursor, id, text.length);
  /** Some hosts send 0 for a number nobody set. */
  const size =
    input.maxChars === undefined || input.maxChars === 0 ? DEFAULT_CHARS : input.maxChars;
  const to = partEnd(text, from, size);
  const cursor = to < text.length ? `${to}-${id}` : undefined;
  const attachments = document.attachments.map((one) => attachmentDetails(one));
  const characters = { from, to, total: text.length };
  const head =
    from === 0
      ? headLines({ source, document, losses, attachments })
      : [`File: ${oneLine(source.name)}, continued`];
  const shown = text === "" ? "(no text)" : text.slice(from, to).trimEnd();
  const lines = [...head, "---", "", shown, ...footLines(characters, cursor)];
  return answer(lines.join("\n"), {
    file: source.name,
    format: document.format,
    pages: document.pages.length,
    characters,
    ...(cursor !== undefined && { cursor }),
    losses: lossDetails(losses),
    attachments,
  });
}

function labelOf(format: string): string {
  return info(format)?.label ?? format;
}

export interface IdentifyDetails {
  readonly file: string;
  readonly bytes: number;
  readonly readable: boolean;
  /** Absent for bytes nothing knows. */
  readonly found?: Identification;
}

/**
 * Tells what a file is.
 * @param source - The file
 * @returns {ToolResult<IdentifyDetails>} Its format, and what to do when nothing here reads it
 */
export function identifySource(source: Source): ToolResult<IdentifyDetails> {
  const { name, bytes } = source;
  const found = identify(bytes);
  const about = { file: name, bytes: bytes.length };
  if (!found) {
    return answer(`${oneLine(name)}: ${whyUnreadable(bytes)}`, { ...about, readable: false });
  }
  const { label, mediaType, reason, readable, hint } = found;
  const lines = [
    `${oneLine(name)}: ${label} (${mediaType}), ${sizeOf(bytes.length)}`,
    `Known by: ${reason}`,
    `Readable: ${readable ? "yes" : "no"}${hint === undefined ? "" : `, ${hint}`}`,
    ...endingLines(name, found),
  ];
  return answer(lines.join("\n"), { ...about, readable, found });
}

function endingLines(name: string, found: Identification): string[] {
  const ending = extname(name).toLowerCase();
  const known = info(found.format)?.extensions;
  if (ending === "" || known === undefined || known.includes(ending)) return [];
  return [`The name ends in ${oneLine(ending, 20)}, but the content decides`];
}

/**
 * Tells what a file on disk is.
 * @param input - Its path
 * @returns {Promise<ToolResult<IdentifyDetails>>} Its format
 */
export async function identifyFile(
  input: Readonly<{ path: string }>,
): Promise<ToolResult<IdentifyDetails>> {
  return identifySource(await openSource(input.path));
}

export interface MetadataDetails {
  readonly file: string;
  readonly bytes: number;
  readonly format: string;
  readonly metadata: Metadata;
  readonly outline: OutlineEntry[];
  readonly losses: LossDetails[];
}

const METADATA_LABELS: Readonly<Record<keyof Metadata, string>> = {
  title: "Title",
  authors: "Authors",
  subject: "Subject",
  description: "Description",
  keywords: "Keywords",
  language: "Language",
  publisher: "Publisher",
  identifier: "Identifier",
  created: "Created",
  modified: "Modified",
  generator: "Made with",
  pages: "Pages",
  encrypted: "Encrypted",
};

/**
 * Writes what a file says about itself.
 * @param metadata - What it says
 * @param kind - What the format calls its pages
 * @returns {string[]} One fact per line
 */
function metadataLines(metadata: Metadata, kind: string): string[] {
  return (Object.keys(METADATA_LABELS) as (keyof Metadata)[]).flatMap((key) => {
    const value = metadata[key];
    if (value === undefined) return [];
    const text = Array.isArray(value) ? value.join(", ") : String(value);
    const label =
      key === "pages" ? `${kind[0]!.toUpperCase()}${kind.slice(1)}s` : METADATA_LABELS[key];
    return [`${label}: ${oneLine(text, 1000)}`];
  });
}

function outlineLines(outline: readonly OutlineEntry[], kind: string): string[] {
  if (outline.length === 0) return ["Contents: none"];
  const lines = outline.map(({ title, level, page }) => {
    const where = page === undefined ? "" : ` (${kind} ${page})`;
    return `${"  ".repeat(Math.min(level, 12) - 1)}- ${oneLine(title)}${where}`;
  });
  return ["Contents:", ...shortened(lines, MAX_OUTLINE)];
}

/**
 * Writes out what `inspect` found.
 * @param source - The file
 * @param found - Its metadata and table of contents
 * @returns {ToolResult<MetadataDetails>} One fact per line
 */
export function metadataAnswer(source: Source, found: Inspection): ToolResult<MetadataDetails> {
  const { name, bytes } = source;
  const { format, metadata, outline, losses } = found;
  const lines = [
    `File: ${oneLine(name)} (${labelOf(format)}, ${sizeOf(bytes.length)})`,
    ...metadataLines(metadata, kindOf(format)),
    ...outlineLines(outline, kindOf(format)),
    ...(losses.length > 0 ? lossLines(losses) : []),
  ];
  return answer(lines.join("\n"), {
    file: name,
    bytes: bytes.length,
    format,
    metadata,
    outline: [...outline],
    losses: lossDetails(losses),
  });
}

/**
 * Reads what a document on disk says about itself.
 * @param input - Its path and password
 * @returns {Promise<ToolResult<MetadataDetails>>} Metadata and table of contents
 */
export async function getMetadata(
  input: Opening & { readonly path: string },
): Promise<ToolResult<MetadataDetails>> {
  const source = await openSource(input.path);
  const found = await inspect(source.bytes, optionsOf(input)).catch((error: unknown) => {
    throw explained(error);
  });
  return metadataAnswer(source, found);
}

export interface FormatsDetails {
  readonly formats: FormatInfo[];
  readonly maxFileBytes: number;
}

/**
 * Lists the registered formats, or describes one.
 * @param input - Its key, extension or media type
 * @returns {ToolResult<FormatsDetails>} What each one gives and what it never does
 */
export function listFormats(
  input: Readonly<{ name?: string | undefined }>,
): ToolResult<FormatsDetails> {
  const all = formats().map((key) => info(key)!);
  const wanted = input.name?.trim().toLowerCase() ?? "";
  if (wanted === "") {
    const lines = all.map(
      ({ name: key, label, extensions }) => `- ${key}: ${label} (${extensions.join(", ")})`,
    );
    return answer(lines.join("\n"), { formats: all, maxFileBytes: MAX_FILE_BYTES });
  }
  const found = all.filter(
    (one) =>
      one.name === wanted ||
      one.extensions.includes(`.${wanted.replace(/^\./u, "")}`) ||
      one.mediaTypes.includes(wanted),
  );
  if (found.length === 0) {
    throw refusal("name", `no format ${JSON.stringify(wanted)}, there is ${formats().join(", ")}`);
  }
  const lines = found.flatMap((one) => [
    `${one.name}: ${one.label}`,
    `Extensions: ${one.extensions.join(", ")}`,
    `Media types: ${one.mediaTypes.join(", ")}`,
    `Read in: ${one.pageKind}s`,
    `Gives: ${one.reads.join(", ")}`,
    `Limits: ${one.limits.join(", ")}`,
  ]);
  return answer(lines.join("\n"), { formats: found, maxFileBytes: MAX_FILE_BYTES });
}

function missing(name: string, document: Document): Error {
  const names = shortened(
    document.attachments.map((one) => oneLine(one.name, 120)),
    MAX_LISTED,
  );
  const there = names.length === 0 ? "it has no files inside" : `it has ${names.join(", ")}`;
  return refusal("name", `the document has no ${JSON.stringify(oneLine(name, 120))}, ${there}`);
}

const SHOWN_IMAGES: ReadonlySet<string> = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const EXTRACT_INSTEAD = "documents_attachments_extract writes it to disk";

function isText(mediaType: string): boolean {
  return /^text\/|[/+](?:json|xml)$/u.test(mediaType);
}

/**
 * Unpacks a file from inside a document.
 * @param attachment - The file
 * @returns {Uint8Array} Its bytes
 * @throws {DocumentError} When it is damaged or too big
 */
function bytesOf(attachment: Attachment): Uint8Array {
  try {
    return attachment.bytes();
  } catch (error) {
    throw explained(error);
  }
}

/**
 * Wraps a picture for an answer. Its type comes from its bytes: a host that gets something else
 * under the name of a picture may fail on every message after it.
 * @param bytes - The picture
 * @param name - What the document calls it
 * @returns {ToolContent} The picture
 * @throws {ToolInputError} When it is no picture a host shows
 */
function imageContent(bytes: Uint8Array, name: string): ToolContent {
  const found = identify(bytes);
  const mimeType = found?.mediaType ?? "";
  if (!SHOWN_IMAGES.has(mimeType)) {
    const what = found
      ? `is ${withArticle(found.label)}, which can't be shown`
      : "is no picture a host shows";
    throw refusal("name", `${oneLine(name)} ${what}, ${EXTRACT_INSTEAD}`);
  }
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString("base64");
  return { type: "image", data, mimeType };
}

/**
 * Shows one file from inside a document: a picture as a picture, text as text.
 * @param input - Path, name and password
 * @param signal - Cancels it
 * @returns {Promise<ToolResult<AttachmentDetails>>} The file
 */
export async function getAttachment(
  input: Opening & { readonly path: string; readonly name: string },
  signal?: AbortSignal,
): Promise<ToolResult<AttachmentDetails>> {
  const source = await openSource(input.path);
  signal?.throwIfAborted();
  const { document } = await openDocument(source, input);
  const attachment = document.attachments.find(({ name }) => name === input.name);
  if (!attachment) throw missing(input.name, document);
  const details = attachmentDetails(attachment);
  const { mediaType } = attachment;
  if (!mediaType.startsWith("image/") && !isText(mediaType)) {
    const problem = `is ${mediaType}, which can't be shown, ${EXTRACT_INSTEAD}`;
    throw refusal("name", `${oneLine(input.name)} ${problem}`);
  }
  const bytes = bytesOf(attachment);
  const line = attachmentLine({ ...details, size: bytes.length }, kindOf(document.format)).slice(2);
  if (isText(mediaType)) {
    const text = new TextDecoder().decode(bytes.subarray(0, DEFAULT_CHARS * 4));
    const cut = text.length > DEFAULT_CHARS || bytes.length > DEFAULT_CHARS * 4;
    const more = cut ? `\n---\nCut after ${DEFAULT_CHARS} characters, ${EXTRACT_INSTEAD}.` : "";
    return answer(`${line}\n---\n${text.slice(0, DEFAULT_CHARS)}${more}`, details);
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    const [size, most] = [sizeOf(bytes.length), sizeOf(MAX_IMAGE_BYTES)];
    throw refusal(
      "name",
      `${oneLine(input.name)} has ${size}, more than the ${most} an answer holds, ${EXTRACT_INSTEAD}`,
    );
  }
  return { content: [{ type: "text", text: line }, imageContent(bytes, input.name)], details };
}

/** What became of one file. */
export interface WrittenFile {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
  /** `same` stood there already. */
  readonly state: "written" | "same" | "failed";
  readonly problem?: string;
}

export interface ExtractDetails {
  readonly directory: string;
  readonly files: WrittenFile[];
}

/**
 * Picks files of a document by name.
 * @param document - The document
 * @param names - The names, all files when empty
 * @returns {Attachment[]} The files
 * @throws {ToolInputError} When one isn't there
 */
function chosen(document: Document, names: readonly string[]): Attachment[] {
  if (names.length === 0) return [...document.attachments];
  return [...new Set(names)].map((name) => {
    const found = document.attachments.find((one) => one.name === name);
    if (!found) throw missing(name, document);
    return found;
  });
}

/** Where the files of a document go. */
interface Target {
  /** An absolute path. */
  readonly folder: string;
  /** Files to take, all when empty. */
  readonly names?: readonly string[] | undefined;
  /** What stands in the folder and has to be files of the document. */
  readonly present?: readonly string[];
  /** Rewrites an error for whoever reads it. Default: for the arguments of a tool. */
  readonly explain?: (error: unknown) => unknown;
  /** Whether to go on however long it takes and however much it is. Default: false. */
  readonly unlimited?: boolean;
}

/** One call that writes files of a document, up to the time and the bytes a call may take. */
class Extraction {
  readonly #target: Target;
  readonly #standings = new Map<Attachment, Standing>();
  readonly #stop: number;
  #left: number;

  /** @param target - Where the files go */
  constructor(target: Target) {
    const isUnlimited = target.unlimited === true;
    this.#target = target;
    this.#stop = isUnlimited ? Infinity : performance.now() + MAX_WRITE_TIME;
    this.#left = isUnlimited ? Infinity : MAX_WRITTEN_BYTES;
  }

  /**
   * Makes sure that nothing in the folder is in the way.
   * @param document - The document
   * @param files - Those of its files that are asked for
   * @throws {ToolInputError} When another file has one of the names, or the folder has to be the
   * document's own and isn't
   */
  async check(document: Document, files: readonly Attachment[]): Promise<void> {
    const { folder, present = [] } = this.#target;
    const byName = new Map(document.attachments.map((file) => [file.name, file]));
    for (const name of present) {
      const file = byName.get(name);
      if (file && (await this.#standing(file)).state === "same") continue;
      throw refusal("directory", `${quoted(folder)} holds other files, choose a new folder`);
    }
    const taken: string[] = [];
    for (const file of files) {
      if ((await this.#standing(file)).state === "taken") taken.push(file.name);
    }
    if (taken.length === 0) return;
    const list = shortened(taken, MAX_LISTED).join(", ");
    throw refusal("directory", `${folder} has other files called ${list}, choose another folder`);
  }

  /**
   * Writes files one after another. One that fails costs time as well.
   * @param files - Those that were checked
   * @returns {Promise<WrittenFile[]>} What became of each
   */
  async write(files: readonly Attachment[]): Promise<WrittenFile[]> {
    const written: WrittenFile[] = [];
    for (const file of files) {
      const { state, size } = await this.#standing(file);
      const path = join(this.#target.folder, file.name);
      const one =
        state === "same" ? { name: file.name, path, bytes: size, state } : await this.#place(file);
      if (one.state === "written") this.#left -= one.bytes;
      written.push(one);
    }
    return written;
  }

  get #isOver(): boolean {
    return this.#left <= 0 || performance.now() >= this.#stop;
  }

  /**
   * Looks what stands under the name of a file. One that doesn't unpack counts as free, and
   * `#place` then says why it can't be written.
   * @param file - The file
   * @returns {Promise<Standing>} Whether the name is free
   */
  async #standing(file: Attachment): Promise<Standing> {
    const { folder } = this.#target;
    const known = this.#standings.get(file);
    if (known) return known;
    const found = await standing(join(folder, file.name), () => {
      if (!this.#isOver) return file.bytes();
      const problem = "holds more files than one call can compare, choose a new folder";
      throw refusal("directory", `${quoted(folder)} ${problem}`);
    }).catch((error: unknown): Standing => {
      if (error instanceof DocumentError) return { state: "free", size: 0 };
      throw error;
    });
    this.#standings.set(file, found);
    return found;
  }

  async #place(file: Attachment): Promise<WrittenFile> {
    const { name } = file;
    const path = join(this.#target.folder, name);
    if (this.#isOver) {
      const problem = "this call did as much as one may, name the rest in another one";
      return { name, path, bytes: 0, state: "failed", problem };
    }
    try {
      const bytes = file.bytes();
      await writeNew(path, bytes);
      return { name, path, bytes: bytes.length, state: "written" };
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      const told = (this.#target.explain ?? explained)(error);
      const problem = oneLine(told instanceof Error ? told.message : error.message);
      return { name, path, bytes: 0, state: "failed", problem };
    }
  }
}

/**
 * Writes files of a document into a folder. Checks every name first, so either none is refused or
 * nothing gets written.
 * @param document - The document
 * @param target - The folder, and which files
 * @returns {Promise<ToolResult<ExtractDetails>>} What was written where
 */
export async function writeAttachments(
  document: Document,
  target: Target,
): Promise<ToolResult<ExtractDetails>> {
  const files = chosen(document, target.names ?? []);
  if (files.length > MAX_WRITTEN) {
    const most = `more than the ${MAX_WRITTEN} one call writes`;
    const count = `the document has ${files.length} files`;
    throw refusal("names", `${count}, ${most}, name some or pass pages`);
  }
  const extraction = new Extraction(target);
  await extraction.check(document, files);
  const written = await extraction.write(files);
  const lines = written.map(({ path, bytes, state, problem }) => {
    if (state === "failed") return `- ${path}: not written, ${problem}`;
    return `- ${path} (${sizeOf(bytes)}${state === "same" ? ", there already" : ""})`;
  });
  const text = files.length === 0 ? "The document has no files inside." : lines.join("\n");
  const failed = written.length > 0 && written.every(({ state }) => state === "failed");
  const result = answer(text, { directory: target.folder, files: written });
  return failed ? { ...result, isError: true } : result;
}

/**
 * Takes files out of a document on disk.
 * @param input - Path, folder, names, pages and password
 * @param signal - Cancels it before anything is written
 * @returns {Promise<ToolResult<ExtractDetails>>} What was written where
 */
export async function extractAttachments(
  input: Opening & {
    readonly path: string;
    readonly directory: string;
    readonly names?: readonly string[] | undefined;
  },
  signal?: AbortSignal,
): Promise<ToolResult<ExtractDetails>> {
  const folder = await outputFolder(input.directory);
  const source = await openSource(input.path);
  signal?.throwIfAborted();
  const { document } = await openDocument(source, input);
  signal?.throwIfAborted();
  const present = await entriesToOwn(folder);
  return writeAttachments(document, { folder, names: input.names, present });
}
