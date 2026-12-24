/** Gives the pictures of a PDF as files of their own. */
import { deflate } from "@agntn/compressions/deflate";
import { crc32 } from "@agntn/hashes/crc";
import { binaryBytes, concatBytes } from "../bytes.ts";
import { LimitError, MalformedError } from "../errors.ts";
import type { PdfFile } from "./file.ts";
import { EMPTY_DICT, type PdfDict, type PdfStream, PdfString, type PdfValue } from "./objects.ts";

/** A picture as a file. */
export interface ImageFile {
  readonly extension: "jpg" | "jp2" | "tif" | "jb2" | "png";
  readonly mediaType: string;
  /** Unpacks it, only when asked. */
  readonly bytes: () => Uint8Array;
}

/** Pixels of the biggest picture turned into a PNG. */
const MAX_PIXELS = 1 << 28;
/** Colorants a `DeviceN` space may have. */
const MAX_COLORANTS = 32;

/** Codecs whose data is a file already, or becomes one with a header. */
const CODECS: Readonly<Record<string, Omit<ImageFile, "bytes">>> = {
  DCTDecode: { extension: "jpg", mediaType: "image/jpeg" },
  DCT: { extension: "jpg", mediaType: "image/jpeg" },
  JPXDecode: { extension: "jp2", mediaType: "image/jp2" },
  CCITTFaxDecode: { extension: "tif", mediaType: "image/tiff" },
  CCF: { extension: "tif", mediaType: "image/tiff" },
  JBIG2Decode: { extension: "jb2", mediaType: "image/x-jbig2" },
};

/**
 * Turns a picture into a file.
 * @param file - The PDF
 * @param stream - The picture
 * @returns {ImageFile} Its type, and its bytes on request
 */
export function imageFile(file: PdfFile, stream: PdfStream): ImageFile {
  const filters = file.resolve(stream.dict.get("Filter") ?? stream.dict.get("F"));
  const last = Array.isArray(filters) ? (filters as readonly PdfValue[]).at(-1) : filters;
  const codec = file.name(last) ?? "";
  const known = Object.hasOwn(CODECS, codec) ? CODECS[codec] : undefined;
  if (!known) {
    const bytes = (): Uint8Array => file.handOut(() => pngOf(file, stream));
    return { extension: "png", mediaType: "image/png", bytes };
  }
  const coded = (): Uint8Array => {
    const { bytes, params } = file.data(stream);
    if (known.extension === "tif") return faxFile(file, stream.dict, { bytes, params });
    return known.extension === "jb2" ? jbig2File(file, bytes, params) : bytes;
  };
  return { ...known, bytes: () => file.handOut(coded) };
}

/** Packed data and the parameters of its codec. */
interface Packed {
  readonly bytes: Uint8Array;
  readonly params: PdfDict | undefined;
}

/**
 * Wraps fax data in a TIFF, which only adds a header.
 * @param file - The PDF
 * @param dict - Settings of the picture
 * @param packed - The data
 * @returns {Uint8Array} The file
 */
function faxFile(file: PdfFile, dict: PdfDict, packed: Packed): Uint8Array {
  return tiff(faxFields(file, dict, packed), packed.bytes);
}

/** Tag numbers of a TIFF with their values, in ascending order. */
type TiffFields = readonly (readonly [number, number])[];

/**
 * Says in TIFF tags how fax data is coded.
 * @param file - The PDF
 * @param dict - Settings of the picture
 * @param packed - The data and the settings of its coding
 * @returns {TiffFields} The tags
 */
function faxFields(file: PdfFile, dict: PdfDict, packed: Packed): TiffFields {
  const coding = packed.params ?? EMPTY_DICT;
  const kind = file.number(coding.get("K")) ?? 0;
  const width = file.number(coding.get("Columns")) ?? file.number(dict.get("Width")) ?? 1728;
  const height = file.number(dict.get("Height")) ?? file.number(coding.get("Rows")) ?? 0;
  const light = (file.resolve(coding.get("BlackIs1")) === true) !== isInverted(file, dict);
  return [
    [256, width],
    [257, height],
    [258, 1],
    [259, kind < 0 ? 4 : 3],
    [262, Number(light)],
    [273, 8],
    [278, height],
    [279, packed.bytes.length],
    ...(kind > 0 ? ([[292, 1]] as const) : []),
  ];
}

/**
 * Writes a TIFF with one strip.
 * @param fields - Its tags
 * @param bytes - The strip
 * @returns {Uint8Array} The file
 */
function tiff(fields: TiffFields, bytes: Uint8Array): Uint8Array {
  const directory = new DataView(new ArrayBuffer(2 + fields.length * 12 + 4));
  directory.setUint16(0, fields.length, true);
  for (const [at, [tag, value]] of fields.entries()) {
    directory.setUint16(2 + at * 12, tag, true);
    directory.setUint16(4 + at * 12, 4, true);
    directory.setUint32(6 + at * 12, 1, true);
    directory.setUint32(10 + at * 12, value, true);
  }
  const padded = bytes.length % 2;
  const header = new DataView(new ArrayBuffer(8));
  header.setUint32(0, 0x002a4949, true);
  header.setUint32(4, 8 + bytes.length + padded, true);
  return concatBytes([
    new Uint8Array(header.buffer),
    bytes,
    new Uint8Array(padded),
    new Uint8Array(directory.buffer),
  ]);
}

/**
 * Puts the parts of a JBIG2 picture a PDF keeps apart back into one file with a header.
 * @param file - The PDF
 * @param bytes - The part of this picture
 * @param params - Where the shared part is named
 * @returns {Uint8Array} The file
 */
function jbig2File(file: PdfFile, bytes: Uint8Array, params: PdfDict | undefined): Uint8Array {
  const shared = file.stream(params?.get("JBIG2Globals"));
  const header = Uint8Array.of(0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 1, 0, 0, 0, 1);
  return concatBytes([header, ...(shared ? [file.data(shared).bytes] : []), bytes]);
}

function isInverted(file: PdfFile, dict: PdfDict): boolean {
  const [first = 0, second = 1] = file.numbers(dict.get("Decode") ?? dict.get("D"));
  return first > second;
}

/** How samples turn into colors. */
interface ColorSpace {
  readonly kind: "gray" | "rgb" | "cmyk" | "indexed" | "ink";
  /** Samples of one pixel. */
  readonly colors: number;
  /** RGB of every index. */
  readonly palette?: Uint8Array;
  /** What the numbers mean as colors: an ICC profile for gray or RGB. */
  readonly profile?: Uint8Array | undefined;
}

const GRAY: ColorSpace = { kind: "gray", colors: 1 };
const RGB: ColorSpace = { kind: "rgb", colors: 3 };
const CMYK: ColorSpace = { kind: "cmyk", colors: 4 };

const SPACES: Readonly<Record<string, ColorSpace>> = {
  DeviceGray: GRAY,
  CalGray: GRAY,
  G: GRAY,
  DeviceRGB: RGB,
  CalRGB: RGB,
  RGB,
  DeviceCMYK: CMYK,
  CMYK,
  Separation: { kind: "ink", colors: 1 },
  Lab: { kind: "gray", colors: 3 },
};

function spaceBySize(colors: number | undefined): ColorSpace {
  if (colors === 3) return RGB;
  return colors === 4 ? CMYK : GRAY;
}

/**
 * Reads a color space. Lab reads as its lightness, a spot color as an amount of ink.
 * @param file - The PDF
 * @param value - A name, or an array that starts with one
 * @returns {ColorSpace} The nearest thing this can draw
 */
function colorSpace(file: PdfFile, value: PdfValue | undefined): ColorSpace {
  const [head, second, , fourth] = file.list(value);
  const name = file.name(value) ?? file.name(head) ?? "";
  if (Object.hasOwn(SPACES, name)) return SPACES[name]!;
  switch (name) {
    case "ICCBased": {
      const space = spaceBySize(file.number(file.dict(second)?.get("N")));
      return { ...space, profile: profileOf(file, second, space) };
    }
    case "Indexed":
    case "I":
      return indexedSpace(file, second, fourth);
    case "DeviceN":
      return inksSpace(file.list(second).length);
    default:
      return GRAY;
  }
}

/**
 * Makes the space of several inks.
 * @param colorants - How many the file names
 * @returns {ColorSpace} One sample for each
 * @throws {MalformedError} When there are more than a PDF may have
 */
function inksSpace(colorants: number): ColorSpace {
  if (colorants > MAX_COLORANTS) {
    throw new MalformedError(`a picture has ${colorants} inks, more than ${MAX_COLORANTS}`);
  }
  return { kind: "ink", colors: Math.max(1, colorants) };
}

/**
 * Reads a space of indexes into a palette.
 * @param file - The PDF
 * @param value - The space the palette is written in
 * @param table - The palette
 * @returns {ColorSpace} The indexes and their colors
 */
function indexedSpace(
  file: PdfFile,
  value: PdfValue | undefined,
  table: PdfValue | undefined,
): ColorSpace {
  /** Indexes into indexes make no sense, and a space that names itself would never end. */
  const inner = file.name(file.list(value)[0]);
  const base = inner === "Indexed" || inner === "I" ? GRAY : colorSpace(file, value);
  const profile = base.kind === "rgb" ? base.profile : undefined;
  return { kind: "indexed", colors: 1, palette: paletteOf(file, base, table), profile };
}

/**
 * Takes the color profile, when it is one for the colors the picture has.
 * @param file - The PDF
 * @param value - The profile stream
 * @param space - The colors of the picture
 * @returns {Uint8Array | undefined} The profile, or nothing when it doesn't fit
 */
function profileOf(
  file: PdfFile,
  value: PdfValue | undefined,
  space: ColorSpace,
): Uint8Array | undefined {
  const { kind } = space;
  const stream = file.stream(value);
  if (!stream || (kind !== "gray" && kind !== "rgb")) return undefined;
  const { bytes } = file.data(stream);
  const meant = String.fromCodePoint(...bytes.subarray(16, 20));
  return meant === (kind === "gray" ? "GRAY" : "RGB ") ? bytes : undefined;
}

function paletteOf(file: PdfFile, space: ColorSpace, table: PdfValue | undefined): Uint8Array {
  const found = file.resolve(table);
  const stream = file.stream(found);
  const bytes =
    found instanceof PdfString
      ? binaryBytes(found.raw)
      : stream
        ? file.data(stream).bytes
        : new Uint8Array(0);
  return space.kind === "indexed" ? new Uint8Array(0) : toRgb(bytes, space);
}

/**
 * Turns 8-bit samples into red, green and blue.
 * @param samples - Samples of a space without a palette
 * @param space - What they mean
 * @returns {Uint8Array} Three bytes a pixel
 */
function toRgb(samples: Uint8Array, space: ColorSpace): Uint8Array {
  const { kind, colors } = space;
  if (kind === "rgb") return samples;
  const pixels = Math.floor(samples.length / colors);
  const out = new Uint8Array(pixels * 3);
  for (let pixel = 0; pixel < pixels; pixel++) {
    const at = pixel * colors;
    if (kind === "cmyk") {
      const light = 255 - samples[at + 3]!;
      for (let ink = 0; ink < 3; ink++) {
        out[pixel * 3 + ink] = Math.round(((255 - samples[at + ink]!) * light) / 255);
      }
      continue;
    }
    const value = kind === "ink" ? 255 - samples[at]! : samples[at]!;
    out.fill(value, pixel * 3, pixel * 3 + 3);
  }
  return out;
}

/** A picture as rows of samples. */
interface Raster {
  readonly width: number;
  readonly height: number;
  readonly bits: number;
  readonly space: ColorSpace;
  readonly inverted: boolean;
  readonly data: Uint8Array;
}

function rasterOf(file: PdfFile, { dict }: PdfStream, data: Uint8Array): Raster {
  const mask = file.resolve(dict.get("ImageMask")) === true;
  const read = (key: string): number => Math.max(0, Math.floor(file.number(dict.get(key)) ?? 0));
  const [width, height] = [read("Width"), read("Height")];
  if (width * height > MAX_PIXELS) {
    throw new LimitError(`a picture has ${width} x ${height} pixels, more than this unpacks`);
  }
  const bits = mask ? 1 : read("BitsPerComponent") || 8;
  const space = mask ? GRAY : colorSpace(file, dict.get("ColorSpace"));
  /** A picture mostly missing is refused before anything of its size is made. */
  if (data.length < (Math.ceil((width * space.colors * bits) / 8) * height) / 2) {
    throw new MalformedError(`a picture of ${width} x ${height} pixels has too little data`);
  }
  return { width, height, bits, space, inverted: isInverted(file, dict), data };
}

/**
 * Spreads samples of 1, 2, 4 or 16 bits to one byte each, 0 to 255 or the index itself.
 * @param raster - The picture
 * @returns {Uint8Array} Its samples, a byte each
 */
function bytesOf(raster: Raster): Uint8Array {
  const { width, height, bits, space, inverted, data } = raster;
  const perRow = width * space.colors;
  const row = Math.ceil((perRow * bits) / 8);
  const out = new Uint8Array(perRow * height);
  const scale = space.kind === "indexed" ? 1 : 255 / (2 ** Math.min(bits, 8) - 1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < perRow; x++) {
      const value = sampleAt(data, y * row, { x, bits }) * scale;
      out[y * perRow + x] = inverted ? 255 - value : value;
    }
  }
  return out;
}

function sampleAt(
  data: Uint8Array,
  start: number,
  { x, bits }: Readonly<{ x: number; bits: number }>,
): number {
  if (bits === 8) return data[start + x] ?? 0;
  if (bits === 16) return data[start + x * 2] ?? 0;
  const byte = data[start + ((x * bits) >> 3)] ?? 0;
  return (byte >> (8 - bits - ((x * bits) & 7))) & ((1 << bits) - 1);
}

/** PNG color types. */
const PNG_GRAY = 0;
const PNG_RGB = 2;
const PNG_PALETTE = 3;
const PNG_ALPHA = 4;

/**
 * Writes a picture without a codec as PNG.
 * @param file - The PDF
 * @param stream - The picture
 * @returns {Uint8Array} The file
 */
function pngOf(file: PdfFile, stream: PdfStream): Uint8Array {
  const raster = rasterOf(file, stream, file.data(stream).bytes);
  if (raster.width === 0 || raster.height === 0) {
    throw new MalformedError("a picture has no size");
  }
  const mask = file.stream(stream.dict.get("SMask"));
  const stored = mask ? undefined : asStored(raster);
  return png(stored ?? converted(file, raster, mask));
}

/**
 * Takes the samples as the PDF stores them, where a PNG can hold them so.
 * @param raster - A picture without a mask
 * @returns {PngInput | undefined} Nothing when the samples need converting
 */
function asStored(raster: Raster): PngInput | undefined {
  const { width, height, bits, space, inverted, data: rows } = raster;
  if (inverted || bits > 8 || space.kind === "ink" || space.colors === 4) return undefined;
  const { palette, profile } = space;
  const kept = { width, height, bits, rows, profile };
  if (space.kind === "rgb") return bits === 8 ? { ...kept, color: PNG_RGB } : undefined;
  if (space.kind === "indexed") return { ...kept, color: PNG_PALETTE, palette };
  return space.colors === 1 ? { ...kept, color: PNG_GRAY } : undefined;
}

/**
 * Turns the samples into 8-bit gray or RGB, with the mask as alpha.
 * @param file - The PDF
 * @param raster - The picture
 * @param mask - Its soft mask
 * @returns {PngInput} What the PNG takes
 */
function converted(file: PdfFile, raster: Raster, mask: PdfStream | undefined): PngInput {
  const { width, height, space } = raster;
  const gray = space.kind === "gray" && space.colors === 1;
  const cover = mask && rasterOf(file, mask, file.data(mask).bytes);
  file.budget.spend(conversionSize(raster, cover));
  const samples = bytesOf(raster);
  const pixels = gray ? samples : colored(samples, space);
  const color = gray ? PNG_GRAY : PNG_RGB;
  const { profile } = space;
  if (!cover) return { width, height, bits: 8, color, rows: pixels, profile };
  const rows = interleaved(pixels, alphaOf(cover, width, height), gray ? 1 : 3);
  return { width, height, bits: 8, color: color | PNG_ALPHA, rows, profile };
}

/**
 * Counts what converting a picture allocates: its samples spread to bytes, the same for the mask,
 * and the pixels of color and alpha.
 * @param raster - The picture
 * @param cover - Its mask
 * @returns {number} Bytes
 */
function conversionSize(raster: Raster, cover: Raster | undefined): number {
  const { width, height, space } = raster;
  const channels = space.kind === "gray" && space.colors === 1 ? 1 : 3;
  const spread = width * height * space.colors;
  if (!cover) return spread + width * height * channels;
  return spread + cover.width * cover.height + width * height * (channels + 1);
}

/**
 * Colors samples, looking indexes up in the palette.
 * @param samples - One byte each
 * @param space - What they mean
 * @returns {Uint8Array} Three bytes a pixel
 */
function colored(samples: Uint8Array, space: ColorSpace): Uint8Array {
  const { palette } = space;
  if (!palette) return toRgb(samples, space);
  const out = new Uint8Array(samples.length * 3);
  for (const [at, index] of samples.entries()) {
    out.set(palette.subarray(index * 3, index * 3 + 3), at * 3);
  }
  return out;
}

/**
 * Stretches a mask to the size of its picture.
 * @param mask - The mask
 * @param width - Width of the picture
 * @param height - Its height
 * @returns {Uint8Array} One byte a pixel
 */
function alphaOf(mask: Raster, width: number, height: number): Uint8Array {
  const samples = bytesOf(mask);
  if (mask.width === width && mask.height === height) return samples;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const from = Math.floor((y * mask.height) / height) * mask.width;
    for (let x = 0; x < width; x++) {
      out[y * width + x] = samples[from + Math.floor((x * mask.width) / width)] ?? 255;
    }
  }
  return out;
}

function interleaved(pixels: Uint8Array, alpha: Uint8Array, colors: number): Uint8Array {
  const out = new Uint8Array(alpha.length * (colors + 1));
  for (const [at, value] of alpha.entries()) {
    out.set(pixels.subarray(at * colors, at * colors + colors), at * (colors + 1));
    out[at * (colors + 1) + colors] = value;
  }
  return out;
}

interface PngInput {
  readonly width: number;
  readonly height: number;
  readonly bits: number;
  readonly color: number;
  readonly rows: Uint8Array;
  readonly palette?: Uint8Array | undefined;
  readonly profile?: Uint8Array | undefined;
}

/** Samples of one pixel by color type. */
const PNG_SAMPLES: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function png({ width, height, bits, color, rows, palette, profile }: PngInput): Uint8Array {
  const row = Math.ceil((width * bits * PNG_SAMPLES[color]!) / 8);
  const lines = new Uint8Array((row + 1) * height);
  for (let y = 0; y < height; y++) {
    lines.set(rows.subarray(y * row, (y + 1) * row), y * (row + 1) + 1);
  }
  const head = new DataView(new ArrayBuffer(13));
  head.setUint32(0, width);
  head.setUint32(4, height);
  head.setUint8(8, bits);
  head.setUint8(9, color);
  return concatBytes([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk("IHDR", new Uint8Array(head.buffer)),
    ...(profile ? [chunk("iCCP", concatBytes([binaryBytes("ICC\0\0"), packed(profile)]))] : []),
    ...(palette
      ? [chunk("PLTE", palette.slice(0, Math.min(768, Math.floor(palette.length / 3) * 3)))]
      : []),
    chunk("IDAT", packed(lines)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

function packed(data: Uint8Array): Uint8Array {
  return deflate.compress(data, { container: "zlib", level: 1 });
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0, data.length);
  const body = concatBytes([binaryBytes(type), data]);
  return concatBytes([new Uint8Array(length.buffer), body, crc32(body)]);
}
