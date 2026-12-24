import { builtins } from "../formats/index.ts";
import { UnsupportedFormatError } from "./errors.ts";
import type { DocumentFormat, FormatConstructor, FormatInfo } from "./format.ts";

/** A format in the registry. Everything but its parser is known up front. */
export interface FormatEntry extends FormatInfo {
  readonly load: () => Promise<FormatConstructor>;
  /** Tells the format from its bytes, for one `identify` doesn't know. */
  readonly matches?: (bytes: Uint8Array) => boolean;
}

let entries: Map<string, FormatEntry> | undefined;
const loading = new Map<string, Promise<DocumentFormat>>();

/**
 * The entries, seeded on first use, so importing the package changes no shared state.
 * @returns {Map<string, FormatEntry>} Entries by key
 */
function registry(): Map<string, FormatEntry> {
  entries ??= new Map(builtins.map((entry) => [entry.name, entry] as const));
  return entries;
}

/**
 * Adds a format, or replaces the one under the same key.
 * @param FormatClass - Class with a static `key`
 * @param about - Its description, and `matches` when `identify` should find it
 */
export function register(
  FormatClass: FormatConstructor,
  about: Omit<FormatEntry, "load" | "name">,
): void {
  const load = (): Promise<FormatConstructor> => Promise.resolve(FormatClass);
  registry().set(FormatClass.key, { ...about, name: FormatClass.key, load });
  loading.delete(FormatClass.key);
}

/**
 * Loads a format by its key. Calls that overlap share one load, and a failed one can be repeated.
 * @param name - Registry key, such as `pdf`
 * @returns {Promise<DocumentFormat>} The reader
 * @throws {UnsupportedFormatError} When no format has the key
 */
export function create(name: string): Promise<DocumentFormat> {
  const known = loading.get(name);
  if (known) return known;
  const entry = registry().get(name);
  if (!entry) {
    return Promise.reject(
      new UnsupportedFormatError(
        `no format ${JSON.stringify(name)}, there is ${formats().join(", ")}`,
      ),
    );
  }
  const load = entry
    .load()
    .then((FormatClass) => new FormatClass())
    .catch((error: unknown) => {
      loading.delete(name);
      throw error;
    });
  loading.set(name, load);
  return load;
}

/**
 * Lists the registry keys, built in ones first.
 * @returns {string[]} Such as `pdf`
 */
export function formats(): string[] {
  return [...registry().keys()];
}

/**
 * Tells whether a format is registered.
 * @param name - Registry key
 * @returns {boolean} Whether `create` takes it
 */
export function has(name: string): boolean {
  return registry().has(name);
}

/**
 * Describes a format without loading its parser.
 * @param name - Registry key
 * @returns {FormatInfo | undefined} What it is called and what comes out of it
 */
export function info(name: string): FormatInfo | undefined {
  const entry = registry().get(name);
  if (!entry) return undefined;
  const { label, mediaTypes, extensions, pageKind, reads, limits } = entry;
  return { name, label, mediaTypes, extensions, pageKind, reads, limits };
}

/**
 * Finds a registered format that claims some bytes as its own.
 * @param bytes - The file
 * @returns {FormatEntry | undefined} The first one whose `matches` says yes
 */
export function claimedBy(bytes: Uint8Array): FormatEntry | undefined {
  return [...registry().values()].find((entry) => entry.matches?.(bytes) === true);
}
