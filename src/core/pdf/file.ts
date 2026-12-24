/** Finds the objects of a PDF: by its cross-reference data, or by scanning when that is broken. */
import { binaryBytes, binaryString, type Budget } from "../bytes.ts";
import { EncryptedError, MalformedError } from "../errors.ts";
import type { LossLog } from "../losses.ts";
import { decrypt, type Encryption, fileKey, type Lock, type Method } from "./crypt.ts";
import { type FilterParams, filterOf } from "./filters.ts";
import { holder, Lexer } from "./lexer.ts";
import {
  EMPTY_DICT,
  type PdfDict,
  PdfKeyword,
  PdfName,
  PdfRef,
  PdfStream,
  PdfString,
  type PdfValue,
  textString,
} from "./objects.ts";

/** Where an object is: at an offset, or at a place in an object stream. */
type Entry = { readonly offset: number } | { readonly container: number; readonly index: number };

/** An unpacked stream, or one whose last filter is an image codec. */
export interface StreamData {
  readonly bytes: Uint8Array;
  /** Name of the image codec the bytes are still packed with. */
  readonly codec?: string;
  /** Parameters of that codec. */
  readonly params?: PdfDict;
}

/** A stream unpacked, with what went wrong on the way. */
interface Decoded extends StreamData {
  /** Whether a filter broke off, so `bytes` is only a part. */
  readonly damaged: boolean;
}

/** A page with what it inherits from the tree above it. */
export interface PdfPage {
  readonly dict: PdfDict;
  readonly ref: PdfRef | undefined;
  readonly resources: PdfDict;
  /** Left, bottom, right and top of what shows. */
  readonly box: readonly [number, number, number, number];
  /** 0, 90, 180 or 270, clockwise. */
  readonly rotate: number;
}

export interface PdfFileOptions {
  readonly budget: Budget;
  readonly losses: LossLog;
  readonly password?: string | undefined;
}

/** References that lead to references. */
const MAX_HOPS = 32;
/** Pages of the largest document this reads. */
const MAX_PAGES = 200_000;
/** Times pages may be listed again, as six bytes of a file make one more. */
const MAX_REPEATS = 10_000;
/** Letter, what viewers assume for a page without a size. */
const DEFAULT_BOX = [0, 0, 612, 792] as const;

/** An open PDF. */
export class PdfFile {
  readonly losses: LossLog;
  #budget: Budget;
  readonly #bytes: Uint8Array;
  readonly #entries = new Map<number, Entry>();
  readonly #objects = new Map<number, PdfValue>();
  readonly #containers = new Map<number, ReadonlyMap<number, PdfValue>>();
  #trailer = new Map<string, PdfValue>();
  #rebuilt = false;
  readonly #password: string;
  #lock: Unlocked | undefined;
  /** Objects being read right now, one because of the other. */
  #nesting = 0;
  /** Where objects start, ascending. Found when first asked for. */
  #heads: readonly number[] | undefined;
  /** Length of the object streams unpacked, and the counter of what they held. */
  #packed = 0;
  readonly #keepPacked: () => void;

  /**
   * @param bytes - The file
   * @param options - Limits, losses and the password
   * @throws {MalformedError} When there is no document in it
   * @throws {EncryptedError} When the password is missing or wrong
   */
  constructor(bytes: Uint8Array, options: PdfFileOptions) {
    this.#budget = options.budget;
    this.losses = options.losses;
    this.#keepPacked = holder(options.budget, () => this.#packed);
    const header = binaryString(bytes.subarray(0, 1024)).indexOf("%PDF-");
    this.#bytes = bytes.subarray(Math.max(0, header));
    this.#password = options.password ?? "";
    this.#open();
    if (this.dict(this.catalog.get("Pages")) === undefined) this.#rebuild("no page tree");
    if (this.catalog === EMPTY_DICT) {
      throw new MalformedError("the PDF has no catalog, too little of it is left", {
        format: "pdf",
      });
    }
  }

  /**
   * What may still be unpacked.
   * @returns {Budget} A full one of its own while something is unpacked again
   */
  get budget(): Budget {
    return this.#budget;
  }

  /**
   * The root of the document.
   * @returns {PdfDict} Its catalog, empty when there is none
   */
  get catalog(): PdfDict {
    return this.dict(this.#trailer.get("Root")) ?? EMPTY_DICT;
  }

  /**
   * The dictionary with title, author and dates.
   * @returns {PdfDict} Empty when there is none
   */
  get info(): PdfDict {
    return this.dict(this.#trailer.get("Info")) ?? EMPTY_DICT;
  }

  /**
   * Tells whether the file is encrypted, with any password.
   * @returns {boolean} True for a file with an `Encrypt` dictionary
   */
  get encrypted(): boolean {
    return this.#lock !== undefined;
  }

  /**
   * Follows references to the value behind them.
   * @param value - A value or a reference
   * @returns {PdfValue} `null` for one that leads nowhere
   */
  resolve(value: PdfValue | undefined): PdfValue {
    let at = value ?? null;
    for (let hop = 0; at instanceof PdfRef; hop++) {
      if (hop >= MAX_HOPS) return null;
      at = this.#object(at.number);
    }
    return at;
  }

  /**
   * Reads a dictionary, or the one in front of a stream.
   * @param value - A value or a reference
   * @returns {PdfDict | undefined} Nothing for any other type
   */
  dict(value: PdfValue | undefined): PdfDict | undefined {
    const found = this.resolve(value);
    if (found instanceof PdfStream) return found.dict;
    return found instanceof Map ? found : undefined;
  }

  /**
   * Reads an array.
   * @param value - A value or a reference
   * @returns {readonly PdfValue[]} Empty for any other type
   */
  list(value: PdfValue | undefined): readonly PdfValue[] {
    const found = this.resolve(value);
    return Array.isArray(found) ? (found as readonly PdfValue[]) : [];
  }

  /**
   * Reads a number.
   * @param value - A value or a reference
   * @returns {number | undefined} Nothing for any other type
   */
  number(value: PdfValue | undefined): number | undefined {
    const found = this.resolve(value);
    return typeof found === "number" ? found : undefined;
  }

  /**
   * Reads an array of numbers.
   * @param value - A value or a reference
   * @param most - Items to read. Thousands of objects can name one long array
   * @returns {number[]} Other values read as 0
   */
  numbers(value: PdfValue | undefined, most = 256): number[] {
    return this.list(value)
      .slice(0, most)
      .map((item) => this.number(item) ?? 0);
  }

  /**
   * Reads a name.
   * @param value - A value or a reference
   * @returns {string | undefined} Without the slash
   */
  name(value: PdfValue | undefined): string | undefined {
    const found = this.resolve(value);
    return found instanceof PdfName ? found.value : undefined;
  }

  /**
   * Reads a string meant for people.
   * @param value - A value or a reference
   * @returns {string | undefined} The text, or nothing when it is blank
   * @throws {LimitError} When the budget can't pay for one more copy of it
   */
  text(value: PdfValue | undefined): string | undefined {
    const found = this.resolve(value);
    if (!(found instanceof PdfString)) return undefined;
    /** Thousands of places may name one string, and each use decodes a copy of its own. */
    this.budget.spend(found.raw.length);
    const text = textString(found.raw).replaceAll("\0", "").trim();
    return text === "" ? undefined : text;
  }

  /**
   * Reads a stream.
   * @param value - A value or a reference
   * @returns {PdfStream | undefined} Nothing for any other type
   */
  stream(value: PdfValue | undefined): PdfStream | undefined {
    const found = this.resolve(value);
    return found instanceof PdfStream ? found : undefined;
  }

  /**
   * Decrypts and unpacks a stream, up to an image codec.
   * @param stream - The stream
   * @returns {StreamData} Its bytes
   */
  data(stream: PdfStream): StreamData {
    const decoded = this.#decode(stream);
    if (decoded.damaged) this.losses.add("damaged", { detail: "stream" });
    return decoded;
  }

  /**
   * Unpacks a file that sits in a stream, to hand it out.
   * @param stream - The embedded file
   * @returns {Uint8Array} The whole file
   * @throws {MalformedError} When it is damaged, as a part must not pass for the whole
   */
  extract(stream: PdfStream): Uint8Array {
    const { bytes, damaged } = this.handOut(() => this.#decode(stream));
    if (damaged) {
      throw new MalformedError("a file inside the PDF is damaged", { format: "pdf" });
    }
    return bytes;
  }

  /**
   * Makes a file that leaves the PDF. Each has the full budget: a scan with a gigabyte of pages is
   * taken out one at a time.
   * @param make - Unpacks it, without waiting for anything
   * @returns {T} The file
   */
  handOut<T>(make: () => T): T {
    const spent = this.#budget;
    this.#budget = spent.renewed();
    try {
      return make();
    } finally {
      this.#budget = spent;
    }
  }

  /**
   * Reads the filters of a stream and their parameters.
   * @param dict - The stream dictionary
   * @returns {object} Names in order, and the parameters at the same places
   */
  #filters(dict: PdfDict): {
    readonly names: readonly (string | undefined)[];
    readonly params: readonly PdfValue[];
  } {
    const names = this.#oneOrMore(dict.get("Filter") ?? dict.get("F")).map((one) => this.name(one));
    return { names, params: this.#oneOrMore(dict.get("DecodeParms") ?? dict.get("DP")) };
  }

  /**
   * Decrypts and unpacks a stream, up to an image codec.
   * @param stream - The stream
   * @returns {Decoded} Its bytes, and whether a filter broke off
   */
  #decode(stream: PdfStream): Decoded {
    const { names, params } = this.#filters(stream.dict);
    let bytes = this.#plain(stream, this.#cryptName(names, params));
    let damaged = false;
    for (const [at, name = ""] of names.entries()) {
      if (name === "Crypt") continue;
      const filter = filterOf(name);
      const own = this.dict(params[at]) ?? EMPTY_DICT;
      if (!filter) return { bytes, codec: name, params: own, damaged };
      const unpacked = filter(bytes, this.#filterParams(own), this.#budget);
      /** An empty stream has nothing to lose. */
      damaged ||= unpacked.damaged && bytes.length > 0;
      bytes = unpacked.bytes;
    }
    return { bytes, damaged };
  }

  /**
   * Lists the pages in order.
   * @returns {PdfPage[]} With inherited resources, boxes and rotation
   */
  pages(): PdfPage[] {
    const found = this.#treePages();
    return found.length > 0 ? this.#limitRepeats(found) : this.#loosePages();
  }

  /**
   * Drops the pages listed again past what is read, and says so.
   * @param pages - As the tree lists them
   * @returns {PdfPage[]} In the same order
   */
  #limitRepeats(pages: readonly PdfPage[]): PdfPage[] {
    const listed = new Set<PdfDict>();
    let again = 0;
    const kept = pages.filter(
      (page) => listed.size !== listed.add(page.dict).size || ++again <= MAX_REPEATS,
    );
    const count = pages.length - kept.length;
    if (count > 0) this.losses.add("truncated", { count, detail: "pages listed again" });
    return kept;
  }

  /**
   * Walks the page tree. A page listed twice is two pages, but a node with kids is walked once, and
   * so is an array of kids that several nodes share: loops end, and nothing multiplies.
   * @returns {PdfPage[]} Empty when the tree leads to no page
   */
  #treePages(): PdfPage[] {
    const found: PdfPage[] = [];
    const walked = new Set<PdfDict | readonly PdfValue[]>();
    const waiting: { node: PdfValue | undefined; above: PdfDict }[] = [
      { node: this.catalog.get("Pages"), above: EMPTY_DICT },
    ];
    while (waiting.length > 0 && found.length < MAX_PAGES) {
      const { node, above } = waiting.pop()!;
      const dict = this.dict(node);
      if (!dict) continue;
      const inherited = new Map([...above, ...inheritable(dict)]);
      const kids = this.list(dict.get("Kids"));
      if (kids.length === 0 && this.name(dict.get("Type")) !== "Pages") {
        found.push(this.#page(dict, node, inherited));
      } else if (!walked.has(dict) && !walked.has(kids)) {
        walked.add(dict).add(kids);
        for (const kid of kids.toReversed()) waiting.push({ node: kid, above: inherited });
      }
    }
    return found;
  }

  /**
   * Lists every object number the file has.
   * @returns {number[]} Ascending
   */
  objectNumbers(): number[] {
    return [...this.#entries.keys()].sort((a, b) => a - b);
  }

  /**
   * Finds pages without a tree, for a file whose tree is gone.
   * @returns {PdfPage[]} In object order
   */
  #loosePages(): PdfPage[] {
    const pages: PdfPage[] = [];
    for (const number of this.objectNumbers()) {
      const ref = new PdfRef(number, 0);
      const dict = this.dict(ref);
      if (dict && this.name(dict.get("Type")) === "Page") pages.push(this.#page(dict, ref, dict));
    }
    if (pages.length > 0) this.losses.add("damaged", { detail: "page tree" });
    return pages;
  }

  #page(dict: PdfDict, node: PdfValue | undefined, inherited: PdfDict): PdfPage {
    const media = this.#box(inherited.get("MediaBox")) ?? DEFAULT_BOX;
    const crop = this.#box(inherited.get("CropBox")) ?? media;
    const box = [
      Math.max(media[0], crop[0]),
      Math.max(media[1], crop[1]),
      Math.min(media[2], crop[2]),
      Math.min(media[3], crop[3]),
    ] as const;
    const turns = Math.round((this.number(inherited.get("Rotate")) ?? 0) / 90);
    return {
      dict,
      ref: node instanceof PdfRef ? node : undefined,
      resources: this.dict(inherited.get("Resources")) ?? EMPTY_DICT,
      box: box[2] > box[0] && box[3] > box[1] ? box : media,
      rotate: (((turns % 4) + 4) % 4) * 90,
    };
  }

  #box(value: PdfValue | undefined): readonly [number, number, number, number] | undefined {
    const [a, b, c, d] = this.numbers(value);
    if (a === undefined || b === undefined || c === undefined || d === undefined) return undefined;
    if (a === c || b === d) return undefined;
    return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
  }

  #oneOrMore(value: PdfValue | undefined): readonly PdfValue[] {
    const found = this.resolve(value);
    if (found === null) return [];
    return Array.isArray(found) ? (found as readonly PdfValue[]) : [found];
  }

  #filterParams(dict: PdfDict): FilterParams {
    const read = (key: string, fallback: number, most: number): number => {
      const value = this.number(dict.get(key)) ?? fallback;
      return Number.isInteger(value) && value >= 1 && value <= most ? value : fallback;
    };
    const bits = read("BitsPerComponent", 8, 16);
    return {
      predictor: read("Predictor", 1, 15),
      colors: read("Colors", 1, 32),
      bits: 16 % bits === 0 ? bits : 8,
      columns: read("Columns", 1, 1 << 24),
      earlyChange: this.number(dict.get("EarlyChange")) === 0 ? 0 : 1,
    };
  }

  /**
   * Reads which crypt filter a stream names for itself.
   * @param filters - Its filter names
   * @param params - Their parameters
   * @returns {string | undefined} Nothing when it takes the one of the document
   */
  #cryptName(
    filters: readonly (string | undefined)[],
    params: readonly PdfValue[],
  ): string | undefined {
    const at = filters.indexOf("Crypt");
    return at === -1 ? undefined : (this.name(this.dict(params[at])?.get("Name")) ?? "Identity");
  }

  /**
   * Gives the bytes of a stream decrypted, still packed.
   * @param stream - The stream
   * @param named - The crypt filter it names, if it does
   * @returns {Uint8Array} Packed bytes
   */
  #plain(stream: PdfStream, named: string | undefined): Uint8Array {
    const lock = this.#lock;
    if (!lock || !stream.ref || named === "Identity") return stream.raw;
    const type = this.name(stream.dict.get("Type"));
    const open = named === undefined && type === "Metadata" && !lock.metadata;
    if (type === "XRef" || open) return stream.raw;
    const method = named === undefined ? lock.streams.method : this.#cipher(lock.dictionary, named);
    return decrypt(stream.raw, { ...lock.streams, method }, stream.ref);
  }

  #object(number: number): PdfValue {
    const known = this.#objects.get(number);
    if (known !== undefined) return known;
    /** Reading one may need another, for a length say, but not one because of the next forever. */
    if (this.#nesting >= MAX_HOPS) return null;
    this.#nesting++;
    this.#objects.set(number, null);
    const entry = this.#entries.get(number);
    const value = entry ? this.#read(number, entry) : null;
    this.#objects.set(number, value);
    this.#nesting--;
    return value;
  }

  #read(number: number, entry: Entry): PdfValue {
    if ("container" in entry) return this.#contained(entry.container).get(number) ?? null;
    const lexer = new Lexer(this.#bytes.subarray(0, this.#endOf(entry.offset)), entry.offset);
    lexer.keep = holder(this.#budget, () => lexer.at - entry.offset);
    const ref = this.#head(lexer);
    if (ref?.number === number) return this.#body(lexer, ref);
    if (this.#rebuilt) return null;
    this.#rebuild("cross-reference table");
    const found = this.#entries.get(number);
    return found ? this.#read(number, found) : null;
  }

  /**
   * Reads `12 0 obj`.
   * @param lexer - At the start of an object
   * @returns {PdfRef | undefined} Nothing when no object starts there
   */
  #head(lexer: Lexer): PdfRef | undefined {
    const number = lexer.read();
    const generation = lexer.read();
    if (typeof number !== "number" || typeof generation !== "number") return undefined;
    return lexer.take("obj") ? new PdfRef(number, generation) : undefined;
  }

  /**
   * Finds where the object at an offset has to end: where the next one starts. A broken object
   * would otherwise take the rest of the file with it, and so would every broken one after it.
   * @param offset - Where the object starts
   * @returns {number} Position of the next object, or the end of the file
   */
  #endOf(offset: number): number {
    this.#heads ??= this.#findHeads();
    const start = pastSpace(this.#bytes, offset);
    let low = 0;
    let high = this.#heads.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.#heads[middle]! <= start) low = middle + 1;
      else high = middle;
    }
    return this.#heads[low] ?? this.#bytes.length;
  }

  /**
   * Lists the offsets of the table that an object really starts at.
   * @returns {number[]} Ascending
   */
  #findHeads(): number[] {
    const heads: number[] = [];
    for (const entry of this.#entries.values()) {
      if (!("offset" in entry)) continue;
      const start = pastSpace(this.#bytes, entry.offset);
      /** A digit in front means the offset points into the middle of an object number. */
      const before = this.#bytes[start - 1] ?? 0;
      if (before >= 48 && before <= 57) continue;
      if (this.#head(new Lexer(this.#bytes.subarray(0, start + 32), start))) heads.push(start);
    }
    return heads.sort((a, b) => a - b);
  }

  /**
   * Finds the key for the strings of an object. The encryption dictionary and the dictionary of a
   * cross-reference stream are never encrypted.
   * @param value - The object as parsed
   * @param ref - Its number
   * @returns {Lock | undefined} Nothing for strings that are plain
   */
  #stringLock(value: PdfValue, ref: PdfRef): Lock | undefined {
    const encryption = this.#trailer.get("Encrypt");
    if (encryption instanceof PdfRef && encryption.number === ref.number) return undefined;
    if (value instanceof Map && this.name((value as PdfDict).get("Type")) === "XRef") {
      return undefined;
    }
    return this.#lock?.strings;
  }

  #body(lexer: Lexer, ref: PdfRef): PdfValue {
    const value = lexer.value();
    const lock = this.#stringLock(value, ref);
    if (!(value instanceof Map)) return lock ? decryptStrings(value, lock, ref) : value;
    const dict = (lock ? decryptStrings(value, lock, ref) : value) as PdfDict;
    return lexer.take("stream") ? new PdfStream(dict, this.#raw(lexer, dict), ref) : dict;
  }

  /**
   * Cuts out the bytes of a stream. The stated length counts when `endstream` follows it.
   * @param lexer - Behind the word `stream`, over the file up to the next object
   * @param dict - The stream dictionary
   * @returns {Uint8Array} Packed bytes
   */
  #raw(lexer: Lexer, dict: PdfDict): Uint8Array {
    const bytes = this.#bytes;
    const start = dataStart(bytes, lexer.at);
    const length = this.number(dict.get("Length"));
    if (length !== undefined && length >= 0 && start + length <= bytes.length) {
      /** A look just behind the data, as white space or a comment there may run on and on. */
      const behind = bytes.subarray(0, start + length + 64);
      if (new Lexer(behind, start + length).take("endstream")) {
        return bytes.subarray(start, start + length);
      }
    }
    return bytes.subarray(start, Math.max(start, dataEnd(lexer.bytes, start)));
  }

  /**
   * Reads all objects of an object stream at once.
   * @param number - The stream
   * @returns {ReadonlyMap<number, PdfValue>} Objects by number
   */
  #contained(number: number): ReadonlyMap<number, PdfValue> {
    const known = this.#containers.get(number);
    if (known) return known;
    const objects = new Map<number, PdfValue>();
    this.#containers.set(number, objects);
    const stream = this.stream(new PdfRef(number, 0));
    if (!stream) return objects;
    const { bytes } = this.data(stream);
    /** A filter charges what it unpacks. Without one, many containers may share the same bytes. */
    if (!stream.dict.has("Filter")) this.budget.spend(bytes.length);
    this.#packed += bytes.length;
    const first = this.number(stream.dict.get("First")) ?? 0;
    for (const [object, value] of packedObjects(bytes, first, this.#keepPacked)) {
      if (!objects.has(object)) objects.set(object, value);
    }
    return objects;
  }

  /** Reads the cross-reference data, newest first, and rebuilds it when it doesn't add up. */
  #open(): void {
    const start = this.#lastSection();
    const waiting = start === undefined ? [] : [start];
    const seen = new Set<number>();
    for (let offset = waiting.pop(); offset !== undefined; offset = waiting.pop()) {
      if (seen.has(offset)) continue;
      seen.add(offset);
      const trailer = this.#section(offset);
      if (!trailer) {
        this.#rebuild("cross-reference table");
        return;
      }
      this.#keepNewest(trailer);
      for (const key of ["Prev", "XRefStm"]) {
        const next = trailer.get(key);
        if (typeof next === "number") waiting.push(next);
      }
    }
    /** Before anything is read: the catalog may sit in an encrypted object stream. */
    this.#unlock();
    if (this.dict(this.#trailer.get("Root")) === undefined) this.#rebuild("trailer");
  }

  /**
   * Finds where the last `startxref` of the file points.
   * @returns {number | undefined} Nothing when there is none
   */
  #lastSection(): number | undefined {
    const tail = Math.max(0, this.#bytes.length - 2048);
    const at = binaryString(this.#bytes.subarray(tail)).lastIndexOf("startxref");
    if (at === -1) return undefined;
    const start = new Lexer(this.#bytes, tail + at + 9).value();
    return typeof start === "number" ? start : undefined;
  }

  /**
   * Takes what a trailer says and no newer one said.
   * @param trailer - The trailer of an older section, or of the first
   */
  #keepNewest(trailer: PdfDict): void {
    for (const [key, value] of trailer) {
      if (!this.#trailer.has(key)) this.#trailer.set(key, value);
    }
  }

  /**
   * Reads one cross-reference section.
   * @param offset - Where it starts
   * @returns {PdfDict | undefined} Its trailer, or nothing when it isn't one
   */
  #section(offset: number): PdfDict | undefined {
    if (offset < 0 || offset >= this.#bytes.length) return undefined;
    /** A section ends before the next `xref`, the one of its own `startxref` if no other. */
    const lexer = new Lexer(upTo(this.#bytes, "xref", offset + 4), offset);
    if (lexer.take("xref")) {
      lexer.keep = holder(this.#budget, () => lexer.at - offset);
      return this.#table(lexer);
    }
    const ref = this.#head(lexer);
    if (!ref) return undefined;
    /** The dictionary of a cross-reference stream ends before the next object. */
    const own = new Lexer(upTo(lexer.bytes, "obj", lexer.at), lexer.at);
    const stream = this.#body(own, ref);
    if (!(stream instanceof PdfStream)) return undefined;
    this.#crossReferenceStream(stream);
    return stream.dict;
  }

  #table(lexer: Lexer): PdfDict | undefined {
    while (!lexer.take("trailer")) {
      const first = lexer.read();
      const count = lexer.read();
      if (typeof first !== "number" || typeof count !== "number") return undefined;
      if (!this.#subsection(lexer, first, count)) return undefined;
    }
    return this.dict(lexer.value());
  }

  /**
   * Reads one run of table entries.
   * @param lexer - At the first entry
   * @param first - Its object number
   * @param count - How many follow
   * @returns {boolean} Whether they all read as entries
   */
  #subsection(lexer: Lexer, first: number, count: number): boolean {
    let number = first;
    for (let index = 0; index < count; index++) {
      const entry = tableEntry(lexer);
      if (!entry) return false;
      /** Some writers start at 1 with the entry that belongs to 0. */
      if (index === 0 && first === 1 && entry.head) number = 0;
      if (entry.used && entry.offset > 0) this.#add(number, { offset: entry.offset });
      lexer.keep?.();
      number++;
    }
    return true;
  }

  #add(number: number, entry: Entry): void {
    if (this.#entries.has(number)) return;
    this.#entries.set(number, entry);
    if ("offset" in entry) this.#heads = undefined;
  }

  #crossReferenceStream(stream: PdfStream): void {
    const { bytes } = this.data(stream);
    const widths = this.numbers(stream.dict.get("W")).slice(0, 3);
    const width = widths.reduce((sum, one) => sum + one, 0);
    if (widths.length < 3 || width < 1 || widths.some((one) => one < 0 || one > 8)) return;
    const size = this.number(stream.dict.get("Size")) ?? 0;
    const index = this.numbers(stream.dict.get("Index"), Infinity);
    const runs = index.length > 1 ? index : [0, size];
    let at = 0;
    const keep = holder(this.#budget, () => bytes.length);
    for (let run = 0; run + 1 < runs.length; run += 2) {
      for (let step = 0; step < runs[run + 1]! && at + width <= bytes.length; step++) {
        this.#streamEntry(runs[run]! + step, bytes.subarray(at, at + width), widths);
        keep();
        at += width;
      }
    }
  }

  #streamEntry(number: number, row: Uint8Array, widths: readonly number[]): void {
    const fields: number[] = [];
    let at = 0;
    for (const width of widths) {
      fields.push(row.subarray(at, at + width).reduce((sum, byte) => sum * 256 + byte, 0));
      at += width;
    }
    const type = widths[0] === 0 ? 1 : fields[0];
    if (type === 1) this.#add(number, { offset: fields[1]! });
    else if (type === 2) this.#add(number, { container: fields[1]!, index: fields[2]! });
  }

  /**
   * Finds the objects by scanning the file, the last one winning. The broken tables are dropped.
   * @param what - What was broken, for the losses
   */
  #rebuild(what: string): void {
    if (this.#rebuilt) return;
    this.#rebuilt = true;
    this.losses.add("damaged", { detail: what });
    this.#entries.clear();
    this.#objects.clear();
    this.#containers.clear();
    this.#scan();
    this.#heads = undefined;
    /** A copy, because unfolding adds the packed objects, which need none. */
    const scanned = Array.from(this.#entries.keys());
    /** Cross-reference streams first: one may say that the object streams are encrypted. */
    for (const number of scanned) this.#adoptTrailer(number);
    this.#unlock();
    for (const number of scanned) this.#unfold(number);
    if (this.dict(this.#trailer.get("Root"))?.has("Pages") !== true) {
      const root = this.objectNumbers().find(
        (number) => this.name(this.dict(new PdfRef(number, 0))?.get("Type")) === "Catalog",
      );
      if (root !== undefined) this.#trailer.set("Root", new PdfRef(root, 0));
    }
  }

  /** Walks the bytes for `1 0 obj`, then for the trailers. */
  #scan(): void {
    const bytes = this.#bytes;
    for (let at = bytes.indexOf(0x6f); at !== -1; at = bytes.indexOf(0x6f, at + 1)) {
      if (bytes[at + 1] !== 0x62 || bytes[at + 2] !== 0x6a) continue;
      const offset = headBefore(bytes, at);
      if (offset === undefined) continue;
      const number = new Lexer(bytes, offset, false).read();
      if (typeof number === "number") this.#entries.set(number, { offset });
    }
    this.#scanTrailers();
  }

  /** Walks the bytes for `trailer`, the last one winning. */
  #scanTrailers(): void {
    const bytes = this.#bytes;
    for (let at = indexOfWord(bytes, "trailer", 0); at !== -1;) {
      /** A trailer ends where the next one starts, however broken it is. */
      const own = upTo(bytes, "trailer", at + 7);
      const trailer = this.dict(new Lexer(own, at + 7).value()) ?? EMPTY_DICT;
      for (const [key, value] of trailer) this.#trailer.set(key, value);
      at = indexOfWord(bytes, "trailer", at + 7);
    }
  }

  /**
   * Takes the trailer entries of a scanned cross-reference stream.
   * @param number - The object
   */
  #adoptTrailer(number: number): void {
    const stream = this.stream(new PdfRef(number, 0));
    if (!stream || this.name(stream.dict.get("Type")) !== "XRef") return;
    for (const key of ["Root", "Info", "Encrypt", "ID"]) {
      const value = stream.dict.get(key);
      if (value !== undefined) this.#trailer.set(key, value);
    }
  }

  /**
   * Adds the objects packed inside a scanned object stream.
   * @param number - The object
   */
  #unfold(number: number): void {
    const stream = this.stream(new PdfRef(number, 0));
    if (!stream || this.name(stream.dict.get("Type")) !== "ObjStm") return;
    let index = 0;
    for (const packed of this.#contained(number).keys()) {
      this.#add(packed, { container: number, index: index++ });
    }
  }

  /** Sets up decryption, once the trailer says how the file is encrypted. */
  #unlock(): void {
    if (this.#lock) return;
    const password = this.#password;
    const dict = this.dict(this.#trailer.get("Encrypt"));
    if (!dict) return;
    if (this.name(dict.get("Filter")) !== "Standard") {
      const message = "the PDF is encrypted for certain certificates, not with a password";
      throw new EncryptedError(message, { format: "pdf", reason: "unsupported" });
    }
    const encryption = this.#encryption(dict);
    const key = fileKey(encryption, password) ?? (password && fileKey(encryption, ""));
    if (!key) {
      const reason = password === "" ? "password-needed" : "password-wrong";
      const message = password === "" ? "the PDF needs a password" : "the password is wrong";
      throw new EncryptedError(message, { format: "pdf", reason });
    }
    const { revision, encryptsMetadata: metadata } = encryption;
    const strings = { key, revision, method: this.#method(dict, "StrF") };
    const streams = { ...strings, method: this.#method(dict, "StmF") };
    this.#lock = { strings, streams, metadata, dictionary: dict };
    this.#objects.clear();
    this.#containers.clear();
  }

  #encryption(dict: PdfDict): Encryption {
    const bytes = (key: string): Uint8Array => {
      const value = this.resolve(dict.get(key));
      return value instanceof PdfString ? binaryBytes(value.raw) : new Uint8Array(0);
    };
    const [first] = this.list(this.#trailer.get("ID"));
    const id = this.resolve(first);
    const revision = this.number(dict.get("R")) ?? 2;
    const bits = this.number(dict.get("Length")) ?? 40;
    const length = this.number(dict.get("V")) === 4 ? 16 : Math.min(16, Math.max(5, bits >> 3));
    return {
      revision,
      length: revision === 2 ? 5 : length,
      permissions: this.number(dict.get("P")) ?? 0,
      owner: bytes("O"),
      user: bytes("U"),
      ownerKey: bytes("OE"),
      userKey: bytes("UE"),
      encryptsMetadata: this.resolve(dict.get("EncryptMetadata")) !== false,
      id: id instanceof PdfString ? binaryBytes(id.raw) : new Uint8Array(0),
    };
  }

  /**
   * Reads which cipher strings or streams use.
   * @param dict - The `Encrypt` dictionary
   * @param use - `StmF` or `StrF`
   * @returns {Method} The cipher
   */
  #method(dict: PdfDict, use: string): Method {
    return this.#cipher(dict, this.name(dict.get(use)) ?? "");
  }

  /**
   * Reads the cipher of a crypt filter.
   * @param dict - The `Encrypt` dictionary
   * @param crypt - Name of the filter
   * @returns {Method} The cipher, the only one there is before version 4
   */
  #cipher(dict: PdfDict, crypt: string): Method {
    if ((this.number(dict.get("V")) ?? 0) < 4) return "rc4";
    const filter = this.dict(this.dict(dict.get("CF"))?.get(crypt));
    const method = this.name(filter?.get("CFM"));
    if (method === "V2") return "rc4";
    return method === "AESV2" || method === "AESV3" ? "aes" : "none";
  }
}

/** How an unlocked file is decrypted. */
interface Unlocked {
  readonly strings: Lock;
  readonly streams: Lock;
  /** Whether the XMP metadata is encrypted too. */
  readonly metadata: boolean;
  /** The `Encrypt` dictionary, for streams that name a crypt filter of it. */
  readonly dictionary: PdfDict;
}

/**
 * Reads the objects of an object stream. Each ends where the next one starts, so that a broken one
 * can't take the rest of the stream with it, once for every object.
 * @param bytes - The unpacked stream
 * @param first - Where the objects begin, behind the list of them
 * @param keep - Counts what is kept
 * @returns {[number, PdfValue][]} Numbers and values as listed
 */
function packedObjects(bytes: Uint8Array, first: number, keep: () => void): [number, PdfValue][] {
  const list = new Lexer(bytes.subarray(0, Math.max(0, first)));
  const places: [number, number][] = [];
  for (;;) {
    const [object, offset] = [list.read(), list.read()];
    if (typeof object !== "number" || typeof offset !== "number") break;
    places.push([object, first + offset]);
    keep();
  }
  const starts = [...new Set(places.map(([, start]) => start))].sort((a, b) => a - b);
  const values = new Map(
    starts.map((start, at) => {
      const own = new Lexer(bytes.subarray(0, starts[at + 1] ?? bytes.length), start);
      own.keep = keep;
      return [start, own.value()] as const;
    }),
  );
  return places.map(([object, start]) => [object, values.get(start)!]);
}

/**
 * Cuts the file off where a word comes next, so that what is broken can't run on past it.
 * @param bytes - The file
 * @param word - ASCII
 * @param from - Where to look from
 * @returns {Uint8Array} The bytes up to the word, or all of them without one
 */
function upTo(bytes: Uint8Array, word: string, from: number): Uint8Array {
  const at = indexOfWord(bytes, word, from);
  return at === -1 ? bytes : bytes.subarray(0, at);
}

/**
 * Moves past the white space in front of an object, as far as a table may be off.
 * @param bytes - The file
 * @param offset - Where a table points
 * @returns {number} The first byte that isn't white, at most 32 further on
 */
function pastSpace(bytes: Uint8Array, offset: number): number {
  let at = offset;
  while (at < offset + 32 && isSpace(bytes[at]!)) at++;
  return at;
}

/** One line of a cross-reference table. */
interface TableEntry {
  readonly offset: number;
  /** Whether it points at an object and isn't free. */
  readonly used: boolean;
  /** Whether it is the free entry that heads the free list, as object 0 is. */
  readonly head: boolean;
}

/**
 * Reads an entry such as `0000000017 00000 n`.
 * @param lexer - At its offset
 * @returns {TableEntry | undefined} Nothing when no entry stands there
 */
function tableEntry(lexer: Lexer): TableEntry | undefined {
  const [offset, generation, kind] = [lexer.read(), lexer.read(), lexer.read()];
  if (typeof offset !== "number" || !(kind instanceof PdfKeyword)) return undefined;
  if (kind.value !== "n" && kind.value !== "f") return undefined;
  const used = kind.value === "n";
  return { offset, used, head: !used && generation === 65_535 };
}

/**
 * Finds where the data of a stream begins: behind the line end that follows the word.
 * @param bytes - The file
 * @param after - Position behind the word `stream`
 * @returns {number} Its first byte
 */
function dataStart(bytes: Uint8Array, after: number): number {
  let start = after;
  while (bytes[start] === 32 || bytes[start] === 9) start++;
  if (bytes[start] === 13) start++;
  if (bytes[start] === 10) start++;
  return start;
}

/**
 * Finds where the data of a stream without a usable length ends: in front of the closing word.
 * @param bytes - The file
 * @param start - First byte of the data
 * @returns {number} Behind its last byte
 */
function dataEnd(bytes: Uint8Array, start: number): number {
  let end = indexOfWord(bytes, "endstream", start);
  if (end === -1) end = indexOfWord(bytes, "endobj", start);
  if (end === -1) end = bytes.length;
  if (bytes[end - 1] === 10) end--;
  if (bytes[end - 1] === 13) end--;
  return end;
}

/**
 * Takes the entries a page gets from the nodes above it.
 * @param dict - A node of the page tree
 * @returns {[string, PdfValue][]} The ones it has
 */
function inheritable(dict: PdfDict): [string, PdfValue][] {
  return ["Resources", "MediaBox", "CropBox", "Rotate"].flatMap((key) => {
    const value = dict.get(key);
    return value === undefined ? [] : [[key, value] as [string, PdfValue]];
  });
}

function decryptStrings(value: PdfValue, lock: Lock, ref: PdfRef): PdfValue {
  if (value instanceof PdfString) {
    return new PdfString(binaryString(decrypt(binaryBytes(value.raw), lock, ref)));
  }
  if (Array.isArray(value)) {
    return (value as readonly PdfValue[]).map((item) => decryptStrings(item, lock, ref));
  }
  if (!(value instanceof Map)) return value;
  const dict = value as PdfDict;
  return new Map([...dict].map(([key, item]) => [key, decryptStrings(item, lock, ref)] as const));
}

/**
 * Finds a word in the file.
 * @param bytes - The file
 * @param word - ASCII
 * @param from - Where to start
 * @returns {number} Its position, or -1
 */
export function indexOfWord(bytes: Uint8Array, word: string, from: number): number {
  const first = word.codePointAt(0)!;
  for (let at = bytes.indexOf(first, from); at !== -1; at = bytes.indexOf(first, at + 1)) {
    let index = 1;
    while (index < word.length && bytes[at + index] === word.codePointAt(index)) index++;
    if (index === word.length) return at;
  }
  return -1;
}

/**
 * Finds where `12 0` starts in front of `obj`.
 * @param bytes - The file
 * @param obj - Position of `obj`
 * @returns {number | undefined} Nothing when there are no two numbers, as in `endobj`
 */
function headBefore(bytes: Uint8Array, obj: number): number | undefined {
  let at = obj;
  for (let part = 0; part < 2; part++) {
    const gap = at;
    while (at > 0 && isSpace(bytes[at - 1]!)) at--;
    if (at === gap && part === 1) return undefined;
    const digits = at;
    /** In front of the file there is nothing, which is no digit. */
    while (bytes[at - 1]! >= 48 && bytes[at - 1]! <= 57) at--;
    if (at === digits) return undefined;
  }
  return at;
}

function isSpace(byte: number): boolean {
  return byte === 32 || (byte >= 9 && byte <= 13) || byte === 0;
}
