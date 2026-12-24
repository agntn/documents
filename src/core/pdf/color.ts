/** Color spaces, as far as telling white text from ink needs them. */
import type { PdfFile } from "./file.ts";
import { type PdfValue, PdfStream } from "./objects.ts";

/** What the numbers of a color mean. `ink` is every space whose numbers never prove white. */
export type ColorSpace = "gray" | "rgb" | "cmyk" | "lab" | "ink";

const SPACES: Readonly<Record<string, ColorSpace>> = {
  DeviceGray: "gray",
  CalGray: "gray",
  DeviceRGB: "rgb",
  CalRGB: "rgb",
  DeviceCMYK: "cmyk",
  Lab: "lab",
};

/** Spaces of an ICC profile by its number of components. */
const PROFILES: Readonly<Record<number, ColorSpace>> = { 1: "gray", 3: "rgb", 4: "cmyk" };

/**
 * Finds what kind of color space a name or an array stands for.
 * @param file - The PDF
 * @param value - `DeviceRGB`, or an array such as `[/ICCBased 5 0 R]`
 * @returns {ColorSpace} `ink` for separations, inks, palettes, patterns and unknown ones
 */
export function colorSpace(file: PdfFile, value: PdfValue | undefined): ColorSpace {
  const [first, second] = Array.isArray(file.resolve(value)) ? file.list(value) : [value];
  const name = file.name(first) ?? "";
  if (name === "ICCBased") {
    const profile = file.resolve(second);
    const colors = profile instanceof PdfStream ? file.number(profile.dict.get("N")) : undefined;
    return PROFILES[colors ?? 0] ?? "ink";
  }
  return Object.hasOwn(SPACES, name) ? SPACES[name]! : "ink";
}

/** When the numbers of a color are white, by what they mean. */
const WHITE: Readonly<Record<ColorSpace, (numbers: readonly number[]) => boolean>> = {
  gray: (numbers) => numbers.length === 1 && numbers[0]! >= 0.99,
  rgb: (numbers) => numbers.length === 3 && numbers.every((light) => light >= 0.99),
  cmyk: (numbers) => numbers.length === 4 && numbers.every((ink) => ink <= 0.01),
  lab: ([light = 0, a = 0, b = 0]) => light >= 99 && Math.abs(a) <= 2 && Math.abs(b) <= 2,
  ink: () => false,
};

/**
 * Tells whether a color is white: all light in gray and RGB, no ink in CMYK, full lightness
 * without a tint in Lab.
 * @param space - What the numbers mean
 * @param operands - The components, after a name of a pattern perhaps
 * @returns {boolean} Whether it shows on nothing but something dark
 */
export function isWhite(space: ColorSpace, operands: readonly PdfValue[]): boolean {
  return WHITE[space](operands.filter((value) => typeof value === "number"));
}
