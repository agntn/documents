/** Reads a ZIP the way office files and books use one: by its central directory, one part at a time. */
import { type Budget, checksum, inflate, type Inflated } from "./bytes.ts";
import { EncryptedError, MalformedError, UnsupportedFormatError } from "./errors.ts";
import type { LossLog } from "./losses.ts";

const END = 0x06054b50;
const END64 = 0x06064b50;
const LOCATOR64 = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** The end record with the longest comment it can carry. */
const END_REACH = 22 + 0xffff;

interface ZipPart {
  readonly name: string;
  readonly method: number;
  readonly encrypted: boolean;
  readonly crc: number;
  readonly packed: number;
  readonly size: number;
  readonly offset: number;
}

interface Directory {
  /** Where the central directory starts in these bytes. */
  readonly start: number;
  readonly size: number;
  /** Bytes in front of the archive that its offsets don't count. */
  readonly shift: number;
}

/** A ZIP archive held in memory. Parts unpack when somebody asks. */
export class Zip {
  /** What the parts may unpack to, trees built from them included. */
  readonly budget: Budget;
  readonly #bytes: Uint8Array;
  readonly #view: DataView;
  readonly #losses: LossLog | undefined;
  readonly #parts = new Map<string, ZipPart>();
  /** Lowercase name to the real one, since Office matches part names without case. */
  readonly #folded = new Map<string, string>();

  /**
   * @param bytes - The archive
   * @param budget - What its parts may unpack to
   * @param losses - Where a damaged part gets noted
   * @throws {MalformedError} When there is no readable directory
   */
  constructor(bytes: Uint8Array, budget: Budget, losses?: LossLog) {
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.budget = budget;
    this.#losses = losses;
    this.#readDirectory(this.#findDirectory());
  }

  /**
   * Lists the part names in directory order, folders left out.
   * @returns {string[]} Paths with forward slashes
   */
  names(): string[] {
    return [...this.#parts.keys()];
  }

  /**
   * Tells whether a part exists.
   * @param name - Path inside the archive
   * @returns {boolean} Whether `read` finds it
   */
  has(name: string): boolean {
    return this.#part(name) !== undefined;
  }

  /**
   * Gives the unpacked size the directory claims.
   * @param name - Path inside the archive
   * @returns {number | undefined} Bytes
   */
  size(name: string): number | undefined {
    return this.#part(name)?.size;
  }

  /**
   * Unpacks one part. A damaged one gives what is left and goes to the losses.
   * @param name - Path inside the archive
   * @returns {Uint8Array | undefined} Its bytes, or nothing when there is no such part
   * @throws {EncryptedError} When the part needs a password
   */
  read(name: string): Uint8Array | undefined {
    const part = this.#part(name);
    if (!part) return undefined;
    const { bytes, damaged } = this.#unpack(part, this.budget);
    if (damaged) this.#losses?.add("damaged", { detail: part.name });
    return bytes;
  }

  /**
   * Unpacks a part that leaves the archive as a file. It comes whole or not at all, and each has
   * the full budget: a book with a gigabyte of pictures is taken out one at a time.
   * @param name - Path inside the archive
   * @returns {Uint8Array} Its bytes
   * @throws {MalformedError} When it is missing or damaged
   * @throws {EncryptedError} When it needs a password
   */
  extract(name: string): Uint8Array {
    const part = this.#part(name);
    if (!part) throw new MalformedError(`${name} is missing from the file`);
    const { bytes, damaged } = this.#unpack(part, this.budget.renewed());
    if (damaged) throw new MalformedError(`${part.name} is damaged inside the file`);
    return bytes;
  }

  #part(name: string): ZipPart | undefined {
    const path = name.startsWith("/") ? name.slice(1) : name;
    return this.#parts.get(path) ?? this.#parts.get(this.#folded.get(path.toLowerCase()) ?? "");
  }

  #unpack(part: ZipPart, budget: Budget): Inflated {
    if (part.encrypted) {
      throw new EncryptedError(`${part.name} is encrypted in the ZIP`, { reason: "unsupported" });
    }
    const { bytes, damaged } = this.#inflate(part, budget);
    const sound = !damaged && bytes.length === part.size && checksum(bytes) === part.crc;
    return { bytes, damaged: !sound };
  }

  #inflate(part: ZipPart, budget: Budget): Inflated {
    const at = part.offset;
    const isInside = at >= 0 && at + 30 <= this.#bytes.length;
    if (!isInside || this.#view.getUint32(at, true) !== LOCAL) {
      return { bytes: new Uint8Array(0), damaged: true };
    }
    const start =
      at + 30 + this.#view.getUint16(at + 26, true) + this.#view.getUint16(at + 28, true);
    const packed = this.#bytes.subarray(start, start + part.packed);
    if (part.method === 8) return inflate(packed, "raw", budget);
    if (part.method !== 0) {
      throw new UnsupportedFormatError(`${part.name} is packed with ZIP method ${part.method}`);
    }
    budget.spend(packed.length);
    return { bytes: packed, damaged: false };
  }

  /**
   * Finds the end record from the back, since a comment may follow it.
   * @returns {Directory} Where the central directory is
   */
  #findDirectory(): Directory {
    const last = this.#bytes.length - 22;
    for (let at = last; at >= Math.max(0, last - END_REACH); at--) {
      if (this.#bytes[at] !== 0x50 || this.#view.getUint32(at, true) !== END) continue;
      const directory = this.#directoryAt(at);
      if (directory) return directory;
    }
    throw new MalformedError("the ZIP has no directory, the file is cut off or not a ZIP");
  }

  #directoryAt(end: number): Directory | undefined {
    const view = this.#view;
    let size = view.getUint32(end + 12, true);
    let offset = view.getUint32(end + 16, true);
    let stop = end;
    const wide = this.#wideEnd(end);
    if (wide !== undefined && (size === 0xffffffff || offset === 0xffffffff)) {
      size = Number(view.getBigUint64(wide + 40, true));
      offset = Number(view.getBigUint64(wide + 48, true));
      stop = wide;
    }
    const start = stop - size;
    if (size === 0) return { start: stop, size, shift: 0 };
    if (start < 0 || view.getUint32(start, true) !== CENTRAL) return undefined;
    return { start, size, shift: start - offset };
  }

  /**
   * Finds the ZIP64 end record.
   * @param end - Where the plain end record is
   * @returns {number | undefined} Its position, when the archive has one
   */
  #wideEnd(end: number): number | undefined {
    if (end < 20 || this.#view.getUint32(end - 20, true) !== LOCATOR64) return undefined;
    const named = Number(this.#view.getBigUint64(end - 12, true));
    return [named, end - 20 - 56].find(
      (at) => at >= 0 && at + 56 <= end && this.#view.getUint32(at, true) === END64,
    );
  }

  #readDirectory({ start, size, shift }: Directory): void {
    const view = this.#view;
    const stop = start + size;
    let at = start;
    while (at + 46 <= stop && view.getUint32(at, true) === CENTRAL) {
      const nameEnd = at + 46 + view.getUint16(at + 28, true);
      const next = nameEnd + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
      if (nameEnd > stop) break;
      this.#add(this.#entry(at, nameEnd, shift));
      at = next;
    }
  }

  #add(part: ZipPart): void {
    if (part.name.endsWith("/") || this.#parts.has(part.name)) return;
    this.#parts.set(part.name, part);
    this.#folded.set(part.name.toLowerCase(), part.name);
  }

  #entry(at: number, nameEnd: number, shift: number): ZipPart {
    const view = this.#view;
    const name = new TextDecoder().decode(this.#bytes.subarray(at + 46, nameEnd));
    const [size, packed, offset] = this.#wideFields(at, nameEnd);
    return {
      name: name.replaceAll("\\", "/").replace(/^\/+/u, ""),
      method: view.getUint16(at + 10, true),
      encrypted: (view.getUint16(at + 8, true) & 1) !== 0,
      crc: view.getUint32(at + 16, true),
      packed,
      size,
      offset: offset + shift,
    };
  }

  /**
   * Reads size, packed size and offset, from the ZIP64 field where the plain ones are full.
   * @param at - Where the entry starts
   * @param extra - Where its extra fields start
   * @returns {[number, number, number]} Size, packed size, offset
   */
  #wideFields(at: number, extra: number): [number, number, number] {
    const view = this.#view;
    const fields: [number, number, number] = [
      view.getUint32(at + 24, true),
      view.getUint32(at + 20, true),
      view.getUint32(at + 42, true),
    ];
    if (!fields.includes(0xffffffff)) return fields;
    const stop = Math.min(extra + view.getUint16(at + 30, true), this.#bytes.length);
    let field = extra;
    while (field + 4 <= stop && view.getUint16(field, true) !== 1) {
      field += 4 + view.getUint16(field + 2, true);
    }
    let value = field + 4;
    for (const [index, plain] of fields.entries()) {
      if (plain !== 0xffffffff || value + 8 > stop) continue;
      fields[index] = Number(view.getBigUint64(value, true));
      value += 8;
    }
    return fields;
  }
}
