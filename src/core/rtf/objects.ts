/** Pictures, shapes and their text boxes, OLE objects and equations. */
import type { Block, Inline } from "../model.ts";
import type { Flow } from "./flow.ts";
import { type Destination, type Group, SKIP } from "./group.ts";
import { Capture } from "./info.ts";

/** A stretch of picture data in the file, as hex text or raw `\bin` bytes. */
interface Segment {
  readonly start: number;
  readonly end: number;
  readonly binary: boolean;
}

interface PictureType {
  readonly extension: string;
  readonly mediaType: string;
}

const PICTURE_TYPES: Readonly<Record<string, PictureType>> = {
  pngblip: { extension: "png", mediaType: "image/png" },
  jpegblip: { extension: "jpg", mediaType: "image/jpeg" },
  emfblip: { extension: "emf", mediaType: "image/emf" },
  wmetafile: { extension: "wmf", mediaType: "image/wmf" },
  dibitmap: { extension: "bmp", mediaType: "image/bmp" },
  wbitmap: { extension: "wbm", mediaType: "application/octet-stream" },
  macpict: { extension: "pict", mediaType: "image/x-pict" },
};

export interface Picture {
  readonly type: PictureType;
  readonly data: Uint8Array;
  readonly segments: readonly Segment[];
  readonly alt: string | undefined;
  /** A horizontal line drawn as a picture. */
  readonly rule: boolean;
}

function nibble(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  const lower = byte | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
}

function eachByte(
  data: Uint8Array,
  segments: readonly Segment[],
  sink: (byte: number) => void,
): void {
  let high = -1;
  for (const { start, end, binary } of segments) {
    for (let at = start; at < end; at++) {
      const value = binary ? data[at]! : nibble(data[at]!);
      if (binary) sink(value);
      else if (value >= 0 && high < 0) high = value;
      else if (value >= 0) {
        sink(high * 16 + value);
        high = -1;
      }
    }
  }
}

function fingerprint({ data, segments }: Picture): { readonly size: number; readonly key: string } {
  let size = 0;
  let hash = 0x811c9dc5;
  eachByte(data, segments, (byte) => {
    size++;
    hash = Math.imul(hash ^ byte, 0x01000193);
  });
  return { size, key: `${size}:${hash >>> 0}` };
}

function bitmapFile(dib: Uint8Array): Uint8Array {
  if (dib.length < 40) return dib;
  const view = new DataView(dib.buffer, dib.byteOffset, dib.byteLength);
  const header = view.getUint32(0, true);
  const bits = view.getUint16(14, true);
  const used = view.getUint32(32, true);
  const colors = used || (bits <= 8 ? 1 << bits : 0);
  const masks = header === 40 && view.getUint32(16, true) === 3 ? 12 : 0;
  const file = new Uint8Array(14 + dib.length);
  const out = new DataView(file.buffer);
  out.setUint16(0, 0x424d);
  out.setUint32(2, file.length, true);
  out.setUint32(10, Math.min(14 + header + masks + colors * 4, file.length), true);
  file.set(dib, 14);
  return file;
}

function decodePicture({ type, data, segments }: Picture, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let at = 0;
  eachByte(data, segments, (byte) => (bytes[at++] = byte));
  return type.extension === "bmp" ? bitmapFile(bytes) : bytes;
}

function store(flow: Flow, picture: Picture): string {
  const { context } = flow;
  const { size, key } = fingerprint(picture);
  const id = `${picture.type.extension}:${key}`;
  const known = context.pictures.get(id);
  if (known !== undefined) return known;
  const page = flow.page;
  const name = context.reading.attachments.add({
    key: id,
    name: `image${context.pictures.size + 1}.${picture.type.extension}`,
    mediaType: picture.type.mediaType,
    role: "image",
    size,
    ...(page !== undefined && { page }),
    bytes: () => decodePicture(picture, size),
  });
  context.pictures.set(id, name);
  context.hold();
  return name;
}

/**
 * Puts a picture in the text.
 * @param flow - Where it goes
 * @param picture - What the file holds of it
 * @param group - The group it stands in
 */
export function placePicture(flow: Flow, picture: Picture, group: Group): void {
  if (picture.rule) flow.defer([{ type: "rule" }]);
  else if (!flow.muted) {
    const dropped = group.chars.hidden || group.chars.deleted;
    flow.push(dropped ? { type: "image" } : imageOf(flow, picture), group);
  }
}

function imageOf(flow: Flow, picture: Picture): Inline {
  const alt = picture.alt?.trim();
  const attachment = picture.segments.length > 0 ? store(flow, picture) : undefined;
  if (!alt) lose(flow, "image-without-alt");
  return {
    type: "image",
    ...(attachment !== undefined && { attachment }),
    ...(alt && { alt }),
  };
}

function lose(
  flow: Flow,
  kind: "image-without-alt" | "drawing" | "hidden-text" | "equation",
): void {
  const page = flow.page;
  flow.context.reading.losses.add(kind, page === undefined ? {} : { page });
}

/** `{\sp{\sn name}{\sv value}}`: one property of a shape or picture. */
class Property implements Destination {
  readonly #set: (name: string, value: string) => void;
  readonly #host: PictureHost;
  readonly #picture: (picture: Picture) => void;
  #name = "";

  constructor(
    set: (name: string, value: string) => void,
    host: PictureHost,
    picture: (picture: Picture) => void = () => {},
  ) {
    this.#set = set;
    this.#host = host;
    this.#picture = picture;
  }

  opens(word: string, group: Group): boolean {
    if (word === "sn") group.become(new Capture((text) => (this.#name = text.trim())));
    else if (word === "sv") {
      group.become(
        new Value((text) => {
          this.#set(this.#name, text);
          this.#host.flow.context.hold();
        }, this.#open(this.#name)),
      );
    } else return false;
    return true;
  }

  #open(name: string): Destination["opens"] {
    return (word, group) => {
      if (name !== "pib" || word !== "pict") return false;
      group.become(new PictureDestination(this.#host, this.#picture));
      return true;
    };
  }
}

class Value extends Capture {
  readonly #open: Destination["opens"];

  constructor(done: (text: string) => void, open: Destination["opens"]) {
    super(done);
    this.#open = open;
  }

  override opens(word: string, group: Group): boolean {
    return this.#open(word, group, undefined);
  }
}

export interface PictureHost {
  readonly flow: Flow;
  readonly data: Uint8Array;
}

/** `{\pict ...}`: a picture in hex or `\bin`. */
export class PictureDestination implements Destination {
  readonly #host: PictureHost;
  readonly #done: (picture: Picture, group: Group) => void;
  readonly #props = new Map<string, string>();
  readonly #segments: Segment[] = [];
  #type: PictureType = { extension: "bin", mediaType: "application/octet-stream" };

  constructor(host: PictureHost, done: (picture: Picture, group: Group) => void) {
    this.#host = host;
    this.#done = done;
  }

  opens(word: string, group: Group): boolean {
    if (word === "picprop") return true;
    if (word !== "sp") return false;
    group.become(new Property((name, value) => this.#props.set(name, value), this.#host));
    return true;
  }

  word(word: string): boolean {
    if (!Object.hasOwn(PICTURE_TYPES, word)) return false;
    this.#type = PICTURE_TYPES[word]!;
    return true;
  }

  raw(start: number, end: number, binary: boolean): void {
    const last = this.#segments.at(-1);
    if (last && !binary && !last.binary && this.#onlyBreaks(last.end, start)) {
      this.#segments[this.#segments.length - 1] = { ...last, end };
    } else {
      this.#segments.push({ start, end, binary });
      this.#host.flow.context.hold();
    }
  }

  close(group: Group): void {
    const picture = {
      type: this.#type,
      data: this.#host.data,
      segments: this.#segments,
      alt: this.#props.get("wzDescription"),
      rule: this.#props.get("fHorizRule") === "1",
    };
    this.#done(picture, group);
  }

  #onlyBreaks(from: number, to: number): boolean {
    for (let at = from; at < to; at++) {
      if (this.#host.data[at] !== 0x0d && this.#host.data[at] !== 0x0a) return false;
    }
    return true;
  }
}

export interface ShapeHost extends PictureHost {
  /**
   * Reads a text box inside the group and hands over its blocks. False when boxes nest too deep
   * for one of their own, so the text goes into the flow around.
   */
  readonly textbox: (group: Group, done: (blocks: readonly Block[]) => void) => boolean;
}

/** `{\shp ...}` and `{\shpgrp ...}`: a floating shape, with text, a picture or nothing to read. */
export class ShapeDestination implements Destination {
  readonly #host: ShapeHost;
  readonly #props = new Map<string, string>();
  readonly #blocks: Block[] = [];
  #picture: Picture | undefined;
  #group = false;
  #text = false;

  constructor(host: ShapeHost) {
    this.#host = host;
  }

  opens(word: string, group: Group): boolean {
    switch (word) {
      case "shpinst":
        return true;
      case "sp":
        group.become(
          new Property(
            (name, value) => this.#props.set(name, value),
            this.#host,
            (made) => (this.#picture = made),
          ),
        );
        return true;
      case "shprslt":
        group.dest = SKIP;
        return true;
      default:
        return this.#opensContent(word, group);
    }
  }

  close(group: Group): void {
    if (this.#props.get("fHidden") === "1") {
      this.#lose("hidden-text");
      return;
    }
    if (this.#picture) {
      const alt = this.#props.get("wzDescription") ?? this.#picture.alt;
      placePicture(this.#host.flow, { ...this.#picture, alt }, group);
    }
    this.#wordArt();
    if (this.#props.get("fHorizRule") === "1") this.#host.flow.defer([{ type: "rule" }]);
    else if (this.#blocks.length > 0) this.#host.flow.defer(this.#blocks);
    else if (!this.#picture && !this.#group && !this.#text) this.#lose("drawing");
  }

  /** WordArt, and the text of LibreOffice shapes, sits in a property instead of `\shptxt`. */
  #wordArt(): void {
    const art = this.#props
      .get("gtextUNICODE")
      ?.replaceAll(/[\p{Cc}\s]+/gu, " ")
      .trim();
    if (!art || this.#blocks.length > 0 || this.#host.flow.muted) return;
    const text = art.replaceAll(/\p{Co}/gu, "\uFFFD");
    this.#blocks.push({ type: "paragraph", content: [{ type: "text", text }] });
  }

  #opensContent(word: string, group: Group): boolean {
    if (word === "shptxt") {
      const own = this.#host.textbox(group, (blocks) => {
        for (const block of blocks) this.#blocks.push(block);
      });
      this.#text ||= !own;
      return true;
    }
    if (word !== "shp" && word !== "shpgrp") return false;
    this.#group = true;
    group.become(new ShapeDestination(this.#host));
    return true;
  }

  #lose(kind: "drawing" | "hidden-text"): void {
    const { flow } = this.#host;
    if (!flow.muted) lose(flow, kind);
  }
}

/** `{\*\do ...}`: a drawing object of Word 6, maybe a text box. */
export class DrawingDestination implements Destination {
  readonly #host: ShapeHost;
  #text = false;

  constructor(host: ShapeHost) {
    this.#host = host;
  }

  opens(word: string, group: Group): boolean {
    if (word !== "dptxbxtext") return false;
    this.#text = true;
    this.#host.textbox(group, (blocks) => this.#host.flow.defer(blocks));
    return true;
  }

  close(): void {
    if (!this.#text) lose(this.#host.flow, "drawing");
  }
}

/** `{\object ...}`: the object's data is skipped, its shown result is read. */
export class ObjectDestination implements Destination {
  readonly #body: Destination;

  constructor(body: Destination) {
    this.#body = body;
  }

  opens(word: string, group: Group): boolean {
    if (word !== "result") return false;
    group.dest = this.#body;
    return true;
  }
}

/** `{\mmath ...}`: the characters of an equation. */
export class MathDestination implements Destination {
  readonly #flow: Flow;
  #text = "";
  #display = false;

  constructor(flow: Flow) {
    this.#flow = flow;
  }

  opens(word: string, group: Group): boolean {
    if (word.endsWith("Pr") || word === "mmathPict") group.dest = SKIP;
    else if (word === "moMathPara") this.#display = true;
    else if (word === "mden") this.#text += "/";
    else return word === "moMath";
    return true;
  }

  text(text: string): void {
    this.#text += text;
  }

  close(group: Group): void {
    const text = this.#text.trim();
    if (text === "") return;
    const math = { type: "math", text, notation: "text" } as const;
    this.#flow.push(this.#display ? { ...math, display: true } : math, group);
    lose(this.#flow, "equation");
  }
}
