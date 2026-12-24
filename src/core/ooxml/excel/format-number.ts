/** Lays digits into the placeholders of a number section: plain, scientific or as a fraction. */
import type { Token } from "./format-code.ts";
import { decimal, rounded } from "./format-decimal.ts";

/** Longest denominator a fraction gets, in digits. */
const MAX_DENOMINATOR_DIGITS = 7;

/** What stands in a placeholder no digit fills. */
const PADS: Readonly<Record<string, string>> = { "0": "0", "#": "", "?": " " };

type Printer = (magnitude: number) => string | undefined;

interface Layout {
  readonly integer: readonly Token[];
  readonly point: boolean;
  readonly decimals: readonly Token[];
  readonly grouping: boolean;
}

const slots = (tokens: readonly Token[]): number =>
  tokens.filter(({ kind }) => kind === "digit").length;

const textsOf = (tokens: readonly Token[]): string => tokens.map(({ text }) => text).join("");

function place(digits: string, at: number, { slot = "#", grouping = false }): string {
  const digit = at < digits.length ? digits[digits.length - 1 - at]! : PADS[slot]!;
  if (digit === "" || !grouping || at === 0 || at % 3 !== 0) return digit;
  return digit + (digit === " " ? " " : ",");
}

function unplaced(digits: string, { integer, point, grouping }: Layout): string {
  if (!point) return textsOf(integer);
  let text = "";
  for (let at = 0; at < digits.length; at++) text = place(digits, at, { grouping }) + text;
  return textsOf(integer) + text;
}

function fill(tokens: readonly Token[], digits: string, grouping: boolean): string {
  const first = tokens.findIndex(({ kind }) => kind === "digit");
  let text = "";
  let at = 0;
  for (let index = tokens.length - 1; index >= 0; index--) {
    const token = tokens[index]!;
    if (token.kind !== "digit") text = token.text + text;
    else {
      do text = place(digits, at++, { slot: token.text, grouping }) + text;
      while (index === first && at < digits.length);
    }
  }
  return text;
}

function fillDecimals(tokens: readonly Token[], digits: string): string {
  const significant = digits.replace(/(?<!0)0+$/u, "").length;
  let at = 0;
  return tokens
    .map((token) => {
      if (token.kind !== "digit") return token.text;
      const digit = digits[at]!;
      return at++ < significant ? digit : PADS[token.text] === "" ? "" : PADS[token.text]!;
    })
    .join("");
}

function laid(layout: Layout, integer: string, decimals: string): string {
  const whole =
    slots(layout.integer) === 0
      ? unplaced(integer, layout)
      : fill(layout.integer, integer, layout.grouping);
  const point = layout.point ? "." : "";
  return whole + point + fillDecimals(layout.decimals, decimals);
}

function layoutOf(tokens: readonly Token[], grouping: boolean): Layout {
  const at = tokens.findIndex(({ kind }) => kind === "point");
  const end = at === -1 ? tokens.length : at;
  const rest = tokens.slice(end + 1);
  return {
    integer: tokens.slice(0, end),
    point: at !== -1,
    decimals: rest.map((token) => (token.kind === "point" ? { ...token, kind: "literal" } : token)),
    grouping,
  };
}

function fixed(layout: Layout): Printer {
  const places = slots(layout.decimals);
  return (magnitude) => {
    const [integer, decimals] = rounded(decimal(magnitude), places);
    return laid(layout, integer, decimals);
  };
}

function scientific(layout: Layout, [code, ...exponent]: readonly Token[]): Printer {
  const places = slots(layout.decimals);
  const step = Math.max(1, slots(layout.integer));
  const [letter = "E", sign = "+"] = code!.text;
  return (magnitude) => {
    const value = decimal(magnitude);
    let power = magnitude === 0 ? 0 : Math.floor(value.exponent / step) * step;
    const shifted = (): readonly [string, string] =>
      rounded({ digits: value.digits, exponent: value.exponent - power }, places);
    let [integer, decimals] = shifted();
    if (integer.length > step) {
      power += step;
      [integer, decimals] = shifted();
    }
    const shownSign = power < 0 ? "-" : sign === "+" ? "+" : "";
    const tail = fill(exponent, String(Math.abs(power)), false);
    return laid(layout, integer, decimals) + letter + shownSign + tail;
  };
}

type CommaRole = "group" | "scale" | "literal";

function commaRole(tokens: readonly Token[], at: number): CommaRole {
  let before = at - 1;
  while (tokens[before]?.kind === "comma") before--;
  const previous = tokens[before]?.kind;
  if (previous !== "digit" && previous !== "point") return "literal";
  const stop = tokens.findIndex(
    ({ kind }, index) => index > at && (kind === "point" || kind === "exponent"),
  );
  const later = tokens.slice(at + 1, stop === -1 ? undefined : stop);
  return later.some(({ kind }) => kind === "digit") ? "group" : "scale";
}

function sorted(tokens: readonly Token[]): {
  tokens: Token[];
  grouping: boolean;
  scale: number;
} {
  const roles = tokens.map((token, at) =>
    token.kind === "comma" ? commaRole(tokens, at) : undefined,
  );
  return {
    tokens: tokens.flatMap((token, at) => {
      if (roles[at] === "group" || roles[at] === "scale") return [];
      const plain = token.kind === "percent" || token.kind === "slash" || token.kind === "comma";
      return [plain ? { ...token, kind: "literal" } : token];
    }),
    grouping: roles.includes("group"),
    scale: roles.filter((role) => role === "scale").length,
  };
}

function approximate(value: number, limit: number): readonly [number, number] {
  let [beforeP, beforeQ, p, q] = [0, 1, 1, 0];
  let rest = value;
  for (let step = 0; step < 64; step++) {
    const whole = Math.floor(rest);
    const next = beforeQ + whole * q;
    if (next > limit) {
      const times = Math.floor((limit - beforeQ) / q);
      const semi = [beforeP + times * p, beforeQ + times * q] as const;
      return Math.abs(value - semi[0] / semi[1]) < Math.abs(value - p / q) ? semi : [p, q];
    }
    [beforeP, beforeQ, p, q] = [p, q, beforeP + whole * p, next];
    if (rest - whole < 1e-10) break;
    rest = 1 / (rest - whole);
  }
  return [p, q];
}

function fractionSpan(tokens: readonly Token[]): [number, number, number] | undefined {
  if (tokens.some(({ kind }) => kind === "point" || kind === "exponent")) return undefined;
  const slash = tokens.findIndex(
    (token, at) => token.kind === "slash" && tokens[at - 1]?.kind === "digit",
  );
  if (slash === -1) return undefined;
  let from = slash - 1;
  while (tokens[from - 1]?.kind === "digit") from--;
  let to = slash + 1;
  while (/^[0-9#?]$/u.test(tokens[to]?.text ?? "")) to++;
  return to === slash + 1 ? undefined : [from, slash, to];
}

interface Fraction {
  readonly whole: readonly Token[];
  readonly numerator: readonly Token[];
  readonly denominator: readonly Token[];
  readonly after: readonly Token[];
}

function partsOf(value: number, { whole, denominator }: Fraction): [number, number, number] {
  const integer = slots(whole) === 0 ? 0 : Math.floor(value);
  const rest = value - integer;
  /** A code may fix the denominator, such as 8 in `?/8`. */
  const fixedBy = denominator.some(({ kind }) => kind === "literal")
    ? Number(textsOf(denominator))
    : 0;
  const digits = Math.min(denominator.length, MAX_DENOMINATOR_DIGITS);
  const [p, q] = fixedBy
    ? [Math.round(rest * fixedBy), fixedBy]
    : approximate(rest, 10 ** digits - 1);
  return slots(whole) > 0 && p === q ? [integer + 1, 0, q] : [integer, p, q];
}

function ratio(p: number, q: number, { numerator, denominator }: Fraction): string {
  const below = String(q);
  const padded = denominator.some(({ text }) => text === "0")
    ? below.padStart(denominator.length, "0")
    : denominator.some(({ text }) => text === "?")
      ? below.padEnd(denominator.length, " ")
      : below;
  return `${fill(numerator, String(p), false)}/${padded}`;
}

function fraction(parts: Fraction, grouping: boolean): Printer {
  const hasWhole = slots(parts.whole) > 0;
  const blank = " ".repeat(parts.numerator.length + 1 + parts.denominator.length);
  return (magnitude) => {
    const [integer, p, q] = partsOf(magnitude, parts);
    const digits = rounded(decimal(integer), 0)[0] || (p === 0 ? "0" : "");
    const head = hasWhole ? fill(parts.whole, digits, grouping) : textsOf(parts.whole);
    const tail = hasWhole && p === 0 ? blank : ratio(p, q, parts);
    return head + tail + textsOf(parts.after);
  };
}

function printerOf(tokens: readonly Token[], grouping: boolean): Printer {
  const span = fractionSpan(tokens);
  if (span) {
    const [from, slash, to] = span;
    return fraction(
      {
        whole: tokens.slice(0, from),
        numerator: tokens.slice(from, slash),
        denominator: tokens.slice(slash + 1, to),
        after: tokens.slice(to),
      },
      grouping,
    );
  }
  const at = tokens.findIndex(({ kind }) => kind === "exponent");
  if (at === -1) return fixed(layoutOf(tokens, grouping));
  return scientific(layoutOf(tokens.slice(0, at), grouping), tokens.slice(at));
}

/**
 * Turns the tokens of a number section into a writer of numbers without their sign.
 * @param tokens - The section
 * @returns {(magnitude: number) => string | undefined} Gives nothing for a number too big to scale
 */
export function compileNumber(tokens: readonly Token[]): Printer {
  const percents = tokens.filter(({ kind }) => kind === "percent").length;
  const isFraction = fractionSpan(tokens) !== undefined;
  const { tokens: rest, grouping, scale } = sorted(tokens);
  const print = printerOf(isFraction ? tokens : rest, grouping);
  const factor = 100 ** percents / 1000 ** scale;
  return (magnitude) => {
    const scaled = magnitude * factor;
    return Number.isFinite(scaled) ? print(scaled) : undefined;
  };
}
