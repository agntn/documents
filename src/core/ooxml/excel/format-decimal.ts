/** Rounds as Excel does, on the 15 significant digits it keeps, and writes its General format. */

/** A number as `d.dddddddddddddd × 10^exponent`. */
export interface Decimal {
  readonly digits: string;
  readonly exponent: number;
}

/**
 * Takes the 15 significant digits of a number.
 * @param magnitude - Finite and not negative
 * @returns {Decimal} Its digits
 */
export function decimal(magnitude: number): Decimal {
  const [mantissa = "0", exponent = "0"] = magnitude.toExponential(14).split("e");
  return { digits: mantissa.replace(".", ""), exponent: Number(exponent) };
}

function roundUp(digits: string): string {
  let at = digits.length - 1;
  while (at >= 0 && digits[at] === "9") at--;
  const zeros = "0".repeat(digits.length - 1 - at);
  return at < 0 ? `1${zeros}` : `${digits.slice(0, at)}${Number(digits[at]) + 1}${zeros}`;
}

function keptDigits({ digits }: Decimal, keep: number): string {
  if (keep < 0) return "";
  if (keep >= digits.length) return digits + "0".repeat(keep - digits.length);
  const head = digits.slice(0, keep);
  return digits[keep]! >= "5" ? roundUp(head) : head;
}

/**
 * Rounds half away from zero.
 * @param value - The number
 * @param places - Digits after the point
 * @returns {readonly [string, string]} Integer digits without leading zeros, and decimals
 */
export function rounded(value: Decimal, places: number): readonly [string, string] {
  const kept = keptDigits(value, value.exponent + 1 + places).padStart(places + 1, "0");
  const point = kept.length - places;
  return [kept.slice(0, point).replace(/^0+/u, ""), kept.slice(point)];
}

function plain(value: Decimal, places: number): string {
  const [integer, fraction] = rounded(value, places);
  const trimmed = fraction.replace(/(?<!0)0+$/u, "");
  return trimmed === "" ? integer || "0" : `${integer || "0"}.${trimmed}`;
}

function scientific(magnitude: number): string {
  const [mantissa = "0", exponent = "0"] = magnitude.toExponential(5).split("e");
  const trimmed = mantissa.includes(".") ? mantissa.replace(/\.?0+$/u, "") : mantissa;
  const power = Number(exponent);
  return `${trimmed}E${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
}

function small(value: Decimal, magnitude: number): string {
  const significant = value.digits.replace(/(?<!0)0+$/u, "").length;
  return significant - 1 - value.exponent <= 9 ? plain(value, 9) : scientific(magnitude);
}

/**
 * Writes a number as the General format does: at most 11 characters, else scientific.
 * @param magnitude - Finite and not negative
 * @returns {string} The text
 */
export function generalMagnitude(magnitude: number): string {
  if (Number.isInteger(magnitude) && magnitude < 1e11) return String(magnitude);
  const value = decimal(magnitude);
  if (value.exponent >= 11) return scientific(magnitude);
  if (value.exponent < -4) return small(value, magnitude);
  const text = plain(value, value.exponent < 0 ? 9 : Math.max(0, 9 - value.exponent));
  return text.length > 11 ? scientific(magnitude) : text;
}

/**
 * Writes any number in the General format.
 * @param value - The number
 * @returns {string} The text
 */
export function formatGeneral(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const text = generalMagnitude(Math.abs(value));
  return value < 0 && text !== "0" ? `-${text}` : text;
}
