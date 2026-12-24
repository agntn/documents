import type { Attachment } from "./model.ts";

/** Longest name a file system takes everywhere, with room for a counter. */
const MAX_NAME = 120;
/** How much of the end of a name counts. */
const NAME_REACH = 1000;
const MEDIA_TYPE = /^[\w.+-]+\/[\w.+-]+$/u;
/** Names files use besides the registered one. */
const ALIASES: Readonly<Record<string, string>> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "image/x-emf": "image/emf",
  "image/x-icon": "image/vnd.microsoft.icon",
  "image/x-ms-bmp": "image/bmp",
  "image/x-png": "image/png",
  "image/x-wmf": "image/wmf",
};

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  avif: "image/avif",
  bmp: "image/bmp",
  css: "text/css",
  csv: "text/csv",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  emf: "image/emf",
  gif: "image/gif",
  html: "text/html",
  ico: "image/vnd.microsoft.icon",
  jp2: "image/jp2",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  json: "application/json",
  m4a: "audio/mp4",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  ogg: "audio/ogg",
  pdf: "application/pdf",
  png: "image/png",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  txt: "text/plain",
  wav: "audio/wav",
  webm: "video/webm",
  webp: "image/webp",
  wmf: "image/wmf",
  wmv: "video/x-ms-wmv",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xml: "application/xml",
  zip: "application/zip",
};

/**
 * Tells the media type from a file name.
 * @param name - Name or path
 * @returns {string} The type, `application/octet-stream` when the ending is unknown
 */
export function mediaTypeOf(name: string): string {
  const ending = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return Object.hasOwn(MEDIA_TYPES, ending) ? MEDIA_TYPES[ending]! : "application/octet-stream";
}

const ENDINGS = new Map(Object.entries(MEDIA_TYPES).map(([ending, type]) => [type, ending]));

/**
 * Finds the registered name of a media type.
 * @param mediaType - As a file has it
 * @returns {string | undefined} The type alone, or nothing when it says more than a type
 */
function registeredType(mediaType: string): string | undefined {
  const named = mediaType.trim().toLowerCase();
  return MEDIA_TYPE.test(named) ? (ALIASES[named] ?? named) : undefined;
}

/**
 * Tells how the name of a file with a media type ends.
 * @param mediaType - As a file has it
 * @returns {string} Without the dot, `bin` when the type is unknown
 */
export function endingOf(mediaType: string): string {
  return ENDINGS.get(registeredType(mediaType) ?? "") ?? "bin";
}

function roleOf(mediaType: string): Attachment["role"] {
  if (mediaType.startsWith("image/")) return "image";
  return /^(?:audio|video)\//u.test(mediaType) ? "media" : "file";
}

/**
 * Makes a name from a document safe to write to disk: no folders, no control or reserved
 * characters, no device names.
 * @param name - Name or path as the document has it
 * @returns {string} A plain file name
 */
export function safeName(name: string): string {
  const last = name.slice(-NAME_REACH).split(/[/\\]/u).at(-1) ?? "";
  const clean = last
    .replaceAll(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>:"|?*]/gu, "")
    .replaceAll(/^[\s.]+|[\s.]+$/gu, "");
  if (clean === "") return "attachment";
  const dot = clean.lastIndexOf(".");
  const ending = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : "";
  const stem = clean.slice(0, clean.length - ending.length).slice(0, MAX_NAME - ending.length);
  return /^(?:con|prn|aux|nul|com\d|lpt\d)$/iu.test(stem) ? `_${stem}${ending}` : stem + ending;
}

/** A file on its way into the store. */
export interface NewAttachment {
  /** Same key, same file: a logo on every page is stored once. */
  readonly key: string;
  /** Name or path the document gives it. */
  readonly name: string;
  /** Told from the name when left out. */
  readonly mediaType?: string;
  readonly role?: Attachment["role"];
  readonly size?: number;
  readonly page?: number;
  readonly bytes: () => Uint8Array;
}

/** Collects the files inside a document and keeps their names apart. */
export class AttachmentStore {
  readonly #files = new Map<string, Attachment>();
  readonly #taken = new Set<string>();
  /** The counter each name goes on from. */
  readonly #counts = new Map<string, number>();

  /**
   * Adds a file, or finds the one already there.
   * @param file - What the document says about it
   * @returns {string} The name it goes by
   */
  add(file: NewAttachment): string {
    const known = this.#files.get(file.key);
    if (known) return known.name;
    const name = this.#unique(safeName(file.name));
    const mediaType = registeredType(file.mediaType ?? "") ?? mediaTypeOf(name);
    this.#files.set(file.key, {
      name,
      mediaType,
      role: file.role ?? roleOf(mediaType),
      ...(file.size !== undefined && { size: file.size }),
      ...(file.page !== undefined && { page: file.page }),
      bytes: file.bytes,
    });
    return name;
  }

  /**
   * Lists the files in the order they came.
   * @param shown - Names the wanted pages show. Files that stand on no page are always listed
   * @returns {Attachment[]} Every one once
   */
  list(shown?: ReadonlySet<string>): Attachment[] {
    const files = [...this.#files.values()];
    if (!shown) return files;
    return files.filter(({ name, page }) => page === undefined || shown.has(name));
  }

  #unique(name: string): string {
    const dot = name.lastIndexOf(".");
    const [stem, ending] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    const key = name.toLowerCase();
    let count = this.#counts.get(key) ?? 1;
    let candidate = name;
    while (this.#taken.has(candidate.toLowerCase())) candidate = `${stem}-${++count}${ending}`;
    this.#counts.set(key, count);
    this.#taken.add(candidate.toLowerCase());
    return candidate;
  }
}
